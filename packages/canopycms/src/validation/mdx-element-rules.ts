/**
 * What no element of a rendered body may be, carry or hold, whoever made it. `elementProblems` is the
 * one place these rules live, and every route to an element calls it: a tag or component an author
 * writes (`mdx-node-policy.ts`, at save and render) and one a plugin makes (`mdx/`). An allowlist may
 * refuse more before it, never less after it.
 *
 * It decides which elements and attributes may appear and what a component's props may carry. It
 * cannot know what a site's component does with a prop, so it judges props as if the component spread
 * them, or an object inside one, onto a tag that one of them names. A component that really does must
 * have that prop's values listed in `mdxAllow`.
 */

import { find, hastToReact, html } from 'property-information'
import styleToJs from 'style-to-js'

import {
  ANIMATION_TAGS,
  FORBIDDEN_ATTRIBUTES,
  REFUSED_TAGS,
  isComponentName,
  isHandlerName,
  localTagName,
} from './mdx-allowlist'
import {
  isRecord,
  isUrlAttribute,
  literalText,
  scriptScheme,
  srcsetUrls,
  unsafeUrlScheme,
  withoutBlanks,
} from './mdx-values'

export interface ElementFacts {
  tag: string
  /** What renders it. A site may map a tag such as `pre` to a component of its own. */
  by: 'browser' | 'component' | 'component for a tag'
  /** Written in the body. A plugin, which the site chose, has a little more room. */
  authored: boolean
  attributes: ReadonlyArray<readonly [string, unknown]>
  /** It holds something other than blanks. */
  filled: boolean
  /** True for a value the site's `mdxAllow` lists for a prop, which the site then answers for. */
  listed?: (name: string, value: string) => boolean
}

/** `text` on one line, without the characters that could start another or steer a terminal. */
export const onOneLine = (text: string) =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')

/** A value as a message shows it. */
export const quote = (value: string) =>
  JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value)

/** The name a component or tag receives for a plugin's property: `data-lang` for `dataLang`. */
export function receivedName(property: string): string {
  const info = find(html, property)
  return info.space ? (hastToReact[info.property] ?? info.property) : info.attribute
}

/** What is refused, and why: read as `<subject> on <tag> <predicate>`. */
type Problem = readonly [subject: string, predicate: string]

const NOT_ALLOWED = 'is not allowed'
const USE_SCHEME = `${NOT_ALLOWED}; use http(s), mailto, tel, an entry link or a path on the site`

/** Every reason to refuse the element, each naming it. */
export function elementProblems(element: ElementFacts): string[] {
  const { tag } = element
  if (!isComponentName(tag) && isRefusedElement(tag)) return [`<${onOneLine(tag)}> is not allowed`]
  const problems: string[] = []
  for (const [name, value] of element.attributes) {
    const problem = attributeProblem(element, name, value)
    if (problem !== undefined) problems.push(`${problem[0]} on <${tag}> ${problem[1]}`)
  }
  if (element.filled && !holdsContent(element)) {
    problems.push(`<${tag}> cannot hold content here`)
  }
  return problems
}

function isRefusedElement(tag: string): boolean {
  return (
    // `svg:script` runs as a script inside an `<svg>`.
    REFUSED_TAGS.has(localTagName(tag).toLowerCase()) ||
    !/^[a-z][\w.-]*(?::[a-z][\w.-]*)?$/i.test(tag) ||
    tag in Object.prototype
  )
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

/** False for a tag React throws on when it has children. */
function holdsContent({ tag, by, attributes }: ElementFacts): boolean {
  if (by === 'component') return true
  const local = localTagName(tag)
  return !(
    VOID_TAGS.has(local) ||
    (local === 'textarea' && attributes.some(([name]) => /^(?:default)?value$/i.test(name)))
  )
}

function attributeProblem(
  element: ElementFacts,
  name: string,
  value: unknown,
): Problem | undefined {
  // A plugin's own function came from the site's code; an author's value never is one.
  if (typeof value === 'function' || value === undefined) return undefined
  const { authored, by } = element
  const lower = name.toLowerCase()
  // `property-information` and React fail on a name every object has.
  if (name in Object.prototype || lower in Object.prototype) return [name, NOT_ALLOWED]
  const refused = nameProblem(authored ? name : receivedName(name), value, by)
  if (refused !== undefined) return refused
  if (lower === 'style') {
    // A component may spread the object as it would any other.
    const spread = by === 'browser' ? undefined : walk(element, name, value)
    return styleProblem(name, value, element) ?? spread
  }
  const url = urlProblem(element, name, value)
  if (url !== undefined) return url
  if (!authored || by === 'browser') {
    // A plugin gives a list for a class or the like; everything else is one plain value.
    const plain = Array.isArray(value)
      ? !authored && value.every((item) => typeof item !== 'object')
      : !isRecord(value)
    if (!plain) return [name, 'must be a plain value: text, a number or true or false']
  }
  return walk(element, name, value)
}

/** Names under which a script the site loads reads text as code: Alpine, htmx, Vue, and the like. */
const DIRECTIVE = /^(?:data-)?(?:x|hx|v|ng|wire|on)[-:.]|^(?:data-bind|_+)$/i

/** Ordinary names that begin like one. */
const NOT_DIRECTIVES = /^(?:x-(?:axis|label|large|offset|small)|v-align)$/i

const isDirective = (name: string, value: unknown) =>
  typeof value === 'string' && DIRECTIVE.test(name) && !NOT_DIRECTIVES.test(name)

/** The namespaces HTML and SVG give a meaning to. Any other prefix belongs to some script. */
const NAMESPACED = /^(?:xlink|xml|xmlns):/i

/** Why no element may have an attribute or prop of this name with this value. */
function nameProblem(name: string, value: unknown, by: ElementFacts['by']): Problem | undefined {
  // A handler is text; `onSale` alone, or a number, is none.
  if (isHandlerName(name) && typeof value === 'string') {
    return [name, `${NOT_ALLOWED}: event handlers run code`]
  }
  if (FORBIDDEN_ATTRIBUTES.has(name.toLowerCase()) || name === 'is') return [name, NOT_ALLOWED]
  // React sets another spelling as the text it is, past `readStyle`.
  if (by === 'component' && /^style$/i.test(name) && name !== 'style') return [name, NOT_ALLOWED]
  const foreign = name.includes(':') && !NAMESPACED.test(name)
  return isDirective(name, value) || foreign || !/^[\p{L}_$]/u.test(name)
    ? [name, NOT_ALLOWED]
    : undefined
}

/** Tags that only draw what they load, so a plugin's own `data:` drawing is safe there. */
const IMAGE_TAGS = new Set(['feimage', 'image', 'img', 'source'])

/** Why a URL attribute may not hold this address. */
function urlProblem(
  { tag, authored }: ElementFacts,
  name: string,
  value: unknown,
): Problem | undefined {
  if (typeof value !== 'string' || !isUrlAttribute(name)) return undefined
  const urls = name.toLowerCase() === 'srcset' ? srcsetUrls(value) : [value]
  const drawn = !authored && IMAGE_TAGS.has(localTagName(tag).toLowerCase())
  const scheme = urls
    .filter((url) => !(drawn && /^\s*data:image\//i.test(url)))
    .map(unsafeUrlScheme)
    .find((found) => found !== undefined)
  return scheme === undefined ? undefined : [`The URL scheme "${scheme}:" in ${name}`, USE_SCHEME]
}

/** What an SVG animation sets its target to; `values` lists several, between semicolons. */
const ANIMATED_VALUES = new Set(['by', 'from', 'to', 'values'])

/** Names a site component is likely to use as a URL: `zoomHref`, `data-url`. */
const URL_LIKE_NAME = /(?:href|src|url|uri|link|to)$/i

/**
 * True when some string under `name` may be read as a URL. A component may use any prop as one. One
 * that stands for a tag also gets the text plugins set on that tag, such as a code block's own, so
 * only likely names count there.
 */
function mayBeUrl({ by }: ElementFacts, name: string): boolean {
  if (by === 'component' || isUrlAttribute(name) || ANIMATED_VALUES.has(name.toLowerCase())) {
    return true
  }
  return by === 'component for a tag' && URL_LIKE_NAME.test(name)
}

/** The parts of a value a browser may read as a URL of their own. */
function urlParts(name: string, value: string): string[] {
  const lower = name.toLowerCase()
  if (lower === 'srcset') return srcsetUrls(value)
  return ANIMATED_VALUES.has(lower) ? value.split(';') : [value]
}

/** A value and the key it is under, which an item of a list shares. `nested`: inside an object. */
interface Entry {
  key: string
  item: unknown
  nested: boolean
}

/** The first thing wrong with a value, or with anything inside it. */
function walk(element: ElementFacts, name: string, value: unknown): Problem | undefined {
  const pending: Entry[] = [{ key: name, item: value, nested: false }]
  // The list grows as it is read.
  for (const entry of pending) {
    const { key, item, nested } = entry
    if (nested && isRefusedKey(key, item)) {
      return [`${/^[\w$-]+$/.test(key) ? key : quote(key)} inside ${name}`, NOT_ALLOWED]
    }
    const problem = valueProblem(element, entry) ?? tagWordProblem(element, entry)
    if (problem !== undefined) return problem
    const texts = [
      ...(typeof item === 'string' && (nested || mayBeUrl(element, key))
        ? urlParts(key, item)
        : []),
      ...(nested ? [key] : []),
    ]
    const scheme = texts.map(scriptScheme).find((found) => found !== undefined)
    if (scheme !== undefined) return [`The URL scheme "${scheme}:" in ${name}`, NOT_ALLOWED]
    if (Array.isArray(item)) {
      for (const child of item) pending.push({ key, item: child, nested })
    } else if (isRecord(item)) {
      for (const [inner, child] of Object.entries(item)) {
        pending.push({ key: inner, item: child, nested: true })
      }
    }
  }
  return undefined
}

/** As `nameProblem`, for a key of an object: data may have any name, unless text there is code. */
function isRefusedKey(key: string, value: unknown): boolean {
  if (FORBIDDEN_ATTRIBUTES.has(key.toLowerCase())) return true
  return isDirective(key, value) || (typeof value === 'string' && isHandlerName(key))
}

/** Props that by convention name the tag to render, so a word there is never just a word. */
const TAG_PROPS = new Set(['as', 'component'])

/** Tags that run or load what they hold, whatever else is on them. */
const ACTIVE_TAGS = new Set(['iframe', 'plaintext', 'script', 'style'])

/**
 * Tags that do harm only with an attribute beside them. They are also common words, so
 * `variant="link"` passes and only the pair is refused. `link` needs no entry: `relProblem` refuses
 * every `rel` that makes it load something. Nor do SVG's `animate` and `set`: `isRefusedTarget`
 * refuses what they may not change.
 */
const TAGS_NEEDING: ReadonlyMap<string, (find: (name: string) => string | undefined) => boolean> =
  new Map([
    ['base', (find) => isOffSite(find('href'))],
    ['embed', (find) => find('src') !== undefined],
    ['fencedframe', (find) => find('src') !== undefined],
    ['form', (find) => find('action') !== undefined],
    ['frame', (find) => find('src') !== undefined],
    ['object', (find) => find('data') !== undefined],
    ['portal', (find) => find('src') !== undefined],
  ])

/** Names that say a prop is a tag. */
const TAG_LIKE_NAME = /^(?:as|component|el|element|renderas)$|tag(?:name)?$/i

/** React 19 gives the page's own `<html>`, `<head>` and `<body>` what is put in one of these. */
const PAGE_TAGS = new Set(['body', 'head', 'html'])

/** Props that name a language or a place, where those three are ordinary words. */
const PAGE_WORD_PROPS =
  /^(?:format|kind|lang|language|part|placement|position|region|section|slot|syntax|type)$|^data-/i

const isOffSite = (url: string | undefined) =>
  url !== undefined && /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(withoutBlanks(url))

/** The first text on the element, or in an object inside one of its props, whose name fits. */
function findText(element: ElementFacts, fits: (name: string) => boolean): string | undefined {
  const pending: Array<readonly [string, unknown]> = [...element.attributes]
  for (const [key, value] of pending) {
    if (typeof value === 'string' && fits(key)) return value
    if (Array.isArray(value)) for (const item of value) pending.push([key, item])
    else if (isRecord(value)) for (const entry of Object.entries(value)) pending.push(entry)
  }
  return undefined
}

/**
 * Why a word may not be in a component's props: it names a tag the component could render. No prop
 * name is exempt, and neither is an item of a list or a key of an object. The site can answer for a
 * value by listing it in `mdxAllow`.
 */
function tagWordProblem(element: ElementFacts, { key, item, nested }: Entry): Problem | undefined {
  const tagProp = TAG_PROPS.has(key.toLowerCase())
  if (element.by === 'browser' && !tagProp) return undefined
  // A component for `h2` or `a` gets what markdown and plugins set there: slugs, addresses, titles.
  if (element.by === 'component for a tag' && !TAG_LIKE_NAME.test(key)) return undefined
  if (nested && !/^style$/i.test(key) && isActiveTag(key))
    return [`The key ${key}`, NESTED_TAG_WORD]
  if (typeof item !== 'string' || (!nested && element.listed?.(key, item) === true))
    return undefined
  const word = localTagName(item.trim()).toLowerCase()
  const refused = tagProp
    ? REFUSED_TAGS.has(word) || ANIMATION_TAGS.has(word)
    : isActiveTag(word) ||
      (PAGE_TAGS.has(word) && !PAGE_WORD_PROPS.test(key)) ||
      TAGS_NEEDING.get(word)?.((name) => findText(element, (key) => key.toLowerCase() === name)) ===
        true
  if (!refused) return undefined
  return [`${key}=${quote(item)}`, nested ? NESTED_TAG_WORD : TAG_WORD]
}

const isActiveTag = (word: string) => ACTIVE_TAGS.has(word.toLowerCase())

const NESTED_TAG_WORD = `${NOT_ALLOWED}: a component could render that tag`
const TAG_WORD = `${NESTED_TAG_WORD}. The site can list the value in mdxAllow.propValues`

/** Why a value is refused, going by the key it is under. */
function valueProblem(
  element: ElementFacts,
  { key, item: value, nested }: Entry,
): Problem | undefined {
  const { authored, by } = element
  const lower = key.toLowerCase()
  const tagProp = TAG_PROPS.has(lower)
  if (key === 'constructor' && isRecord(value)) return ['An object in constructor', NOT_ALLOWED]
  if (key === 'children' && !nested && literalText(value) === undefined) {
    return ['An object in children', 'cannot be shown as text']
  }
  if (nested && lower === 'style') {
    // React takes an object there, and text would make it throw.
    const declares = typeof value === 'string' && value.includes(':')
    return key === 'style' && !declares
      ? styleProblem(key, value, element)
      : [key, 'must be an object of CSS']
  }
  if (tagProp && !nested && by === 'component' && !isTagName(value)) {
    return [key, 'must be the name of a tag']
  }
  if (typeof value !== 'string') return undefined

  if (lower === 'form' && by !== 'browser' && element.listed?.(key, value) !== true) {
    return [key, `${NOT_ALLOWED}: a button could submit a form elsewhere on the page`]
  }
  if (lower === 'attributename' && isRefusedTarget(value)) {
    return [`Animating ${quote(value)}`, NOT_ALLOWED]
  }
  // A URL object names its scheme without the colon.
  const scheme = lower === 'protocol' ? scriptScheme(`${value}:`) : undefined
  if (scheme !== undefined) return [`The URL scheme "${scheme}:" in ${key}`, NOT_ALLOWED]
  if (
    ((lower === 'id' || lower === 'name') && isReservedId(value, authored)) ||
    (lower === 'name' && DOCUMENT_MEMBER.test(value))
  ) {
    return [`${key}=${quote(value)}`, `${NOT_ALLOWED}: scripts reserve names like it`]
  }
  if (lower === 'target' && isRefusedWindow(element, value)) {
    return [
      `${key}=${quote(value)}`,
      `${NOT_ALLOWED}: a named window can be the editor's. Use _blank or _self`,
    ]
  }
  return lower === 'rel' ? relProblem(key, value) : undefined
}

/** What `rel` may say on a hyperlink. The rest is for `<link>`, which loads, or gives a page away. */
const LINK_TYPES = new Set([
  'alternate',
  'author',
  'bookmark',
  'external',
  'help',
  'license',
  'me',
  'next',
  'nofollow',
  'noopener',
  'noreferrer',
  'prev',
  'privacy-policy',
  'search',
  'sponsored',
  'tag',
  'terms-of-service',
  'ugc',
])

function relProblem(name: string, value: string): Problem | undefined {
  const refused = value
    .toLowerCase()
    .split(/\s+/)
    .find((type) => type !== '' && !LINK_TYPES.has(type))
  return refused === undefined
    ? undefined
    : [`${quote(refused)} in ${name}`, `${NOT_ALLOWED}: it is not for a link an author writes`]
}

/** False for what React would throw on as an element's type. */
const isTagName = (value: unknown) =>
  typeof value === 'string' && /^[a-z][\w:.-]*$/i.test(value.trim())

/** An attribute SVG animation may not change: any whose value has a rule of its own. */
function isRefusedTarget(attribute: string): boolean {
  const name = withoutBlanks(attribute).toLowerCase()
  const local = name.slice(name.lastIndexOf(':') + 1)
  return (
    isUrlAttribute(local) ||
    local.startsWith('on') ||
    ['id', 'name', 'rel', 'style', 'target'].includes(local) ||
    FORBIDDEN_ATTRIBUTES.has(local)
  )
}

/** Ids by which frameworks and bundlers find their own data, and React what it streams in. */
const RESERVED_ID =
  /^(?:__[A-Z]|__(?:next|nuxt|remix|vite|webpack)|_N_E|webpack[A-Z]|TURBOPACK|(?:dataLayer|gtag)$|[BPS]:)/

/** Members of `document` that scripts call. A `name` on an image or a form takes their place. */
const DOCUMENT_MEMBER =
  /^(?:active|add|append|create|current|default|document|get|query|ready|remove)[A-Z]/

/**
 * An id becomes a global variable, and a name a member of `document`. An author can pick another, so
 * gets none led by `__`; a plugin's may be the slug of a heading such as `__init__`.
 */
function isReservedId(id: string, authored: boolean): boolean {
  if (authored && id.startsWith('__')) return true
  return RESERVED_ID.test(id)
}

const isLinkName = (name: string) => /^(?:href|to|url|link)$|href$/i.test(name)

/** True unless a link opens in this page or a new one: `_top` is the editor around the preview. */
function isRefusedWindow(element: ElementFacts, value: string): boolean {
  const { by } = element
  const target = withoutBlanks(value).toLowerCase()
  if (target === '_blank' || target === '_self' || target === '') return false
  // On a component with no link beside it, `target` may be an ordinary prop, such as a goal's.
  const link = by === 'browser' || findText(element, isLinkName) !== undefined
  return link || /^_(?:top|parent|unfencedtop)$/.test(target)
}

/** Names a browser's style object has that are not CSS, on some of which assigning throws. */
const NOT_CSS = /^(?:length|item|cssText|parentRule|(?:get|set|remove)Property.*)$/

/**
 * A `style` as the object React takes: undefined for one a browser or React would throw on. Text an
 * author gives a component that is no declaration (`style="compact"`) is some other prop, and stays.
 */
export function readStyle(
  value: unknown,
  { by, authored }: Pick<ElementFacts, 'by' | 'authored'>,
): Record<string, unknown> | string | undefined {
  let style: unknown = value
  if (typeof value === 'string') {
    if (authored && by === 'component' && !value.includes(':')) return value
    try {
      style = styleToJs(value, { reactCompat: true }) ?? {}
    } catch {
      return undefined
    }
  }
  if (!isRecord(style)) return undefined
  const valid = Object.entries(style).every(
    ([name, item]) =>
      /^(?:--[\w-]+|-?[a-z][\w-]*)$/i.test(name) &&
      !NOT_CSS.test(name) &&
      (typeof item !== 'object' || item === null) &&
      (typeof item !== 'string' || staysOneValue(item)),
  )
  return valid ? style : undefined
}

/**
 * False for a value that could close its own declaration in server-rendered HTML and start another.
 * It is matched whole: a comment, a broken string or a bad `url(…)` changes what follows it, so none
 * passes, and a semicolon does only inside a string or a well-formed `url(…)`.
 */
const staysOneValue = (value: string) =>
  /^(?:url\((?:[^"'()\s\\]*|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*')\)|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'|(?!url\(|\/\*)[^"';{}\\])*$/i.test(
    value,
  )

/** Any other keeps its place as the page scrolls. */
const POSITIONS = new Set(['absolute', 'relative', 'static'])

function styleProblem(name: string, value: unknown, element: ElementFacts): Problem | undefined {
  if (value === null || (typeof value === 'boolean' && element.by === 'component')) return undefined
  const style = readStyle(value, element)
  if (style === undefined) return [name, 'is not valid CSS']
  if (typeof style === 'string') return undefined
  for (const [property, item] of Object.entries(style)) {
    if (property.replace(/-/g, '').toLowerCase() !== 'position') continue
    const position = String(item)
      .replace(/!\s*important/i, '')
      .trim()
      .toLowerCase()
    if (!POSITIONS.has(position)) {
      return [
        `position ${quote(String(item))} in ${name}`,
        `${NOT_ALLOWED}: it could cover the page`,
      ]
    }
  }
  return undefined
}
