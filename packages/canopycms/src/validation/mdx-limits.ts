/**
 * What a body may not exceed, at save and as it renders, whatever it holds: before it is parsed,
 * where the parser's own time would grow faster than the body, and after.
 */

/** A body refused for its size, whose content nobody has checked. */
export class TooMuchToReadError extends Error {}

const MAX_LENGTH = 100_000

/** Of all the text one entry's check reads. */
const MAX_ENTRY_LENGTH = 200_000

/** Characters of `{…}` one check reads, counting each time one is read again (`mdx-syntax.ts`). */
const MAX_CODE_READ = 20_000_000

/** What may still be read. One is shared by everything that is checked together. */
export interface ReadingBudget {
  text: number
  code: number
}

export const readingBudget = (): ReadingBudget => ({
  text: MAX_ENTRY_LENGTH,
  code: MAX_CODE_READ,
})

/**
 * Of one line. Much of the parser reads the rest of its line, or of a run of like characters, again
 * at each one, so this and the next two bound what no list of characters could.
 */
const MAX_LINE = 4_000

/** Punctuation in a row, but for what draws rules and tables, which may be as wide as their text. */
const LONG_RUN = /(?:(?![-=|+])[\p{P}\p{S}]){501}/u

/** Between two blank lines. */
const MAX_BLOCK = 20_000

/**
 * Marks that open or close something, and line breaks, between two blank lines. The parser looks back from
 * each over those before it.
 */
const MAX_MARKS = 2_500
const MARKS = /[*_~`[\]]|<[!?]/g

/** `|` in the whole body: each cell of a table moves all that was read before it. */
const MAX_CELLS = 10_000

/** Quotes and lists opened on one line, each inside the one before. */
const MAX_NESTED = 50

/** Those opened in the whole body. */
const MAX_OPENED = 10_000

const NESTING = /[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))/y

function nestedAt(line: string): number {
  NESTING.lastIndex = 0
  let depth = 0
  while (depth <= MAX_NESTED && NESTING.test(line)) depth++
  return depth
}

const refuse = (reason: string): never => {
  throw new TooMuchToReadError(reason)
}

/** Refuses a body the parser could take many seconds over. It must be called before parsing. */
export function assertReadable(source: string, budget: ReadingBudget = readingBudget()): void {
  // Save makes each line ending one character before it checks, and a renderer may not have.
  const text = source.replace(/\r\n?/g, '\n')
  if (text.length > MAX_LENGTH) {
    refuse(`it is longer than ${MAX_LENGTH.toLocaleString('en')} characters. Split it up`)
  }
  budget.text -= text.length
  if (budget.text < 0) {
    refuse(
      `the entry holds more than ${MAX_ENTRY_LENGTH.toLocaleString('en')} characters of text in all. Split it up`,
    )
  }
  let block = 0
  let marks = 0
  let cells = 0
  let opened = 0
  for (const [index, line] of text.split('\n').entries()) {
    if (/^[ \t]*$/.test(line)) {
      block = 0
      marks = 0
      continue
    }
    const at = `line ${index + 1}`
    if (line.length > MAX_LINE) refuse(`${at} is too long. Split it up`)
    if (LONG_RUN.test(line)) refuse(`${at} has too much punctuation in a row`)
    block += line.length + 1
    marks += 1 + (line.match(MARKS)?.length ?? 0)
    if (block > MAX_BLOCK || marks > MAX_MARKS) {
      refuse(`the text up to ${at} is too long without a blank line. Split it up`)
    }
    const nested = nestedAt(line)
    if (nested > MAX_NESTED) refuse(`${at} is too deeply nested`)
    opened += nested
    if (opened > MAX_OPENED) refuse('it has too many list items and quotes. Split it up')
    cells += line.split('|').length - 1
    if (cells > MAX_CELLS) refuse('it has too many table cells, or "|" characters. Split it up')
  }
}

/** A syntax-tree node, as far as its size goes. */
interface SizedNode {
  readonly type: string
  readonly children?: readonly SizedNode[]
  readonly identifier?: string
  readonly url?: string
  readonly title?: string | null
}

/** Deeper than any body needs, and shallow enough for every recursive walk, React's included. */
const MAX_DEPTH = 250

/** More than any body needs. */
const MAX_NODES = 200_000

/** The cells a table has once each row is padded to its header's width. */
const paddedCells = (node: SizedNode) =>
  node.type === 'table'
    ? (node.children?.length ?? 0) * (node.children?.[0]?.children?.length ?? 0)
    : 0

/**
 * Refuses a body too deep or too large to convert. Tables count padded: a few kilobytes of empty
 * rows would otherwise exhaust memory in `remark-rehype`.
 */
export function assertReasonable(root: SizedNode): void {
  let level: readonly SizedNode[] = [root]
  let count = 0
  for (let depth = 0; level.length > 0; depth++) {
    for (const node of level) count += 1 + paddedCells(node)
    if (depth > MAX_DEPTH) throw new Error('it is too deeply nested')
    if (count > MAX_NODES) throw new Error('it is too large')
    level = level.flatMap((node) => node.children ?? [])
  }
}

/** Each reference repeats its definition in the page, so a small body could make a huge one. */
const MAX_REFERENCED = 1_000_000

export function assertReferencesFit(root: SizedNode): void {
  const uses = new Map<string, number>()
  const sizes = new Map<string, number>()
  const pending = [root]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    const label = node.identifier ?? ''
    if (node.type === 'linkReference' || node.type === 'imageReference') {
      uses.set(label, (uses.get(label) ?? 0) + 1)
    } else if (node.type === 'definition') {
      const size = (node.url?.length ?? 0) + (node.title?.length ?? 0)
      sizes.set(label, Math.max(size, sizes.get(label) ?? 0))
    }
    for (const child of node.children ?? []) pending.push(child)
  }
  let total = 0
  for (const [label, count] of uses) total += count * (sizes.get(label) ?? 0)
  if (total > MAX_REFERENCED) throw new Error('it is too large')
}
