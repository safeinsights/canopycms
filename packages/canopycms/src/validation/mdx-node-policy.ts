/**
 * What one MDX node may hold: the rules `markdown-safety.ts` states and enforces at save, and
 * `mdx/` enforces as it renders. Free of the MDX parser, which each caller brings.
 */

import type { MdxPropAllow } from '../config/types'
import {
  ANIMATION_TAGS,
  FORBIDDEN_ATTRIBUTES,
  REFUSED_TAGS,
  SAFE_HTML_TAGS,
  isComponentName,
  isEventHandlerAttribute,
  isHandlerProp,
  isRefusedComponentProp,
  localTagName,
} from './mdx-allowlist'
import type { ResolvedMdxAllowlist } from './mdx-allowlist'

/** Something in a body its policy refuses. */
export interface MdxIssue {
  message: string
  /** 1-based line in the checked source, when known. */
  line?: number
}

/** `entry:` is CanopyCMS's own link to an entry, which the site resolves to a path. */
const SAFE_URL_SCHEMES = new Set(['http', 'https', 'mailto', 'tel', 'entry'])

/** A `data:` URL is accepted only as a raster image, which no browser runs as a document. */
const SAFE_DATA_URL = /^data:image\/(?:png|gif|jpe?g|webp|avif)[;,]/i

/**
 * Attribute names, lower-cased with non-letters removed, that `SAFE_HTML_TAGS` load as a URL or
 * that a component commonly passes on to one. `data` is left out: it is a URL only on `<object>`,
 * which is not a safe tag, and a common component prop.
 */
const URL_ATTRIBUTES = new Set([
  'action',
  'cite',
  'formaction',
  'href',
  'ping',
  'poster',
  'src',
  'srcset',
  'to',
  'url',
  'xlinkhref',
])

/** True for an attribute, in HTML's or React's spelling, that is read as a URL. */
export function isUrlAttribute(name: string): boolean {
  return URL_ATTRIBUTES.has(name.toLowerCase().replace(/[^a-z]/g, ''))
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** What a literal expression can hold. An array hole reads as `undefined`. */
export type LiteralValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | LiteralValue[]
  | { [key: string]: LiteralValue }

/**
 * The data an ESTree expression spells out, or undefined when it is anything but a literal: an
 * identifier, a call, a function, a spread, a template with a hole. Read from the syntax, so no
 * code runs. A `RegExp` or `BigInt` is refused as well: neither is JSON-like data, and React cannot
 * render the first.
 */
function readLiteral(node: unknown): { value: LiteralValue } | undefined {
  if (!isRecord(node)) return undefined
  switch (node.type) {
    case 'Literal': {
      const { value } = node
      // An invalid regex literal has the value null.
      if (node.regex !== undefined) return undefined
      return value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
        ? { value }
        : undefined
    }
    case 'TemplateLiteral': {
      const [quasi, ...holes]: unknown[] = Array.isArray(node.quasis) ? node.quasis : []
      const text = isRecord(quasi) && isRecord(quasi.value) ? quasi.value.cooked : undefined
      return holes.length === 0 && typeof text === 'string' ? { value: text } : undefined
    }
    case 'UnaryExpression': {
      const operand = isRecord(node.argument) && node.argument.type === 'Literal'
      const value = operand ? readLiteral(node.argument)?.value : undefined
      if (typeof value !== 'number') return undefined
      if (node.operator === '-') return { value: -value }
      return node.operator === '+' ? { value } : undefined
    }
    case 'ArrayExpression': {
      if (!Array.isArray(node.elements)) return undefined
      const values: LiteralValue[] = []
      for (const element of node.elements) {
        const item = element === null ? { value: undefined } : readLiteral(element)
        if (item === undefined) return undefined
        values.push(item.value)
      }
      return { value: values }
    }
    case 'ObjectExpression': {
      if (!Array.isArray(node.properties)) return undefined
      const values: { [key: string]: LiteralValue } = {}
      for (const property of node.properties) {
        if (!isRecord(property) || property.type !== 'Property' || property.computed !== false) {
          return undefined
        }
        const { key } = property
        const name = isRecord(key) ? (key.type === 'Identifier' ? key.name : key.value) : undefined
        // A method or accessor's value is a function, so reading it refuses it too.
        const item = readLiteral(property.value)
        // `__proto__` sets an object's prototype, here and wherever a component copies the object.
        if (item === undefined || name === undefined || name === '__proto__') return undefined
        // A deep merge would follow `constructor.prototype` to the object every other inherits from.
        if (name === 'constructor' && isRecord(item.value)) return undefined
        values[String(name)] = item.value
      }
      return { value: values }
    }
    default:
      return undefined
  }
}

/** The program MDX parsed an expression node's code into, if it did. */
export function estreeOf(node: { readonly data?: unknown }): unknown {
  return isRecord(node.data) ? node.data.estree : undefined
}

/**
 * The data in an expression's parsed program: its one literal, or `{ value: undefined }` for a
 * comment. Undefined for a program holding code, or a missing one, which was not parsed.
 */
export function programLiteral(estree: unknown): { value: LiteralValue } | undefined {
  if (!isRecord(estree) || !Array.isArray(estree.body) || estree.body.length > 1) return undefined
  if (estree.body.length === 0) return { value: undefined }
  const [statement] = estree.body
  return isRecord(statement) && statement.type === 'ExpressionStatement'
    ? readLiteral(statement.expression)
    : undefined
}

/** The scheme a browser would read from `url`, lower-cased, or undefined for a relative URL. */
function urlScheme(url: string): string | undefined {
  // Browsers drop ASCII tab and newline anywhere and C0 controls and spaces at the ends;
  // dropping every one of them anywhere can only find a scheme where a browser finds none.
  // `\s` adds what a component's own `trim()` drops.
  return /^([a-z][a-z0-9+.-]*):/i.exec(withoutBlanks(url))?.[1]?.toLowerCase()
}

// eslint-disable-next-line no-control-regex
const withoutBlanks = (text: string) => text.replace(/[\u0000-\u0020\u007f\s]/g, '')

function unsafeUrlScheme(url: string): string | undefined {
  const scheme = urlScheme(url)
  if (scheme === undefined || SAFE_URL_SCHEMES.has(scheme)) return undefined
  if (scheme === 'data' && SAFE_DATA_URL.test(url.trim())) return undefined
  return scheme
}

/**
 * The scheme of a value that runs script if it reaches an `href` or `src`, which a component may
 * do with any prop. `data:` is left to the URL attributes,
 * since a data document runs in an opaque origin and prose often starts with "Data:".
 */
function scriptScheme(value: string): string | undefined {
  const scheme = urlScheme(value)
  return scheme === 'javascript' || scheme === 'vbscript' ? scheme : undefined
}

/** Props by which a component commonly picks the tag it renders. */
const TAG_PROPS = new Set(['as', 'component'])

/** A tag such a prop may not name, in any case. Spelt as here, these are more likely components. */
function isRefusedTagValue(value: string): boolean {
  if (['Link', 'Object', 'Style'].includes(value)) return false
  const tag = localTagName(value).toLowerCase()
  return REFUSED_TAGS.has(tag) || ANIMATION_TAGS.has(tag) || tag === 'iframe' || tag === 'style'
}

/** An attribute SVG animation may not change: one that is a URL, a handler, a style or markup. */
function isRefusedTarget(attribute: string): boolean {
  const name = withoutBlanks(attribute).toLowerCase()
  const local = name.slice(name.lastIndexOf(':') + 1)
  return (
    isUrlAttribute(local) ||
    local.startsWith('on') ||
    local === 'style' ||
    FORBIDDEN_ATTRIBUTES.has(local)
  )
}

/** Why `name` may not be set to `value`, going by the name. */
function namedValueProblem(name: string, value: unknown): string | undefined {
  // As the key of an object, `readLiteral` refuses this.
  if (name === 'constructor' && isRecord(value)) return 'An object in constructor is not allowed'
  if (typeof value !== 'string') return undefined
  const lower = name.toLowerCase()
  if (TAG_PROPS.has(name) && isRefusedTagValue(value.trim())) {
    return `${name}="${value}" is not allowed`
  }
  if (lower === 'attributename' && isRefusedTarget(value)) {
    return `Animating ${value} is not allowed`
  }
  // A URL object names its scheme without the colon.
  const scheme = name === 'protocol' ? scriptScheme(`${value}:`) : undefined
  if (scheme !== undefined) return `The URL scheme "${scheme}:" is not allowed in ${name}`
  // Frameworks read data from the element they find by such an id. A slug is lower case.
  if (lower === 'id' && /^__[A-Z]/.test(value)) {
    return `id="${value}" is not allowed: frameworks reserve ids such as __NEXT_DATA__`
  }
  return undefined
}

/** What an SVG animation sets its target to; `values` lists several, between semicolons. */
const ANIMATED_VALUES = new Set(['by', 'from', 'to', 'values'])

/** The parts of a value a browser may read as a URL of their own. */
function urlParts(name: string, value: string): string[] {
  const lower = name.toLowerCase()
  if (lower === 'srcset') return srcsetUrls(value)
  return ANIMATED_VALUES.has(lower) ? value.split(';') : [value]
}

/**
 * Every reason `name` may not be set to `value`, whoever set it: an author on a tag or component, or
 * a plugin on either. Each route to an element calls this, so a rule about values belongs here and
 * nowhere else. It reads objects and lists to any depth, since a component may spread or join one.
 * `mayBeUrl` says which of the element's own attributes to read as a URL; inside an object, all are.
 */
export function valueProblems(
  name: string,
  value: unknown,
  mayBeUrl: (name: string) => boolean = () => true,
): string[] {
  const problems: string[] = []
  const pending: Array<{ key: string; item: unknown; nested: boolean }> = [
    { key: name, item: value, nested: false },
  ]
  // The list grows as it is read.
  for (const { key, item, nested } of pending) {
    // A plugin's own function is the site's code.
    if (typeof item === 'function') continue
    const where = nested ? `${key} inside ${name}` : key
    if (FORBIDDEN_ATTRIBUTES.has(key.toLowerCase()) || isEventHandlerAttribute(key)) {
      problems.push(`${where} is not allowed`)
    }
    const named = namedValueProblem(key, item)
    if (named !== undefined) problems.push(named)
    const read = nested || mayBeUrl(key) || ANIMATED_VALUES.has(key.toLowerCase())
    const texts = [
      ...(typeof item === 'string' && read ? urlParts(key, item) : []),
      ...(nested ? [key] : []),
    ]
    for (const text of texts) {
      const scheme = scriptScheme(text)
      if (scheme !== undefined) {
        problems.push(`The URL scheme "${scheme}:" is not allowed in ${name}`)
      }
    }
    if (Array.isArray(item)) for (const child of item) pending.push({ key, item: child, nested })
    else if (isRecord(item)) {
      for (const [inner, child] of Object.entries(item)) {
        pending.push({ key: inner, item: child, nested: true })
      }
    }
  }
  return problems
}

/** Each URL a `srcset` names: the first token of every comma-separated candidate. */
function srcsetUrls(value: string): string[] {
  return value
    .split(',')
    .map((candidate) => candidate.trim().split(/\s+/)[0] ?? '')
    .filter((url) => url !== '')
}

/** Where an issue sits, as the editor shows it. */
const at = (node: MdNode) => (node.position ? ` (line ${node.position.start.line})` : '')

function issue(node: MdNode, message: string): MdxIssue {
  return { message: `${message}${at(node)}`, line: node.position?.start.line }
}

function urlIssue(node: MdNode, url: string, where: string): MdxIssue | undefined {
  const scheme = unsafeUrlScheme(url)
  if (scheme === undefined) return undefined
  return issue(
    node,
    `The URL scheme "${scheme}:" is not allowed in ${where}; use http(s), mailto, tel, an entry link or a path on the site`,
  )
}

/** The URLs and script schemes in one attribute value, which the base policy refuses. */
function attributeValueIssues(
  node: MdNode,
  tag: string,
  attributeName: string,
  value: unknown,
): MdxIssue[] {
  const isUrl = isUrlAttribute(attributeName)
  const literal = isRecord(value) ? programLiteral(estreeOf(value)) : { value: undefined }
  if (literal === undefined || (isRecord(value) && isUrl)) {
    return [
      issue(
        node,
        isUrl
          ? `${attributeName} on ${tag} must be a plain "string"`
          : `${attributeName} on ${tag} must be a plain value, such as "text" or {300}`,
      ),
    ]
  }
  if (isUrl && typeof value === 'string') {
    const urls = attributeName.toLowerCase() === 'srcset' ? srcsetUrls(value) : [value]
    const found = urls.flatMap((url) => urlIssue(node, url, `${attributeName} on ${tag}`) ?? [])
    if (found.length > 0) return found
  }
  const data = typeof value === 'string' ? value : literal.value
  return valueProblems(attributeName, data).map((problem) => issue(node, `${problem} on ${tag}`))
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
  if (typeof value === 'string') return `${attributeName}="${value}"`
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

function checkJsxElement(node: MdNode, allow: ResolvedMdxAllowlist): MdxIssue[] {
  const name = node.name
  // A fragment (`<>…</>`) renders its children and nothing else.
  if (name === null || name === undefined) {
    return allow.fragments ? [] : [issue(node, 'Fragments (<>…</>) are not allowed here')]
  }
  const tag = `<${name}>`
  const isComponent = isComponentName(name)
  if (!isComponent && !SAFE_HTML_TAGS.has(name)) {
    return [
      issue(
        node,
        name.includes('.')
          ? `${tag} is not allowed: use a component by its plain name`
          : `${tag} is not allowed: it is not one of the HTML tags a body may use, so use one of the site's components instead`,
      ),
    ]
  }
  if (!isComponent && !allow.htmlTags.has(name)) {
    const allowed = allow.htmlTags.size === 0 ? 'none' : listOf(allow.htmlTags)
    return [issue(node, `${tag} is not allowed here; allowed HTML tags: ${allowed}`)]
  }
  if (isComponent && allow.components !== undefined && !allow.components.has(name)) {
    return [
      issue(
        node,
        allow.components.size === 0
          ? `Component ${tag} is not allowed: no components are allowed here`
          : `Component ${tag} is not allowed here; allowed: ${listOf(allow.components.keys())}`,
      ),
    ]
  }
  const props = isComponent ? allow.components?.get(name) : undefined
  const issues: MdxIssue[] = []
  const attributes: unknown[] = Array.isArray(node.attributes) ? node.attributes : []
  for (const attribute of attributes) {
    if (
      !isRecord(attribute) ||
      attribute.type !== 'mdxJsxAttribute' ||
      typeof attribute.name !== 'string'
    ) {
      issues.push(issue(node, `{…} spread attributes are not allowed on ${tag}`))
      continue
    }
    const attributeName = attribute.name
    const value = attribute.value
    const lower = attributeName.toLowerCase()
    if (props !== undefined && !props.has(attributeName)) {
      issues.push(
        issue(
          node,
          props.size === 0
            ? `Prop ${attributeName} on ${tag} is not allowed: ${tag} takes no props here`
            : `Prop ${attributeName} on ${tag} is not allowed here; allowed: ${listOf(props.keys())}`,
        ),
      )
      continue
    }
    // Any `on…` attribute on a tag; on a component, `online` or `onlyMobile` stays a plain prop.
    if (isComponent ? isHandlerProp(attributeName) : /^on/.test(lower)) {
      issues.push(issue(node, `${attributeName} on ${tag} is not allowed: event handlers run code`))
      continue
    }
    if (
      isComponent
        ? isRefusedComponentProp(attributeName)
        : !SAFE_HTML_ATTRIBUTES.has(lower) && !lower.startsWith('aria-')
    ) {
      issues.push(issue(node, `${attributeName} on ${tag} is not allowed`))
      continue
    }
    if (isRecord(value) && !allow.expressions) {
      issues.push(
        issue(
          node,
          `${attributeName} on ${tag} must be a plain "string": {…} values are not allowed here`,
        ),
      )
      continue
    }
    const found = attributeValueIssues(node, tag, attributeName, value)
    if (found.length > 0) {
      issues.push(...found)
      continue
    }
    const values = props?.get(attributeName)
    const stringOnly = stringAllowance(values)
    if (stringOnly !== undefined) {
      if (typeof value !== 'string') {
        issues.push(
          issue(
            node,
            `Prop ${attributeName} on ${tag} must be a quoted string, e.g. ${attributeName}="…"`,
          ),
        )
      } else {
        const length = [...value].length
        if (stringOnly.maxLength !== null && length > stringOnly.maxLength) {
          issues.push(
            issue(
              node,
              `Prop ${attributeName} on ${tag} must be at most ${stringOnly.maxLength} characters; it has ${length}`,
            ),
          )
        }
      }
    } else if (Array.isArray(values)) {
      const plain = plainValue(value)
      if (plain === undefined || !values.includes(plain)) {
        const allowed = values.map((v) => JSON.stringify(v)).join(', ')
        issues.push(
          issue(
            node,
            `${showAttribute(attributeName, value)} on ${tag} is not allowed here; allowed values: ${allowed}`,
          ),
        )
      }
    }
  }
  return issues
}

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
