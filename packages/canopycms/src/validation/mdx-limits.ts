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
  /** Characters in all of them, each reading of each counted, and what `charge` adds. */
  text: number
  /** What `costOf` makes of their blocks. */
  cost: number
  /** What `mdx-syntax.ts` charges for the `{…}` in them. */
  code: number
}

/**
 * What setting up a parser costs, and what a block costs beside its text, in characters: many tiny
 * bodies or paragraphs are not free.
 */
const PER_READING = 50
const PER_BLOCK = 10

const MAX_LENGTH = 100_000
const MAX_COST = 1_000_000_000

/** For checking all of an entry's bodies, each of which is parsed twice. */
export const checkingBudget = (): ReadingBudget => ({
  body: MAX_LENGTH,
  text: 150_000,
  cost: MAX_COST,
  code: 15_000_000,
})

/** For rendering one body, parsed once: a little over its share, so what saves also renders. */
export const renderingBudget = (): ReadingBudget => ({
  body: MAX_LENGTH,
  text: 150_000,
  cost: MAX_COST,
  code: 9_000_000,
})

/** A body from outside the CMS may be longer than one it would save. */
const MAX_STORED_LENGTH = 250_000

/**
 * For writing an edit into a text of `length`, which reads the whole of it again for each attempt.
 * A short text may have many, and any may have a few.
 */
export const splicingBudget = (length: number): ReadingBudget => ({
  body: MAX_STORED_LENGTH,
  text: Math.max(300_000, 5 * length),
  cost: 1_500_000_000,
  code: 20_000_000,
})

/** For all the texts of an entry whose merge is checked, each side's too. */
export const mergingBudget = (): ReadingBudget => ({
  body: MAX_STORED_LENGTH,
  text: 2_000_000,
  cost: 3_000_000_000,
  code: 40_000_000,
})

/**
 * Table cells in the whole body, each of which moves all that was read before it. A row needs no
 * `|`, so any line counts as one.
 */
const MAX_CELLS = 5_000

/**
 * The `//` and `/*` in a body, times its length: in a `{…}` the MDX syntax may look from each to the
 * end for the comment's. A page of two thousand links is well within it.
 */
const MAX_COMMENT_SCAN = 400_000_000

/** Lines, blank ones too: the parser asks every open list about each. */
const MAX_LINES = 10_000

/** Deeper than any body needs, and shallow enough for every recursive walk, React's included. */
const MAX_DEPTH = 250

/**
 * What opens a container, each inside the one before: a quote, a list item and, with GFM, a footnote's
 * definition. They are the parser's `document` constructs, which a test compares with this.
 */
const OPENER = /([ \t]*)(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)|(\[\^(?:\\[^\n]|[^\]\\ \t])+\]:))/y

/** Openers on one line. */
const MAX_NESTED = 50

/** As deep as `MAX_DEPTH` lets a list go, which takes two nodes a level. */
const MAX_OPEN = MAX_DEPTH / 2

/** All openers in the body. */
const MAX_OPENED = 10_000

/** A definition stays open while lines are indented by four, however many are open already. */
const MAX_FOOTNOTES = 200

interface Opened {
  count: number
  /** At most how many are open after it: one of an earlier line takes two columns or more. */
  depth: number
  footnotes: number
}

function openedOn(line: string): Opened {
  OPENER.lastIndex = 0
  let [count, columns, footnotes] = [0, 0, 0]
  for (let found = OPENER.exec(line); found && count <= MAX_NESTED; found = OPENER.exec(line)) {
    count++
    columns += (found[1] ?? '').replace(/\t/g, '    ').length
    if (found[2] !== undefined) footnotes++
  }
  return { count, depth: count === 0 ? 0 : count + columns / 2, footnotes }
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
 * A table is one block: its rows are read alone, but not where the parser reads no tables, as in one
 * of the save check's two readings.
 */
const costOf = ({ length, marks, lines }: Block) => (length + 4 * marks) ** 2 + 3 * lines

const refuse = (reason: string): never => {
  throw new TooMuchToReadError(reason)
}

const inFigures = (count: number) => count.toLocaleString('en')

/** How a text starts, on one line, since a message may reach a build log. */
export const opening = (text: string) =>
  `"${text
    .slice(0, 40)
    .replace(/[\s\p{C}]+/gu, ' ')
    .trim()}…"`

/** What a line's markdown adds around its words, each pattern with what it leaves. */
const MARKUP: ReadonlyArray<readonly [RegExp, string]> = [
  // What opens a quote, heading or list item, and a task's box.
  [/^(?:[ \t]*(?:>|(?:#{1,6}|[-+*]|\d{1,9}[.)])(?=\s|$)))+(?:[ \t]*\[[ xX]\](?=\s|$))?/, ''],
  [/\[\^[^[\]]*\]:?/g, ''],
  // A link or image, which keeps its text. Twice, for an image inside a link.
  [/!?\[([^[\]]*)\](?:\((?:[^()]|\([^()]*\))*\)?|\[[^[\]]*\])/g, '$1'],
  [/!?\[([^[\]]*)\](?:\((?:[^()]|\([^()]*\))*\)?|\[[^[\]]*\])/g, '$1'],
  [/<\/?[A-Za-z][^<>]*>/g, ''],
  [/[*`~]+|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, ''],
  [/\|/g, ' '],
]

/** The words a line starts with, on one line and without its markdown; undefined if it has none. */
function plainOpening(line: string): string | undefined {
  // Only the start is read, so a line of any length costs no more.
  let text = line.slice(0, 200)
  for (const [markup, left] of MARKUP) text = text.replace(markup, left)
  // Cut by code point, so no emoji is cut in half.
  const words = Array.from(text.replace(/[\s\p{C}]+/gu, ' ').trim())
    .slice(0, 40)
    .join('')
    .trim()
  return /[\p{L}\p{N}]/u.test(words) ? `"${words}…"` : undefined
}

const PASTED_IMAGE = 'an image is pasted in as text'
const UPLOAD_IT = 'Upload the image instead'

function refuseBlock(block: Block): never {
  const { line, start, image } = block
  if (image) return refuse(`${PASTED_IMAGE} (line ${line}). ${UPLOAD_IT}`)
  const quote = plainOpening(start)
  const where =
    quote === undefined
      ? `the part at line ${line}`
      : `the part that starts ${quote} (line ${line})`
  return refuse(
    `${where} is too long, or has too much formatting, with no blank line in it. Split that list, table or paragraph in two`,
  )
}

/**
 * Refuses a body the parser could take many seconds over. It must be called before parsing. A body
 * it refuses is not read, so leaves the budget as it was for the next.
 */
export function assertReadable(source: string, budget: ReadingBudget): void {
  // Save makes each line ending one character before it checks, and a renderer may not have.
  // The parser drops a byte-order mark, so an opener may follow one.
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (text.length > budget.body) {
    refuse(
      /data:image\/[^\s)"']{5000}/.test(text)
        ? `${PASTED_IMAGE}. ${UPLOAD_IT}`
        : `there are more than ${inFigures(budget.body)} characters. Split the text`,
    )
  }
  let charge = text.length + PER_READING
  const spend = (characters: number) => {
    charge += characters
    if (charge > budget.text) refuse('the entry holds too much text in all. Split it')
  }
  spend(0)

  let block: Block | undefined
  let worst: Block | undefined
  let cost = 0
  let cells = 0
  let opened = 0
  let footnotes = 0
  const close = () => {
    if (block === undefined) return
    spend(PER_BLOCK)
    cost += costOf(block)
    if (worst === undefined || costOf(block) > costOf(worst)) worst = block
    block = undefined
  }
  if ((text.split(/\/[/*]/).length - 1) * text.length > MAX_COMMENT_SCAN) {
    refuse('there are too many "//" or "/*". Split the text')
  }
  const lines = text.split('\n')
  if (lines.length > MAX_LINES)
    refuse('there are too many lines or table cells. Move some to another page')
  for (const [index, line] of lines.entries()) {
    if (/^[ \t]*$/.test(line)) {
      close()
      continue
    }
    block ??= {
      line: index + 1,
      start: line,
      length: 0,
      marks: 0,
      lines: 0,
      image: false,
    }
    block.length += line.length + 1
    block.marks += line.match(MARKS)?.length ?? 0
    block.lines += line.length ** 2
    block.image ||= line.length > 5_000 && line.includes('data:image/')
    const { count, depth, footnotes: defined } = openedOn(line)
    if (count > MAX_NESTED || depth > MAX_OPEN) refuse(`line ${index + 1} is too deeply nested`)
    opened += count
    if (opened > MAX_OPENED) refuse('there are too many list items and quotes. Split the text')
    footnotes += defined
    if (footnotes > MAX_FOOTNOTES) refuse('there are too many footnotes. Split the text')
    cells += Math.max(1, line.split('|').length - 1)
    if (cells > MAX_CELLS)
      refuse('there are too many lines or table cells. Move some to another page')
  }
  close()
  if (cost > budget.cost) {
    if (cost > MAX_COST && worst !== undefined) refuseBlock(worst)
    refuse('the text earlier in the entry leaves too little time to check this. Split the entry')
  }
  budget.text -= charge
  budget.cost -= cost
}

/** A syntax-tree node, as far as its size goes. */
interface SizedNode {
  readonly type: string
  readonly children?: readonly SizedNode[]
  readonly identifier?: string
  readonly url?: string
  readonly title?: string | null
}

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
