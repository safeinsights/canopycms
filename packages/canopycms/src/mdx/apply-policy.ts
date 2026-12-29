/**
 * The two passes that keep a body from running code. `refuseInMarkdown` runs before any site
 * plugin, so no plugin is handed what the policy refuses. `prepareHtml` runs on what the plugins
 * leave: it applies the same policy to every MDX node, refuses the few things a plugin could have
 * copied from the text into a real element, and reads literals out of the syntax. Only it decides
 * what reaches React.
 */

import { find, hastToReact, html } from 'property-information'
import styleToJs from 'style-to-js'

import {
  FORBIDDEN_ATTRIBUTES,
  REFUSED_TAGS,
  SAFE_HTML_TAGS,
  isComponentName,
  localTagName,
} from '../validation/mdx-allowlist'
import type { ResolvedMdxAllowlist } from '../validation/mdx-allowlist'
import {
  collectDefinitions,
  estreeOf,
  isRecord,
  isUrlAttribute,
  namedValueProblem,
  nodeIssues,
  programLiteral,
  scriptScheme,
} from '../validation/mdx-node-policy'
import type { LiteralValue, MdxIssue } from '../validation/mdx-node-policy'
import { BLOCKED_NAME, assertReferencesFit, blockedIssues, blockedNode, isBlank } from './tree'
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

/**
 * The MDX element that stands for one a plugin named after a component, for the policy to judge:
 * its name and properties may come from the text. A plugin's own functions are not the text's.
 */
function asJsx(node: TreeNode, name: string): TreeNode {
  const attributes = Object.entries(node.properties ?? {}).flatMap(([prop, value]): unknown[] => {
    if (value === null || value === undefined || typeof value === 'function') return []
    // The name the component receives, which is the one an allowlist lists.
    const info = find(html, prop)
    const name = info.space ? (hastToReact[info.property] ?? info.property) : info.attribute
    // `readStyle` judges a style object.
    const text = name === 'style' && isRecord(value) ? '' : value
    if (typeof text === 'string' || Array.isArray(text)) {
      return [{ type: 'mdxJsxAttribute', name, value: [text].flat().join(' ') }]
    }
    const expression = { type: 'Literal', value: text }
    const estree = { type: 'Program', body: [{ type: 'ExpressionStatement', expression }] }
    return [{ type: 'mdxJsxAttribute', name, value: { data: { estree } } }]
  })
  return { ...node, type: 'mdxJsxTextElement', name, attributes }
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

/** Names a browser's style object has that are not CSS, on some of which assigning throws. */
const NOT_CSS = /^(?:\d.*|length|item|cssText|parentRule|(?:get|set|remove)Property.*)$/

/**
 * A `style` as the object React takes, or undefined for one the browser would throw on.
 * React assigns each name to the element's style object as it is.
 */
function readStyle(value: unknown): Record<string, unknown> | undefined {
  let style: unknown = value
  if (typeof value === 'string') {
    try {
      style = styleToJs(value, { reactCompat: true })
    } catch {
      return undefined
    }
  }
  if (!isRecord(style)) return undefined
  const valid = Object.entries(style).every(
    ([name, item]) => (typeof item !== 'object' || item === null) && !NOT_CSS.test(name),
  )
  return valid ? style : undefined
}

/** Tags React refuses children on. */
const VOID_TAGS = new Set([
  'area',
  'br',
  'col',
  'hr',
  'img',
  'input',
  'keygen',
  'menuitem',
  'param',
  'source',
  'track',
  'wbr',
])

/** Names a site component is likely to use as a URL: `zoomHref`, `data-url`. */
const URL_LIKE_NAME = /(?:href|src|url|uri|link|to)$/i

/** What is refused on an element that markdown or a plugin made. */
function elementProblem(
  node: TreeNode,
  hasComponent: (name: string) => boolean,
): string | undefined {
  const tag = node.tagName ?? ''
  if (
    REFUSED_TAGS.has(localTagName(tag).toLowerCase()) ||
    !/^[a-z][\w.-]*(?::[a-z][\w.-]*)?$/i.test(tag) ||
    tag in Object.prototype
  ) {
    return `<${tag}> is not allowed`
  }
  const mapped = hasComponent(tag)
  for (const [name, value] of Object.entries(node.properties ?? {})) {
    const lower = name.toLowerCase()
    // `property-information` fails on a name every object has.
    if (lower in Object.prototype) return `${name} on <${tag}> is not allowed`
    // A plugin's own function came from the site's code; anything else could be the author's text.
    if (FORBIDDEN_ATTRIBUTES.has(lower) || (/^on/.test(lower) && typeof value !== 'function')) {
      return `${name} on <${tag}> is not allowed`
    }
    // SMIL can animate a link's target into a script URL.
    if (lower === 'attributename' && /href$/i.test(String(value).trim())) {
      return `Animating ${String(value)} is not allowed`
    }
    const text = Array.isArray(value) ? value.join(' ') : value
    if (typeof text === 'object' && text !== null && lower !== 'style') {
      return `${name} on <${tag}> must be a plain value`
    }
    // A site component may use any prop as a URL. One mapped to a tag also gets the text plugins set
    // on that tag, such as a code block's own, so only likely names count there.
    const mayBeUrl =
      isUrlAttribute(name) || (mapped && (!SAFE_HTML_TAGS.has(tag) || URL_LIKE_NAME.test(name)))
    const scheme = mayBeUrl && typeof text === 'string' ? scriptScheme(text) : undefined
    if (scheme !== undefined) {
      return `The URL scheme "${scheme}:" is not allowed in ${name} on <${tag}>`
    }
    const problem = namedValueProblem(name, text)
    if (problem !== undefined) return `${problem} on <${tag}>`
  }
  return undefined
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
  const refuseFor = (node: TreeNode, message: string): TreeNode[] => {
    const line = node.position?.start.line
    return refuse([{ message: line === undefined ? message : `${message} (line ${line})`, line }])
  }
  const missing = (name: string) => `Component <${name}> is not one this page can show`
  const childrenOf = (node: TreeNode): TreeNode[] => (node.children ?? []).flatMap(prepare)

  /** An element with these properties, its style as an object, or the issue that stops it. */
  const elementOf = (
    node: TreeNode,
    tag: string,
    tagName: string,
    properties: Record<string, unknown>,
  ): TreeNode[] => {
    const checked: Record<string, unknown> = {}
    let filled = false
    for (const [name, value] of Object.entries(properties)) {
      const lower = name.toLowerCase()
      // React's own names, not attributes.
      if (value === null || value === undefined || lower === 'ref' || lower === 'key') continue
      const style = lower === 'style' ? readStyle(value) : value
      if (style === undefined) return refuseFor(node, `style on <${tag}> is not valid CSS`)
      if (tag === 'textarea' && /^(?:default)?value$/.test(lower)) filled = true
      checked[name] = style
    }
    const children = childrenOf(node)
    if (VOID_TAGS.has(tag) || filled) {
      if (!children.every(isBlank)) return refuseFor(node, `<${tag}> cannot hold content here`)
      children.length = 0
    }
    return [
      {
        type: 'element',
        tagName,
        properties: checked,
        children,
      },
    ]
  }

  const prepareJsx = (node: TreeNode): TreeNode[] => {
    const { name } = node
    if (name === null || name === undefined) {
      return [{ ...node, attributes: [], children: childrenOf(node) }]
    }
    const values = readAttributes(node)
    if (!isComponentName(name)) {
      const bad = values.find(
        ([prop, value]) => !isPrimitive(value) && prop.toLowerCase() !== 'style',
      )
      if (bad !== undefined) {
        return refuseFor(node, `${bad[0]} on <${name}> must be text, a number or true or false`)
      }
      return elementOf(node, name, `${PLAIN_TAG}${name}`, Object.fromEntries(values))
    }
    if (!hasComponent(name)) {
      return refuseFor(node, missing(name))
    }
    if (values.some(([prop, value]) => prop === 'children' && literalText(value) === undefined)) {
      return refuseFor(node, `An object in children on <${name}> cannot be shown as text`)
    }
    const attributes = values
      // React's own names, not props.
      .filter(([prop]) => prop !== 'key' && prop !== 'ref')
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
      // A plugin may put a whole tree where a node was, as syntax highlighters do.
      case 'root':
        return childrenOf(node)
      case 'element': {
        const tag = node.tagName ?? ''
        const problem = elementProblem(node, hasComponent)
        if (problem !== undefined) return refuseFor(node, problem)
        if (isComponentName(tag)) {
          if (!hasComponent(tag)) return refuseFor(node, missing(tag))
          // `expressions` is about what an author may write, not what a plugin sets.
          const broken = nodeIssues(asJsx(node, tag), noDefinitions, {
            ...allow,
            expressions: true,
          })
          if (broken.length > 0) return refuse(broken)
        }
        return elementOf(node, localTagName(tag), tag, node.properties ?? {})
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
      case 'comment':
      case 'doctype':
        return []
      default:
        return refuseFor(node, `A plugin left ${node.type} content, which cannot be shown`)
    }
  }

  return { tree: { type: 'root', children: prepare(root) }, issues }
}
