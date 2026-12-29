import { isRecord } from '../validation/mdx-node-policy'
import type { MdxIssue } from '../validation/mdx-node-policy'

/** A markdown or HTML syntax-tree node, as far as this module reads and rewrites one. */
export interface TreeNode {
  type: string
  children?: TreeNode[]
  position?: { start: { line: number } }
  /** An MDX element's name; null for a fragment. */
  name?: string | null
  attributes?: unknown
  value?: unknown
  url?: string
  title?: string | null
  identifier?: string
  tagName?: string
  properties?: Record<string, unknown>
  data?: unknown
}

/** The node types MDX adds, which `remark-rehype` hands on untouched. */
export const MDX_NODE_TYPES = [
  'mdxjsEsm',
  'mdxFlowExpression',
  'mdxTextExpression',
  'mdxJsxFlowElement',
  'mdxJsxTextElement',
] as const

/**
 * The placeholder's element name. The policy refuses a name led by `_`, so no body can write it.
 */
export const BLOCKED_NAME = '_CanopyMdxBlocked'

const FLOW_TYPES = new Set(['mdxjsEsm', 'mdxFlowExpression', 'mdxJsxFlowElement', 'definition'])

/** What stands in `node`'s place until the tree becomes React elements. */
export function blockedNode(node: TreeNode, issues: readonly MdxIssue[]): TreeNode {
  return {
    type: FLOW_TYPES.has(node.type) ? 'mdxJsxFlowElement' : 'mdxJsxTextElement',
    name: BLOCKED_NAME,
    attributes: [],
    children: [],
    position: node.position,
    data: { canopyMdxIssues: issues },
  }
}

/** The issues of a `blockedNode`, or of the copy of one a plugin made. */
export function blockedIssues(node: TreeNode): readonly MdxIssue[] | undefined {
  const issues =
    node.name === BLOCKED_NAME && isRecord(node.data) ? node.data.canopyMdxIssues : undefined
  return Array.isArray(issues) ? issues : undefined
}

/** Deeper than any body needs, and shallow enough for every recursive walk, React's included. */
const MAX_DEPTH = 250

/** More than any body needs. */
const MAX_NODES = 200_000

/** The cells a table has once each row is padded to its header's width. */
const paddedCells = (node: TreeNode) =>
  node.type === 'table'
    ? (node.children?.length ?? 0) * (node.children?.[0]?.children?.length ?? 0)
    : 0

/**
 * Refuses a body too deep or too large to convert. Tables count padded: a few kilobytes of empty
 * rows would otherwise exhaust memory in `remark-rehype`.
 */
export function assertReasonable(root: TreeNode): void {
  let level: TreeNode[] = [root]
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

export function assertReferencesFit(root: TreeNode): void {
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

const isMdxText = (node: TreeNode) =>
  node.type === 'mdxJsxTextElement' || node.type === 'mdxTextExpression'

export const isBlank = (node: TreeNode) =>
  node.type === 'text' && typeof node.value === 'string' && /^[\t\n\f\r ]*$/.test(node.value)

/**
 * Lifts the contents of a paragraph that holds only MDX nodes, as MDX itself does before any
 * plugin runs: without it a component alone on its line would render inside a `<p>`.
 */
export function unravelParagraphs(parent: TreeNode): void {
  if (parent.children === undefined) return
  const children: TreeNode[] = []
  for (const child of parent.children) {
    const inner = child.type === 'paragraph' ? (child.children ?? []) : []
    if (!inner.some(isMdxText) || !inner.every((node) => isMdxText(node) || isBlank(node))) {
      children.push(child)
      continue
    }
    for (const node of inner) {
      if (!isMdxText(node)) continue
      node.type = node.type === 'mdxJsxTextElement' ? 'mdxJsxFlowElement' : 'mdxFlowExpression'
      children.push(node)
    }
  }
  parent.children = children
  for (const child of children) unravelParagraphs(child)
}
