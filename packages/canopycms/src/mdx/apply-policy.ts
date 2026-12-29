/**
 * The two passes that keep a body from running code. `refuseInMarkdown` runs before any site
 * plugin, so no plugin is handed what the policy refuses. `prepareHtml` runs on what the plugins
 * leave: it applies the same policy to every MDX node, refuses the few things a plugin could have
 * copied from the text into a real element, and reads literals out of the syntax. Only it decides
 * what reaches React.
 */

import { SAFE_HTML_TAGS, isComponentName } from '../validation/mdx-allowlist'
import type { ResolvedMdxAllowlist } from '../validation/mdx-allowlist'
import { elementProblems, readStyle, receivedName } from '../validation/mdx-element-rules'
import type { ElementFacts } from '../validation/mdx-element-rules'
import {
  collectDefinitions,
  issue,
  listedValues,
  nodeIssues,
  textProps,
  isMarkdownNode,
} from '../validation/mdx-node-policy'
import type { MdxIssue } from '../validation/mdx-node-policy'
import { estreeOf, isRecord, literalText, programLiteral } from '../validation/mdx-values'
import type { LiteralValue } from '../validation/mdx-values'
import { assertReferencesFit } from '../validation/mdx-limits'
import { BLOCKED_NAME, blockedIssues, blockedNode, isBlank } from './tree'
import type { TreeNode } from './tree'

/** Replaces each markdown node the policy refuses by a placeholder, and lists the issues. */
export function refuseInMarkdown(root: TreeNode, allow: ResolvedMdxAllowlist): MdxIssue[] {
  const issues: MdxIssue[] = []
  // Before anything is replaced: a label's first definition is the one its references load.
  const definitions = collectDefinitions(root)
  assertReferencesFit(root)
  const visit = (parent: TreeNode) => {
    // A leaf must stay without the key: `remark-rehype` walks any node that has it.
    if (parent.children === undefined) return
    parent.children = parent.children.map((child) => {
      // Syntax a site plugin added is judged as the HTML it becomes.
      const found = isMarkdownNode(child) ? nodeIssues(child, definitions, allow) : []
      for (const item of found) issues.push(item)
      // Inside a refused node too, so an author sees every issue at once.
      visit(child)
      return found.length > 0 ? blockedNode(child, found) : child
    })
  }
  visit(root)
  return issues
}

const isStyle = (value: unknown) => value !== null && typeof value !== 'boolean'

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

/** The MDX element that stands for one a plugin named after a component, for the allowlist to judge. */
function asJsx(node: TreeNode, attributes: ReadonlyArray<readonly [string, unknown]>): TreeNode {
  return {
    ...node,
    type: 'mdxJsxTextElement',
    name: node.tagName,
    children: [],
    attributes: attributes.flatMap(([name, value]): unknown[] => {
      if (value === null || value === undefined || typeof value === 'function') return []
      const text = Array.isArray(value) ? value.join(' ') : value
      if (typeof text === 'string') return [{ type: 'mdxJsxAttribute', name, value: text }]
      // Judged as a style already; the allowlist asks only for the name.
      if (isRecord(text)) return [{ type: 'mdxJsxAttribute', name, value: '' }]
      const expression = { type: 'Literal', value: text }
      const estree = { type: 'Program', body: [{ type: 'ExpressionStatement', expression }] }
      return [{ type: 'mdxJsxAttribute', name, value: { data: { estree } } }]
    }),
  }
}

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

/**
 * Rebuilds the HTML tree, whose top a plugin may have replaced, from elements, text and component
 * elements whose attributes are held values, and lists the issues.
 */
export function prepareHtml(
  root: TreeNode,
  allow: ResolvedMdxAllowlist,
  hasComponent: (name: string) => boolean,
): { tree: TreeNode; issues: MdxIssue[] } {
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
  const refuseFor = (node: TreeNode, messages: readonly string[]): TreeNode[] =>
    refuse(messages.map((message) => issue(node, message)))
  const missing = (name: string) => `Component <${name}> is not one this page can show`
  const childrenOf = (node: TreeNode): TreeNode[] => (node.children ?? []).flatMap(prepare)

  /** An element for React: its style as an object, and no content where React takes none. */
  const elementOf = (
    node: TreeNode,
    from: Pick<ElementFacts, 'by' | 'authored'>,
    tagName: string,
    properties: ReadonlyArray<readonly [string, unknown]>,
  ): TreeNode => {
    const children = childrenOf(node)
    return {
      type: 'element',
      tagName,
      properties: Object.fromEntries(
        properties
          // React's own names, not attributes.
          .filter(([name, value]) => value !== null && !/^(?:ref|key)$/i.test(name))
          .map(([name, value]) => [
            name,
            name.toLowerCase() === 'style' ? readStyle(value, from) : value,
          ]),
      ),
      children: children.every(isBlank) ? [] : children,
    }
  }

  const prepareJsx = (node: TreeNode): TreeNode[] => {
    const { name } = node
    if (name === null || name === undefined) {
      return [{ ...node, attributes: [], children: childrenOf(node) }]
    }
    const values = readAttributes(node)
    if (!isComponentName(name)) {
      return [elementOf(node, { by: 'browser', authored: true }, `${PLAIN_TAG}${name}`, values)]
    }
    if (!hasComponent(name)) return refuseFor(node, [missing(name)])
    const attributes = values
      .filter(([prop]) => prop !== 'key' && prop !== 'ref')
      .map(([prop, value]) =>
        held(
          prop,
          prop === 'style' && isStyle(value)
            ? readStyle(value, { by: 'component', authored: true })
            : value,
        ),
      )
    return [{ ...node, attributes, children: childrenOf(node) }]
  }

  /** An element markdown or a plugin made. */
  const prepareElement = (node: TreeNode): TreeNode[] => {
    const tag = node.tagName ?? ''
    const properties = Object.entries(node.properties ?? {})
    const mapped = hasComponent(tag)
    const by = !mapped ? 'browser' : SAFE_HTML_TAGS.has(tag) ? 'component for a tag' : 'component'
    const component = isComponentName(tag)
    const problems = elementProblems({
      tag,
      by: component ? 'component' : by,
      authored: false,
      attributes: properties,
      filled: !(node.children ?? []).every(isBlank),
      listed: listedValues(tag, allow),
      isText: textProps(tag, allow),
    })
    if (problems.length > 0) return refuseFor(node, problems)
    if (component) {
      if (!mapped) return refuseFor(node, [missing(tag)])
      const received = properties.map(([name, value]) => [receivedName(name), value] as const)
      // `expressions` is about what an author may write, not what a plugin sets.
      const found = nodeIssues(asJsx(node, received), noDefinitions, {
        ...allow,
        expressions: true,
      })
      if (found.length > 0) return refuse(found)
    }
    return [elementOf(node, { by, authored: false }, tag, properties)]
  }

  const prepare = (node: TreeNode): TreeNode[] => {
    const blocked = blockedIssues(node)
    if (blocked !== undefined) return [placeholder(blocked)]
    switch (node.type) {
      case 'text':
        return [node]
      // A plugin may put a whole tree where a node was, as syntax highlighters do.
      case 'root':
        return childrenOf(node)
      case 'element':
        return prepareElement(node)
      case 'mdxFlowExpression':
      case 'mdxTextExpression':
      case 'mdxJsxFlowElement':
      case 'mdxJsxTextElement':
      case 'mdxjsEsm': {
        const found = nodeIssues(node, noDefinitions, allow)
        if (found.length > 0) return refuse(found)
        if (node.type.startsWith('mdxJsx')) return prepareJsx(node)
        const text = literalText(programLiteral(estreeOf(node))?.value)
        return text === undefined || text === '' ? [] : [{ type: 'text', value: text }]
      }
      case 'comment':
      case 'doctype':
        return []
      default:
        return refuseFor(node, [`A plugin left ${node.type} content, which cannot be shown`])
    }
  }

  return { tree: { type: 'root', children: prepare(root) }, issues }
}
