/**
 * What no element of a rendered body may be, carry or hold, whoever made it. `elementProblems` is the
 * one place these rules live, and every route to an element calls it: a tag or component an author
 * writes (`mdx-node-policy.ts`, at save and render) and one a plugin makes (`mdx/`). An allowlist may
 * refuse more before it, never less after it.
 *
 * A component's props are judged as if it spread them, or an object inside one, onto a tag it picks
 * by one of them, since a site's component may.
 */

import { find, hastToReact, html, normalize, svg } from 'property-information'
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
  // `property-information` fails on a name every object has.
  if (!authored && lower in Object.prototype) return [name, NOT_ALLOWED]
  const refused = nameProblem(authored ? name : receivedName(name))
  if (refused !== undefined) return refused
  if (lower === 'style') return styleProblem(name, value, element)
  if (!authored || by === 'browser') {
    // A plugin gives a list for a class or the like; everything else is one plain value.
    const plain = Array.isArray(value)
      ? !authored && value.every((item) => typeof item !== 'object')
      : !isRecord(value)
    if (!plain) return [name, 'must be a plain value: text, a number or true or false']
  }
  return walk(element, name, value)
}

/** Prefixes by which a script the site loads reads an attribute as code: Alpine, htmx, Vue, Angular. */
const DIRECTIVE = /^(?:data-)?(?:x|hx|v|ng)-/i

/** Why no element may have an attribute or prop of this name. */
function nameProblem(name: string): Problem | undefined {
  if (isHandlerName(name)) return [name, `${NOT_ALLOWED}: event handlers run code`]
  if (FORBIDDEN_ATTRIBUTES.has(name.toLowerCase()) || name === 'is') return [name, NOT_ALLOWED]
  const known = normalize(name) in html.normal || normalize(name) in svg.normal
  // A hyphen marks a name meant for the page; one that is no attribute is some script's directive.
  const directive =
    DIRECTIVE.test(name) || (!known && !/^(?:aria|data)-/i.test(name) && name.includes('-'))
  return directive || !/^[a-z_]/i.test(name) ? [name, NOT_ALLOWED] : undefined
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

/** A value and the key it is under: `nested` inside an object, `inList` as an item of a list. */
interface Entry {
  key: string
  item: unknown
  nested: boolean
  inList: boolean
}

/** The first thing wrong with a value, or with anything inside it. */
function walk(element: ElementFacts, name: string, value: unknown): Problem | undefined {
  const pending: Entry[] = [{ key: name, item: value, nested: false, inList: false }]
  // The list grows as it is read.
  for (const entry of pending) {
    const { key, item, nested } = entry
    if (nested && isRefusedKey(key, item)) {
      return [`${/^[\w$-]+$/.test(key) ? key : quote(key)} inside ${name}`, NOT_ALLOWED]
    }
    const problem = valueProblem(element, entry)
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
      for (const child of item) pending.push({ key, item: child, nested, inList: true })
    } else if (isRecord(item)) {
      for (const [inner, child] of Object.entries(item)) {
        pending.push({ key: inner, item: child, nested: true, inList: false })
      }
    }
  }
  return undefined
}

/** As `nameProblem`, for a key of an object: data may have any name, unless text there is code. */
function isRefusedKey(key: string, value: unknown): boolean {
  if (FORBIDDEN_ATTRIBUTES.has(key.toLowerCase())) return true
  return typeof value === 'string' && (isHandlerName(key) || DIRECTIVE.test(key))
}

/** Props by which a component picks its tag, by convention: any other name may do so too. */
const TAG_PROPS = new Set(['as', 'component'])

/** Props whose text is shown, so a word that is also a tag is only a word. */
const TEXT_PROPS = new Set([
  'alt',
  'caption',
  'color',
  'description',
  'heading',
  'label',
  'lang',
  'language',
  'placeholder',
  'size',
  'summary',
  'text',
  'title',
])

/** Refused as a tag, yet common words for a format or a part of something. */
const COMMON_WORDS = new Set(['body', 'head', 'html'])

function isRefusedTagValue(name: string, value: string): boolean {
  const tag = localTagName(value).toLowerCase()
  if (!REFUSED_TAGS.has(tag) && !ANIMATION_TAGS.has(tag)) return false
  if (TAG_PROPS.has(name)) return true
  return !TEXT_PROPS.has(name) && !/^(?:aria|data)-/.test(name) && !COMMON_WORDS.has(tag)
}

/** Why a value is refused, going by the key it is under. */
function valueProblem(
  element: ElementFacts,
  { key, item: value, nested, inList }: Entry,
): Problem | undefined {
  const { authored, by } = element
  const lower = key.toLowerCase()
  const tagProp = TAG_PROPS.has(lower)
  if (key === 'constructor' && isRecord(value)) return ['An object in constructor', NOT_ALLOWED]
  if (key === 'children' && !nested && literalText(value) === undefined) {
    return ['An object in children', 'cannot be shown as text']
  }
  if (nested && lower === 'style') return styleProblem(key, value, element)
  if (tagProp && !nested && by === 'component' && !isTagName(value)) {
    return [key, 'must be the name of a tag']
  }
  if (typeof value !== 'string') return undefined

  // A list under any other name is a list of words.
  const mayPickTag = tagProp || (by !== 'browser' && !inList)
  const listed = !nested && element.listed?.(key, value) === true
  if (mayPickTag && !listed && isRefusedTagValue(lower, value.trim())) {
    return [
      `${key}=${quote(value)}`,
      `${NOT_ALLOWED}: a component could render that tag. The site can list the value in mdxAllow`,
    ]
  }
  if (lower === 'attributename' && isRefusedTarget(value)) {
    return [`Animating ${quote(value)}`, NOT_ALLOWED]
  }
  // A URL object names its scheme without the colon.
  const scheme = lower === 'protocol' ? scriptScheme(`${value}:`) : undefined
  if (scheme !== undefined) return [`The URL scheme "${scheme}:" in ${key}`, NOT_ALLOWED]
  if ((lower === 'id' || lower === 'name') && isReservedId(value, authored)) {
    return [`${key}=${quote(value)}`, `${NOT_ALLOWED}: scripts reserve names like it`]
  }
  if (lower === 'target' || lower === 'formtarget') {
    return isRefusedWindow(element, value)
      ? [`${key}=${quote(value)}`, `${NOT_ALLOWED}; use _blank or _self`]
      : undefined
  }
  if (lower === 'rel' && value.toLowerCase().split(/\s+/).includes('opener')) {
    return [`opener in ${key}`, `${NOT_ALLOWED}: the page it opens could navigate this one`]
  }
  return undefined
}

/** True unless React would throw on `value` as an element's type; a bare or numeric prop is no tag. */
function isTagName(value: unknown): boolean {
  if (typeof value === 'string') return /^[a-z][\w:.-]*$/i.test(value.trim())
  return typeof value !== 'object' || value === null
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

/**
 * An id becomes a global variable, which the scripts that start a page look up by these names. An
 * author can pick another id, so gets none led by `__`; a plugin's may be the slug of a heading such
 * as `__init__`, so only the frameworks' own are refused.
 */
function isReservedId(id: string, authored: boolean): boolean {
  if (authored && id.startsWith('__')) return true
  return /^(?:__[A-Z]|__(?:next|nuxt|remix|vite|webpack)|webpackChunk|TURBOPACK|dataLayer$)/.test(
    id,
  )
}

/** True unless a link opens in this page or a new one: `_top` is the editor around the preview. */
function isRefusedWindow({ by, authored }: ElementFacts, value: string): boolean {
  const target = withoutBlanks(value).toLowerCase()
  if (target === '_blank' || target === '_self' || target === '') return false
  // Elsewhere `target` may be an ordinary prop, such as a goal's.
  return target.startsWith('_') || (authored && by === 'browser')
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
      !(typeof item === 'string' && endsDeclaration(item)),
  )
  return valid ? style : undefined
}

/**
 * True for a value that would close its own declaration in server-rendered HTML and start another, or
 * that spells CSS with escapes. A semicolon in quotes or in `url(…)` does neither.
 */
function endsDeclaration(value: string): boolean {
  const bare = value.replace(/url\([^()]*\)|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'/gi, '')
  return /[;{}\\]/.test(bare)
}

const POSITIONS = new Set(['static', 'relative'])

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
    // A maths or diagram plugin lays its parts out with `absolute`.
    if (!POSITIONS.has(position) && !(position === 'absolute' && !element.authored)) {
      return [
        `position ${quote(String(item))} in ${name}`,
        `${NOT_ALLOWED}: it could cover the page`,
      ]
    }
  }
  return undefined
}
