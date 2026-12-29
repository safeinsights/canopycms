/**
 * The two passes that keep a body from running code. `refuseInMarkdown` runs before any site
 * plugin, so no plugin is handed what the policy refuses. `prepareHtml` runs on what the plugins
 * leave: it applies the same policy to every MDX node, refuses the few things a plugin could have
 * copied from the text into a real element, and reads literals out of the syntax. Only it decides
 * what reaches React.
 */

import { FORBIDDEN_ATTRIBUTES, isComponentName } from '../validation/mdx-allowlist'
import type { ResolvedMdxAllowlist } from '../validation/mdx-allowlist'
import {
  collectDefinitions,
  estreeOf,
  isRecord,
  isUrlAttribute,
  nodeIssues,
  programLiteral,
  scriptScheme,
} from '../validation/mdx-node-policy'
import type { LiteralValue, MdxIssue } from '../validation/mdx-node-policy'
import { BLOCKED_NAME, blockedIssues, blockedNode } from './tree'
import type { TreeNode } from './tree'

/** Replaces each markdown node the policy refuses by a placeholder, and lists the issues. */
export function refuseInMarkdown(root: TreeNode, allow: ResolvedMdxAllowlist): MdxIssue[] {
  const issues: MdxIssue[] = []
  // Before anything is replaced: a label's first definition is the one its references load.
  const definitions = collectDefinitions(root)
  const visit = (parent: TreeNode) => {
    // A leaf must stay without the key: `remark-rehype` walks any node that has it.
    if (parent.children === undefined) return
    parent.children = parent.children.map((child) => {
      const found = nodeIssues(child, definitions, allow)
      for (const item of found) issues.push(item)
      // Inside a refused node too, so an author sees every issue at once.
      visit(child)
      return found.length > 0 ? blockedNode(child, found) : child
    })
  }
  visit(root)
  return issues
}

/** Prefix of an element name that stands for the HTML tag itself, whatever the site maps it to. */
export const PLAIN_TAG = 'jsx:'

/** An expression node standing for a value already read, which the renderer hands back as is. */
interface HeldValue {
  type: 'CanopyHeldValue'
  value: unknown
}

const held = (name: string, value: unknown) => ({
  type: 'mdxJsxAttribute',
  name,
  value: {
    type: 'mdxJsxAttributeValueExpression',
    value: '',
    data: {
      estree: {
        type: 'Program',
        body: [
          {
            type: 'ExpressionStatement',
            expression: { type: 'CanopyHeldValue', value } satisfies HeldValue,
          },
        ],
      },
    },
  },
})

/** An MDX element's attributes as the values its author wrote. A bare attribute is `true`. */
function readAttributes(node: TreeNode): Array<[string, LiteralValue]> {
  const attributes: unknown[] = Array.isArray(node.attributes) ? node.attributes : []
  return attributes.flatMap((attribute): Array<[string, LiteralValue]> => {
    if (!isRecord(attribute) || typeof attribute.name !== 'string') return []
    const { name, value } = attribute
    if (value === null || value === undefined) return [[name, true]]
    if (typeof value === 'string') return [[name, value]]
    const literal = isRecord(value) ? programLiteral(estreeOf(value)) : undefined
    return literal === undefined ? [] : [[name, literal.value]]
  })
}

const isPrimitive = (value: LiteralValue) => typeof value !== 'object' || value === null

/** A literal as React children: its text, or undefined when it holds an object React cannot show. */
function literalText(value: LiteralValue): string | undefined {
  if (Array.isArray(value)) {
    const parts = value.map(literalText)
    return parts.includes(undefined) ? undefined : parts.join('')
  }
  if (typeof value === 'object' && value !== null) return undefined
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

/**
 * An HTML tag's attributes as element properties. A value React would throw on, such as an object
 * outside `style`, is left out.
 */
function tagProperties(node: TreeNode): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const [name, value] of readAttributes(node)) {
    if (isPrimitive(value)) properties[name] = value
    else if (name.toLowerCase() === 'style' && !Array.isArray(value)) {
      properties[name] = Object.fromEntries(
        Object.entries(value ?? {}).filter(([, item]) => isPrimitive(item)),
      )
    }
  }
  return properties
}

/** Tags React refuses children on, of those that can get here. */
const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'input', 'source', 'track', 'wbr'])

/** Tags that run code or redirect the page, which a plugin could have named from the text. */
const REFUSED_TAGS = new Set(['base', 'embed', 'link', 'meta', 'object', 'script'])

/** What is refused on an element that markdown or a plugin made. */
function elementProblem(node: TreeNode): string | undefined {
  const tag = node.tagName ?? ''
  if (REFUSED_TAGS.has(tag.toLowerCase())) return `<${tag}> is not allowed`
  for (const [name, value] of Object.entries(node.properties ?? {})) {
    const lower = name.toLowerCase()
    // A plugin's own function came from the site's code; anything else could be the author's text.
    if (FORBIDDEN_ATTRIBUTES.has(lower) || (/^on/.test(lower) && typeof value !== 'function')) {
      return `${name} on <${tag}> is not allowed`
    }
    // SMIL can animate a link's target into a script URL.
    if (lower === 'attributename' && /href$/i.test(String(value).trim())) {
      return `Animating ${String(value)} is not allowed`
    }
    const scheme =
      isUrlAttribute(name) && typeof value === 'string' ? scriptScheme(value) : undefined
    if (scheme !== undefined) {
      return `The URL scheme "${scheme}:" is not allowed in ${name} on <${tag}>`
    }
  }
  return undefined
}

/**
 * Rewrites the HTML tree so that all it holds is elements, text and component elements whose
 * attributes are held values, and lists the issues. Node types it does not know are dropped.
 */
export function prepareHtml(
  root: TreeNode,
  allow: ResolvedMdxAllowlist,
  hasComponent: (name: string) => boolean,
): MdxIssue[] {
  const issues: MdxIssue[] = []
  const noDefinitions = new Map<string, string>()

  const placeholder = (found: readonly MdxIssue[]): TreeNode => ({
    type: 'mdxJsxTextElement',
    name: BLOCKED_NAME,
    attributes: [held('issues', found)],
    children: [],
  })
  const refuse = (found: readonly MdxIssue[]): TreeNode[] => {
    for (const item of found) issues.push(item)
    return [placeholder(found)]
  }
  const refuseFor = (node: TreeNode, message: string): TreeNode[] => {
    const line = node.position?.start.line
    return refuse([{ message: line === undefined ? message : `${message} (line ${line})`, line }])
  }
  const childrenOf = (node: TreeNode): TreeNode[] => (node.children ?? []).flatMap(prepare)

  const prepareJsx = (node: TreeNode): TreeNode[] => {
    const { name } = node
    if (name === null || name === undefined) {
      return [{ ...node, attributes: [], children: childrenOf(node) }]
    }
    if (!isComponentName(name)) {
      return [
        {
          type: 'element',
          tagName: `${PLAIN_TAG}${name}`,
          properties: tagProperties(node),
          children: VOID_TAGS.has(name) ? [] : childrenOf(node),
        },
      ]
    }
    if (!hasComponent(name)) {
      return refuseFor(node, `Component <${name}> is not one this page can show`)
    }
    const attributes = readAttributes(node)
      // React's own names, not props; and children it would throw on.
      .filter(
        ([prop, value]) =>
          prop !== 'key' &&
          prop !== 'ref' &&
          !(prop === 'children' && literalText(value) === undefined),
      )
      .map(([prop, value]) => held(prop, value))
    return [{ ...node, attributes, children: childrenOf(node) }]
  }

  const prepare = (node: TreeNode): TreeNode[] => {
    const blocked = blockedIssues(node)
    if (blocked !== undefined) return [placeholder(blocked)]
    const found = nodeIssues(node, noDefinitions, allow)
    if (found.length > 0) return refuse(found)
    switch (node.type) {
      case 'text':
        return [node]
      case 'element': {
        const problem = elementProblem(node)
        if (problem !== undefined) return refuseFor(node, problem)
        return [{ ...node, children: VOID_TAGS.has(node.tagName ?? '') ? [] : childrenOf(node) }]
      }
      case 'mdxFlowExpression':
      case 'mdxTextExpression': {
        const text = literalText(programLiteral(estreeOf(node))?.value)
        if (text === undefined) {
          return refuseFor(node, 'An object in {…} cannot be shown as text')
        }
        return text === '' ? [] : [{ type: 'text', value: text }]
      }
      case 'mdxJsxFlowElement':
      case 'mdxJsxTextElement':
        return prepareJsx(node)
      default:
        return []
    }
  }

  root.children = childrenOf(root)
  return issues
}
