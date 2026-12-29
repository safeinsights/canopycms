/**
 * What one MDX node may hold, as `markdown-safety.ts` enforces it at save and `mdx/` as it renders:
 * the syntax and the allowlist here, which only narrow, and the rules every element answers to in
 * `mdx-element-rules.ts`. Free of the MDX parser, which each caller brings.
 */

import type { MdxPropAllow, MdxPropValues } from '../config/types'
import { SAFE_HTML_TAGS, isComponentName } from './mdx-allowlist'
import type { ResolvedMdxAllowlist } from './mdx-allowlist'
import { elementProblems, onOneLine, quote, showName } from './mdx-element-rules'
import {
  estreeOf,
  isBlankText,
  isRecord,
  isUrlAttribute,
  literalText,
  programLiteral,
  unsafeUrlScheme,
} from './mdx-values'

/** Something in a body its policy refuses. */
export interface MdxIssue {
  message: string
  /** 1-based line in the checked source, when known. */
  line?: number
}

/**
 * Attributes, lower-cased, that `SAFE_HTML_TAGS` may carry, plus any `aria-*`. Anything else is
 * refused on a tag, because a script the site loads can give an attribute meaning: Alpine's
 * `x-init`, htmx's `hx-on:click`, or a `data-*` a page script `eval`s.
 */
const SAFE_HTML_ATTRIBUTES = new Set([
  'abbr',
  'align',
  'alt',
  'autoplay',
  'cite',
  'class',
  'classname',
  'colspan',
  'controls',
  'datetime',
  'decoding',
  'default',
  'dir',
  'download',
  'headers',
  'height',
  'hidden',
  'href',
  'hreflang',
  'id',
  'kind',
  'label',
  'lang',
  'loading',
  'loop',
  'media',
  'muted',
  'open',
  'playsinline',
  'poster',
  'preload',
  'rel',
  'reversed',
  'role',
  'rowspan',
  'scope',
  'sizes',
  'span',
  'src',
  'srclang',
  'srcset',
  'start',
  'style',
  'target',
  'title',
  'translate',
  'type',
  'valign',
  'value',
  'width',
])

/** The mdast and hast shape this module reads. */
export interface MdNode {
  readonly type: string
  readonly children?: readonly MdNode[]
  readonly position?: { readonly start: { readonly line: number } }
  readonly name?: string | null
  /** An expression's or ESM block's code. */
  readonly value?: unknown
  readonly url?: string
  /** A definition's, or a link or image reference's, normalised label. */
  readonly identifier?: string
  /** An MDX JSX element's attributes; other node types use the key for other shapes. */
  readonly attributes?: unknown
  readonly data?: unknown
}

/** Where an issue sits, as the editor shows it. */
const at = (node: MdNode) => (node.position ? ` (line ${node.position.start.line})` : '')

/** An issue at `node`. Control characters, which could forge a line in a build log, are dropped. */
export function issue(node: MdNode, message: string): MdxIssue {
  return { message: `${onOneLine(message)}${at(node)}`, line: node.position?.start.line }
}

function urlIssue(node: MdNode, url: string, where: string): MdxIssue | undefined {
  const scheme = unsafeUrlScheme(url)
  if (scheme === undefined) return undefined
  return issue(
    node,
    `The URL scheme "${scheme}:" is not allowed in ${where}; use http(s), mailto, tel, an entry link or a path on the site`,
  )
}

/**
 * The value an allowlist's value list matches: a string, `true` for a bare attribute, or a
 * single literal expression. Undefined for anything else, which no list matches.
 */
function plainValue(value: unknown): string | number | boolean | undefined {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value
  const estree = isRecord(value) ? estreeOf(value) : undefined
  if (!isRecord(estree) || !Array.isArray(estree.body) || estree.body.length !== 1) return undefined
  const [statement] = estree.body
  if (!isRecord(statement) || statement.type !== 'ExpressionStatement') return undefined
  const expression = statement.expression
  if (!isRecord(expression) || expression.type !== 'Literal') return undefined
  const literal = expression.value
  return typeof literal === 'string' || typeof literal === 'number' || typeof literal === 'boolean'
    ? literal
    : undefined
}

/** How a refusal shows an attribute as written. */
function showAttribute(attributeName: string, value: unknown): string {
  if (value === null || value === undefined) return attributeName
  if (typeof value === 'string') return `${attributeName}=${quote(value)}`
  return `${attributeName}={…}`
}

const listOf = (names: Iterable<string>) => [...names].sort().join(', ')

/** A string allowance's `maxLength` (`null`: uncapped), or `undefined` for any other allowance. */
function stringAllowance(
  allowed: MdxPropAllow | undefined,
): { maxLength: number | null } | undefined {
  if (allowed === 'string') return { maxLength: null }
  if (isRecord(allowed) && allowed.type === 'string') {
    return { maxLength: allowed.maxLength ?? null }
  }
  return undefined
}

/** Why the allowlist or the syntax refuses one attribute of an author's element, if it does. */
function attributeRefusal(
  tag: string,
  attribute: { name: string; value: unknown },
  props: ReadonlyMap<string, MdxPropAllow> | undefined,
  listed: ReadonlyMap<string, MdxPropValues> | undefined,
  allow: ResolvedMdxAllowlist,
): string | undefined {
  const { name, value } = attribute
  if (props !== undefined && !props.has(name)) {
    return props.size === 0
      ? `Prop ${name} on ${tag} is not allowed: ${tag} takes no props here`
      : `Prop ${name} on ${tag} is not allowed here; allowed: ${listOf(props.keys())}`
  }
  if (isRecord(value)) {
    if (!allow.expressions) {
      return `${name} on ${tag} must be a plain "string": {…} values are not allowed here`
    }
    if (isUrlAttribute(name)) return `${name} on ${tag} must be a plain "string"`
    if (programLiteral(estreeOf(value)) === undefined) {
      return `${name} on ${tag} must be a plain value, such as "text" or {300}`
    }
  }
  const own = listed?.get(name)
  return (
    valueRefusal(tag, attribute, props?.get(name)) ??
    valueRefusal(tag, attribute, own === 'text' ? undefined : own)
  )
}

/** Why what the allowlist takes for a prop refuses its value, if it does. */
function valueRefusal(
  tag: string,
  { name, value }: { name: string; value: unknown },
  values: MdxPropAllow | undefined,
): string | undefined {
  const stringOnly = stringAllowance(values)
  if (stringOnly !== undefined) {
    if (typeof value !== 'string') {
      return `Prop ${name} on ${tag} must be a quoted string, e.g. ${name}="…"`
    }
    const length = [...value].length
    return stringOnly.maxLength !== null && length > stringOnly.maxLength
      ? `Prop ${name} on ${tag} must be at most ${stringOnly.maxLength} characters; it has ${length}`
      : undefined
  }
  if (!Array.isArray(values)) return undefined
  const plain = plainValue(value)
  if (plain !== undefined && values.includes(plain)) return undefined
  const allowed = values.map((v) => JSON.stringify(v)).join(', ')
  return `${showAttribute(name, value)} on ${tag} is not allowed here; allowed values: ${allowed}`
}

/** Why the allowlist refuses an element of this name, if it does. */
function nameRefusal(name: string, allow: ResolvedMdxAllowlist): string | undefined {
  const tag = `<${showName(name)}>`
  if (isComponentName(name)) {
    if (allow.components === undefined || allow.components.has(name)) return undefined
    return allow.components.size === 0
      ? `Component ${tag} is not allowed: no components are allowed here`
      : `Component ${tag} is not allowed here; allowed: ${listOf(allow.components.keys())}`
  }
  if (!SAFE_HTML_TAGS.has(name)) {
    return name.includes('.')
      ? `${tag} is not allowed: use a component by its plain name`
      : `${tag} is not allowed: it is not one of the HTML tags a body may use, so use one of the site's components instead`
  }
  if (allow.htmlTags.has(name)) return undefined
  const allowed = allow.htmlTags.size === 0 ? 'none' : listOf(allow.htmlTags)
  return `${tag} is not allowed here; allowed HTML tags: ${allowed}`
}

/** True for content that shows nothing: blanks, and a comment or an empty value in braces. */
function isBlankContent(node: MdNode): boolean {
  if (node.type === 'text') return typeof node.value === 'string' && isBlankText(node.value)
  if (node.type !== 'mdxFlowExpression' && node.type !== 'mdxTextExpression') return false
  const literal = programLiteral(estreeOf(node))
  return literal !== undefined && literalText(literal.value) === ''
}

/** The values the site's allowlist lists for a component's props. */
export const listedValues =
  (name: string, allow: ResolvedMdxAllowlist) =>
  (prop: string, value: string): boolean => {
    const lists = [allow.components?.get(name)?.get(prop), allow.propValues.get(name)?.get(prop)]
    return lists.some((values) => Array.isArray(values) && values.includes(value))
  }

/** The props the site says a component only shows as text. */
export const textProps = (name: string, allow: ResolvedMdxAllowlist) => (prop: string) =>
  allow.propValues.get(name)?.get(prop) === 'text'

function checkJsxElement(node: MdNode, allow: ResolvedMdxAllowlist): MdxIssue[] {
  const { name } = node
  // A fragment (`<>…</>`) renders its children and nothing else.
  if (name === null || name === undefined) {
    return allow.fragments ? [] : [issue(node, 'Fragments (<>…</>) are not allowed here')]
  }
  const refused = nameRefusal(name, allow)
  if (refused !== undefined) return [issue(node, refused)]
  const tag = `<${showName(name)}>`
  const component = isComponentName(name)
  const props = component ? allow.components?.get(name) : undefined
  const problems: string[] = []
  const read: Array<[string, unknown]> = []
  const attributes: unknown[] = Array.isArray(node.attributes) ? node.attributes : []
  for (const attribute of attributes) {
    if (
      !isRecord(attribute) ||
      attribute.type !== 'mdxJsxAttribute' ||
      typeof attribute.name !== 'string'
    ) {
      problems.push(`{…} spread attributes are not allowed on ${tag}`)
      continue
    }
    const { name: attributeName, value } = attribute
    const lower = attributeName.toLowerCase()
    const problem =
      !component && !SAFE_HTML_ATTRIBUTES.has(lower) && !lower.startsWith('aria-')
        ? `${attributeName} on ${tag} is not allowed`
        : attributeRefusal(
            tag,
            { name: attributeName, value },
            props,
            allow.propValues.get(name),
            allow,
          )
    if (problem !== undefined) problems.push(problem)
    else if (value === null || value === undefined) read.push([attributeName, true])
    else {
      const literal = isRecord(value) ? programLiteral(estreeOf(value)) : { value }
      read.push([attributeName, literal?.value])
    }
  }
  problems.push(
    ...elementProblems({
      tag: name,
      by: component ? 'component' : 'browser',
      authored: true,
      attributes: read,
      filled: (node.children ?? []).some((child) => !isBlankContent(child)),
      listed: listedValues(name, allow),
      isText: textProps(name, allow),
    }),
  )
  return problems.map((problem) => issue(node, problem))
}

/** Markdown nodes that hold no code themselves, whatever their children hold. */
const PLAIN_NODES: ReadonlySet<string> = new Set([
  'blockquote',
  'break',
  'code',
  'delete',
  'emphasis',
  'footnoteDefinition',
  'footnoteReference',
  'heading',
  // Text in markdown, which no site renders as HTML without saying so; MDX has none.
  'html',
  'inlineCode',
  'list',
  'listItem',
  'paragraph',
  'root',
  'strong',
  'table',
  'tableCell',
  'tableRow',
  'text',
  'thematicBreak',
])

/** The node types MDX adds and the markdown ones that carry a URL. */
const CHECKED_NODES: ReadonlySet<string> = new Set([
  'definition',
  'image',
  'imageReference',
  'link',
  'linkReference',
  'mdxFlowExpression',
  'mdxJsxFlowElement',
  'mdxJsxTextElement',
  'mdxTextExpression',
  'mdxjsEsm',
])

/** False for a node some other syntax extension made, which `nodeIssues` refuses. */
export const isMarkdownNode = (node: { type: string }) =>
  PLAIN_NODES.has(node.type) || CHECKED_NODES.has(node.type)

/** What the policy refuses in `node` itself, its children aside. */
export function nodeIssues(
  node: MdNode,
  definitions: ReadonlyMap<string, string>,
  allow: ResolvedMdxAllowlist,
): MdxIssue[] {
  const issues: MdxIssue[] = []
  switch (node.type) {
    case 'mdxjsEsm':
      issues.push(issue(node, 'import/export statements are not allowed: they run as code'))
      break
    case 'mdxFlowExpression':
    case 'mdxTextExpression':
      if (!allow.expressions) {
        issues.push(
          issue(node, '{…} expressions are not allowed here, not even comments or plain values'),
        )
      } else if (programLiteral(estreeOf(node)) === undefined) {
        issues.push(
          issue(
            node,
            '{…} expressions are not allowed: they run as code. A comment {/* … */} or a plain value such as {" "} is fine',
          ),
        )
      } else if (literalText(programLiteral(estreeOf(node))?.value) === undefined) {
        issues.push(issue(node, 'An object in {…} cannot be shown as text'))
      }
      break
    case 'mdxJsxFlowElement':
    case 'mdxJsxTextElement':
      issues.push(...checkJsxElement(node, allow))
      break
    case 'link':
    case 'image':
    case 'definition': {
      const found =
        node.url === undefined ? undefined : urlIssue(node, node.url, URL_SITES[node.type] ?? '')
      if (found) issues.push(found)
      break
    }
    // A reference loads its definition's URL.
    case 'linkReference':
    case 'imageReference': {
      const url = node.identifier === undefined ? undefined : definitions.get(node.identifier)
      const found = url === undefined ? undefined : urlIssue(node, url, URL_SITES[node.type] ?? '')
      if (found) issues.push(found)
      break
    }
    default:
      if (!PLAIN_NODES.has(node.type)) {
        issues.push(issue(node, `${node.type} content is not allowed`))
      }
  }
  return issues
}

/** How an issue names each node that carries a URL. */
const URL_SITES: Partial<Record<string, string>> = {
  link: 'a link',
  image: 'an image',
  definition: 'a definition',
  linkReference: 'a link reference',
  imageReference: 'an image reference',
}

/** Each definition's URL by label. The first definition of a label is the one that applies. */
export function collectDefinitions(
  node: MdNode,
  into = new Map<string, string>(),
): Map<string, string> {
  if (node.type === 'definition' && node.identifier !== undefined && node.url !== undefined) {
    if (!into.has(node.identifier)) into.set(node.identifier, node.url)
  }
  for (const child of node.children ?? []) collectDefinitions(child, into)
  return into
}
