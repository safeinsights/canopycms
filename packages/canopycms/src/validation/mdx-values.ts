/**
 * Reading what an MDX body holds without running it: literals from their syntax, and the scheme of a
 * URL. What may be done with either is `mdx-element-rules.ts`'s to say.
 */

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

/** Without the characters a browser, or a component's `trim()`, may drop. */
export const withoutBlanks = (text: string) =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u0020\u007f\s]/g, '')

/** The scheme of a URL an author may not use, if it has one. */
export function unsafeUrlScheme(url: string): string | undefined {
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
export function scriptScheme(value: string): string | undefined {
  const scheme = urlScheme(value)
  return scheme === 'javascript' || scheme === 'vbscript' ? scheme : undefined
}

/** Each URL a `srcset` names: the first token of every comma-separated candidate. */
export function srcsetUrls(value: string): string[] {
  return value
    .split(',')
    .map((candidate) => candidate.trim().split(/\s+/)[0] ?? '')
    .filter((url) => url !== '')
}

/** A literal as React children: its text, or undefined when it holds an object React cannot show. */
export function literalText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const parts = value.map(literalText)
    return parts.includes(undefined) ? undefined : parts.join('')
  }
  if (typeof value === 'object' && value !== null) return undefined
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

/** True for the blanks HTML ignores between elements. A no-break space is content. */
export const isBlankText = (text: string) => /^[\t\n\f\r ]*$/.test(text)
