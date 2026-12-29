/**
 * Framework-agnostic SEO field extraction and URL shaping.
 *
 * This module is pure: it maps an entry's raw data onto a neutral `SeoFields` shape and
 * resolves URLs. Framework adapters (e.g. canopycms-next's `entryToMetadata`) turn that shape
 * into their own metadata objects; nothing here imports a framework or a node built-in.
 *
 * The field names default to the recommended SEO field group — see `defineSeoFieldGroup` in
 * entry-schema.ts, which builds a schema group from these same names so the schema side and
 * the read side cannot drift.
 */

import { assetUrl, type AssetRef } from '../assets/asset-url'
import { isValidCropRect, type CropRect } from '../assets/transform-directives'
import {
  isAbsoluteUrl,
  joinUrlPrefix,
  stripTrailingSlashes,
  toSameOriginPath,
  withTrailingSlash,
} from '../utils/url-prefix'

/**
 * Re-exported so this module's public surface (and `canopycms/server`'s, via `static/index.ts`)
 * is unchanged by their move to `utils/url-prefix.ts` — where they now sit beside
 * `joinUrlPrefix`, the shared join that `assets/asset-url.ts` also needs and that must not
 * import anything under `static/`.
 */
export { isAbsoluteUrl, stripTrailingSlashes, withTrailingSlash }

/** og:type values covered by the recommended group. */
export type SeoOgType = 'website' | 'article' | 'profile'

/** twitter:card values covered by the recommended group. */
export type SeoTwitterCard = 'summary' | 'summary_large_image'

/** The neutral, framework-agnostic SEO shape. */
export interface SeoFields {
  title?: string
  description?: string
  ogImage?: string
  ogType?: SeoOgType
  canonical?: string
  noindex?: boolean
  twitterCard?: SeoTwitterCard
}

/** Entry field names backing each neutral field. */
export type SeoFieldNames = Record<keyof SeoFields, string>

/**
 * The recommended SEO field names. `defineSeoFieldGroup()` emits a schema group using exactly
 * these names, so an adopter who uses both ends needs no configuration at all.
 */
export const DEFAULT_SEO_FIELD_NAMES = {
  title: 'metaTitle',
  description: 'metaDescription',
  ogImage: 'ogImage',
  ogType: 'ogType',
  canonical: 'canonical',
  noindex: 'noindex',
  twitterCard: 'twitterCard',
} as const satisfies SeoFieldNames

export interface ExtractSeoFieldsOptions {
  /** Per-field name overrides (e.g. `{ title: 'seoTitle' }`). */
  fields?: Partial<SeoFieldNames>
  /**
   * Read the fields from a nested object under this key instead of from flat entry fields.
   * Pair with `defineSeoFieldGroup({ group: 'seo' })`, which nests the same fields under that
   * key in the content file. Omit for the flat (inline-group) convention, which is the default
   * on both ends.
   */
  group?: string
  /** Used when the entry has no meta title (typically the entry's own title/heading). */
  fallbackTitle?: string
  /** Used when the entry has no meta description. */
  fallbackDescription?: string
  /**
   * Used when the entry has no og:image (typically the entry's hero image): a URL, or an `image`
   * field's value, whose crop applies.
   */
  fallbackOgImage?: string | AssetRef
}

/** Just the parts of `ExtractSeoFieldsOptions` that locate the fields, with no fallbacks. */
export type SeoFieldLocation = Pick<ExtractSeoFieldsOptions, 'fields' | 'group'>

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/**
 * A non-empty trimmed string, or undefined.
 *
 * Empty is treated as UNSET, deliberately: CanopyCMS writes optional fields present-but-empty
 * rather than omitting them, so `metaTitle: ''` is what an untouched SEO group looks like on
 * disk. Treating it as a value would let a blank field beat the fallback title on every entry
 * whose author never opened the SEO section.
 */
const asText = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

const asFlag = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

/** A stored crop, or undefined for anything `assetUrl` could not put in a URL. */
const asCrop = (value: unknown): CropRect | undefined => {
  const rect = asRecord(value)
  const [x, y, w, h] = [rect?.x, rect?.y, rect?.w, rect?.h].map((n) =>
    typeof n === 'number' ? n : NaN,
  )
  return isValidCropRect(x, y, w, h) ? { x, y, w, h } : undefined
}

/**
 * An image URL from either convention: a plain string field, or an `image` field, whose value
 * is a structured `{ src, alt, ... }` object. Supporting both means switching the recommended
 * `ogImage` field to `type: 'image'` doesn't silently drop every OG image. A crop applies here as
 * it does on the page, so a card never shows what the editor cropped out.
 */
const asImageUrl = (value: unknown): string | undefined => {
  const text = asText(value)
  if (text) return text
  const image = asRecord(value)
  const src = asText(image?.src)
  const crop = asCrop(image?.crop)
  return src && crop ? assetUrl({ src, crop }) : src
}

const asOgType = (value: unknown): SeoOgType | undefined => {
  const text = asText(value)
  return text === 'website' || text === 'article' || text === 'profile' ? text : undefined
}

const asTwitterCard = (value: unknown): SeoTwitterCard | undefined => {
  const text = asText(value)
  return text === 'summary' || text === 'summary_large_image' ? text : undefined
}

/**
 * Map an entry's SEO fields onto the neutral shape.
 *
 * Entry data is `unknown` — every read is guarded, unknown enum values are dropped rather than
 * passed through, and non-object data (null, a string, an array) yields an all-undefined result
 * rather than throwing.
 */
export function extractSeoFields(
  entryData: unknown,
  opts: ExtractSeoFieldsOptions = {},
): SeoFields {
  const names: SeoFieldNames = { ...DEFAULT_SEO_FIELD_NAMES }
  // Only a real name overrides: `{ noindex: undefined }` (an unset env var, say) keeps the default.
  for (const [key, name] of Object.entries(opts.fields ?? {})) {
    if (typeof name === 'string' && name !== '') names[key as keyof SeoFieldNames] = name
  }
  const entry = asRecord(entryData)
  const source = opts.group ? asRecord(entry?.[opts.group]) : entry

  return {
    title: asText(source?.[names.title]) ?? asText(opts.fallbackTitle),
    description: asText(source?.[names.description]) ?? asText(opts.fallbackDescription),
    ogImage: asImageUrl(source?.[names.ogImage]) ?? asImageUrl(opts.fallbackOgImage),
    ogType: asOgType(source?.[names.ogType]),
    canonical: asText(source?.[names.canonical]),
    noindex: asFlag(source?.[names.noindex]),
    twitterCard: asTwitterCard(source?.[names.twitterCard]),
  }
}

/**
 * THE `noindex` predicate. Every surface that reads the flag routes through this one function,
 * with `opts` taken from `CanopyConfig.seo` (canopycms-next's free helpers take it as an
 * argument instead), rather than re-deriving it:
 *
 * - the page's own `robots: { index: false }` (canopycms-next's `entryToMetadata`),
 * - exclusion from the sitemap (canopycms-next's `generateContentSitemap`),
 * - exclusion from AI content (`ai/generate.ts`, unless `exclude.noindex: false`), and
 * - the marker on a reference picker's option (`ReferenceResolver.loadReferenceOptions`).
 *
 * One predicate at one configured location is the point. Derived separately, a `noindex` entry
 * stays advertised in one surface while correctly absent from another, and nothing warns.
 *
 * NOT applied to enumeration: `noindex` means "don't advertise this", not "don't build this".
 * `collectRoutableEntries` and `generateStaticParams` must still emit the entry, so its URL
 * resolves for anyone holding the link.
 */
export function isNoindexEntry(entryData: unknown, opts: SeoFieldLocation = {}): boolean {
  return extractSeoFields(entryData, opts).noindex === true
}

export interface ResolveSeoUrlOptions {
  /** Site origin (e.g. `https://example.com`). Trailing slashes are stripped. */
  siteUrl?: string
  /**
   * Emit site-relative paths with a trailing slash. CanopyCMS has no knowledge of your
   * framework's routing config, so this must be stated explicitly — see the note on
   * `generateContentSitemap`.
   */
  trailingSlash?: boolean
}

/**
 * Resolve a possibly-relative URL for public emission (canonical tag, sitemap URL, OG image).
 *
 * ORDER MATTERS — the absolute check runs FIRST. An absolute or protocol-relative value is a
 * deliberate off-site pointer (syndication, a partner-hosted copy, a CDN image) and passes
 * through verbatim; only a site-relative path gets trailing-slash normalization and the site
 * origin. Normalizing first turns `https://other.org/page` into
 * `<siteUrl>/https://other.org/page/`.
 *
 * With no `siteUrl`, a site-relative path is returned still relative (normalized), which is
 * what you want when the framework resolves relative metadata URLs itself.
 *
 * A NOT-absolute value is also run through `neutralizeImplicitOffOrigin` before normalization,
 * so a WHATWG-backslash-equivalent spelling that `isAbsoluteUrl` correctly declines to call
 * "absolute" (see its doc) can't still be read by a browser as protocol-relative once emitted.
 */
export function resolveSeoUrl(pathOrUrl: string, opts: ResolveSeoUrlOptions = {}): string {
  if (isAbsoluteUrl(pathOrUrl)) return pathOrUrl
  // Neutralize BEFORE the trailing-slash step, which is the order this has always run in:
  // `withTrailingSlash` inspects the last path segment, and a backslash-equivalent spelling
  // changes what that segment is.
  //
  // `toSameOriginPath`, not a bare `neutralizeImplicitOffOrigin`: neutralizing `/\evil.com//a`
  // yields `//a`, and handing THAT to `joinUrlPrefix` means its absolute-URL check reads it as a
  // protocol-relative pointer and returns it verbatim — dropping `siteUrl` and emitting an
  // off-origin canonical. See `toSameOriginPath`'s doc.
  const safePathOrUrl = toSameOriginPath(pathOrUrl)
  const normalized = opts.trailingSlash ? withTrailingSlash(safePathOrUrl) : safePathOrUrl
  return joinUrlPrefix(opts.siteUrl, normalized)
}
