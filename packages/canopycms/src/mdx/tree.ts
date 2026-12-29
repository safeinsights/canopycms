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

/** More than any body needs: a table of empty rows makes a million cells from a few kilobytes. */
const MAX_NODES = 200_000

export function assertReasonable(root: TreeNode): void {
  let level: TreeNode[] = [root]
  let count = 0
  for (let depth = 0; level.length > 0; depth++) {
    count += level.length
    if (depth > MAX_DEPTH) throw new Error('it is too deeply nested')
    if (count > MAX_NODES) throw new Error('it is too large')
    level = level.flatMap((node) => node.children ?? [])
  }
}

/** Each reference repeats its definition's URL in the page, so a small body could make a huge one. */
const MAX_REFERENCED = 1_000_000

export function assertReferencesFit(root: TreeNode, urls: ReadonlyMap<string, string>): void {
  let total = 0
  const pending = [root]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    const reference = node.type === 'linkReference' || node.type === 'imageReference'
    if (reference) total += urls.get(node.identifier ?? '')?.length ?? 0
    if (total > MAX_REFERENCED) throw new Error('it is too large')
    for (const child of node.children ?? []) pending.push(child)
  }
}

const isMdxText = (node: TreeNode) =>
  node.type === 'mdxJsxTextElement' || node.type === 'mdxTextExpression'

const isBlank = (node: TreeNode) =>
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
