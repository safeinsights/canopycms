/**
 * Source-preserving serialisation for JSON content files.
 *
 * A value `data` leaves alone keeps its bytes in the file; a value that changed is written at
 * its own slot, in the file's indent and line ending; and anything this module cannot vouch for
 * (a file that is not a JSON object, an edit set that does not read back as `data`) is written as
 * `JSON.stringify(data, null, 2)`. Retained keys keep the file's order and new keys are appended.
 */

import { isDeepStrictEqual } from 'node:util'

import { parseTree, type Node } from 'jsonc-parser'

import { createDebugLogger } from './debug'
import { getErrorMessage } from './error'

const log = createDebugLogger({ prefix: 'JsonSourceSplice' })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plainStringify(data: Record<string, unknown>): string {
  return `${JSON.stringify(data, null, 2)}\n`
}

/** Where a value sits, as far as rendering one in its place goes. */
interface Slot {
  /** Start of the line the value opens on. */
  readonly line: number
  /** Containers opened on that line before the value, each of which indents what it holds. */
  readonly open: number
}

/**
 * The edits taking `text` from one JSON value to another, touching only what differs.
 *
 * Every offset comes from ONE parse of `text`, and the edits are collected in document order and
 * joined once. Re-parsing or re-copying the text per edit makes a save quadratic in its list.
 */
class JsonSplicer {
  private readonly unit: string
  private readonly eol: string
  private readonly pieces: string[] = []
  private cursor = 0
  private line = 0
  private lineEnd: number

  constructor(private readonly text: string) {
    // The file's own indent (from its first indented line) and line ending.
    const indent = /^([ \t]+)\S/m.exec(text)?.[1]
    this.unit = indent?.startsWith('\t') ? '\t' : (indent ?? '  ')
    this.eol = text.includes('\r\n') ? '\r\n' : '\n'
    this.lineEnd = this.nextNewline(0)
  }

  splice(root: Node, before: unknown, after: unknown): string {
    this.reconcile(root, before, after, { line: -1, open: 0 })
    return this.pieces.join('') + this.text.slice(this.cursor)
  }

  private edit(start: number, end: number, content: string): void {
    this.pieces.push(this.text.slice(this.cursor, start), content)
    this.cursor = end
  }

  /** The slot of the value at `offset`, in a container at `parent`. Offsets only ever ascend. */
  private slotAt(offset: number, parent: Slot): Slot {
    while (this.lineEnd < offset) {
      this.line = this.lineEnd + 1
      this.lineEnd = this.nextNewline(this.line)
    }
    return { line: this.line, open: parent.line === this.line ? parent.open + 1 : 0 }
  }

  private nextNewline(from: number): number {
    const at = this.text.indexOf('\n', from)
    return at === -1 ? this.text.length : at
  }

  /**
   * Edit the value of `node` from `before` to `after`. Both sides are JSON-normalised, so
   * `undefined` never appears and a key is absent or present. False when an object inside has to be
   * laid out over lines while its line holds more than it: the outermost container on that line is
   * then rendered whole instead.
   */
  private reconcile(node: Node, before: unknown, after: unknown, parent: Slot): boolean {
    const slot = this.slotAt(node.offset, parent)
    const [pieces, cursor] = [this.pieces.length, this.cursor]
    if (this.editInPlace(node, before, after, slot)) return true
    if (slot.open > 0) return false
    this.pieces.length = pieces
    this.cursor = cursor
    this.edit(
      node.offset,
      node.offset + node.length,
      this.renderLike(node, after, this.levelAt(slot)),
    )
    return true
  }

  private editInPlace(node: Node, before: unknown, after: unknown, slot: Slot): boolean {
    const children = node.children ?? []
    if (isRecord(before) && isRecord(after)) return this.object(node, before, after, slot)
    if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
      return children.every((child, i) => this.reconcile(child, before[i], after[i], slot))
    }
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      this.edit(node.offset, node.offset + node.length, this.render(after, this.levelAt(slot)))
    }
    return true
  }

  /** `after` over lines, each object's keys in the order `node` has them, then its new ones. */
  private renderLike(node: Node | undefined, after: unknown, level: number): string {
    const inner = this.eol + this.unit.repeat(level + 1)
    const outer = this.eol + this.unit.repeat(level)
    if (node?.type === 'array' && Array.isArray(after) && after.length > 0) {
      const same = node.children?.length === after.length ? node.children : undefined
      return `[${after.map((item, i) => inner + this.renderLike(same?.[i], item, level + 1)).join(',')}${outer}]`
    }
    if (node?.type === 'object' && isRecord(after) && Object.keys(after).length > 0) {
      const values = new Map<string, Node | undefined>()
      for (const { key, value } of membersOf(node)) if (has(after, key)) values.set(key, value)
      for (const key of Object.keys(after)) if (!values.has(key)) values.set(key, undefined)
      const lines = [...values].map(
        ([key, value]) =>
          `${inner}${JSON.stringify(key)}: ${this.renderLike(value, after[key], level + 1)}`,
      )
      return `{${lines.join(',')}${outer}}`
    }
    return this.render(after, level)
  }

  private object(
    node: Node,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    slot: Slot,
  ): boolean {
    const members = membersOf(node)
    const keepsSome = members.some(({ key }) => has(after, key))
    const added = Object.keys(after).filter((key) => !has(before, key))
    const last = members.at(-1)?.member
    const end = last === undefined ? 0 : last.offset + last.length
    // A new member goes on a line of its own when the closing brace has one; any other layout (an
    // empty, emptied or one-line object) is rendered whole.
    CLOSING_LINE.lastIndex = end
    const closing = added.length > 0 ? CLOSING_LINE.exec(this.text) : null
    if (members.length > 0 && Object.keys(after).length === 0) {
      this.edit(node.offset, node.offset + node.length, '{}')
      return true
    }
    if (added.length > 0 && (!keepsSome || closing === null)) return false

    // The last member of a repeated name is the one JSON reads.
    const read = new Map(members.map(({ key, member }) => [key, member]))
    let anyKept = false
    for (const [i, { member, key, value }] of members.entries()) {
      if (has(after, key)) {
        anyKept = true
        if (read.get(key) !== member) continue
        if (!this.reconcile(value, before[key], after[key], slot)) return false
        continue
      }
      // A dropped member takes the comma before it, or the one after it when nothing before stays.
      if (anyKept) {
        const previous = members[i - 1].member
        this.edit(previous.offset + previous.length, member.offset + member.length, '')
      } else {
        this.edit(member.offset, members[i + 1].member.offset, '')
      }
    }
    if (closing !== null) {
      const indent = closing[1] + this.unit
      for (const key of added) {
        const rendered = JSON.stringify(after[key], null, this.unit).replaceAll(
          '\n',
          this.eol + indent,
        )
        this.edit(end, end, `,${this.eol}${indent}${JSON.stringify(key)}: ${rendered}`)
      }
    }
    return true
  }

  private render(value: unknown, level: number): string {
    return JSON.stringify(value, null, this.unit).replaceAll(
      '\n',
      this.eol + this.unit.repeat(level),
    )
  }

  /** How many indents a value in `slot` sits at: its line's own, and one per container on it. */
  private levelAt(slot: Slot): number {
    LEADING_SPACE.lastIndex = slot.line
    const lead = LEADING_SPACE.exec(this.text)?.[0] ?? ''
    const width = this.unit === '\t' ? 1 : this.unit.length
    let columns = 0
    for (const char of lead) columns += char === '\t' ? width : 1
    return Math.floor(columns / width) + slot.open
  }
}

/** The rest of an object after its last member, when its closing brace has a line of its own. */
const CLOSING_LINE = /[ \t]*\r?\n([ \t]*)\}/y
const LEADING_SPACE = /[ \t]*/y

/** An object node's members, each with its name and value node. */
const membersOf = (node: Node) =>
  (node.children ?? []).map((member) => {
    const [key, value] = member.children ?? []
    return { member, key: String(key.value), value }
  })

const has = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key)

/**
 * Serialise entry data as a JSON file, keeping `existingRaw`'s formatting wherever `data`
 * leaves a value alone. Writes `JSON.stringify(data, null, 2)` plus a newline when there is
 * no existing file or the splice cannot be trusted; a save never fails on the old content.
 */
export function serializeJson(data: Record<string, unknown>, existingRaw?: string): string {
  if (existingRaw === undefined) return plainStringify(data)
  try {
    const normalised: unknown = JSON.parse(JSON.stringify(data))
    const existing: unknown = JSON.parse(existingRaw)
    const root = parseTree(existingRaw)
    if (!isRecord(normalised) || !isRecord(existing) || !root) return plainStringify(data)

    const spliced = new JsonSplicer(existingRaw).splice(root, existing, normalised)
    if (isDeepStrictEqual(JSON.parse(spliced), normalised)) return spliced
    log.debug('json-source-splice', 'splice does not read back as data; writing JSON.stringify')
  } catch (err: unknown) {
    log.debug('json-source-splice', 'splice failed; writing JSON.stringify', {
      error: getErrorMessage(err),
    })
  }
  return plainStringify(data)
}
