/**
 * What no element of a rendered body may be, carry or hold, whoever made it. `elementProblems` is the
 * one place these rules live, and every route to an element calls it: a tag or component an author
 * writes (`mdx-node-policy.ts`, at save and render) and one a plugin makes (`mdx/`). An allowlist may
 * refuse more before it, never less after it.
 *
 * For a tag, whoever made it, this is a guarantee: nothing refused here reaches the page. For a
 * component it guarantees only what values reach its props, since it cannot know what the component
 * does with them. One that picks its element from a prop, or spreads props onto an element, is outside
 * the guarantee unless the site lists its props and their values in `mdxAllow`. The rules that judge
 * props as if spread onto a tag they name are defence in depth for that case. One that puts a prop
 * into raw HTML, a script or code it evaluates is outside it too, and no rule here can help; nor can
 * one for an address a component supplies itself.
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
  /** True for a prop the site says is only ever shown as text. */
  isText?: (name: string) => boolean
}

/** `text` on one line, without the characters that could start another or steer a terminal. */
export const onOneLine = (text: string) =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')

/** A value as a message shows it. */
export const quote = (value: string) =>
  JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value)

/** A name as a message shows it: every message about an element repeats its name. */
export const showName = (name: string) =>
  onOneLine(name.length > 60 ? `${name.slice(0, 60)}…` : name)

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
  const shown = `<${showName(tag)}>`
  if (!isComponentName(tag) && isRefusedElement(tag)) return [`${shown} is not allowed`]
  const problems: string[] = []
  for (const [name, value] of element.attributes) {
    const problem = attributeProblem(element, name, value)
    if (problem !== undefined) problems.push(`${problem[0]} on ${shown} ${problem[1]}`)
  }
  if (element.filled && !holdsContent(element)) {
    problems.push(`${shown} cannot hold content here`)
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
  if (name === 'children' && literalText(value) === undefined) {
    return ['An object in children', 'cannot be shown as text']
  }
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

/**
 * True for a value that is no text and can become none. Anything else can: React writes `['x()']` as
 * `x()`. A rule that turns on a value's type asks this, never whether the value is a string.
 */
const isInert = (value: unknown) =>
  value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number'

const isDirective = (name: string, value: unknown) =>
  !isInert(value) && DIRECTIVE.test(name) && !NOT_DIRECTIVES.test(name)

/** The namespaces HTML and SVG give a meaning to. Any other prefix belongs to some script. */
const NAMESPACED = /^(?:xlink|xml|xmlns):/i

/** Why no element may have an attribute or prop of this name with this value. */
function nameProblem(name: string, value: unknown, by: ElementFacts['by']): Problem | undefined {
  // `onSale` alone, or a number, is no handler.
  if (isHandlerName(name) && !isInert(value)) {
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
  if (!isUrlAttribute(name)) return undefined
  const urls = textsIn(value).flatMap((text) =>
    name.toLowerCase() === 'srcset' ? srcsetUrls(text) : [text],
  )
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

/**
 * The parts of a value a browser may read as a URL of their own. A component may pass any prop on as
 * an animation's list, so all of its text is read in parts.
 */
function urlParts({ by }: ElementFacts, name: string, value: string): string[] {
  const lower = name.toLowerCase()
  if (lower === 'srcset') return srcsetUrls(value)
  return by !== 'browser' || ANIMATED_VALUES.has(lower) ? value.split(';') : [value]
}

/** A value and the key it is under, which an item of a list shares. `nested`: inside an object. */
interface Entry {
  key: string
  item: unknown
  nested: boolean
  /** The prop it is all inside. */
  prop: string
}

/** The first thing wrong with a value, or with anything inside it. */
function walk(element: ElementFacts, name: string, value: unknown): Problem | undefined {
  const pending: Entry[] = [{ key: name, item: value, nested: false, prop: name }]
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
        ? urlParts(element, key, item)
        : []),
      ...(nested ? [key] : []),
    ]
    const scheme = texts.map(scriptScheme).find((found) => found !== undefined)
    if (scheme !== undefined) return [`The URL scheme "${scheme}:" in ${name}`, NOT_ALLOWED]
    if (Array.isArray(item)) {
      for (const child of item) pending.push({ key, item: child, nested, prop: name })
    } else if (isRecord(item)) {
      for (const [inner, child] of Object.entries(item)) {
        pending.push({ key: inner, item: child, nested: true, prop: name })
      }
    }
  }
  return undefined
}

/** As `nameProblem`, for a key of an object: data may have any name, unless its value is code. */
function isRefusedKey(key: string, value: unknown): boolean {
  if (FORBIDDEN_ATTRIBUTES.has(key.toLowerCase())) return true
  // Shorthand for a bound attribute or a handler, in Alpine and Vue.
  if (/^[@:]/.test(key) && !isInert(value)) return true
  return isDirective(key, value) || (isHandlerName(key) && !isInert(value))
}

/** Props that by convention name the tag to render, so a word there is never just a word. */
const TAG_PROPS = new Set(['as', 'component'])

/** Tags that run or load what they hold, whatever else is on them. */
const ACTIVE_TAGS = new Set(['iframe', 'plaintext', 'script', 'style'])

/**
 * Tags that do nothing alone, and are common words: `variant="base"` passes. What makes one act is an
 * address, or for a form its action. A component may give that any name, repeat it or nest it, so the
 * word is refused beside anything that can lead off the site, wherever on the element that is. What
 * is between the tags is not read, nor an address a component puts together from parts.
 */
const TAGS_THAT_LOAD = new Set([
  'base',
  'embed',
  'fencedframe',
  'form',
  'frame',
  'meta',
  'object',
  'portal',
])

/**
 * `link` is commoner still (`variant="link" href="…"`), and loads something only with one of these as
 * its `rel`, by whatever name. Those that are ordinary words, `icon` or `manifest`, load nothing a
 * picture could not, and are refused in `rel` itself. The animation tags need no entry: every value on a component is
 * checked for what they could do with it.
 */
const LOADING_RELS =
  /(?:^|\s)(?:stylesheet|(?:module)?preload|prefetch|prerender|preconnect|dns-prefetch|compression-dictionary)(?:\s|$)/i

/** A host or file name in any script, or an IP address, and what may follow it. */
const HOST =
  /^\s*(?:[^\s./\\]+(?:\.[^\s./\\]+)*\.(?:[\p{L}\p{M}]{2,}|xn--[a-z\d-]+)\.?|\d+(?:\.\d+){3}|\[(?=[^\]]*:)[\da-f:.]+\])(?:[:/?#\\]\S*)?$/iu

/** The other dots a browser reads in a host name. */
const DOTS = /[。．｡]|%2e/gi

/**
 * True for text that can lead a browser off the site, by a scheme, two slashes or a host name. One
 * plain word or a path cannot, and `Note: this` is prose. The scheme may follow a refresh's delay,
 * or end an item of a list, which React joins. A browser drops control characters first.
 */
function leavesSite(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  const read = text.replace(/[\u0000-\u001f]/g, '')
  return (
    /[\\/]{2}|[a-z+.-]:[^ ]|(?:^|[^a-z])(?:https?|wss?|ftp):/i.test(read) ||
    /(?:^|[^a-z])data: *(?:[\w.+-]+\/|[;,])/i.test(read) ||
    // Only a text of one word is a host, and the pattern is slow to give up on any other.
    (!/\S\s+\S/.test(read) && HOST.test(read.trim().replace(DOTS, '.')))
  )
}

/** The same, or a path. The key of an object, such as `km/h`, is no path. */
const isAddress = (text: string, key: string) =>
  leavesSite(text) || (key !== '' && /[\\/]|^\s*(?:\.|%2e){1,2}\s*$/i.test(text))

/** Names that say a prop is a tag. */
const TAG_LIKE_NAME = /^(?:as|component|el|element|renderas)$|tag(?:name)?$/i

/** React 19 gives the page's own `<html>`, `<head>` and `<body>` what is put in one so spelt. */
const PAGE_TAGS = new Set(['body', 'head', 'html'])

/** Names that may be a tag's, for those three only: anywhere else they are ordinary words. */
const isPageTagProp = (name: string) => TAG_LIKE_NAME.test(name) || /^(?:size|type)$/i.test(name)

/** Every text in a value: itself, a list's items, and an object's values, to any depth. */
function textsIn(value: unknown): string[] {
  const texts: string[] = []
  const pending: unknown[] = [value]
  for (const item of pending) {
    if (typeof item === 'string') texts.push(item)
    else if (Array.isArray(item)) for (const child of item) pending.push(child)
    else if (isRecord(item)) for (const child of Object.values(item)) pending.push(child)
  }
  return texts
}

/** True when any text on the element fits, under any name. Repeated attributes all count. */
const someText = ({ attributes }: ElementFacts, fits: (text: string) => boolean) =>
  attributes.some(([, value]) => textsIn(value).some(fits))

/** `answer` for an element and a question, worked out once: a long list may ask it for every item. */
const answers = new WeakMap<ElementFacts, Map<string, boolean>>()
function once(element: ElementFacts, question: string, answer: () => boolean): boolean {
  const known = answers.get(element) ?? new Map<string, boolean>()
  answers.set(element, known)
  const found = known.get(question) ?? answer()
  known.set(question, found)
  return found
}

/** True when some text on the element fits, asked once for each question. A class list never does. */
const someAddress = (
  element: ElementFacts,
  question: string,
  fits: (text: string, key: string) => boolean,
) =>
  once(element, question, () =>
    namedTexts(element).some(({ key, text }) => !/^class(?:name)?$/i.test(key) && fits(text, key)),
  )

/** Each text on the element with the name it is under, and each key of an object as one. */
function namedTexts({ attributes }: ElementFacts): Array<{ key: string; text: string }> {
  const texts: Array<{ key: string; text: string }> = []
  const pending: Array<readonly [string, unknown]> = [...attributes]
  for (const [key, value] of pending) {
    if (typeof value === 'string') texts.push({ key, text: value })
    else if (Array.isArray(value)) for (const item of value) pending.push([key, item])
    else if (isRecord(value)) {
      for (const entry of Object.entries(value)) {
        texts.push({ key: '', text: entry[0] })
        pending.push(entry)
      }
    }
  }
  return texts
}

/** True when an attribute, or a key at any depth inside one, has this name. */
const hasName = (element: ElementFacts, name: string) =>
  once(element, `the name ${name}`, () => findName(element, name))

function findName({ attributes }: ElementFacts, name: string): boolean {
  const pending: Array<readonly [string, unknown]> = [...attributes]
  for (const [key, value] of pending) {
    if (key.toLowerCase() === name) return true
    if (Array.isArray(value)) for (const item of value) pending.push(['', item])
    else if (isRecord(value)) for (const entry of Object.entries(value)) pending.push(entry)
  }
  return false
}

const hasHost = (element: ElementFacts) => hasName(element, 'host') || hasName(element, 'hostname')

const hasAddress = (element: ElementFacts) =>
  someAddress(element, 'an address', isAddress) || hasHost(element)

const canLeave = (element: ElementFacts) =>
  someAddress(element, 'a way out', leavesSite) || hasHost(element)

/** Where each of these takes its address: there, a path on the site is enough to act. */
const OWN_ADDRESS: Partial<Record<string, string>> = {
  embed: 'src',
  fencedframe: 'src',
  form: 'action',
  frame: 'src',
  object: 'data',
  portal: 'src',
}

/** What a `<meta>` may set for the page without an address. */
const PAGE_RULES =
  /^\s*(?:referrer|refresh|default-style|content-security-policy(?:-report-only)?)\s*$/i

/** True when the element has something a tag of this name could load or send. */
const canAct = (element: ElementFacts, word: string) =>
  (word === 'link' || TAGS_THAT_LOAD.has(word)) && once(element, word, () => actsAs(element, word))

function actsAs(element: ElementFacts, word: string): boolean {
  if (word === 'link') return someText(element, (text) => LOADING_RELS.test(text))
  if (word === 'meta' && someText(element, (text) => PAGE_RULES.test(text))) return true
  // These two act on words alone: a window for every link, and a rule for the whole page.
  const wordy = word === 'base' ? 'target' : word === 'meta' ? 'content' : undefined
  if (wordy !== undefined && hasName(element, wordy)) return true
  const own = OWN_ADDRESS[word]
  const ownPath = (text: string, key: string) => key.toLowerCase() === own && isAddress(text, key)
  return canLeave(element) || (own !== undefined && someAddress(element, `a ${own}`, ownPath))
}

/**
 * Why a word may not be in a component's props: it names a tag the component could render. No prop
 * name is exempt, and neither is an item of a list or a key of an object. The site can answer for a
 * value by listing it in `mdxAllow`.
 */
function tagWordProblem(
  element: ElementFacts,
  { key, item, nested, prop }: Entry,
): Problem | undefined {
  const tagProp = TAG_PROPS.has(key.toLowerCase())
  if (element.by === 'browser' && !tagProp) return undefined
  if (element.isText?.(prop) === true) return undefined
  // A component for `h2` or `a` gets what markdown and plugins set there: slugs, addresses, titles.
  if (element.by === 'component for a tag' && !TAG_LIKE_NAME.test(key)) return undefined
  // Any object key may name a tag too, and its value is then what the tag holds.
  const keyTag = localTagName(key.trim()).toLowerCase()
  const keyActs = isActiveTag(keyTag) ? keyTag !== 'style' : canAct(element, keyTag)
  if (nested && !isInert(item) && keyActs) return [`The key ${key}`, NESTED_TAG_WORD]
  if (typeof item !== 'string' || (!nested && element.listed?.(key, item) === true))
    return undefined
  const word = localTagName(item.trim()).toLowerCase()
  const refused = tagProp
    ? REFUSED_TAGS.has(word) || ANIMATION_TAGS.has(word)
    : isActiveTag(word) ||
      (PAGE_TAGS.has(item.trim()) && isPageTagProp(key)) ||
      canAct(element, word)
  if (!refused) return undefined
  return [`${key}=${quote(item)}`, nested ? NESTED_TAG_WORD : TAG_WORD]
}

const isActiveTag = (word: string) => ACTIVE_TAGS.has(word.toLowerCase())

const SITE_CAN_LIST = 'The site can list the value in mdxAllow.propValues'
const COULD_RENDER = `${NOT_ALLOWED}: a component could render that tag. Reword it, or the site can`
const NESTED_TAG_WORD = `${COULD_RENDER} set the prop to 'text' in mdxAllow.propValues if it is only shown`
const TAG_WORD = `${COULD_RENDER} list the value in mdxAllow.propValues, or set the prop to 'text' there if it is only shown`

/** Attributes by which a click acts on a control named by its id. */
const REMOTE_CONTROLS = new Set(['for', 'form', 'htmlfor'])

/** Why a value is refused, going by the key it is under. */
function valueProblem(
  element: ElementFacts,
  { key, item: value, nested, prop }: Entry,
): Problem | undefined {
  const { authored, by } = element
  const lower = key.toLowerCase()
  const tagProp = TAG_PROPS.has(lower)
  // The site says what the prop takes, or that it is only shown.
  const answered =
    element.isText?.(prop) === true ||
    (!nested && typeof value === 'string' && element.listed?.(key, value) === true)
  if (key === 'constructor' && isRecord(value)) return ['An object in constructor', NOT_ALLOWED]
  if (nested && lower === 'style' && !isInert(value)) {
    // React takes an object there, and text would make it throw.
    const declares = typeof value === 'string' && !/^[\w -]*$/.test(value)
    return key === 'style' && !declares
      ? styleProblem(key, value, element)
      : [key, 'must be an object of CSS']
  }
  if (tagProp && !nested && by === 'component' && !answered && !isTagName(value)) {
    return [key, `must be the name of a tag. ${SITE_CAN_LIST}, or set the prop to 'text' there`]
  }
  if (typeof value !== 'string') return undefined

  if (REMOTE_CONTROLS.has(lower) && by !== 'browser' && !answered) {
    return [
      key,
      `${NOT_ALLOWED}: it could work a form or a button elsewhere on the page. ${SITE_CAN_LIST}`,
    ]
  }
  if (lower === 'attributename' && isRefusedTarget(value)) {
    return [`Animating ${quote(value)}`, NOT_ALLOWED]
  }
  // A URL object names its scheme without the colon.
  const scheme = lower === 'protocol' ? scriptScheme(`${value}:`) : undefined
  if (scheme !== undefined) return [`The URL scheme "${scheme}:" in ${key}`, NOT_ALLOWED]
  const reserved = `${NOT_ALLOWED}: scripts reserve names like it`
  if (lower === 'id' && isReservedId(value, authored)) return [`${key}=${quote(value)}`, reserved]
  if (lower === 'name' && !answered) {
    const taken = RESERVED_ID.test(value) || DOCUMENT_MEMBERS.has(value)
    if (taken || (!nested && isPictureName(element, value))) {
      return [`${key}=${quote(value)}`, `${reserved}. ${SITE_CAN_LIST}`]
    }
  }
  // `hast-util-to-jsx-runtime` writes a cell's as its style.
  if (lower === 'align' && by !== 'component' && !/^[\w -]*$/.test(value)) {
    return [`${key}=${quote(value)}`, NOT_ALLOWED]
  }
  // No ordinary word, so refused under any name a component may map to a link's target.
  const leaves = by !== 'browser' && /^_(?:top|parent|unfencedtop)$/i.test(withoutBlanks(value))
  if (leaves || (lower === 'target' && isRefusedWindow(element, value))) {
    return [
      `${key}=${quote(value)}`,
      `${NOT_ALLOWED}: a named window can be the editor's. Use _blank or _self`,
    ]
  }
  if (lower === 'referrerpolicy' && /unsafe-url/i.test(value)) {
    return [`${key}=${quote(value)}`, `${NOT_ALLOWED}: it sends this page's address elsewhere`]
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

/** Members of `document` that React or a page's start uses. A `name` on an image takes their place. */
const DOCUMENT_MEMBERS = new Set([
  'activeElement',
  'addEventListener',
  'createComment',
  'createDocumentFragment',
  'createElement',
  'createElementNS',
  'createTextNode',
  'createTreeWalker',
  'currentScript',
  'defaultView',
  'documentElement',
  'getElementById',
  'implementation',
  'nodeType',
  'ownerDocument',
  'adoptNode',
  'adoptedStyleSheets',
  'appendChild',
  'baseURI',
  'childNodes',
  'cloneNode',
  'compatMode',
  'createEvent',
  'createRange',
  'dispatchEvent',
  'elementFromPoint',
  'elementsFromPoint',
  'execCommand',
  'firstChild',
  'firstElementChild',
  'fullscreenElement',
  'getElementsByClassName',
  'getElementsByName',
  'getElementsByTagName',
  'getRootNode',
  'getSelection',
  'hasFocus',
  'importNode',
  'insertBefore',
  'lastChild',
  'lastElementChild',
  'nodeName',
  'parentNode',
  'removeChild',
  'replaceChild',
  'scrollingElement',
  'startViewTransition',
  'styleSheets',
  'textContent',
  'visibilityState',
  'querySelector',
  'querySelectorAll',
  'readyState',
  'removeEventListener',
])

/**
 * More of them, which are ordinary words: an icon may be called `cookie`. Only a picture's name takes
 * their place, so they are refused on one, and on a component beside an address.
 */
const DOCUMENT_WORDS = new Set([
  'URL',
  'all',
  'anchors',
  'append',
  'applets',
  'body',
  'characterSet',
  'children',
  'close',
  'contains',
  'cookie',
  'dir',
  'domain',
  'embeds',
  'evaluate',
  'fonts',
  'forms',
  'head',
  'hidden',
  'images',
  'links',
  'open',
  'plugins',
  'prepend',
  'referrer',
  'scripts',
  'title',
  'write',
  'writeln',
])

function isPictureName(element: ElementFacts, name: string): boolean {
  if (!DOCUMENT_WORDS.has(name)) return false
  if (localTagName(element.tag).toLowerCase() === 'img') return true
  return element.by === 'component' && (hasAddress(element) || hasName(element, 'src'))
}

/**
 * An id becomes a global variable, and a name a member of `document`. An author can pick another, so
 * gets none led by `__`. A plugin's may be the slug of a heading, such as `__init__` or `gtag`, which
 * as its usual script declares a function no id can stand in for.
 */
function isReservedId(id: string, authored: boolean): boolean {
  return authored
    ? id.startsWith('__') || RESERVED_ID.test(id)
    : id !== 'gtag' && RESERVED_ID.test(id)
}

/** True unless a link opens in this page or a new one: `_top` is the editor around the preview. */
function isRefusedWindow(element: ElementFacts, value: string): boolean {
  const { by } = element
  const target = withoutBlanks(value).toLowerCase()
  if (target === '_blank' || target === '_self' || target === '') return false
  // With no address beside it, a component's `target` may be an ordinary prop, such as a goal's.
  return by === 'browser' || hasAddress(element)
}

/** Names a browser's style object has that are not CSS, on some of which assigning throws. */
const NOT_CSS = /^(?:length|item|cssRules|cssText|parentRule|(?:get|set|remove)Property.*)$/

/** The CSS parser's time grows with the square of this, and no style needs as much. */
const MAX_STYLE = 5_000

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
    // Save reads each line ending as one character, so this counts it as one too.
    if (value.replace(/\r\n/g, '\n').length > MAX_STYLE) return undefined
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
  /^(?:url\([ \t]*(?:(?:[^"'()\s\\]+|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*')[ \t]*)?\)|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'|(?!url\(|\/\*)[^"';{}\\])*$/i.test(
    value,
  )

/** Any other keeps its place as the page scrolls. */
const POSITIONS = new Set(['absolute', 'relative', 'static'])

function styleProblem(name: string, value: unknown, element: ElementFacts): Problem | undefined {
  if (value === null || (typeof value === 'boolean' && element.by === 'component')) return undefined
  const style = readStyle(value, element)
  if (style === undefined) return [name, 'is not valid CSS, or is too long']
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
