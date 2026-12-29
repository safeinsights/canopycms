// Public server-side API for adopters. Every named re-export carries its own JSDoc, because
// TypeScript's propagation through `export { X } from './module'` is inconsistent across LSP
// versions and module-resolution modes and adopters would otherwise get no hover text. Follow the
// pattern for new top-level public re-exports (see DEVELOPING.md).

/**
 * The lower-level reader under `CanopyContext.read`: reads one entry from a branch as a user
 * the caller passes explicitly, checking that user's read access first except in a static
 * deployment or a build. See README.md, "Advanced: Using createContentReader Directly".
 */
export {
  createContentReader,
  type ContentReader,
  type ContentReaderOptions,
  type ContentReadMeta,
  type ContentReadResult,
  type ReadContentInput,
} from './content-reader'
export * from './services'
export * from './build-mode'
export * from './context'
export { operatingStrategy } from './operating-mode'
export * from './authorization/groups'

/**
 * One-call factory for a **build/admin** Canopy context, for standalone scripts outside a
 * Next.js request or build phase. Reads the filesystem as a synthetic admin user and bypasses
 * ALL branch/path ACLs — never use it in request-handling code. Full security note in the
 * source JSDoc.
 */
export { createBuildCanopy, type CreateBuildCanopyOptions } from './build-canopy'

/**
 * Resolve a CanopyUser for a request: loads internal groups from the settings workspace (the
 * single source of truth — never a content branch clone) and merges them into an auth-plugin
 * result via `authResultToCanopyUser`. Shared by the core HTTP handler and the Next.js SSR
 * wrapper so the "authenticate -> load groups -> merge" pipeline cannot drift between them.
 */
export { resolveCanopyUser, type ResolveCanopyUserDeps } from './resolve-canopy-user'
export * from './branch-workspace'
export * from './content-store'
export {
  loadCollectionMetaFiles,
  resolveCollectionReferences,
  watchCollectionMetaFiles,
  resolveSchema,
} from './schema'
export type { CollectionMeta, RootCollectionMeta } from './schema'

/**
 * Create a type-safe entry schema registry with runtime validation. Keys are the strings
 * `.collection.json` files reference via `entry.schema`; key them by entry-type name so
 * `EntryTypesFromRegistry<typeof yourRegistry>` derives `buildContentTree`'s `TEntryTypes` map.
 * Source JSDoc has the example and the full validation list.
 */
export { createEntrySchemaRegistry } from './entry-schema-registry'

/**
 * Validate that entry-schema references in `.collection.json` files exist in the registry —
 * at build time, so a stale reference fails there rather than at request time.
 */
export { validateEntrySchemaRegistry } from './entry-schema-registry'

/**
 * Derive a discriminated-union entry-type map from a registry value: pass
 * `typeof entrySchemaRegistry`. The registry must be keyed by entry-type name for the result
 * to plug straight into `buildContentTree`'s `TEntryTypes` generic.
 */
export type { EntryTypesFromRegistry } from './entry-schema'

/**
 * Resolve an entry's display title through the full fallback chain: a schema-marked `isTitle`
 * field, then `data.title`/`data.name`, then an entry-type label, then a humanized slug, then
 * `"Untitled"`. Search-document and index builders in particular need a title for every result
 * regardless of which field the schema uses.
 *
 * Client-safe (its only imports are types, erased at compile time), so it is exported from the
 * root `canopycms` entry as well as here, where build/admin scripts look for it.
 */
export { resolveEntryTitle } from './utils/title-field'

/** Generate a Canopy-format 12-character Base58 content ID. */
export { generateId } from './id'

/** Returns true if a string is a valid 12-character Base58 Canopy ID. */
export { isValidId } from './id'

/**
 * Build a hierarchical tree of content nodes from the schema and filesystem. Pass `TEntryTypes`
 * (typically `EntryTypesFromRegistry<typeof entrySchemaRegistry>`) for narrowed access to
 * `meta.indexEntry.data` after switching on `meta.entryType` in an `extract` callback.
 * `canopycms-next` adopters usually call `canopy.buildContentTree(...)` via
 * `getCanopyForBuild()` instead of the bare function.
 */
export { buildContentTree } from './content-tree'

export type {
  ContentTreeNode,
  BuildContentTreeOptions,
  ContentTreeExtractMeta,
  EntryTypeMap,
  DefaultEntryTypes,
} from './content-tree'

/**
 * `buildContentTree`'s default URL path builder: strips the `{contentRootName}/` prefix,
 * collapses an entry's `index` slug to its parent collection's path, and lowercases the result.
 * Call it from inside a custom `buildPath` rather than reimplementing it — the `buildPath`
 * option REPLACES the default outright, it does not compose with it.
 */
export { defaultBuildPath } from './content-tree'

/** List all content entries as a flat array. */
export { listEntries } from './content-listing'

export type { ListEntriesItem, ListEntriesOptions } from './content-listing'

/**
 * Parse a content filename `{type}.{slug}.{id}.{ext}` into `{ type, slug, id }`. `id` must be a
 * valid 12-character Base58 content ID (no ambiguous `0`, `O`, `I`, `l`) or the parse fails.
 * Pass `entryTypes` to also require `type` to match a known entry-type name. Full grammar in
 * the source JSDoc.
 */
export { parseTypedFilename } from './content-listing'

/**
 * Resolve a canopy entry-link to its URL. Pair with the field-walker variants
 * (`resolveEntryLinksInText`, `resolveEntryLinksInData`) when rendering MDX bodies or
 * frontmatter that may contain link tokens.
 */
export {
  resolveEntryUrl,
  resolveEntryLinksInText,
  resolveEntryLinksInData,
  extractEntryLinkIds,
} from './entry-link-resolver'

export type { EntryLinkUrlResolver } from './entry-link-resolver'

/**
 * The canonical URL for an entry from its logical path + slug, plus the shared "is this the
 * collection-index slug?" predicate that decides whether it collapses.
 */
export { computeEntryUrl, isIndexSlug } from './utils/entry-url'

/** Collect static paths for `generateStaticParams` / sitemap emission. */
export { collectStaticPaths } from './static'

export type { StaticPathEntry, CollectStaticPathsOptions } from './static'

/** Enumerate routable entries WITH their data — the input to sitemaps, feeds and search indexes. */
export { collectRoutableEntries } from './static'

export type { RoutableEntry, CollectRoutableEntriesOptions } from './static'

/**
 * Find every URL claimed by more than one entry — the check a production build already runs
 * and fails on. Exported so a content-integrity test can assert it directly instead of
 * hand-rolling the same scan over `listEntries`.
 */
export { findDuplicateUrlPaths } from './static'

export type { DuplicateUrlPath } from './static'

/**
 * Find every reference naming no entry — the check a production build runs and fails on unless
 * `danglingReferences: 'warn'`. Pass an unscoped `listEntries()`.
 */
export { findDanglingReferences } from './static'

export type { DanglingReference } from './static'

/**
 * SEO field extraction and URL shaping, framework-agnostic. `isNoindexEntry` is the single
 * predicate behind both `robots: noindex` and sitemap exclusion.
 */
export {
  DEFAULT_SEO_FIELD_NAMES,
  extractSeoFields,
  isNoindexEntry,
  isAbsoluteUrl,
  withTrailingSlash,
  resolveSeoUrl,
  stripTrailingSlashes,
} from './static'

export type {
  SeoFields,
  SeoFieldNames,
  SeoFieldLocation,
  SeoOgType,
  SeoTwitterCard,
  ExtractSeoFieldsOptions,
  ResolveSeoUrlOptions,
} from './static'

/**
 * The save-time markdown safety check, for a content test or a pre-merge script: code and unsafe
 * URLs in one entry's `markdown`/`mdx` fields and body, by field path. `fields` and `format` are the
 * entry type's; `data` holds the body under the schema's body field name; pass the config's
 * `mdxAllow` as `siteAllow`, or the result is not what the editor enforces.
 */
export { findMarkdownSafetyIssues } from './validation/markdown-safety'

export type { MarkdownSafetyFinding, MarkdownSafetyIssue } from './validation/markdown-safety'

/**
 * Start a chokidar-backed watcher for divergence between the dev working tree and the resolved
 * branch clone. Dev mode only.
 */
export { startDevContentWatcher } from './dev-content-watcher'

export type { StartDevContentWatcherOptions } from './dev-content-watcher'

/**
 * Instantiate the AssetStore configured by a site's `config.media`. Returns undefined when no
 * store applies: `media` unset with no `devAssetsDir` fallback, `adapter: 'local'` without
 * `directory` and no fallback, or `adapter: 'lfs'` (config literal kept, not yet implemented).
 */
export { createAssetStore } from './assets/factory'

/**
 * The five S3/local bucket-prefix strings (`asset-originals/`, `asset-staging/`, `asset-meta/`,
 * `assets/`, `assets/t/`). Exported so server-only consumers outside this package — notably the
 * lazy transform Lambda (`packages/canopycms-cdk/lambda/asset-transform`) — build and parse
 * asset keys through the same constants `S3AssetStore` uses rather than duplicating the strings.
 */
export { ASSET_PREFIXES, type AssetPrefixes } from './assets/keys'

/** Asset metadata sidecar shape (`asset-meta/{hash32}.json`), written by the finalize pipeline and read by `storeTransform`. */
export type { AssetMeta } from './assets/types'

/**
 * Parse the three path segments after `assets/t/` (`{directives}/{hash32}/{slug}.{ext}`) into a
 * validated `TransformDirectives` set, or a structured parse error, so the URL grammar is
 * defined in exactly one place.
 */
export { parseTransformPath } from './assets/transform-directives'

export type { ParsedTransformPath, ParseTransformPathResult } from './assets/transform-directives'

/**
 * Canonical string form of a `TransformDirectives` set — the cache key every transform output is
 * stored under (`assets/t/{formatDirectives(...)}/{hash32}/{slug}.{ext}`). Equivalent directive
 * sets (different key order or float formatting) always format to the same string.
 */
export { formatDirectives } from './assets/transform-directives'

/**
 * Parse `assets/t/` path segments and resolve them to the canonical spelling their output is
 * stored under, with directives re-parsed from that spelling. The lazy transform Lambda 301s a
 * non-canonical request to it; the authenticated raw route serves the canonical bytes.
 */
export { canonicalizeTransformPath } from './assets/transform-directives'

export type {
  CanonicalTransformPathResult,
  TransformWidthPolicy,
} from './assets/transform-directives'

/**
 * Apply a parsed `TransformDirectives` set to source image bytes with sharp:
 * resize/format/quality/crop, EXIF stripped on every re-encode, identity included. Server-only
 * (sharp); `storeTransform` below wraps it for every caller that stores the output.
 */
export { applyTransform } from './assets/transform'

export type { ApplyTransformInput, TransformResult } from './assets/transform'

/**
 * Compute the transform a canonical `assets/t/` path names and store it under that key: meta
 * lookup, raster-only, slug and ext checks, then `applyTransform`. Shared by the authenticated raw
 * route, `materialize-assets` and the lazy transform Lambda. A 404's `error` names hashes and
 * slugs, so a caller answering a browser replaces it.
 */
export { storeTransform, type StoreTransformResult } from './assets/materialize'

/** The `Cache-Control` every stored transform output carries: content-addressed, so immutable. */
export { TRANSFORM_CACHE_CONTROL } from './assets/materialize'

/** The object tag the lazy transform Lambda's outputs carry, which its `assets/t/` expiry filters on. */
export { LAZY_TRANSFORM_TAG } from './assets/materialize'

/**
 * Make every `assets/t/` key a build references exist in `store` (transforming only the missing
 * ones from the stored originals) and check every referenced svg/pdf key exists. Under an
 * `outputPrefix`, keys are written beneath it, and those production already stores are copied. A
 * release job that bundles its own tool calls this with a store from `createAssetStore` and gates
 * on the returned report; no site config is involved. Needs sharp only when something is missing.
 */
export { materializeAssets } from './assets/materialize'

/**
 * The live preview's asset prefix on the server: the signed-in raw route under a `basePath`, the
 * same-origin check every preview prefix passes, and the hook registering the request-scoped getter
 * `assetUrl` reads.
 * @internal `canopycms-next`'s preview page is their consumer.
 */
export { authenticatedAssetBase, readAssetBase } from './editor/raw-asset-base'
/** @internal */
export { setServerPreviewAssetBaseGetter } from './editor/preview-asset-base'

/** The asset store `createAssetStore` returns and `materializeAssets` takes. */
export type { AssetStore } from './assets/types'

/** What `AssetStore.presignPublicObjectRead` returns: the URL and how long it may be reused. */
export type { PresignedRead } from './assets/types'

/** What a create-only store write did: `created`, or `already-exists` (the stored object was kept). */
export type { CreateOnlyResult } from './assets/types'

/** Thrown by `materializeAssets` when sharp cannot load and keys are missing, so none can be produced. */
export { SharpUnavailableError } from './assets/materialize'

/**
 * Thrown by `materializeAssets` before any store request when `outputPrefix` is not a relative,
 * `/`-terminated run of `[A-Za-z0-9._-]` segments outside every canopy prefix.
 */
export { InvalidOutputPrefixError } from './assets/materialize'

/** The `schemaVersion` carried by every `MaterializeReport`. */
export { MATERIALIZE_REPORT_SCHEMA_VERSION } from './assets/materialize'

/** Options for `materializeAssets`: the store, the referenced keys, an output prefix, and concurrency/retry limits. */
export type { MaterializeOptions } from './assets/materialize'

/** What `materializeAssets` returns: a versioned summary and one result per key, sorted by key. */
export type { MaterializeReport } from './assets/materialize'

/** One key's outcome in a `MaterializeReport`: `existed`, `created`, `copied` or `failed` (`content` or `store`). */
export type { MaterializeResult } from './assets/materialize'

/** One key a build references, with the pages and output files that reference it. */
export type { MaterializeTarget } from './assets/materialize'

/**
 * Scan a static build's output for `/assets/…` URLs and write `canopy-asset-refs.json` into it.
 * Throws `AssetRefsError` for a URL no stored object can answer (non-canonical or malformed).
 */
export { collectAssetRefs, type CollectAssetRefsResult } from './build/asset-refs'

/** Read and validate a `canopy-asset-refs.json`; throws when it is unreadable or malformed. */
export { readAssetRefsFile } from './build/asset-refs'

/** Thrown by `collectAssetRefs`; `problems` lists each offending file and URL. */
export { AssetRefsError } from './build/asset-refs'

/** The shape of `canopy-asset-refs.json`: the transform and static keys a build references. */
export type { AssetRefsFile } from './build/asset-refs'
