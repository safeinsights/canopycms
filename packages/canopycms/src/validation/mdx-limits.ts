/** What a parsed body may not exceed, at save and as it renders, whatever it holds. */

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
