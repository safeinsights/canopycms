/**
 * Shared content-listing utilities used by both the entries API and the content tree builder.
 */

import fs from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import path from 'node:path'

import matter from 'gray-matter'
import { parse as yamlParse } from 'yaml'

import type { ContentFormat, FlatSchemaItem, EntryTypeConfig, EntrySchema } from './config'
import { findBodyFieldName } from './utils/body-field'
import { entryAsRead } from './utils/calendar-day'
import { computeEntryUrl } from './utils/entry-url'
import { asRecord, getFormatExtension } from './utils/format'
import { resolveCollectionPath, toLogicalCollectionPath } from './content-id-index'
import { entryLogicalPath, validateAndNormalizePath } from './paths'
import { resolveLogicalPath } from './paths/resolve'
import { isNotFoundError, getErrorMessage } from './utils/error'
import { isUnlinkedWithin, openRegularFile } from './utils/contained-file'
import { createDebugLogger } from './utils/debug'
import type { LogicalPath, PhysicalPath, Slug, ContentId } from './paths/types'
import {
  ContentStore,
  ContentStoreError,
  createReferenceResolveCache,
  type ReferenceResolveCache,
  type ReferenceTargetAccess,
} from './content-store'
import { isBuildMode } from './build-mode'

const log = createDebugLogger({ prefix: 'ContentListing' })

/** An entry listing item with raw filesystem data; no API-specific fields like canEdit. */
export interface CollectionListItem {
  logicalPath: LogicalPath
  contentId: ContentId
  slug: Slug
  collectionPath: LogicalPath
  collectionName: string
  format: ContentFormat
  entryType: string
  physicalPath: PhysicalPath
  /** Raw entry data (frontmatter + body for md/mdx, parsed data for json/yaml) */
  data: Record<string, unknown>
  updatedAt?: string
}

/** Validate and normalize `target` under `root`; throws ContentStoreError on a traversal. */
const normalizePath = (root: string, target: string): string => {
  const result = validateAndNormalizePath(root, target)
  if (!result.valid) {
    throw new ContentStoreError(result.error || 'Path traversal detected', 'VALIDATION')
  }
  return result.normalizedPath!
}

/**
 * Parse an entry file's text into its data and, for md/mdx, its markdown content apart, as
 * `ContentStore.read` shapes a document. Throws on text that does not parse.
 */
export const parseEntryParts = (
  raw: string,
  format: ContentFormat,
): { data: Record<string, unknown>; body?: string } => {
  if (format === 'json') return { data: asRecord(JSON.parse(raw)) }
  if (format === 'yaml') return { data: asRecord(yamlParse(raw)) }
  // Read-only here, and the result is copied immediately below before anything
  // is written into it -- see that comment for the hazard being avoided.
  // eslint-disable-next-line no-restricted-syntax
  const parsed = matter(raw)
  // A copy, never gray-matter's own object. gray-matter keeps a PROCESS-GLOBAL cache keyed by
  // file content and hands every caller the same `data` object instance, so writing the body
  // into it in place wrote it into a shared object that later, unrelated `matter()` calls then
  // saw as frontmatter: listing a collection containing an md entry poisoned the cache, and a
  // reference resolution to that same entry (through `ContentStore.read()`, whose md branch
  // calls `matter()` again) returned the body as a frontmatter field -- one entry with two
  // shapes, decided by unrelated listing scope.
  return { data: { ...((parsed.data as Record<string, unknown>) ?? {}) }, body: parsed.content }
}

/**
 * Parse an entry file's text. For md/mdx: frontmatter fields plus the body content under
 * `bodyFieldName` (defaults to `'body'`); for json/yaml, the parsed object. Throws on text
 * that does not parse.
 */
export const parseEntryData = (
  raw: string,
  format: ContentFormat,
  bodyFieldName = 'body',
): Record<string, unknown> => {
  const { data, body } = parseEntryParts(raw, format)
  if (body) data[bodyFieldName] = body
  return data
}

/**
 * Read entry data from a file, parsed by {@link parseEntryData}. Returns an empty object on
 * read/parse failure.
 */
const readEntryData = async (
  filePath: string,
  format: ContentFormat,
  bodyFieldName = 'body',
): Promise<Record<string, unknown>> => {
  try {
    const file = await openRegularFile(filePath)
    return file ? parseEntryData(file.bytes.toString('utf8'), format, bodyFieldName) : {}
  } catch (err: unknown) {
    if (isNotFoundError(err)) return {}
    log.warn('readEntryData', `Failed to read entry data from ${filePath}: ${getErrorMessage(err)}`)
    return {}
  }
}

// `parseTypedFilename` lives in utils/typed-filename.ts so dependency-light modules can use it
// without importing this one (which pulls in ContentStore). Re-exported here because callers --
// and `canopycms/server` -- import it from here.
export { parseTypedFilename } from './utils/typed-filename'
import { parseTypedFilename } from './utils/typed-filename'

/** What a repo-relative file path is to the editor: an entry, a collection's settings, or neither. */
export type RepoPathRef =
  | {
      kind: 'entry'
      logicalPath: LogicalPath
      contentId: ContentId
      entryType: string
      collectionPath: LogicalPath
      physicalPath: string
    }
  | { kind: 'collection-meta'; collectionPath: LogicalPath; physicalPath: string }
  | { kind: 'other'; physicalPath: string }

/**
 * Map a repo-relative file path, as git prints it, to the entry or collection settings it holds
 * under `flatSchema`. Reads nothing from disk, so it maps a file that no longer exists.
 * `contentRoot` is the config's (`'content'`): logical paths start with it, and a branch clone's
 * root is the repo root, so its git paths do too.
 *
 * A file is an entry only as `listCollectionEntries` would list it: in a collection's
 * directory, named `{type}.{slug}.{id}` with one of that collection's entry types and that
 * type's extension. Directory segments below `contentRoot` compare lowercased, as
 * `resolveCollectionPath` reads them. Anything else is `other`, including a path outside
 * `contentRoot` and one with an empty, `.` or `..` segment, which no collection segment matches.
 */
export function entryRefFromRepoPath(
  repoPath: string,
  flatSchema: readonly FlatSchemaItem[],
  contentRoot: string,
): RepoPathRef {
  const physicalPath = repoPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  const other: RepoPathRef = { kind: 'other', physicalPath }
  const segments = physicalPath.split('/')
  const rootSegments = contentRoot.split('/').filter(Boolean)
  if (
    segments.length <= rootSegments.length ||
    rootSegments.some((segment, i) => segments[i] !== segment)
  ) {
    return other
  }
  const filename = segments[segments.length - 1]
  const collectionDir = [
    ...rootSegments,
    ...segments.slice(rootSegments.length, -1).map((segment) => segment.toLowerCase()),
  ].join('/')
  // resolveLogicalPath echoes a path it cannot match, so only a listed collection counts.
  const resolved = resolveLogicalPath(collectionDir, flatSchema)
  const collection = flatSchema.find(
    (item): item is CollectionSchemaItem =>
      item.type === 'collection' && item.logicalPath === resolved,
  )
  if (!collection) return other
  if (filename === '.collection.json') {
    return { kind: 'collection-meta', collectionPath: collection.logicalPath, physicalPath }
  }
  const entryTypes = collection.entries ?? []
  const parsed = parseTypedFilename(filename, entryTypes)
  const entryType = parsed ? entryTypes.find((e) => e.name === parsed.type) : undefined
  if (!parsed || !entryType || !filename.endsWith(getFormatExtension(entryType.format))) {
    return other
  }
  return {
    kind: 'entry',
    logicalPath: entryLogicalPath(collection.logicalPath, parsed.slug),
    contentId: parsed.id,
    entryType: parsed.type,
    collectionPath: collection.logicalPath,
    physicalPath,
  }
}

const CONTENT_EXTENSIONS = ['.md', '.mdx', '.json', '.yaml']

/**
 * An entry or collection-settings ref read from `repoPath`'s shape alone, with no schema, for a
 * file the current schema can't place: one deleted with its collection, under a collection's old
 * name, or of an entry type since removed. The collection path strips the ids from the
 * directory names, as the ContentId index does, and `entryType` is the filename's. Undefined
 * for a path outside `contentRoot` or a filename of neither shape.
 */
export function entryRefFromRepoPathShape(
  repoPath: string,
  contentRoot: string,
): Exclude<RepoPathRef, { kind: 'other' }> | undefined {
  const physicalPath = repoPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  const segments = physicalPath.split('/')
  const rootSegments = contentRoot.split('/').filter(Boolean)
  if (
    segments.length <= rootSegments.length ||
    rootSegments.some((segment, i) => segments[i] !== segment) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return undefined
  }
  const filename = segments[segments.length - 1]
  const collectionPath = [
    ...rootSegments,
    ...segments.slice(rootSegments.length, -1).map((segment) => toLogicalCollectionPath(segment)),
  ].join('/') as LogicalPath
  if (filename === '.collection.json')
    return { kind: 'collection-meta', collectionPath, physicalPath }
  const parsed = parseTypedFilename(filename)
  if (!parsed || !CONTENT_EXTENSIONS.some((ext) => filename.endsWith(ext))) return undefined
  return {
    kind: 'entry',
    logicalPath: entryLogicalPath(collectionPath, parsed.slug),
    contentId: parsed.id,
    entryType: parsed.type,
    collectionPath,
    physicalPath,
  }
}

/**
 * A flat entry item from listEntries.
 * Structural metadata is always present; `data` is controlled by the extract option.
 */
export interface ListEntriesItem<T = Record<string, unknown>> {
  /** URL path segments, e.g., ['researchers', 'guides', 'glossary-of-terms'] */
  pathSegments: string[]
  /**
   * URL-ready path with index entries collapsed to their parent collection path: '/guides'
   * for the index entry of guides, '/guides/glossary-of-terms' for a regular entry, '/' for a
   * root index entry.
   *
   * Round-trip safe: `readByUrlPath(item.urlPath)` resolves to the same entry -- but only
   * while `slug` passes `parseSlug`. The filename grammar (`utils/typed-filename.ts`) allows
   * slugs `parseSlug` rejects (a dot, most commonly), and such an entry is listed here like
   * any other yet can never be read back by URL. `static/index.ts`'s `assertRoutableSlugs` is
   * the build-time guard that catches it.
   */
  urlPath: string
  /** Entry slug within its collection */
  slug: Slug
  /** Logical CMS path for this entry */
  entryPath: LogicalPath
  /** Entry's content ID (12-char Base58 from filename) */
  entryId: ContentId
  /** Collection's content ID (12-char Base58 from directory name) */
  collectionId?: ContentId
  /** Collection logical path */
  collectionPath: LogicalPath
  /** Entry type name */
  entryType: string
  /** Content format */
  format: ContentFormat
  /**
   * Entry data. Without extract: full raw data (frontmatter + body for md/mdx, parsed data for json/yaml).
   * With extract: whatever the extract function returns.
   */
  data: T
  /** Field definitions for this entry's type, when resolvable. */
  schema?: EntrySchema
  /**
   * Filesystem mtime (ISO 8601) of the entry file, from an unconditional `fs.stat` done while
   * listing. Caveat: a checkout-time timestamp, not an editorial one — a fresh CI clone resets
   * every file's mtime — so treat it as "changed since last build" at best, never as an
   * authoritative last-edited date for a public-facing `<lastmod>`.
   */
  updatedAt?: string
}

export interface ListEntriesOptions<T = Record<string, unknown>> {
  /**
   * Transform raw entry data; controls what ends up in `data` on each result. Raw data
   * includes all frontmatter fields, and for md/mdx `raw.body` is the markdown content.
   */
  extract?: (
    raw: Record<string, unknown>,
    meta: { entryPath: LogicalPath; entryType: string; format: ContentFormat },
  ) => T
  /**
   * Filter entries. Return false to exclude.
   * Runs after extract, so data is the transformed value.
   */
  filter?: (entry: ListEntriesItem<T>) => boolean
  /**
   * Keep only entries of this type, or of any of these types. Applied before an entry's file is
   * read, so `extract` and `filter` never see another type.
   */
  entryType?: string | readonly string[]
  /** Starting collection path. Defaults to content root.
   * Efficiency: skips loading entries outside this scope. */
  rootPath?: string
  /** Custom sort. */
  sort?: (a: ListEntriesItem<T>, b: ListEntriesItem<T>) => number
  /**
   * Resolve `reference` fields to the referenced entry's data, the way
   * `read()`/`readByUrlPath()` do — including references nested inside `object` fields, inline
   * `group`s and block templates. Off leaves them as the bare id string, or `null`.
   *
   * **Defaults to `false`, unlike `read()`, which defaults to `true`.** Deliberate: `data` is
   * `T` and `extract` receives an untyped `Record<string, unknown>`, so turning this on
   * changes a reference from `'a1b2c3d4e5f6'` to `{ ...data, id, slug, collection, urlPath }`
   * with no compile error anywhere to catch it — an `/authors/${data.author}` template
   * silently becomes `/authors/[object Object]`. Opting in is a decision per call site, next
   * to the code that reads the field. It also keeps the common batch uses free:
   * `collectStaticPaths` discards `data` outright.
   *
   * **Cost, and why it is bounded.** Resolution needs a `ContentStore` and its ContentId
   * index, so this adds one index scan per call plus one read per DISTINCT referenced entry —
   * not per referencing entry, since a single {@link ReferenceResolveCache} spans the whole
   * call. Nothing is constructed and nothing is scanned when this is off.
   *
   * **Targets get the same path-ACL rule as `read()`**: a target the user may not read
   * resolves to a `RestrictedReference` (title, URL, `unavailable: true`), never its data. A
   * filtered-out entry is never resolved at all.
   */
  resolveReferences?: boolean
}

/** Whether `entryType` is the one `wanted` names, or one of those it lists. */
export const matchesEntryType = (entryType: string, wanted: string | readonly string[]): boolean =>
  typeof wanted === 'string' ? entryType === wanted : wanted.includes(entryType)

/**
 * Server-only path-ACL predicate, applied to raw entries before any of their data reaches a
 * caller.
 *
 * Deliberately NOT part of `ListEntriesOptions`/`BuildContentTreeOptions`: those are
 * adopter-facing, and adopter code must not be able to supply, widen or override the access
 * check. `context.ts` is the only intended producer — it builds the predicate from
 * `services.createContentAccessChecker` for the request-scoped user, and omits it entirely at
 * build time / on static deployments (synthetic admin, no ACLs), leaving the listing
 * unfiltered exactly as build-time callers want.
 */
export interface ContentVisibilityOptions {
  /** Return false to drop an entry. Receives the entry's logical path (see `entryLogicalPath`). */
  shouldInclude?: (logicalPath: LogicalPath) => boolean
}

/** A collection node from the flattened schema. */
export type CollectionSchemaItem = Extract<FlatSchemaItem, { type: 'collection' }>

/**
 * Build the `ContentStore` + shared cache that a batch listing resolves references through.
 *
 * Unrelated to the `ReferenceResolver` class in reference-resolver.ts despite the adjacent
 * name — that one resolves an id to a human-readable display label for the editor UI.
 *
 * Constructed lazily by each listing surface, and ONLY when the caller opted in: a store
 * builds a ContentId index on first use, which is a full scan of the content tree, and the
 * default (`resolveReferences` off) must stay a pure filesystem walk with no index at all.
 *
 * One store and one cache per listing CALL, not per collection: the cache is the reason a
 * shared block referenced from 40 pages costs one read instead of 40, so it has to span the
 * whole batch. content-index-registry.ts holds stores through `WeakRef` + a
 * `FinalizationRegistry`, so these short-lived instances stay collectable.
 */
export const createReferenceResolver = (
  branchRoot: string,
  flatSchema: FlatSchemaItem[],
  contentRootName: string,
  visibility: ContentVisibilityOptions | undefined,
): ListingReferenceResolver => ({
  store: new ContentStore(branchRoot, flatSchema, { contentRootName }),
  cache: createReferenceResolveCache(),
  // The predicate that hides an entry from the listing is the one that restricts it as a
  // reference target, so a target is never shown in a sibling's data that its own listing
  // row would have hidden.
  access: visibility?.shouldInclude,
})

/** What a listing call resolves references through; see {@link createReferenceResolver}. */
export interface ListingReferenceResolver {
  store: ContentStore
  cache: ReferenceResolveCache
  access: ReferenceTargetAccess | undefined
}

/**
 * A collection's listed entries minus those of an `unavailable` entry type, for the listings
 * adopter pages render: data whose shape the running code does not know renders wrong rather
 * than failing. The editor's own listing keeps them, so it can say why they cannot be opened.
 */
export const withoutUnavailableEntries = (
  items: CollectionListItem[],
  collection: CollectionSchemaItem,
): CollectionListItem[] => {
  const unavailable = new Set(
    collection.entries?.filter((e) => e.unavailable).map((e) => e.name) ?? [],
  )
  return unavailable.size > 0 ? items.filter((item) => !unavailable.has(item.entryType)) : items
}

/**
 * Resolve `reference` fields in a collection's listed entries, in place of their raw data.
 *
 * Shared by `listEntries` and `buildContentTree` so both opt into resolution through one
 * implementation. Each entry resolves against its OWN entry type's field list, since that is
 * what says which fields are references at all; an entry whose type has no resolvable schema
 * is returned untouched rather than guessed at.
 */
export const resolveCollectionItemReferences = async (
  items: CollectionListItem[],
  collection: CollectionSchemaItem,
  resolver: ListingReferenceResolver,
): Promise<CollectionListItem[]> =>
  Promise.all(
    items.map(async (item) => {
      const fields = collection.entries?.find((e) => e.name === item.entryType)?.schema
      if (!fields) return item
      return {
        ...item,
        data: await resolver.store.resolveReferences(
          item.data,
          fields,
          resolver.cache,
          resolver.access,
          item.logicalPath,
        ),
      }
    }),
  )

/**
 * List all content entries as a flat array: walks the schema to discover collections, reads
 * entries from each, and returns a flat list suitable for generateStaticParams, search
 * indexing, sitemaps, etc.
 *
 * Build-time-only failure: a file with a recognized content extension sitting in a collection
 * directory that *looks like an attempted entry* (see `looksLikeMalformedEntry`) but does not
 * match `{type}.{slug}.{id}.{ext}` is silently dropped by default. That is exactly the
 * silent-page-loss static generation must not have -- a schema rename without a matching file
 * rename, or an entry type declared in one collection but not another, would vanish a page with
 * zero build output -- so when `isBuildMode()` is true any such file throws instead
 * (`static/index.ts`'s `assertBuildEntriesValid` is the sibling schema-validity guard).
 * Outside build mode (admin UI, content tree, `next dev`) it is still skipped, since a fresh
 * scaffold or mid-rename file legitimately exists there.
 *
 * A file that was never entry-shaped -- a `README.md`, or a colocated sibling artifact named
 * `{contentId}.suffix.ext` per the `entryTransforms`/`readSibling` convention -- never throws.
 */
export async function listEntries<T = Record<string, unknown>>(
  branchRoot: string,
  flatSchema: FlatSchemaItem[],
  contentRootName: string,
  options?: ListEntriesOptions<T>,
  visibility?: ContentVisibilityOptions,
): Promise<ListEntriesItem<T>[]> {
  const rootPath = options?.rootPath ?? contentRootName
  const extract = options?.extract
  const filter = options?.filter
  const customSort = options?.sort
  const { entryType } = options ?? {}
  const ofType =
    entryType === undefined
      ? undefined
      : (entry: { type: string }) => matchesEntryType(entry.type, entryType)

  const collections = flatSchema.filter(
    (item): item is CollectionSchemaItem =>
      item.type === 'collection' &&
      item.entries !== undefined &&
      (item.logicalPath === rootPath || item.logicalPath.startsWith(`${rootPath}/`)),
  )

  // List entries from all collections in parallel. The visibility predicate is applied here,
  // before the map below, so a denied entry's data never reaches `extract`.
  const shouldInclude = visibility?.shouldInclude
  const skippedFiles: SkippedListingFile[] = []
  // One store + cache for the whole call, or nothing at all when the caller did not opt in.
  // See the `resolveReferences` option for the cost this buys back.
  const resolver = options?.resolveReferences
    ? createReferenceResolver(branchRoot, flatSchema, contentRootName, visibility)
    : null
  const collectionResults = await Promise.all(
    collections.map(async (collection) => {
      const entries = withoutUnavailableEntries(
        await listCollectionEntries(
          branchRoot,
          collection,
          (file) => skippedFiles.push(file),
          ofType,
        ),
        collection,
      )
      const visible = shouldInclude ? entries.filter((e) => shouldInclude(e.logicalPath)) : entries
      // Resolve AFTER the visibility filter (a denied entry is never resolved, so its
      // references cost nothing and leak nothing) and BEFORE the mapping below, so
      // `extract` and `filter` both see resolved data — which is the entire point.
      const resolved = resolver
        ? await resolveCollectionItemReferences(visible, collection, resolver)
        : visible
      return resolved.map((entry) => ({ entry, collection }))
    }),
  )

  // Build-time only: fail loudly rather than silently shipping a build with a page missing --
  // see this function's doc comment. Only files that structurally look like a malformed entry
  // reach `skippedFiles` (see `looksLikeMalformedEntry`).
  if (isBuildMode() && skippedFiles.length > 0) {
    const lines = skippedFiles.map(
      ({ filename, collectionPath }) => `  - ${collectionPath}/${filename}`,
    )
    throw new Error(
      `CanopyCMS static build: found ${skippedFiles.length} file(s) that look like malformed ` +
        `content entries inside a content collection:\n${lines.join('\n')}\n` +
        'Expected {type}.{slug}.{id}.{ext} with a known entry type (a name declared in that ' +
        "collection's entries config) and a valid 12-char Base58 ID. This usually means a schema " +
        'rename without a matching file rename, an entry type declared in one collection but not ' +
        'another, or a stray file placed directly in a collection directory. If this is meant to ' +
        "be a colocated sibling artifact (e.g. an entry's contentId-prefixed data file read via " +
        'an entryTransforms readSibling call), keep its name to three or fewer dot-separated ' +
        'segments (id.suffix.ext) so it is never mistaken for an entry attempt. Otherwise rename ' +
        'or move the file, or fix the schema, then rebuild.',
    )
  }

  const contentPrefix = contentRootName ? `${contentRootName}/` : ''
  const items: ListEntriesItem<T>[] = []

  for (const results of collectionResults) {
    for (const { entry, collection } of results) {
      const pathWithoutRoot = entry.logicalPath.startsWith(contentPrefix)
        ? entry.logicalPath.slice(contentPrefix.length)
        : entry.logicalPath
      const pathSegments = pathWithoutRoot.split('/').filter(Boolean)

      // Compute urlPath (collapsing an `index` entry to its parent collection path) through
      // the SHARED rule rather than a local copy: a resolved reference carries a `urlPath`
      // that must address the same entry this listing does, so the two must not drift apart.
      //
      // One deliberate copy of the rule remains: `content-tree.ts`'s `defaultBuildPath`,
      // exported for adopters to extend and also handling the collection case
      // `computeEntryUrl` does not model. Folding it in is tracked in
      // safeinsights/canopycms#646.
      const urlPath = computeEntryUrl(entry.collectionPath, entry.slug, contentRootName)

      const raw = entry.data
      const meta = {
        entryPath: entry.logicalPath,
        entryType: entry.entryType,
        format: entry.format,
      }
      const data = extract ? extract(raw, meta) : (raw as T)

      const item: ListEntriesItem<T> = {
        pathSegments,
        urlPath,
        slug: entry.slug,
        entryPath: entry.logicalPath,
        entryId: entry.contentId,
        collectionId: collection.contentId,
        collectionPath: entry.collectionPath,
        entryType: entry.entryType,
        format: entry.format,
        data,
        schema: collection.entries?.find((e) => e.name === entry.entryType)?.schema,
        updatedAt: entry.updatedAt,
      }

      if (filter && !filter(item)) continue
      items.push(item)
    }
  }

  if (customSort) {
    items.sort(customSort)
  } else {
    // Default: sort by entryPath for deterministic output across runs
    items.sort((a, b) => a.entryPath.localeCompare(b.entryPath))
  }

  return items
}

/**
 * Sort items by a content ID order array: items in `order` come first, in that order, then
 * the rest sorted by `fallbackKey`. Sorts the array in place and returns it.
 */
export const sortByOrder = <T extends { contentId?: ContentId }>(
  items: T[],
  order: readonly string[] | undefined,
  fallbackKey: (item: T) => string,
): T[] => {
  if (!order || order.length === 0) {
    return items.sort((a, b) => fallbackKey(a).localeCompare(fallbackKey(b)))
  }

  const orderMap = new Map<string, number>()
  order.forEach((id, index) => orderMap.set(id, index))

  return items.sort((a, b) => {
    const aIndex = a.contentId ? orderMap.get(a.contentId) : undefined
    const bIndex = b.contentId ? orderMap.get(b.contentId) : undefined

    if (aIndex !== undefined && bIndex !== undefined) return aIndex - bIndex
    if (aIndex !== undefined) return -1
    if (bIndex !== undefined) return 1

    return fallbackKey(a).localeCompare(fallbackKey(b))
  })
}

/** A content-extension file inside a collection directory whose filename didn't parse. */
export interface SkippedListingFile {
  /** The bare filename, e.g. `article.lost-page.4fBqT78gcaLd.md`. */
  filename: string
  /** The collection's logical path. */
  collectionPath: LogicalPath
}

/**
 * True when a content-extension filename structurally resembles an attempted entry — as
 * opposed to a file that was never entry-shaped to begin with.
 *
 * A successfully-parsed entry always has at least 4 dot-separated segments (type, slug, id,
 * ext), so a 4+-segment file that still failed to parse is malformed on its face -- usually a
 * wrong-length or invalid-Base58 ID (`post.hello-world.BADID.md`).
 *
 * A 3-segment file whose FIRST segment matches a real entry type name in this collection
 * counts too, which catches the more common accident of losing the ID segment entirely
 * (`post.hello-world.md`): `parseTypedFilename` needs type+slug+id after the extension, so 3
 * total segments leave only 2 -- `type.slug` with no id, or `type.id` with no slug, a lost
 * segment rather than a coincidence. That leaves the two "never an entry" cases alone: a bare
 * `README.md` (2 segments, and "README" is essentially never a configured entry type name) and
 * an entry's colocated sibling artifact `{contentId}.suffix.ext` per the
 * `entryTransforms`/`readSibling` convention (3 segments, but a content ID is never a type
 * name).
 *
 * Dot-prefixed (hidden files, editor swap/backup files) and underscore-prefixed (an adopter
 * convention for "not an entry") names are excluded outright at any segment count, matching
 * `parseTypedFilename`'s own dotfile rejection.
 */
const looksLikeMalformedEntry = (
  filename: string,
  entryTypes: readonly EntryTypeConfig[],
): boolean => {
  if (filename.startsWith('.') || filename.startsWith('_')) return false
  const segments = filename.split('.')
  if (segments.length >= 4) return true
  return segments.length === 3 && entryTypes.some((e) => e.name === segments[0])
}

/**
 * List all entries in a collection directory, reading each entry's data.
 *
 * `onSkip` is called for every file that has a recognized content extension, does NOT match
 * the `{type}.{slug}.{id}.{ext}` grammar (see `parseTypedFilename`), AND structurally looks
 * like an attempted entry (see `looksLikeMalformedEntry`). A file that was never entry-shaped
 * -- a `README.md`, a colocated sibling artifact -- is always dropped with a debug-gated
 * `log.warn` and never passed to `onSkip`. Optional and purely diagnostic: `listEntries` uses
 * it to turn the skip into a hard build-time failure instead of a silent one.
 *
 * `reads`, when given, leaves out every entry whose type or ContentId it rejects before its file
 * is read, so a caller wanting a few entries does not pay for the rest.
 */
export const listCollectionEntries = async (
  root: string,
  collection: FlatSchemaItem,
  onSkip?: (file: SkippedListingFile) => void,
  reads?: (entry: { type: string; id: ContentId }) => boolean,
): Promise<CollectionListItem[]> => {
  if (collection.type !== 'collection' || !collection.entries) {
    return []
  }

  const entryTypes = collection.entries as readonly EntryTypeConfig[]

  const extToTypes = new Map<string, EntryTypeConfig[]>()
  for (const entryType of entryTypes) {
    const ext = getFormatExtension(entryType.format)
    const existing = extToTypes.get(ext) || []
    existing.push(entryType)
    extToTypes.set(ext, existing)
  }

  const validExts = Array.from(extToTypes.keys())

  const collectionRoot = await resolveCollectionPath(root, collection.logicalPath)
  if (!collectionRoot) {
    return []
  }

  normalizePath(root, collectionRoot)
  let dirents: Dirent[]
  try {
    dirents = await fs.readdir(collectionRoot, { withFileTypes: true })
  } catch (err: unknown) {
    if (isNotFoundError(err)) return []
    throw err
  }

  const files = dirents
    .filter(
      (d) =>
        d.isFile() &&
        validExts.some((ext) => d.name.endsWith(ext)) &&
        d.name !== '.collection.json',
    )
    .sort((a, b) => a.name.localeCompare(b.name))

  const entries = await Promise.all(
    files.map(async (file) => {
      const absolutePath = path.join(collectionRoot, file.name)
      const relativePath = normalizePath(root, absolutePath)

      const parsed = parseTypedFilename(file.name, entryTypes)
      if (!parsed) {
        log.warn(
          'listCollectionEntries',
          `Skipping file with unrecognized filename format: ${file.name} (expected {type}.{slug}.{id}.{ext} with a known entry type and valid 12-char Base58 ID)`,
        )
        if (looksLikeMalformedEntry(file.name, entryTypes)) {
          onSkip?.({ filename: file.name, collectionPath: collection.logicalPath })
        }
        return null
      }

      const { type: entryTypeName, slug, id: contentId } = parsed
      if (reads && !reads({ type: entryTypeName, id: contentId })) return null
      const entryType = entryTypes.find((e) => e.name === entryTypeName)
      const format: ContentFormat = entryType?.format || 'json'
      const bodyField = entryType?.schema ? findBodyFieldName(entryType.schema) : 'body'

      const [stats, rawData] = await Promise.all([
        fs.lstat(absolutePath),
        readEntryData(absolutePath, format, bodyField),
      ])
      const data = entryAsRead(entryType?.schema ?? [], rawData)

      const item: CollectionListItem = {
        logicalPath: entryLogicalPath(collection.logicalPath, slug),
        contentId,
        slug,
        collectionPath: collection.logicalPath,
        collectionName: collection.name,
        format,
        entryType: entryTypeName,
        physicalPath: relativePath as PhysicalPath,
        data,
        updatedAt: stats.mtime.toISOString(),
      }
      return item
    }),
  )

  // After the reads, so a directory swapped for a link while they ran lists nothing from outside.
  if (!(await isUnlinkedWithin(root, collectionRoot))) return []
  return entries.filter((e): e is CollectionListItem => e !== null)
}
