/**
 * What an MDX body may hold, as `markdown-safety.ts` enforces it and as config validation and
 * the editor read it. Dependency-free, so config schemas and the client bundle can import it
 * without the MDX parser.
 *
 * An `MdxAllowlist` only narrows the base policy: a tag outside `SAFE_HTML_TAGS`, a name that is
 * not a component, and a prop the base policy refuses are config errors, and every base rule
 * still runs on what the allowlist accepts.
 */

import type {
  ContentFormat,
  FieldConfig,
  MarkdownFieldConfig,
  MdxAllowlist,
  MdxPropAllow,
  MdxPropValues,
} from '../config/types'

/** HTML tags an MDX body may use: content elements whose attributes carry no code. */
export const SAFE_HTML_TAGS: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'address',
  'article',
  'aside',
  'audio',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'main',
  'mark',
  'nav',
  'ol',
  'p',
  'picture',
  'pre',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'section',
  'small',
  'source',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'track',
  'u',
  'ul',
  'var',
  'video',
  'wbr',
])

/**
 * A JSX name MDX resolves from the site's components rather than rendering as an HTML tag. A name
 * led by `_` or `$` could name one of MDX's own bindings, as could the two below.
 */
const COMPONENT_NAME = /^[A-Z][\w$]*$/
const MDX_BINDINGS = new Set(['MDXContent', 'MDXLayout'])

export function isComponentName(name: string): boolean {
  return COMPONENT_NAME.test(name) && !MDX_BINDINGS.has(name)
}

/**
 * Attribute names, lower-cased, that put markup or a document into the page, or set the
 * prototype of the props a component is given. React 19 sets `innerHTML` and `outerHTML` on a
 * custom element as properties.
 */
export const FORBIDDEN_ATTRIBUTES: ReadonlySet<string> = new Set([
  '__proto__',
  'http-equiv',
  'httpequiv',
  'dangerouslysetinnerhtml',
  'innerhtml',
  'outerhtml',
  'srcdoc',
  // A button with one of these sends a form anywhere on the page where it says.
  'formaction',
  'formenctype',
  'formmethod',
  'formtarget',
  // These open what is above the page, whatever contains the body.
  'popovertarget',
  'popovertargetaction',
  'commandfor',
  'interestfor',
])

/** Tags that run code, load a document, take the page's input or change the page around them. */
export const REFUSED_TAGS: ReadonlySet<string> = new Set([
  'applet',
  'base',
  'body',
  'embed',
  'fencedframe',
  'form',
  'frame',
  'frameset',
  'head',
  'html',
  'iframe',
  'link',
  'meta',
  'object',
  'plaintext',
  'portal',
  'script',
  'style',
])

/** SVG animation elements, which change what other elements do. */
export const ANIMATION_TAGS: ReadonlySet<string> = new Set([
  'animate',
  'animatecolor',
  'animatemotion',
  'animatetransform',
  'discard',
  'set',
])

/** `script` for `svg:script`, which a browser runs as one inside an `<svg>`. */
export const localTagName = (tag: string) => tag.slice(tag.lastIndexOf(':') + 1)

/** English words that begin like a handler. Anything else that does is taken for one. */
const NOT_HANDLERS =
  /^(?:on|once|online|ongoing|only|only[A-Z]\w*|onboarding|onset|onsite|onstage|onto|ontology|onward|onwards|one|one[A-Z]\w*)$/

/**
 * True for a name a browser or React could take for an event handler, in any case. HTML ignores
 * case, so `oneRror` is `onerror`: `one…` is a word only where no event's name could follow.
 */
export function isHandlerName(name: string): boolean {
  if (!/^on/i.test(name)) return false
  return !NOT_HANDLERS.test(name) || /^one[mnrvx]/i.test(name)
}

/**
 * A component prop the base policy always refuses: an event handler (while `online` stays a plain
 * prop), one in `FORBIDDEN_ATTRIBUTES`, or `is`, which makes React 18 write the props beside it
 * onto a tag unchecked.
 */
export function isRefusedComponentProp(name: string): boolean {
  return isHandlerName(name) || name === 'is' || FORBIDDEN_ATTRIBUTES.has(name.toLowerCase())
}

/**
 * An allowlist with the defaults filled in. `components` undefined: any component; a component's
 * props undefined: any prop.
 */
export interface ResolvedMdxAllowlist {
  /** Values listed for a component's prop without narrowing anything else. */
  propValues: ReadonlyMap<string, ReadonlyMap<string, MdxPropValues>>
  components: ReadonlyMap<string, ReadonlyMap<string, MdxPropAllow> | undefined> | undefined
  htmlTags: ReadonlySet<string>
  expressions: boolean
  fragments: boolean
}

/**
 * A string two allowlists share only if they accept the same MDX. Two spellings of one allowlist
 * (value order, the full tag set listed out) can differ, which only ever refuses keeping content.
 */
export function allowlistIdentity(allow: ResolvedMdxAllowlist): string {
  const components =
    allow.components === undefined
      ? null
      : [...allow.components]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, props]) => [
            name,
            props === undefined
              ? null
              : [...props].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ])
  const htmlTags = allow.htmlTags === SAFE_HTML_TAGS ? null : [...allow.htmlTags].sort()
  const propValues = [...allow.propValues].map(([name, props]) => [name, [...props].sort()]).sort()
  return JSON.stringify([components, htmlTags, allow.expressions, allow.fragments, propValues])
}

/**
 * Each key the field sets replaces the site's; a key neither sets keeps the base policy. `propValues`
 * alone is merged, prop by prop: a list lost to another component's would leave a prop open.
 */
export function resolveMdxAllowlist(
  field: MdxAllowlist | undefined,
  site: MdxAllowlist | undefined,
): ResolvedMdxAllowlist {
  const components = field?.components ?? site?.components
  const htmlTags = field?.htmlTags ?? site?.htmlTags
  const propValues = new Map<string, Map<string, MdxPropValues>>()
  for (const source of [site?.propValues, field?.propValues]) {
    for (const [name, props] of Object.entries(source ?? {})) {
      propValues.set(name, new Map([...(propValues.get(name) ?? []), ...Object.entries(props)]))
    }
  }
  return {
    components:
      components === undefined
        ? undefined
        : new Map(
            Object.entries(components).map(([name, { props }]) => [
              name,
              props === undefined ? undefined : new Map(Object.entries(props)),
            ]),
          ),
    propValues,
    htmlTags: htmlTags === undefined ? SAFE_HTML_TAGS : new Set(htmlTags),
    expressions: field?.expressions ?? site?.expressions ?? true,
    fragments: field?.fragments ?? site?.fragments ?? true,
  }
}

export function isMarkdownField(field: FieldConfig): field is MarkdownFieldConfig {
  return field.type === 'markdown' || field.type === 'mdx'
}

/** How a field's content is checked: as markdown or MDX, and what MDX it accepts. */
export interface MarkdownPolicy {
  dialect: 'md' | 'mdx'
  allow: ResolvedMdxAllowlist
}

/**
 * The policy the server enforces and the editor follows, or undefined for an `executable` field. A
 * field is MDX when typed `mdx` or set `renderAs: 'mdx'`. An entry's body (`bodyFormat` given, its
 * field possibly undeclared) follows the entry instead: MDX in an `mdx` entry, and in an `md` entry
 * only with `renderAs: 'mdx'`, since a site renders an `md` file as markdown.
 */
export function markdownPolicyOf(
  field: MarkdownFieldConfig | undefined,
  site: MdxAllowlist | undefined,
  bodyFormat?: ContentFormat,
): MarkdownPolicy | undefined {
  if (field?.executable === true) return undefined
  const mdx =
    bodyFormat === undefined
      ? field?.type === 'mdx' || field?.renderAs === 'mdx'
      : bodyFormat === 'mdx' || field?.renderAs === 'mdx'
  return { dialect: mdx ? 'mdx' : 'md', allow: resolveMdxAllowlist(field?.mdxAllow, site) }
}

/**
 * Why a markdown or mdx field's `renderAs`, `mdxAllow` and `executable` contradict each other, or
 * undefined. An allowlist that cannot apply would look like protection it is not.
 */
export function markdownFieldOptionsError(field: MarkdownFieldConfig): string | undefined {
  const renderAs: unknown = field.renderAs
  if (renderAs !== undefined && renderAs !== 'mdx') {
    return `Field "${field.name}": renderAs must be 'mdx'`
  }
  if (renderAs !== undefined && field.type === 'mdx') {
    return `Field "${field.name}": renderAs applies only to markdown fields`
  }
  if (field.mdxAllow === undefined) return undefined
  if (field.executable === true) {
    return `Field "${field.name}": mdxAllow has no effect with executable: true, which turns the check off`
  }
  if (field.type === 'markdown' && field.renderAs !== 'mdx') {
    return `Field "${field.name}": mdxAllow applies to MDX; set renderAs: 'mdx' on a markdown field the site renders as MDX`
  }
  return undefined
}
