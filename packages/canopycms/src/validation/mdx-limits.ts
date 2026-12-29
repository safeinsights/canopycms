/**
 * What a body may not exceed, at save and as it renders, whatever it holds: before it is parsed,
 * where the parser's own time would grow faster than the body, and after.
 */

/** A body refused for its size, whose content nobody has checked. */
export class TooMuchToReadError extends Error {}

/**
 * What may still be read. One is shared by all that one request reads together, so that many fields
 * cost no more than one.
 */
export interface ReadingBudget {
  /** Characters in any one body. */
  readonly body: number
  /** Characters in all of them. */
  text: number
  /** What `costOf` makes of their blocks. */
  cost: number
  /** What `mdx-syntax.ts` charges for the `{…}` in them. */
  code: number
}

/** For checking or rendering. */
export const checkingBudget = (): ReadingBudget => ({
  body: 100_000,
  text: 150_000,
  cost: 1_000_000_000,
  code: 20_000_000,
})

/** For putting an edit into its file, which parses the file, the edit and what it makes of them. */
export const splicingBudget = (): ReadingBudget => ({
  body: 1_000_000,
  text: 6_000_000,
  cost: 1_500_000_000,
  code: 20_000_000,
})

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

/** What opens or closes something. The parser looks back from each, or ahead for its end. */
const MARKS = /[*_~`[\]]|<[!?]/g

/** Text between two blank lines. */
interface Block {
  line: number
  start: string
  length: number
  marks: number
  /** The sum of its lines' lengths, squared. */
  lines: number
  image: boolean
}

/**
 * How long the parser could take over a block, in no particular unit. At worst it reads the rest of
 * a line, or of the block, again at each character, so the time grows with the square of either. The
 * weights are measured: a mark costs as much as four characters, and a line three times its block.
 */
const costOf = ({ length, marks, lines }: Block) => (length + 4 * marks) ** 2 + 3 * lines

const refuse = (reason: string): never => {
  throw new TooMuchToReadError(reason)
}

const inFigures = (count: number) => count.toLocaleString('en')

function refuseBlock({ line, start, image }: Block): never {
  // On one line, since a message may reach a build log.
  const words = start.replace(/[\s\p{C}]+/gu, ' ').trim()
  const where = `the part that starts "${words}…" (line ${line})`
  return refuse(
    image
      ? `${where} holds an image pasted in as text. Upload the image instead`
      : `${where} is too long, or has too much formatting, with no blank line in it. Divide it into smaller parts`,
  )
}

/** Refuses a body the parser could take many seconds over. It must be called before parsing. */
export function assertReadable(source: string, budget: ReadingBudget): void {
  // Save makes each line ending one character before it checks, and a renderer may not have.
  const text = source.replace(/\r\n?/g, '\n')
  if (text.length > budget.body) {
    refuse(`it is longer than ${inFigures(budget.body)} characters. Divide it`)
  }
  budget.text -= text.length
  if (budget.text < 0) refuse('the entry holds too much text in all. Divide it')

  let block: Block | undefined
  let worst: Block | undefined
  let cells = 0
  let opened = 0
  const close = () => {
    if (block === undefined) return
    budget.cost -= costOf(block)
    if (worst === undefined || costOf(block) > costOf(worst)) worst = block
    block = undefined
  }
  for (const [index, line] of text.split('\n').entries()) {
    if (/^[ \t]*$/.test(line)) {
      close()
      continue
    }
    block ??= {
      line: index + 1,
      start: line.slice(0, 40),
      length: 0,
      marks: 0,
      lines: 0,
      image: false,
    }
    block.length += line.length + 1
    block.marks += line.match(MARKS)?.length ?? 0
    block.lines += line.length ** 2
    block.image ||= line.length > 5_000 && line.includes('data:image/')
    const nested = nestedAt(line)
    if (nested > MAX_NESTED) refuse(`line ${index + 1} is too deeply nested`)
    opened += nested
    if (opened > MAX_OPENED) refuse('it has too many list items and quotes. Divide it')
    cells += line.split('|').length - 1
    if (cells > MAX_CELLS) refuse('it has too many table cells, or "|" characters. Divide it')
  }
  close()
  if (budget.cost < 0 && worst !== undefined) refuseBlock(worst)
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
