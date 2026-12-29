/**
 * ContentStore — the authoritative read/write boundary for entry content. Everything that
 * creates, reads, updates, renames or deletes an entry file goes through here;
 * `api/content.ts` is its HTTP front door.
 *
 * Neighbours, since picking the wrong one is easy: content-reader.ts (branch-aware read facade
 * over this store), content-listing.ts (batch `listEntries`), content-tree.ts (navigable
 * tree), content-id-index.ts (the id -> path index this store consults),
 * content-index-registry.ts (IN-PROCESS cache invalidation) and content-index-generation.ts
 * (ON-DISK generation marker) — the last two are near-homonyms with unrelated jobs.
 *
 * Load-bearing rules live at the point of the rule. Module map: ./AGENTS.md.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Dirent } from 'node:fs'

import { serializeEntry, serializeFrontmatter, serializeYaml } from './utils/content-serialize'
import { serializeJson } from './utils/json-source-splice'
import { withLock } from './utils/async-mutex'
import {
  heldContentWriteLease,
  ContentWriteLockBusyError,
  DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS,
  withContentWriteLock,
} from './utils/content-write-lock'
import { findBodyFieldName, linkOnlyReferenceData } from './utils/body-field'
import { entryAsRead } from './utils/calendar-day'
import {
  buildMissingReference,
  buildResolvedReference,
  buildRestrictedReference,
  type MissingReference,
} from './entry-schema'
import { warnDanglingReference } from './dangling-reference-log'
import { canopyLogError } from './utils/logger'
import { SchemaUnavailableError } from './schema/schema-unavailable-error'
import { resolveEntryTitle } from './utils/title-field'
import { computeEntryUrl } from './utils/entry-url'
import { findUrlPathClaimant } from './url-collision'
import type {
  BlockFieldConfig,
  ContentFormat,
  EntrySchema,
  FlatSchemaItem,
  EntryTypeConfig,
  InlineGroupFieldConfig,
  ObjectFieldConfig,
  ReferenceFieldConfig,
} from './config'
import {
  ContentIdIndex,
  extractIdFromFilename,
  extractSlugFromFilename,
  extractEntryTypeFromFilename,
  resolveCollectionPath,
} from './content-id-index'
import { registerContentIndexForInvalidation } from './content-index-registry'
import { isPlainRecord } from './validation/field-traversal'
import { bumpContentIndexGeneration, readContentIndexGeneration } from './content-index-generation'
import { generateId } from './id'
import { isNodeError } from './utils/error'
import { ContentStoreError } from './content-store-error'
import { FileMissingError, isUnlinkedWithin, readContainedFile } from './utils/contained-file'
import { filePathExists } from './utils/fs'
import { asRecord, getFormatExtension } from './utils/format'
import { parseFrontmatter } from './utils/frontmatter'
import { parseYaml } from './utils/yaml-parse'
import {
  entryLogicalPath,
  normalizeFilesystemPath,
  parseSlug,
  type LogicalPath,
  type PhysicalPath,
  type Slug,
  type ContentId,
  validateAndNormalizePath,
} from './paths'

/**
 * Acquire `keys` in canonical (sorted) order before running `fn`, ruling out AB-BA
 * deadlocks between callers with overlapping key sets. Only renameEntry() needs two
 * (the source entry's ID lock plus the destination slug's create-lock, see
 * ContentStore.createLockKey()), and the `id:`/`create:` keyspaces are disjoint, so
 * sorting is insurance against that changing rather than a live requirement.
 */
async function withLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const sorted = Array.from(new Set(keys)).sort()
  const acquireFrom = (index: number): Promise<T> =>
    index === sorted.length ? fn() : withLock(sorted[index], () => acquireFrom(index + 1))
  return acquireFrom(0)
}

export type MarkdownDocument = {
  format: 'md' | 'mdx'
  data: Record<string, unknown>
  body: string
  /** The schema field name that this body maps to (from `isBody: true`, defaults to `'body'`). */
  bodyFieldName: string
}

export type JsonDocument = {
  format: 'json'
  data: Record<string, unknown>
}

export type YamlDocument = {
  format: 'yaml'
  data: Record<string, unknown>
}

export type ContentDocument = (MarkdownDocument | JsonDocument | YamlDocument) & {
  collection: LogicalPath
  collectionName: string
  relativePath: PhysicalPath
  absolutePath: string
  /** File mtime in ms at the time of read/write. Used as an OCC version token. */
  version?: number
}

// expectedVersion: undefined = blind write, for direct store callers only (the content API maps
// an omitted token to null); a number = OCC, must match the file's
// current mtime; null = create-only, the file must NOT exist yet. Same three-way
// convention as writeOccJsonFile's WriteOccJsonFileOptions.expectedVersion.
export type WriteInput =
  | {
      format: 'md' | 'mdx'
      data?: Record<string, unknown>
      body: string
      expectedVersion?: number | null
    }
  | { format: 'json'; data: Record<string, unknown>; expectedVersion?: number | null }
  | { format: 'yaml'; data: Record<string, unknown>; expectedVersion?: number | null }

export { ContentStoreError, type ContentStoreErrorCode } from './content-store-error'

/** Why a restore refuses: another entry took the slug after this one was deleted. */
export const RESTORE_SLUG_TAKEN_MESSAGE =
  "Another entry now has this entry's URL. Change that entry's URL, then restore this one."
/** Why a restore refuses: the entry, by its content ID, is on the branch already. */
export const RESTORE_ID_TAKEN_MESSAGE =
  'This entry is already on the branch, so there is nothing to restore. Refresh to see where it is.'

/**
 * Thrown when `expectedVersion` on a write doesn't match the file's current mtime.
 * Indicates a cross-process concurrent write — the caller should reload and retry.
 */
export class ContentConflictError extends Error {
  constructor(message = 'Content was modified by another editor') {
    super(message)
    this.name = 'ContentConflictError'
  }
}

/**
 * Thrown when a write carrying a numeric `expectedVersion` finds no file: the entry was deleted
 * or moved since that version was read. A missing file is a change since the read, so the write
 * is refused rather than re-creating the entry; re-creating it is a create (`expectedVersion:
 * null`) the caller makes deliberately.
 *
 * A `ContentConflictError` subclass so every 409 mapping keeps working; the distinct type lets
 * the API tell the editor the entry is gone, where "reload to see the latest version" has
 * nothing to reload.
 */
export class EntryGoneError extends ContentConflictError {
  constructor() {
    super('This entry was deleted or moved since it was read')
    this.name = 'EntryGoneError'
  }
}

/**
 * [SYNC-C1] Thrown when a mutation could not take the branch's cross-host
 * content-write lock within its bounded wait (utils/content-write-lock.ts) --
 * usually the worker mid-rebase on this branch's working tree, though
 * writer-vs-writer contention raises it too (see ContentWriteLockBusyError).
 *
 * A `ContentConflictError` subclass so every 409 mapping keeps working; the
 * distinct type lets the API surface THIS message ("the branch is busy, retry")
 * instead of the misleading generic "modified by another editor".
 */
export class BranchSyncingError extends ContentConflictError {
  constructor(
    message: string,
    /** As on `ContentWriteLockBusyError`: `'unknown'` means the write ran and may have landed. */
    readonly outcome: 'not-run' | 'unknown' = 'not-run',
  ) {
    super(message)
    this.name = 'BranchSyncingError'
  }
}

/**
 * [F1] Thrown when a save's content ID is carried by MORE THAN ONE file in the branch's
 * content tree -- the duplicate-ID state `ContentIdIndex` quarantines.
 *
 * Refuse rather than write: with two files sharing one ID "this entry" is ambiguous and every
 * way of proceeding is worse. Following the index would DELETE (via the slug-change cleanup) a
 * file the caller never addressed; writing only the addressed file would succeed into a file
 * invisible to every ID-based lookup and later archived by the repair action, so the editor's
 * work evaporates with no error anywhere. Refusing mutates nothing under any interleaving.
 *
 * A `ContentConflictError` subclass so every 409 mapping keeps working; the distinct type lets
 * the API surface THIS message rather than "modified by another editor", which would send the
 * editor into a reload-and-retry loop that cannot succeed.
 */
export class DuplicateContentIdError extends ContentConflictError {
  readonly contentId: string
  /** Every path known to carry `contentId`, repo-relative, sorted. */
  readonly paths: readonly string[]

  constructor(contentId: string, paths: readonly string[]) {
    const sorted = Array.from(new Set(paths)).sort()
    super(
      // Names where an administrator fixes it, not the endpoint: the editor
      // reading this cannot run an admin action.
      `Content ID ${contentId} is on more than one file (${sorted
        .map((p) => `"${p}"`)
        .join(' and ')}), so this save was refused rather than risk overwriting or ` +
        `deleting the wrong one. An administrator can fix this in System health, on the ` +
        `Branches tab; until then this entry cannot be saved.`,
    )
    this.name = 'DuplicateContentIdError'
    this.contentId = contentId
    this.paths = sorted
  }
}

/**
 * Thrown when a create or rename would give a SECOND entry a `urlPath` another entry already
 * holds -- the write-boundary half of the invariant `assertNoDuplicateUrlPaths` enforces at
 * build time (url-collision.ts says which shapes count and which deliberately do not).
 *
 * Refuse rather than write: only one of the two can be served at that URL, so the other
 * silently has no route anywhere -- and the loser is picked by resolver precedence rather than
 * by the author, so not necessarily the page they were editing.
 *
 * A `ContentConflictError` subclass so every 409 mapping keeps working; the distinct type lets
 * the API surface THIS message rather than the generic "modified by another editor".
 */
export class UrlPathConflictError extends ContentConflictError {
  /** Absolute path of the entry already holding the contested URL. */
  readonly conflictingPath: string

  constructor(message: string, conflictingPath: string) {
    super(message)
    this.name = 'UrlPathConflictError'
    this.conflictingPath = conflictingPath
  }
}

/** The entry type marked `default`, else the first, else undefined. */
export function getDefaultEntryType(
  entries: readonly EntryTypeConfig[] | undefined,
): EntryTypeConfig | undefined {
  if (!entries || entries.length === 0) return undefined
  return entries.find((e) => e.default) || entries[0]
}

/**
 * Rejects slashes and backslashes -- the path-traversal guard: a slug is one filename segment.
 *
 * Deliberately WEAKER than `parseSlug`, because this runs on every resolution, reads included
 * (`buildPaths`), so it can only require what must be true of content already on disk: content
 * predating CanopyCMS, hand-authored, or arrived over git has to stay readable. `parseSlug`'s
 * stricter URL-addressable rule is enforced only where a NEW filename is minted (the [SLUG]
 * guards in `write()` and `renameEntry()`); applying it here would turn a build-time failure
 * into unreachable data.
 */
function validateSlug(slug: string): void {
  if (slug.includes('/')) {
    throw new ContentStoreError(
      'Slugs cannot contain forward slashes. Use nested collections instead.',
      'VALIDATION',
    )
  }
  if (slug.includes('\\')) {
    throw new ContentStoreError(
      'Slugs cannot contain backslashes. Use nested collections instead.',
      'VALIDATION',
    )
  }
}

const isEmptyFieldValue = (value: unknown): boolean =>
  value === undefined || value === null || value === ''

/**
 * A parsed entry document's top-level record. Anything but a plain object throws, so a fill never
 * replaces an array or scalar root; YAML reads an empty document as null.
 */
function entryRecord(parsed: unknown, emptyIsRecord: boolean): Record<string, unknown> {
  if (isPlainRecord(parsed)) return parsed
  if (emptyIsRecord && (parsed === null || parsed === undefined)) return {}
  throw new Error('the file does not hold an object at its top level')
}

/**
 * `raw` with top-level `field` set to the string `value`, through the same source-preserving
 * serialisers `write()` uses, or undefined when `raw` already holds a non-empty value there.
 * Throws when the result would not read back as that string.
 */
function fillEmptyTopLevelField(
  raw: string,
  format: ContentFormat,
  field: string,
  value: string,
): string | undefined {
  if (format === 'json' || format === 'yaml') {
    const parse = (text: string) =>
      format === 'json' ? entryRecord(JSON.parse(text), false) : entryRecord(parseYaml(text), true)
    const data = parse(raw)
    if (!isEmptyFieldValue(data[field])) return undefined
    const next = { ...data, [field]: value }
    const content = format === 'json' ? serializeJson(next, raw) : serializeYaml(next, raw)
    if (parse(content)[field] !== value) throw new Error(`"${field}" does not read back as written`)
    return content
  }
  const frontmatter = (text: string) => entryRecord(parseFrontmatter(text).data, true)
  const fill = (from: string, fieldValue: string): string => {
    const parsed = parseFrontmatter(from)
    const data = { ...entryRecord(parsed.data, true), [field]: fieldValue }
    return serializeFrontmatter(parsed.content, data, from, format)
  }
  const readsBack = (content: string): boolean => frontmatter(content)[field] === value
  if (!isEmptyFieldValue(frontmatter(raw)[field])) return undefined
  const content = fill(raw, value)
  if (readsBack(content)) return content
  // A key the serialiser inserts is written plain, and gray-matter reads a plain timestamp as a
  // Date. Inserted as '' it is written quoted, and replacing it keeps that quoting.
  const quoted = fill(fill(raw, ''), value)
  if (readsBack(quoted)) return quoted
  throw new Error(`"${field}" does not read back as written`)
}

export interface ContentStoreOptions {
  /**
   * Minimum ms between on-disk generation-marker probes when the in-memory
   * index is otherwise fresh (see content-index-generation.ts). The probe is
   * one small readFile; the 1s default matches the schema-cache mtime
   * debounce. Tests pass 0 for deterministic cross-process scenarios.
   */
  indexFreshnessIntervalMs?: number
  /**
   * Directory name (relative to `root`) holding the content tree — i.e.
   * `config.contentRoot`. The ID index scans from here, so a non-default content
   * root would otherwise build the index from a directory that does not exist:
   * empty, so every ID-based lookup (reference resolution, entry links, order
   * cleanup, rename) silently misses while path-based reads keep working.
   * Defaults to 'content'.
   *
   * ENFORCED BY LINT, not by the type -- the `no-restricted-syntax` rule on
   * `new ContentStore(...)` in eslint.config.mjs, scoped to non-test sources.
   * Omitting it is silent and data-shaped when wrong, so every production
   * construction must pass it; making the field required in the TYPE would force
   * the argument on dozens of test call sites that legitimately want the default.
   */
  contentRootName?: string
  /**
   * [SYNC-C1] Bounded wait (ms) for the branch's cross-host content-write lock
   * before a mutation gives up with {@link BranchSyncingError}. See
   * `utils/content-write-lock.ts` for why the default is short. Tests pass a
   * small value to keep contention cases fast.
   */
  contentWriteLockWaitMs?: number
}

const DEFAULT_INDEX_FRESHNESS_INTERVAL_MS = 1000
/**
 * At most one suspicious-lookup forced rescan per store per this window, so
 * genuinely dangling IDs cannot trigger a full tree scan on every lookup.
 */
const FORCED_REFRESH_MIN_INTERVAL_MS = 5000

/** Internal sentinel: a lookup result that suggests this store's index is stale. */
const STALE_LOOKUP = Symbol('stale-index-lookup')

/** A resolver's own `MissingReference`; a full target never carries `unavailable`. */
const isMissingReference = (value: Record<string, unknown>): value is MissingReference =>
  value.unavailable === true && value.reason === 'missing'

/**
 * Per-batch memo for reference resolution, keyed by content ID (plus `includeBody`).
 *
 * A batch surface resolves the SAME reference over and over: a shared block referenced by 40
 * pages costs 40 separate `read()`s of one small file in a single `listEntries()` pass. One
 * cache per batch and each distinct target is read once.
 *
 * Values are the in-flight **promise**, so concurrent lookups inside a `Promise.all` collapse
 * onto one read. What is cached is the READ, not the object handed out: every occurrence gets
 * its own deep copy (see `resolveSingleReference`).
 *
 * Lifetime is one `listEntries()` / `buildContentTree()` call, with no invalidation -- strictly
 * shorter than the `ContentStore` whose memoized `idIndex()` it sits on, so it adds no
 * staleness window and is out of scope for the generation-marker protocol in
 * `docs/concurrency.md`. Never make one module-global, persist one, or reuse one across
 * requests. A cached value has the batch's {@link ReferenceTargetAccess} already applied, so a
 * cache must never be shared by two readers.
 *
 * Misses are memoized alongside hits so one batch stays internally coherent: a shared block
 * resolving to data on page 1 and a `MissingReference` on page 40 of one sitemap is worse than
 * either consistent answer. Each DISTINCT id still gets its full self-healing retry, inside the
 * memo.
 */
export type ReferenceResolveCache = Map<string, Promise<Record<string, unknown>>>

/** Create a cache for one batch of reference resolution. See {@link ReferenceResolveCache}. */
export const createReferenceResolveCache = (): ReferenceResolveCache => new Map()

/**
 * Whether the reader may see a reference's target in full, given the target's logical path
 * (`entryLogicalPath`). A denied target resolves to a `RestrictedReference` (entry-schema.ts).
 *
 * Built from `services.createContentAccessChecker` for the request's user, so reference
 * targets are judged by the same rules as the entry being read. Omitted, every target resolves
 * in full, which is what a build and a static deployment want (merged content is public there).
 * Every request-time surface that returns resolved data to a user passes one.
 */
export type ReferenceTargetAccess = (logicalPath: LogicalPath) => boolean

export interface ReadOptions {
  resolveReferences?: boolean
  /** See {@link ReferenceTargetAccess}. */
  referenceAccess?: ReferenceTargetAccess
  /**
   * Read an entry of an `unavailable` entry type as raw data instead of throwing
   * {@link SchemaUnavailableError}: for reads of it as another entry's reference target
   * (resolution embeds that raw data; the picker takes a label from it), never for one an
   * author edits.
   */
  allowUnavailableEntryType?: boolean
}

/** A write under its locks: done, or needing its text made again from the file's new bytes. */
type LockedWrite = ContentDocument | { reserialiseOnto?: string }

export class ContentStore {
  private readonly root: string
  /** See ContentStoreOptions.contentRootName — the ID index scan root. */
  private readonly contentRootName: string
  private readonly schemaIndex: Map<string, FlatSchemaItem>
  /** Swapped wholesale on rebuild — in-flight callers keep their (older) snapshot. */
  private _idIndex: ContentIdIndex
  /** Bumped by invalidateIndex(); when it differs from loadedIndexGeneration the index is stale. */
  private indexGeneration = 0
  private loadedIndexGeneration = -1
  /**
   * On-disk generation token (content-index-generation.ts) the current index
   * was built against. undefined = never captured; null = marker absent at
   * build time. Assigned only by the rebuild path and by guarded self-adoption
   * after this store's own mutations.
   */
  private loadedDiskGeneration: string | null | undefined = undefined
  private lastDiskProbeMs = 0
  private lastForcedRefreshMs = 0
  private readonly indexFreshnessIntervalMs: number
  /** See ContentStoreOptions.contentWriteLockWaitMs. */
  private readonly contentWriteLockWaitMs: number
  /** In-flight index build, shared by concurrent idIndex() callers so scans never interleave. */
  private indexBuild: Promise<unknown> | null = null

  constructor(root: string, flatSchema: FlatSchemaItem[], options: ContentStoreOptions = {}) {
    this.root = path.resolve(root)
    this.contentRootName = options.contentRootName || 'content'
    this.indexFreshnessIntervalMs =
      options.indexFreshnessIntervalMs ?? DEFAULT_INDEX_FRESHNESS_INTERVAL_MS
    this.contentWriteLockWaitMs =
      options.contentWriteLockWaitMs ?? DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS
    this.schemaIndex = new Map(flatSchema.map((item) => [item.logicalPath, item]))
    this._idIndex = new ContentIdIndex(this.root)
    registerContentIndexForInvalidation(this.root, this)
  }

  /**
   * [SYNC-C1] Run a working-tree mutation under the branch's cross-host
   * content-write lock (utils/content-write-lock.ts), on top of the in-process
   * locks the callee takes for itself. The in-process mutex serializes writers
   * inside ONE process and says nothing about the EC2 worker rebasing this same
   * tree on shared EFS, which destroys an in-flight save.
   *
   * Reads deliberately do NOT take it: an extra EFS round-trip per read is not an
   * acceptable cost, and a rebase cannot destroy a read.
   *
   * Acquisition order is always content lock -> `withLock`, never the reverse, so
   * the two cannot deadlock.
   */
  private async withContentWriteExclusion<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await withContentWriteLock(this.root, fn, this.contentWriteLockWaitMs)
    } catch (err: unknown) {
      // Translate at the boundary, after the bounded wait -- never inside the
      // acquire loop, which would disable its ELOCKED retry predicate.
      if (err instanceof ContentWriteLockBusyError)
        throw new BranchSyncingError(err.message, err.outcome)
      throw err
    }
  }

  /**
   * Mark the ID index stale so the next idIndex() access rebuilds it from disk.
   *
   * Called (via content-index-registry) after in-process operations that change the
   * working tree underneath this store — git checkout/merge/rebase, the worker's
   * rebase loop, sync-core's content replacement. Without it, ID→path lookups keep
   * resolving to pre-mutation paths and saves can target moved/deleted files.
   * Cheap: bumps a generation counter, the rebuild is lazy.
   */
  public invalidateIndex(): void {
    this.indexGeneration++
  }

  /**
   * The ID index, rebuilt first if stale. Loads lazily, rebuilds after
   * invalidateIndex(), and otherwise reuses the built index apart from a throttled
   * probe of the on-disk generation marker, which detects mutations by OTHER
   * processes sharing this root (e.g. on EFS).
   */
  public async idIndex(): Promise<ContentIdIndex> {
    // Cross-process freshness probe: with the in-memory generations already matching,
    // cheaply check whether another process bumped the on-disk marker. Skipped while a
    // rebuild is due anyway — the rebuild below captures the marker itself.
    if (this.loadedIndexGeneration === this.indexGeneration && this.shouldProbeDiskGeneration()) {
      const diskToken = await readContentIndexGeneration(this.root)
      if (diskToken !== this.loadedDiskGeneration) {
        this.indexGeneration++
      }
    }

    while (this.loadedIndexGeneration !== this.indexGeneration) {
      if (this.indexBuild) {
        // Another caller is already rebuilding — wait, then re-check freshness.
        await this.indexBuild
        continue
      }
      const generation = this.indexGeneration
      const build = (async () => {
        // Capture the marker BEFORE scanning: a bump landing mid-scan then
        // differs from the token recorded below, forcing a rebuild on the
        // next probe instead of being silently missed.
        const diskToken = await readContentIndexGeneration(this.root)
        // Build into a fresh instance and swap, instead of clearing in place:
        // in-flight callers hold the previous reference across awaits and must
        // keep seeing a consistent (if outdated) snapshot, never a half-built one.
        const fresh = new ContentIdIndex(this.root)
        await fresh.buildFromFilenames(this.contentRootName)
        return { diskToken, fresh }
      })()
      this.indexBuild = build
      let result: { diskToken: string | null; fresh: ContentIdIndex }
      try {
        result = await build
      } finally {
        this.indexBuild = null
      }
      // Swap and record in one synchronous continuation (only the rebuild path
      // assigns these; waiters above never do), so callers resuming after us
      // observe a consistent index/generation/token triple. If invalidateIndex()
      // ran mid-build the generations won't match and we rebuild.
      this._idIndex = result.fresh
      this.loadedIndexGeneration = generation
      this.loadedDiskGeneration = result.diskToken
      // The build just captured a fresh token — it counts as a probe.
      this.lastDiskProbeMs = Date.now()
    }
    return this._idIndex
  }

  /**
   * Throttle for the on-disk marker probe. Stamps the clock synchronously
   * before the caller's readFile so concurrent idIndex() callers don't
   * double-probe (and double-rebuild) on the same token change.
   */
  private shouldProbeDiskGeneration(): boolean {
    const now = Date.now()
    if (now - this.lastDiskProbeMs < this.indexFreshnessIntervalMs) return false
    this.lastDiskProbeMs = now
    return true
  }

  /**
   * After one of this store's own successful mutations: publish it to other
   * processes (bump the on-disk marker) and adopt the written token, since the
   * in-memory index was already updated incrementally. Adoption is skipped unless
   * the index is quiescent and `updatedIndex` is still the live instance: a rebuild
   * that raced the mutation may have scanned before our file change, so leaving the
   * recorded token older lets the next probe observe our bump and heal.
   */
  private async recordOwnMutation(updatedIndex: ContentIdIndex): Promise<void> {
    const token = await bumpContentIndexGeneration(this.root)
    if (
      token !== null &&
      this.indexBuild === null &&
      this.loadedIndexGeneration === this.indexGeneration &&
      this._idIndex === updatedIndex
    ) {
      this.loadedDiskGeneration = token
    }
  }

  /**
   * Backstop for the residual staleness windows of the cross-process marker (NFS
   * attribute caching, probe throttle, self-adoption — see
   * content-index-generation.ts): force one rebuild in response to a suspicious
   * lookup (an ID miss, or an index hit whose file is gone), throttled so a
   * genuinely dangling ID costs at most one rescan per window. Returns true only if
   * THIS call refreshed; a caller that loses the throttle race must still retry its
   * lookup, since idIndex() dedupes concurrent builds and the winner rebuilds for
   * everyone.
   */
  private async refreshIndexForSuspiciousLookup(): Promise<boolean> {
    const now = Date.now()
    if (now - this.lastForcedRefreshMs < FORCED_REFRESH_MIN_INTERVAL_MS) return false
    this.lastForcedRefreshMs = now
    this.invalidateIndex()
    await this.idIndex()
    return true
  }

  /**
   * Every file in `dir` whose filename embeds `id`, as root-relative paths (empty
   * when there is no such file, or no such dir).
   *
   * [F1] Returns ALL matches, not the first: more than one match is a duplicate-ID
   * pair, and callers must be able to tell that apart from a clean single hit rather
   * than silently picking whichever one `readdir()` happened to yield first.
   */
  private async findEntryPathsById(dir: string, id: string): Promise<string[]> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return []
      throw err
    }
    const matches: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) continue
      if (extractIdFromFilename(entry.name) === id) {
        matches.push(path.relative(this.root, path.join(dir, entry.name)))
      }
    }
    return matches.sort()
  }

  public getSchemaItems(): IterableIterator<FlatSchemaItem> {
    return this.schemaIndex.values()
  }

  private assertSchemaItem(path: LogicalPath): FlatSchemaItem {
    const normalized = normalizeFilesystemPath(path)
    const item = this.schemaIndex.get(normalized)
    if (!item) {
      throw new ContentStoreError(`Unknown schema item: ${path}`, 'NO_SCHEMA_ITEM')
    }
    return item
  }

  /**
   * Is this path a COLLECTION schema item?
   *
   * The non-throwing form of `assertCollection`, reading the same `schemaIndex` -- which is the
   * point: a caller that gates on this cannot disagree with what `buildPaths` will then do,
   * because the Map is last-wins where a subcollection's path collides with a parent's
   * entry-type name. A `find` over the flat schema LIST is first-wins and would not.
   *
   * Type-only, deliberately: `resolvePath` additionally requires `entries`, but a collection
   * with subcollections and no entries of its own is legal, and testing for that here would
   * reject something `buildPaths` accepts.
   *
   * Exists for `readByUrlPath`'s URL-addressability gate; see `ReadContentInput`'s
   * `urlAddressableOnly`.
   */
  public isCollectionPath(collectionPath: LogicalPath): boolean {
    return this.schemaIndex.get(normalizeFilesystemPath(collectionPath))?.type === 'collection'
  }

  /**
   * Does this collection declare `entryTypeName` in its `entries` config?
   *
   * Mirrors `parseTypedFilename(filename, collection.entries)`, which is how `listEntries`
   * decides whether a file on disk is one of the collection's entries at all. `buildPaths`'
   * own directory scan deliberately does NOT check this -- it matches on slug alone, so an
   * entry whose type was renamed out of the schema stays findable and therefore editable,
   * renameable and deletable. Only URL resolution consults this, so what enumeration hides is
   * not served.
   *
   * Returns FALSE when the collection declares no `entries` at all -- stricter than
   * `parseTypedFilename`'s own guard, and deliberately so: the enumerating surface is
   * `listCollectionEntries`, which returns `[]` outright for such a collection, so a URL read
   * resolving a file sitting in one would answer where nothing is advertised.
   *
   * Returns true for a path that is not a collection at all, because that is rule 1's
   * question, and under `urlAddressableOnly` rule 1 has already rejected it.
   */
  public declaresEntryType(collectionPath: LogicalPath, entryTypeName: string): boolean {
    const item = this.schemaIndex.get(normalizeFilesystemPath(collectionPath))
    if (item?.type !== 'collection') return true
    if (!item.entries) return false
    return item.entries.some((e) => e.name === entryTypeName)
  }

  private assertCollection(collectionPath: LogicalPath): FlatSchemaItem & { type: 'collection' } {
    const item = this.assertSchemaItem(collectionPath)
    if (item.type !== 'collection') {
      throw new ContentStoreError(`Path is not a collection: ${collectionPath}`, 'NO_SCHEMA_ITEM')
    }
    return item
  }

  /**
   * Lock key for an existing entry, addressed by its permanent content ID --
   * stable across renames, which is the whole point of this locking scheme.
   * Namespaced by store root: the same content ID exists in every clone of a
   * branch and one process can hold stores on several clones at once, so the
   * prefix scopes the keyspace per store and keeps it disjoint from other
   * modules' raw-path-keyed locks sharing the same withLock() map.
   */
  private idLockKey(id: string): string {
    return `${this.root}:id:${id}`
  }

  /**
   * Stable collection+slug identifier for lock-key namespacing. Mirrors
   * buildPaths()' entry-type delegation: an entry-type item delegates to its
   * parent collection with the slug defaulting to the entry type's own name.
   */
  private collectionSlugKey(schemaItem: FlatSchemaItem, slug: string): string {
    if (schemaItem.type === 'entry-type') {
      return `${schemaItem.parentPath}/${slug || schemaItem.name}`
    }
    return `${schemaItem.logicalPath}/${slug}`
  }

  /**
   * Lock key for a not-yet-existing entry (a create). Serializes concurrent
   * same-slug creates WITHIN this process: the second call's in-lock buildPaths()
   * re-resolution finds the first call's just-written file and folds in as an edit.
   *
   * A create racing from a DIFFERENT process is NOT covered by this in-process
   * mutex, and that is accepted: each writer mints its own fresh ID and filename, so
   * both writes succeed and the result is two same-slug files with different IDs (a
   * slug-uniqueness violation surfaced on the next listing/lookup), never a
   * duplicate-ID collision that would poison index rebuilds.
   */
  private createLockKey(schemaItem: FlatSchemaItem, slug: string): string {
    return `${this.root}:create:${this.collectionSlugKey(schemaItem, slug)}`
  }

  /**
   * Lock key for a write()/delete() pre-pass classification: an existing entry
   * locks on its content ID (idLockKey()), a not-yet-existing one on a per-slug
   * create-key (createLockKey()). An entry with no embedded ID falls back to its
   * physical path -- renameEntry() refuses to touch those (its four-part filename
   * check), so they have no rename race to guard against.
   */
  private entryLockKey(
    schemaItem: FlatSchemaItem,
    slug: string,
    prePass: { existed: boolean; id?: string; absolutePath: string },
  ): string {
    if (!prePass.existed) return this.createLockKey(schemaItem, slug)
    return prePass.id ? this.idLockKey(prePass.id) : prePass.absolutePath
  }

  /**
   * Refuse a create/rename that would give a second entry a `urlPath` another entry already
   * holds. See url-collision.ts for the two shapes that count, and the legitimate
   * landing-page-beside-a-collection shape that deliberately does not.
   */
  private async assertUrlPathAvailable(collectionDir: string, slug: string): Promise<void> {
    const claimant = await findUrlPathClaimant({
      collectionDir,
      slug,
      contentRoot: path.resolve(this.root, this.contentRootName),
    })
    if (!claimant) return

    const relative = path.relative(this.root, claimant.physicalPath)
    const message =
      claimant.kind === 'sibling-collection-index'
        ? `An entry with slug "${slug}" would share a URL with the index entry of the ` +
          `"${claimant.name}" collection beside it ("${relative}"), and only one of them could ` +
          `be served there. Rename this entry, or remove that collection's index entry.`
        : `An index entry here would share a URL with the "${claimant.name}" entry in the parent ` +
          `collection ("${relative}"), and only one of them could be served there. Rename that ` +
          `entry, or give this collection's landing page a different slug.`

    throw new UrlPathConflictError(message, claimant.physicalPath)
  }

  /**
   * Build absolute and relative paths for an entry, filename pattern
   * `{type}.{slug}.{id}.{ext}`. `options.existingId` addresses a known entry; without it a
   * new ID is generated. `options.entryTypeName` picks among a collection's entry types,
   * defaulting to its default one.
   *
   * SECURITY BOUNDARY against path traversal: resolved paths must stay inside the content
   * root, slugs go through `validateSlug`, and everything is `path.resolve`d before those
   * checks. All of it runs BEFORE any file I/O in resolveDocumentPath(), so permission checks
   * happen before filesystem access.
   */
  private async buildPaths(
    schemaItem: FlatSchemaItem,
    slug: string,
    options: { existingId?: string; entryTypeName?: string } = {},
  ): Promise<{
    absolutePath: string
    relativePath: PhysicalPath
    /** The entry's logical path, the form path-permission rules match (`entryLogicalPath`). */
    logicalPath: LogicalPath
    /** The collection the entry file lives in: the parent, when an entry-type item delegated. */
    collectionPath: LogicalPath
    /** The entry's slug within that collection, lowercased as listings report it. */
    slug: Slug
    id?: string
    /**
     * Always populated for a valid schema item: the collection branch below resolves a name
     * (falling back to `'entry'` when the collection has no matching/default entry type
     * config) and the entry-type branch delegates to it with its own name. Anything else
     * throws below rather than returning.
     */
    entryTypeName: string
    /**
     * True if this slug already had a file on disk (the directory scan found one, or
     * `options.existingId` asserts one) -- i.e. this resolution is an edit, not a create.
     * write()/delete()/renameEntry() use it to pick a stable lock key (see entryLockKey()).
     * NOT the same as `id` being set: a brand-new entry also gets an `id`, generated below.
     */
    existed: boolean
  }> {
    const rootWithSep = this.root.endsWith(path.sep) ? this.root : `${this.root}${path.sep}`

    // Entry-type items delegate to their parent collection, using the same
    // {type}.{slug}.{id}.{ext} pattern, with the slug defaulting to the entry type's own
    // name. That is DIRECT ContentStore usage -- store.read('content/home', '') and the
    // read({ entryPath: 'content/home' }) API built on it. The API layer resolves paths via
    // resolvePath(), which returns the parent collection directly and so never lands here.
    //
    // readByUrlPath must not reach this branch: `resolveUrlPathCandidates` produces
    // `content/<typeName>` for the URL `/<typeName>`, which the delegation would answer with
    // the parent collection's index entry -- a URL no forward surface publishes. That is
    // enforced on the read path (every candidate's entryPath must be a collection, see
    // `isCollectionPath` and `ReadContentInput.urlAddressableOnly`) rather than by narrowing
    // the delegation itself, which write()/renameEntry()/delete() also resolve through.
    if (schemaItem.type === 'entry-type') {
      const parentPath = schemaItem.parentPath || ''
      const parentCollection = this.schemaIndex.get(parentPath)
      if (!parentCollection || parentCollection.type !== 'collection') {
        throw new ContentStoreError(
          `Parent collection not found for entry type: ${schemaItem.name}`,
          'NO_SCHEMA_ITEM',
        )
      }
      const effectiveSlug = slug || schemaItem.name
      return this.buildPaths(parentCollection, effectiveSlug, {
        ...options,
        entryTypeName: schemaItem.name,
      })
    }

    // Collection entries: {type}.{slug}.{id}.{ext}
    if (schemaItem.type === 'collection') {
      const safeSlug = slug.replace(/^\/+/, '').toLowerCase()
      if (!safeSlug) {
        throw new ContentStoreError('Slug is required for collection entries', 'VALIDATION')
      }
      // Security: Validate slug format (prevents ../../../etc/passwd)
      validateSlug(safeSlug)

      let entryTypeConfig: EntryTypeConfig | undefined
      if (options.entryTypeName) {
        entryTypeConfig = schemaItem.entries?.find((e) => e.name === options.entryTypeName)
        if (!entryTypeConfig) {
          throw new ContentStoreError(
            `Entry type '${options.entryTypeName}' not found in collection`,
            'NO_SCHEMA_ITEM',
          )
        }
      } else {
        entryTypeConfig = getDefaultEntryType(schemaItem.entries)
      }

      const format = entryTypeConfig?.format || 'json'
      const ext = getFormatExtension(format)
      const entryTypeName = entryTypeConfig?.name || 'entry'

      // Resolve the full collection path with embedded IDs
      // e.g., "content/docs/api" → "content/docs.bChqT78gcaLd/api.meiuwxTSo7UN"
      let collectionRoot = await resolveCollectionPath(this.root, schemaItem.logicalPath)

      if (!collectionRoot) {
        // No collection directory yet: use the logical path, write() creates it.
        collectionRoot = path.resolve(this.root, schemaItem.logicalPath)
      }

      // Security: no link among the collection's directories. Every read or write addressed by
      // collection and slug resolves here; listings and the submit-time field fill check themselves.
      if (!(await isUnlinkedWithin(this.root, collectionRoot))) {
        throw new ContentStoreError(`Collection not found: ${schemaItem.logicalPath}`, 'NOT_FOUND')
      }

      // Security: Prevent path traversal at collection level
      if (!collectionRoot.startsWith(rootWithSep)) {
        throw new ContentStoreError('Path traversal detected', 'VALIDATION')
      }

      let id = options.existingId
      let existingFilename: string | undefined
      let existingEntryType: string | undefined
      let foundExisting = false

      if (!id) {
        const entries = await fs.readdir(collectionRoot, { withFileTypes: true }).catch(() => [])
        const existingFile = entries.find((entry) => {
          // A link is no entry, as in a listing.
          if (!entry.isFile()) return false
          const fileEntryType = extractEntryTypeFromFilename(entry.name)
          const existingSlug = extractSlugFromFilename(entry.name, fileEntryType || undefined)
          return existingSlug === safeSlug
        })

        if (existingFile) {
          id = extractIdFromFilename(existingFile.name) || undefined
          // Remember original filename for legacy files without IDs
          existingFilename = existingFile.name
          // Extract and preserve entry type from existing file (immutable after creation)
          existingEntryType = extractEntryTypeFromFilename(existingFile.name) || undefined
          foundExisting = true
        }
      }

      const existed = foundExisting || Boolean(options.existingId)

      const finalEntryTypeName = existingEntryType || entryTypeName

      let filename: string
      if (existingFilename) {
        // Existing file found - use its original filename to preserve on-disk casing
        filename = existingFilename
      } else {
        if (!id) {
          id = generateId()
        }
        filename = `${finalEntryTypeName}.${safeSlug}.${id}${ext}`
      }
      const resolved = path.resolve(collectionRoot, filename)
      const collectionRootWithSep = collectionRoot.endsWith(path.sep)
        ? collectionRoot
        : `${collectionRoot}${path.sep}`

      // Security: Prevent path traversal at entry level
      if (!resolved.startsWith(collectionRootWithSep)) {
        throw new ContentStoreError('Path traversal detected', 'VALIDATION')
      }

      return {
        absolutePath: resolved,
        relativePath: path.relative(this.root, resolved) as PhysicalPath,
        logicalPath: entryLogicalPath(schemaItem.logicalPath, safeSlug),
        collectionPath: schemaItem.logicalPath,
        slug: safeSlug as Slug,
        id,
        entryTypeName: finalEntryTypeName,
        existed,
      }
    }

    throw new ContentStoreError('Invalid schema item type', 'VALIDATION')
  }

  /** The file a write is about to replace, with the mtime its version is checked against. */
  private async readTarget(
    absolutePath: string,
  ): Promise<{ content: string; mtimeMs: number } | undefined> {
    const file = await readContainedFile(this.root, absolutePath)
    return file && { content: file.bytes.toString('utf8'), mtimeMs: file.mtimeMs }
  }

  /** Resolve path segments to a collection schema item plus the trailing slug. */
  resolvePath(pathSegments: string[]): {
    schemaItem: FlatSchemaItem
    slug: Slug
  } {
    if (pathSegments.length === 0) {
      throw new ContentStoreError('Empty path', 'VALIDATION')
    }

    const logicalPath = pathSegments.join('/')

    // Last segment of an API-validated LogicalPath; normalize to lowercase
    const slug = pathSegments[pathSegments.length - 1].toLowerCase() as Slug
    const collectionPath = pathSegments.slice(0, -1).join('/')
    const normalizedCollection = normalizeFilesystemPath(collectionPath)
    const collection = this.schemaIndex.get(normalizedCollection)

    if (collection?.type === 'collection' && collection.entries) {
      return {
        schemaItem: collection,
        slug,
      }
    }

    throw new ContentStoreError(`No schema item found for path: ${logicalPath}`, 'NO_SCHEMA_ITEM')
  }

  async resolveDocumentPath(schemaPath: LogicalPath, slug = '') {
    const schemaItem = this.assertSchemaItem(schemaPath)
    return await this.buildPaths(schemaItem, slug)
  }

  /**
   * Read one entry. References resolve unless `resolveReferences: false`; a target that
   * `referenceAccess` denies resolves to a `RestrictedReference` rather than its data.
   */
  async read(
    collectionPath: LogicalPath,
    slug: Slug | '' = '',
    options: ReadOptions = {},
  ): Promise<ContentDocument> {
    const schemaItem = this.assertSchemaItem(collectionPath)
    const {
      absolutePath,
      relativePath,
      existed,
      entryTypeName: resolvedEntryTypeName,
    } = await this.buildPaths(schemaItem, slug)
    // A missing entry stays a not-found below, whatever its collection's default type.
    if (existed && !options.allowUnavailableEntryType) {
      this.assertEntryTypeAvailable(schemaItem, resolvedEntryTypeName)
    }
    // The version token and the bytes come from one open, the token first: a write landing in
    // between can only give newer content an older token, so the next save 409s (safe), never old
    // content a new token -- a silent overwrite of a concurrent write.
    const file = await readContainedFile(this.root, absolutePath)
    if (!file) throw new FileMissingError('Entry file not found')
    const raw = file.bytes.toString('utf8')

    let doc: ContentDocument
    let format: ContentFormat
    let fields: EntrySchema

    if (schemaItem.type === 'entry-type') {
      format = schemaItem.format
      fields = schemaItem.schema
    } else {
      // Collection entry — use actual entry type from filename, fall back to default
      let entryTypeConfig: EntryTypeConfig | undefined
      if (resolvedEntryTypeName && schemaItem.entries) {
        entryTypeConfig = (schemaItem.entries as readonly EntryTypeConfig[]).find(
          (e) => e.name === resolvedEntryTypeName,
        )
      }
      if (!entryTypeConfig) {
        entryTypeConfig = getDefaultEntryType(schemaItem.entries)
      }
      format = entryTypeConfig?.format || 'json'
      fields = entryTypeConfig?.schema || []
    }

    if (format === 'json') {
      const data = asRecord(JSON.parse(raw))
      doc = {
        collection: schemaItem.logicalPath,
        collectionName: schemaItem.name,
        format: 'json',
        data,
        relativePath,
        absolutePath,
      }
    } else if (format === 'yaml') {
      const data = asRecord(parseYaml(raw))
      doc = {
        collection: schemaItem.logicalPath,
        collectionName: schemaItem.name,
        format: 'yaml',
        data,
        relativePath,
        absolutePath,
      }
    } else {
      const parsed = parseFrontmatter(raw)
      doc = {
        collection: schemaItem.logicalPath,
        collectionName: schemaItem.name,
        format: format,
        data: asRecord(parsed.data),
        body: parsed.content,
        bodyFieldName: findBodyFieldName(fields),
        relativePath,
        absolutePath,
      }
    }

    // Before references resolve into it. An item saved without a key is keyed by its content, as
    // the listing and the write path do (`item-keys.ts`).
    doc.data = entryAsRead(fields, doc.data)

    if (options.resolveReferences !== false) {
      doc.data = await this.resolveReferencesInData(
        doc.data,
        fields,
        undefined,
        options.referenceAccess,
        {
          entry: slug ? entryLogicalPath(schemaItem.logicalPath, slug) : schemaItem.logicalPath,
          prefix: '',
        },
      )
    }

    doc.version = file.mtimeMs
    return doc
  }

  async write(
    collectionPath: LogicalPath,
    slug: Slug | '' = '',
    input: WriteInput,
    entryTypeName?: string,
    existingId?: ContentId,
    options: {
      /**
       * Runs once the file is written, under both of the write's locks, so what it changes about
       * the entry no other writer or rebase sees before it does. A throw rejects the write, though
       * the file is already written.
       */
      afterWrite?: (written: { id?: string; relativePath: PhysicalPath }) => Promise<void>
    } = {},
  ): Promise<ContentDocument> {
    // Warm the index outside the lock (a full scan must not hold the entry lock)
    await this.idIndex()
    const schemaItem = this.assertSchemaItem(collectionPath)

    // Determine expected format and fields (validation — outside lock so errors are immediate)
    let expectedFormat: ContentFormat
    let fields: EntrySchema = []
    if (schemaItem.type === 'entry-type') {
      expectedFormat = schemaItem.format
      fields = schemaItem.schema
    } else {
      let entryTypeConfig: EntryTypeConfig | undefined
      if (entryTypeName) {
        entryTypeConfig = schemaItem.entries?.find((e) => e.name === entryTypeName)
        if (!entryTypeConfig) {
          throw new ContentStoreError(
            `Entry type '${entryTypeName}' not found in collection`,
            'NO_SCHEMA_ITEM',
          )
        }
      } else {
        entryTypeConfig = getDefaultEntryType(schemaItem.entries)
      }
      expectedFormat = entryTypeConfig?.format || 'json'
      fields = entryTypeConfig?.schema || []
    }

    if (expectedFormat !== input.format) {
      throw new ContentStoreError(
        `Format mismatch: expects ${expectedFormat}, got ${input.format}`,
        'VALIDATION',
      )
    }

    // Pre-pass: resolve paths OUTSIDE the lock, but ONLY to classify existing-vs-new and pick
    // a stable lock key -- never for the actual write. buildPaths() resolves the physical path
    // by directory-scanning for the slug, and that resolution goes stale the instant a
    // concurrent renameEntry() completes, so it must be re-resolved as ground truth once the
    // lock is held (see entryLockKey()). The format check above still runs unlocked.
    const prePass = await this.buildPaths(schemaItem, slug, { entryTypeName, existingId })
    // The type the entry is written as: its on-disk one when it exists, else the requested/default.
    this.assertEntryTypeAvailable(schemaItem, prePass.entryTypeName)
    let lockKey = this.entryLockKey(schemaItem, slug, prePass)

    // Serialising is the expensive, synchronous part of a save, and nothing refreshes the lock
    // while it runs, so it happens out here. Its result is a function of the bytes it was
    // re-applied onto and nothing else on disk, so under the locks it is used only when the file
    // still holds exactly those bytes; otherwise the locks are let go and it is done again.
    // Skipped for a version the file no longer has: the check under the locks will refuse it.
    const before = await this.readTarget(prePass.absolutePath)
    let prepared: { onto: string | undefined; content: string } | undefined
    if (
      input.expectedVersion === undefined ||
      (before?.mtimeMs ?? null) === input.expectedVersion
    ) {
      prepared = {
        onto: before?.content,
        content: serializeEntry(input, before?.content, fields),
      }
    }

    // Reclassification loop: the world can change between the pre-pass and lock acquisition (a
    // concurrent renameEntry() freeing this slug flips existing->new; a concurrent create
    // landing flips new->existing). Writing under the WRONG kind of key bypasses serialization
    // against writers holding the right one -- e.g. a reclassified-to-create write under an
    // id-key racing a create-key holder on the same slug, producing two same-slug files. So
    // after the in-lock re-resolution, re-derive the key and, on mismatch, release and
    // re-acquire under the current one. Bounded: each flip requires another mutator to have
    // completed in the gap, so the cap only guards pathological scheduling.
    // [SYNC-C1] Cross-host exclusion against the worker's rebase loop wraps that whole loop, with
    // no window between its attempts where a rebase could start. Everything decided under it is
    // decided again after a re-serialisation.
    const writeUnderLock = async (): Promise<LockedWrite> => {
      const RETRY_KEY = Symbol('retry-with-new-lock-key')
      for (let attempt = 0; attempt < 10; attempt++) {
        const outcome = await withLock(lockKey, async (): Promise<LockedWrite | symbol> => {
          // Re-resolve inside the lock: ground truth after acquisition, since a concurrent
          // renameEntry() may have moved this entry since the pre-pass.
          const inLock = await this.buildPaths(schemaItem, slug, {
            entryTypeName,
            existingId,
          })
          const currentKey = this.entryLockKey(schemaItem, slug, inLock)
          if (currentKey !== lockKey) {
            lockKey = currentKey
            return RETRY_KEY
          }
          const { absolutePath, relativePath, id } = inLock

          // [F1] Duplicate-ID guard. INVARIANT: a write must never remove or modify a file it
          // did not address. The post-write index-repair step below deletes the path the index
          // holds for this ID when it differs from the one being written ("the slug changed"),
          // which is sound only while an ID identifies exactly one file. A
          // quarantined duplicate (ContentIdIndex's quarantine, from rename-crash debris or a
          // merge) is still addressable by collection+slug -- buildPaths() resolves slugs by
          // directory scan and knows nothing about the quarantine -- so a save to it would
          // unlink a different document while reporting success. Refuse instead (see
          // DuplicateContentIdError).
          //
          // Runs before any mutation, so a refusal leaves the tree exactly as it was. Two
          // independent detections, because neither alone covers everything:
          //   1. the index's own quarantine record -- catches a duplicate whose other copy
          //      lives in a different directory, and the ID-addressed (existingId) shape where
          //      the target is a fresh third path; needs the index to have scanned the
          //      duplicate.
          //   2. disk-verified ambiguity -- the file we are about to write AND the indexed
          //      location both exist right now. Independent of index freshness, which is what
          //      makes the common slug-addressed save safe even against an index built before
          //      the duplicate landed.
          // Neither fires for the ordinary slug-change save of a non-duplicated entry: there
          // the indexed path exists but the target does not (it is about to be created), so
          // the cleanup below still removes exactly the file the caller relocated.
          if (id) {
            const guardIndex = this._idIndex
            const indexedPath = guardIndex.findById(id)?.relativePath ?? null
            if (indexedPath && indexedPath !== relativePath) {
              const quarantined = guardIndex.getDuplicateFor(id)
              const bothOnDisk =
                (await filePathExists(absolutePath)) &&
                (await filePathExists(path.join(this.root, indexedPath)))
              if (quarantined || bothOnDisk) {
                throw new DuplicateContentIdError(id, [
                  indexedPath,
                  relativePath,
                  ...(quarantined?.droppedPaths ?? []),
                  ...(quarantined ? [quarantined.keptPath] : []),
                ])
              }
            }
          }

          // The target as it is now, from one open: its mtime is the OCC version checked below,
          // and its bytes are what the comment-preserving serialisation further down re-applies
          // the payload onto, so the bytes kept are the bytes OCC validated. One open rather
          // than a path `stat` plus a later read because opening revalidates against the NFS
          // server, where a `stat` can answer from this host's cache for a file another host has
          // since replaced or deleted (utils/contained-file.ts, docs/concurrency.md). Inside withLock(lockKey) and
          // withContentWriteExclusion ([SYNC-C1]), so no writer or rebase moves it after this.
          const current = await this.readTarget(absolutePath)

          // OCC: undefined means no opinion (skip entirely, a blind write). A number means
          // "must match this mtime", and a missing file fails it too: the entry was deleted or
          // moved since the read, and writing would re-create it (`EntryGoneError`). `null`
          // means "must NOT exist yet" — the create-intent guard, without which a create
          // request against a slug that already has content falls through to an ordinary
          // blind overwrite. This is the authoritative check, so it holds even if a caller's
          // own pre-write existence check (e.g. the API layer's `documentExists`) went stale
          // under concurrency. It runs before the create-only guards below and before `mkdir`,
          // so a refused update neither re-creates a deleted collection directory nor reports
          // a create-only failure for a write that was never a create.
          if (input.expectedVersion === null && current) {
            throw new ContentConflictError('An entry with this slug already exists')
          }
          if (typeof input.expectedVersion === 'number') {
            if (!current) throw new EntryGoneError()
            if (current.mtimeMs !== input.expectedVersion) throw new ContentConflictError()
          }
          if (!prepared || prepared.onto !== current?.content) {
            return { reserialiseOnto: current?.content }
          }

          // [URL] Contested-URL guard, create only: an ordinary save cannot contest a URL it
          // already holds, and blocking it would trap the author in an entry they can no
          // longer edit.
          //
          // Keyed on whether the target file actually EXISTS, not on `inLock.existed`, whose
          // `existingId` half is a caller ASSERTION rather than disk truth -- so an
          // id-addressed write recreating an entry deleted out from under it (git, another
          // process) would skip the guard while in fact creating one.
          //
          // The slug is read back off the filename `buildPaths` actually chose, never the
          // caller's raw argument, which it strips leading slashes from and lowercases:
          // checking the raw value let `write(collection, '/guides', ...)` sail past a
          // `guides` claimant.
          //
          // Serialization comes from `withContentWriteExclusion` (the branch-wide, cross-host
          // lock wrapping this whole loop), NOT the per-entry lock: the two halves of a
          // contested pair live in DIFFERENT collections and take different entry-lock keys.
          if (!current) {
            const chosenSlug = extractSlugFromFilename(path.basename(absolutePath))

            // [SLUG] Routability guard, create only. `validateSlug` (in buildPaths) is the
            // path-traversal check and rejects only `/` and `\`, and has to stay that weak
            // because it also runs on every READ. So the filename grammar accepts slugs
            // `parseSlug` rejects (a dot, an underscore, a leading hyphen), while
            // `readByUrlPath` runs every URL candidate through `parseSlug` -- such an entry
            // writes fine, builds fine, gets a `generateStaticParams` entry and a sitemap
            // `<loc>`, then 404s on every actual visit. `assertRoutableSlugs`
            // (static/index.ts) fails the whole production build over it.
            //
            // Refuse at the moment the entry is CREATED, so the failure lands on the caller
            // that caused it rather than on whoever builds next. Create-only, keyed on the
            // target file not existing, for the same reason as the [URL] guard: content that
            // already has a non-conforming slug must stay editable, and renaming is the only
            // way out. Checked against the slug `buildPaths` chose (lowercased, leading
            // slashes stripped, entry-type name substituted for an empty slug), not the
            // caller's raw argument.
            const routable = parseSlug(chosenSlug)
            if (!routable.ok) {
              throw new ContentStoreError(
                `Cannot create entry "${chosenSlug}": ${routable.error}. An entry whose slug is ` +
                  'not addressable as a URL segment would build and then 404 on every visit.',
                'VALIDATION',
              )
            }

            await this.assertUrlPathAvailable(path.dirname(absolutePath), chosenSlug)
          }

          await fs.mkdir(path.dirname(absolutePath), { recursive: true })

          // Existence guard (cross-process): the caller asserts this entry exists
          // (existingId), so a missing file at the path about to be written means this store's
          // index may be stale -- another process may have renamed the entry. Recreating a
          // renamed entry's old path would leave two files with the same embedded ID and
          // poison every subsequent index rebuild. The directory listing is authoritative on
          // this host: if the ID's actual on-disk location differs from what the index
          // believes, fail with a conflict so the caller reloads fresh state. (An intentional
          // slug-change save passes: index and directory agree on the entry's current,
          // old-slug path. An external delete passes here, since the ID is nowhere on disk; a
          // write carrying a version has already been refused by the OCC check above, so only
          // a blind write re-creates it.)
          //
          // indexedRelPath reads the LIVE index synchronously — NOT idIndex(), which would
          // run a full rescan while holding the entry lock if invalidateIndex() fired since
          // the pre-lock warm-up. A stale live index only errs toward throwing: actualRelPath
          // comes from the fresh in-lock directory scan (ground truth), so staleness can turn
          // agree->disagree (a spurious conflict the caller already handles by reloading),
          // never disagree->agree. Fail-closed, never fail-open.
          if (existingId && !(await filePathExists(absolutePath))) {
            const actualRelPaths = await this.findEntryPathsById(
              path.dirname(absolutePath),
              existingId,
            )
            // [F1] Two files in the target directory carry this ID -- a duplicate the index
            // has not scanned yet (the guard above asks the index; this asks the directory).
            // Which one a single-match scan returns is readdir-order-dependent, so it would
            // 409 or pass at random, and passing meant unlinking one of two indistinguishable
            // documents. Refuse deterministically.
            if (actualRelPaths.length > 1) {
              throw new DuplicateContentIdError(existingId, actualRelPaths)
            }
            const actualRelPath = actualRelPaths[0] ?? null
            const indexedRelPath = this._idIndex.findById(existingId)?.relativePath ?? null
            if (actualRelPath !== null && actualRelPath !== indexedRelPath) {
              throw new ContentConflictError()
            }
          }

          // Comment preservation: `prepared` is the payload re-serialised onto the file's OWN
          // parsed document rather than a fresh one, so nodes the payload did not change -- and
          // their attached comments -- survive the write. JSON has no comments; it keeps
          // untouched lines' formatting. See utils/content-serialize.ts and
          // utils/json-source-splice.ts.
          //
          // INVARIANT, and the one case that does NOT preserve comments: `current` is the path
          // being WRITTEN. A relocating write -- the ID resolves to a different relativePath,
          // so the block below unlinks `staleOldAbsPath` -- finds nothing at the new path and
          // falls back to a plain stringify, losing the old file's comments. Unreachable
          // today: the editor renames through renameEntry(), which link()s the bytes across
          // intact, and no caller passes `existingId`. If a relocating write becomes
          // reachable, read the ID's current path instead of `absolutePath`.
          await heldContentWriteLease(this.root).writeFile(absolutePath, prepared.content)

          // Update the ID index after a successful write. Look up and mutate the LIVE index
          // in one synchronous window (no awaits in between): a concurrent rebuild may have
          // swapped in a fresh instance, and updates must land where future lookups go.
          const liveIndex = this._idIndex
          let staleOldAbsPath: string | null = null
          if (id) {
            const existing = liveIndex.findById(id)
            if (existing) {
              if (existing.relativePath !== relativePath) {
                // Slug changed — remember the orphaned old path to delete
                // below. Safe ONLY because the [F1] guard above has already
                // established that this ID is not on two files: without it
                // this line deletes a document the caller never addressed
                // (see DuplicateContentIdError). Do not move, weaken or skip
                // that guard while this unlink exists.
                staleOldAbsPath = path.join(this.root, existing.relativePath)
                liveIndex.updatePath(existing.id, relativePath)
              }
            } else {
              liveIndex.add({
                type: 'entry',
                relativePath,
                collection: collectionPath,
                slug: slug || undefined,
              })
            }
          }
          if (staleOldAbsPath) {
            await heldContentWriteLease(this.root).assertHeld()
            await fs.unlink(staleOldAbsPath).catch((err: unknown) => {
              if (!isNodeError(err) || err.code !== 'ENOENT') throw err
            })
          }
          await this.recordOwnMutation(liveIndex)
          await options.afterWrite?.({ id, relativePath })

          const afterStat = await fs.stat(absolutePath)
          const base = {
            collection: schemaItem.logicalPath,
            collectionName: schemaItem.name,
            relativePath,
            absolutePath,
            version: afterStat.mtimeMs,
          }

          if (input.format === 'json') {
            return { ...base, format: 'json' as const, data: input.data ?? {} }
          }
          if (input.format === 'yaml') {
            return { ...base, format: 'yaml' as const, data: input.data ?? {} }
          }
          return {
            ...base,
            format: input.format,
            data: input.data ?? {},
            body: input.body,
            bodyFieldName: findBodyFieldName(fields),
          }
        })
        if (typeof outcome !== 'symbol') return outcome
      }
      // Ten foreign mutations in our acquisition gaps in a row: contention, so let the caller
      // reload and retry.
      throw new ContentConflictError()
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      const outcome = await this.withContentWriteExclusion(writeUnderLock)
      if ('format' in outcome) return outcome
      const onto = outcome.reserialiseOnto
      prepared = { onto, content: serializeEntry(input, onto, fields) }
    }
    throw new ContentConflictError()
  }

  /**
   * Set top-level `field` of the entry file at `physicalPath` to the string `value` when the
   * file holds it empty (absent, null or ''), keeping every other byte. Resolves to the file's
   * version (the mtime `read()` reports) before and after the write, or undefined when it left
   * the file alone.
   *
   * PRECONDITION: the caller already holds this branch's content-write lock, which makes the
   * read and the write one critical section; a call outside it throws. This takes no lock
   * itself, since a nested acquisition fails busy and is why nothing holding that lock may call
   * `write()` (docs/concurrency.md, "Lock acquisition order").
   */
  async fillEmptyFieldWhileHoldingWriteLock(
    physicalPath: PhysicalPath,
    format: ContentFormat,
    field: string,
    value: string,
  ): Promise<{ previousVersion: number; version: number } | undefined> {
    const lease = heldContentWriteLease(this.root)
    const checked = validateAndNormalizePath(this.root, path.join(this.root, physicalPath))
    if (!checked.valid || !checked.normalizedPath) {
      throw new ContentStoreError(checked.error ?? 'Path traversal detected', 'VALIDATION')
    }
    const absolutePath = path.join(this.root, checked.normalizedPath)
    const current = await this.readTarget(absolutePath)
    if (!current) throw new EntryGoneError()
    const content = fillEmptyTopLevelField(current.content, format, field, value)
    if (content === undefined) return undefined
    await lease.writeFile(absolutePath, content)
    await this.recordOwnMutation(this._idIndex)
    return { previousVersion: current.mtimeMs, version: (await fs.stat(absolutePath)).mtimeMs }
  }

  /**
   * Read an entry by its ID (UUID).
   * Returns null if the ID doesn't exist or points to a collection.
   *
   * Suspicious results (ID missing from the index, or an index hit whose file
   * is gone) trigger one forced index refresh and a retry — self-healing for
   * mutations by other processes inside the marker's residual windows.
   */
  async readById(id: ContentId): Promise<ContentDocument | null> {
    const first = await this.readByIdOnce(id)
    if (first !== STALE_LOOKUP) return first
    if (!(await this.refreshIndexForSuspiciousLookup())) return null
    const second = await this.readByIdOnce(id)
    return second === STALE_LOOKUP ? null : second
  }

  private async readByIdOnce(id: ContentId): Promise<ContentDocument | null | typeof STALE_LOOKUP> {
    const idIndex = await this.idIndex()
    const location = idIndex.findById(id)
    if (!location) return STALE_LOOKUP
    if (location.type !== 'entry') return null
    try {
      return await this.read(location.collection!, location.slug!)
    } catch (err) {
      // Index hit but the file is gone — the typical symptom of an external
      // rename/delete this store hasn't observed yet.
      if (isNodeError(err) && err.code === 'ENOENT') return STALE_LOOKUP
      throw err
    }
  }

  /**
   * Returns null if no ID exists yet.
   */
  async getIdForEntry(collectionPath: LogicalPath, slug: Slug): Promise<ContentId | null> {
    const idIndex = await this.idIndex()
    const { relativePath } = await this.buildPaths(this.assertCollection(collectionPath), slug)
    return idIndex.findByPath(relativePath)
  }

  /**
   * Check whether a document already exists on disk for this collection+slug.
   * Used by the write boundary to distinguish creates from edits (create
   * scaffolds and maxItems enforcement).
   */
  async documentExists(collectionPath: LogicalPath, slug: Slug | '' = ''): Promise<boolean> {
    const schemaItem = this.assertSchemaItem(collectionPath)
    const { absolutePath } = await this.buildPaths(schemaItem, slug)
    try {
      await fs.access(absolutePath)
      return true
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return false
      throw err
    }
  }

  /**
   * The on-disk entry type of an existing collection entry, read from its filename
   * (`{type}.{slug}.{id}.{ext}`), which is immutable after creation -- mirroring the
   * existing-file lookup in buildPaths(). Undefined if no entry exists yet at this slug.
   *
   * The API write boundary (api/content.ts) validates an existing entry's payload against ITS
   * real schema rather than a caller-supplied (or omitted, or spoofed) `entryType` param:
   * ContentStore.write() preserves the on-disk type regardless of what is requested, so
   * validation must agree with what will actually be written.
   *
   * Cheap: one buildPaths() resolution plus a stat, no file content is read.
   */
  async getExistingEntryType(
    collectionPath: LogicalPath,
    slug: Slug | '' = '',
  ): Promise<string | undefined> {
    const schemaItem = this.assertCollection(collectionPath)
    const { absolutePath, entryTypeName } = await this.buildPaths(schemaItem, slug)
    return (await filePathExists(absolutePath)) ? entryTypeName : undefined
  }

  /**
   * Count existing entries of a given entry type in a collection, by filename (entry
   * filenames embed their type: `{type}.{slug}.{id}.{ext}`). Enforces
   * `EntryTypeConfig.maxItems` server-side at the create boundary.
   */
  async countEntriesOfType(collectionPath: LogicalPath, entryTypeName: string): Promise<number> {
    this.assertCollection(collectionPath)
    const collectionRoot = await resolveCollectionPath(this.root, collectionPath)
    if (!collectionRoot) return 0
    const entries = await fs
      .readdir(collectionRoot, { withFileTypes: true })
      .catch((): Dirent[] => [])
    return entries.filter(
      (entry) => !entry.isDirectory() && extractEntryTypeFromFilename(entry.name) === entryTypeName,
    ).length
  }

  /**
   * Test-only seam: awaited right after the pre-pass buildPaths() resolves in delete() and
   * renameEntry(), while neither has yet acquired a lock. No-op in production. A test subclass
   * overrides it to pause in that exact window and run OTHER mutations to completion, making
   * the stale-lock-key path deterministic -- see the "Deterministic interleavings" testing
   * pattern in docs/concurrency.md and branch-registry.test.ts's `BlockingRegistry`.
   */
  protected async afterPrePassForTesting(): Promise<void> {}

  /**
   * Delete an entry and remove it from the index. With `expectId`, only the entry of that content
   * ID: another at the slug, or none, is `EntryGoneError`. `beforeDelete` runs under both of the
   * delete's locks before anything changes, and throwing refuses; `afterDelete` runs once it is
   * gone, under them too.
   */
  async delete(
    collectionPath: LogicalPath,
    slug: Slug,
    options: {
      expectId?: string
      beforeDelete?: () => Promise<void>
      afterDelete?: (deleted: { id?: string }) => Promise<void>
    } = {},
  ): Promise<void> {
    // Warm the index outside the lock (a full scan must not hold the entry lock)
    await this.idIndex()
    const collection = this.assertCollection(collectionPath)

    // Pre-pass: classify existing-vs-already-gone by directory scan (local ground truth), not
    // this._idIndex, which can be stale in exactly the way this locking scheme guards against.
    const prePass = await this.buildPaths(collection, slug)
    if (prePass.existed) this.assertEntryTypeAvailable(collection, prePass.entryTypeName)

    if (!prePass.existed || (options.expectId !== undefined && prePass.id !== options.expectId)) {
      if (options.expectId !== undefined) throw new EntryGoneError()
      // Nothing on disk for this slug -- no shared resource to lock on, and fs.unlink on the
      // freshly generated (necessarily nonexistent) path throws ENOENT, as callers expect.
      await fs.unlink(prePass.absolutePath)
      return
    }

    let lockKey = this.entryLockKey(collection, slug, prePass)
    await this.afterPrePassForTesting()

    // Reclassification loop, mirroring write()'s (see its doc comment): a concurrent
    // renameEntry() moving this slug's entry away flips the key this slug resolves to, so
    // re-derive the key from in-lock ground truth and retry under the corrected one.
    // [SYNC-C1] See write()'s call to withContentWriteExclusion.
    return this.withContentWriteExclusion(async () => {
      const RETRY_KEY = Symbol('retry-with-new-lock-key')
      for (let attempt = 0; attempt < 10; attempt++) {
        const outcome = await withLock(lockKey, async (): Promise<symbol | undefined> => {
          // Re-resolve inside the lock: ground truth after acquisition. If a concurrent
          // renameEntry() moved this slug away, buildPaths() no longer finds it here, so we
          // fall through to unlink a freshly generated (nonexistent) path and throw ENOENT.
          const inLock = await this.buildPaths(collection, slug)
          const currentKey = this.entryLockKey(collection, slug, inLock)
          if (currentKey !== lockKey) {
            lockKey = currentKey
            return RETRY_KEY
          }
          const { absolutePath, relativePath } = inLock
          if (
            options.expectId !== undefined &&
            (!inLock.existed || inLock.id !== options.expectId)
          ) {
            throw new EntryGoneError()
          }

          await options.beforeDelete?.()
          await heldContentWriteLease(this.root).assertHeld()
          await fs.unlink(absolutePath)

          // Remove from the LIVE index — lookup and mutation in one synchronous
          // window, since a concurrent rebuild may swap instances across awaits.
          const liveIndex = this._idIndex
          const id = liveIndex.findByPath(relativePath)
          if (id) {
            liveIndex.remove(id)
          }
          await this.recordOwnMutation(liveIndex)
          await options.afterDelete?.({ id: id ?? inLock.id })
          return undefined
        })
        if (outcome !== RETRY_KEY) return
      }
      // Ten foreign mutations in our acquisition gaps in a row: contention, so let the caller
      // reload and retry.
      throw new ContentConflictError()
    })
  }

  /**
   * Puts back an entry deleted on this branch: `raw`, its file as the base holds it, verbatim,
   * under its old slug, entry type and content ID, so references and comment threads find it
   * again and the branch no longer differs from the base there.
   *
   * A create under write()'s locks and create-only guards that never replaces or relocates
   * anything. It refuses with `ContentConflictError` while a file holds the slug, or the index
   * or the target directory holds the ID: unlike write(), it has no index repair, so an ID
   * found elsewhere is a moved entry, not a deleted one, and is left alone. The index is
   * warmed outside the lock, as write() warms it, and rescanned under the lock only when the
   * generation marker says another host changed the tree.
   */
  async restore(
    collectionPath: LogicalPath,
    slug: Slug,
    entry: { id: ContentId; entryTypeName: string; raw: string },
    options: {
      /** Runs under the content-write lock before anything is written; throwing refuses. */
      beforeWrite?: () => Promise<void>
      /** Runs once the entry is back, under the restore's locks. */
      afterWrite?: () => Promise<void>
    } = {},
  ): Promise<{ relativePath: PhysicalPath }> {
    await this.idIndex()
    const collection = this.assertCollection(collectionPath)
    if (!collection.entries?.some((e) => e.name === entry.entryTypeName)) {
      throw new ContentStoreError(
        `Entry type '${entry.entryTypeName}' not found in collection`,
        'NO_SCHEMA_ITEM',
      )
    }
    this.assertEntryTypeAvailable(collection, entry.entryTypeName)
    return this.withContentWriteExclusion(async () => {
      await options.beforeWrite?.()
      // Every content write and every git or sync change to the tree bumps the marker
      // (content-index-generation.ts), so a marker that still matches the index's means the
      // index is current. Read here unthrottled, unlike idIndex()'s own probe; a rescan holds no
      // entry lock, which it must not.
      if ((await readContentIndexGeneration(this.root)) !== this.loadedDiskGeneration) {
        this.invalidateIndex()
      }
      await this.idIndex()
      return withLock(this.createLockKey(collection, slug), async () => {
        // The ID first: an entry already back at its own slug is this one, not another.
        const target = await this.buildPaths(collection, slug, {
          existingId: entry.id,
          entryTypeName: entry.entryTypeName,
        })
        const dir = path.dirname(target.absolutePath)
        const liveIndex = this._idIndex
        if (
          liveIndex.findById(entry.id) ||
          liveIndex.getDuplicateFor(entry.id) ||
          (await this.findEntryPathsById(dir, entry.id)).length > 0
        ) {
          throw new ContentConflictError(RESTORE_ID_TAKEN_MESSAGE)
        }
        if ((await this.buildPaths(collection, slug)).existed) {
          throw new ContentConflictError(RESTORE_SLUG_TAKEN_MESSAGE)
        }
        // [SLUG] and [URL], as write() checks a create.
        const routable = parseSlug(target.slug)
        if (!routable.ok) {
          throw new ContentStoreError(
            `Cannot restore entry "${target.slug}": ${routable.error}.`,
            'VALIDATION',
          )
        }
        await this.assertUrlPathAvailable(dir, target.slug)

        await fs.mkdir(dir, { recursive: true })
        await heldContentWriteLease(this.root).writeFile(target.absolutePath, entry.raw)
        // The live index, looked up and changed with no await between: a rebuild since the check
        // above may have swapped in one that already scanned the restored file.
        const index = this._idIndex
        if (!index.findById(entry.id)) {
          index.add({
            type: 'entry',
            relativePath: target.relativePath,
            collection: collectionPath,
            slug,
          })
        }
        await this.recordOwnMutation(index)
        await options.afterWrite?.()
        return { relativePath: target.relativePath }
      })
    })
  }

  /**
   * Replace the file of entry `id`, at `slug` in `collectionPath`, with `raw`, verbatim, under
   * write()'s locks; `beforeWrite` runs under them first, and throwing refuses, and `afterWrite`
   * after. For a file no parse can be trusted with, so nothing is re-serialised. `EntryGoneError`
   * when no file of that id is there.
   */
  async replaceRaw(
    collectionPath: LogicalPath,
    slug: Slug,
    entry: { id: ContentId; raw: string },
    options: { beforeWrite?: () => Promise<void>; afterWrite?: () => Promise<void> } = {},
  ): Promise<void> {
    await this.idIndex()
    const collection = this.assertCollection(collectionPath)
    const prePass = await this.buildPaths(collection, slug)
    if (!prePass.existed || prePass.id !== entry.id) throw new EntryGoneError()
    this.assertEntryTypeAvailable(collection, prePass.entryTypeName)
    const lockKey = this.entryLockKey(collection, slug, prePass)
    return this.withContentWriteExclusion(() =>
      withLock(lockKey, async () => {
        const inLock = await this.buildPaths(collection, slug)
        if (!inLock.existed || inLock.id !== entry.id) throw new EntryGoneError()
        if (this.entryLockKey(collection, slug, inLock) !== lockKey) {
          throw new ContentConflictError()
        }
        await options.beforeWrite?.()
        await heldContentWriteLease(this.root).writeFile(inLock.absolutePath, entry.raw)
        await this.recordOwnMutation(this._idIndex)
        await options.afterWrite?.()
      }),
    )
  }

  /**
   * Rename an entry by changing its slug (middle segment of filename).
   * Entry filename pattern: {entryTypeName}.{slug}.{id}.{ext}
   */
  async renameEntry(
    collectionPath: LogicalPath,
    currentSlug: Slug,
    newSlug: Slug,
  ): Promise<{ newPath: LogicalPath }> {
    // Warm the index outside the lock (a full scan must not hold the entry lock)
    await this.idIndex()
    const collection = this.assertCollection(collectionPath)

    // Path-traversal check (rejects separators only).
    validateSlug(newSlug)
    const safeNewSlug = newSlug.replace(/^\/+/, '')
    if (!safeNewSlug) {
      throw new ContentStoreError('New slug cannot be empty', 'VALIDATION')
    }

    if (currentSlug === safeNewSlug) {
      return { newPath: `${collectionPath}/${currentSlug}` as LogicalPath }
    }

    // [SLUG] Routability check, run here rather than trusted from the caller: the `Slug`
    // branded type does not guarantee it (`ContentStore.resolvePath` casts a raw path segment
    // with only `.toLowerCase()`, and tests/callers reach for `unsafeAsSlug`), and a rename
    // mints a new filename, so it can create an unroutable entry just as a create can. See
    // write()'s [SLUG] guard for what goes wrong.
    //
    // Deliberately AFTER the no-op short-circuit above: a rename to the slug the entry already
    // has mints nothing, so refusing it would only make one more operation on an existing
    // non-conforming entry fail, for no gain.
    const routable = parseSlug(safeNewSlug)
    if (!routable.ok) {
      throw new ContentStoreError(
        `Cannot rename to "${safeNewSlug}": ${routable.error}. An entry whose slug is not ` +
          'addressable as a URL segment would build and then 404 on every visit.',
        'VALIDATION',
      )
    }

    // Pre-pass: classify via a directory scan (local ground truth, not the
    // index) and pick the source entry's stable lock key.
    const prePass = await this.buildPaths(collection, currentSlug)
    if (!prePass.existed) {
      throw new ContentStoreError(`Entry not found: ${currentSlug}`, 'NOT_FOUND')
    }
    this.assertEntryTypeAvailable(collection, prePass.entryTypeName)
    let sourceLockKey = this.entryLockKey(collection, currentSlug, prePass)
    let sourceId = prePass.id

    // Also lock the destination create-key. Content ID is rename-invariant, so the SOURCE side
    // only ever needs one lock -- but the DESTINATION slug can simultaneously be the target of
    // a concurrent write() creating a brand-new entry there. Without this second lock, that
    // write()'s in-lock re-resolution could observe the just-linked destination file and
    // silently fold in as an "edit" of the renamed entry, applying the create's requested
    // entry type/schema to what is actually a different entry. Both keys are acquired in
    // canonical order (see withLocks).
    let destLockKey = this.createLockKey(collection, safeNewSlug)
    await this.afterPrePassForTesting()

    // Reclassification loop, mirroring write()'s (see its doc comment): the pre-pass's source
    // key can go stale -- this entry may have been renamed away and a brand-new, different-ID
    // entry landed at this same slug in the gap. Re-derive the source key from in-lock ground
    // truth AND verify the resolved file's embedded ID still matches the pre-pass ID, since a
    // path-based fallback key (legacy no-ID filenames) cannot otherwise tell "same file" from
    // "a different legacy file now occupying this slug". On either mismatch, release and retry
    // under the corrected keys rather than renaming the wrong entry under the stale lock.
    // [SYNC-C1] See write()'s call to withContentWriteExclusion.
    return this.withContentWriteExclusion(async () => {
      const RETRY_KEY = Symbol('retry-with-new-lock-key')
      for (let attempt = 0; attempt < 10; attempt++) {
        const outcome = await withLocks(
          [sourceLockKey, destLockKey],
          async (): Promise<{ newPath: LogicalPath } | symbol> => {
            // Re-resolve inside the lock: ground truth after acquisition.
            const inLock = await this.buildPaths(collection, currentSlug)
            if (!inLock.existed) {
              // The entry genuinely isn't at this slug anymore (e.g. deleted).
              throw new ContentStoreError(`Entry not found: ${currentSlug}`, 'NOT_FOUND')
            }
            const currentSourceKey = this.entryLockKey(collection, currentSlug, inLock)
            // The dest create-key is purely slug-derived and cannot change across attempts;
            // recomputed for uniformity with the source side.
            const currentDestKey = this.createLockKey(collection, safeNewSlug)
            if (currentSourceKey !== sourceLockKey || inLock.id !== sourceId) {
              sourceLockKey = currentSourceKey
              destLockKey = currentDestKey
              sourceId = inLock.id
              return RETRY_KEY
            }
            destLockKey = currentDestKey

            const { absolutePath: currentPath, relativePath: currentRelPath } = inLock

            const currentFilename = path.basename(currentPath)
            const parts = currentFilename.split('.')
            if (parts.length < 4) {
              throw new ContentStoreError(
                `Invalid entry filename format: ${currentFilename}`,
                'VALIDATION',
              )
            }

            const entryTypeName = parts[0]
            const contentId = parts[parts.length - 2]
            const ext = `.${parts[parts.length - 1]}`

            const newFilename = `${entryTypeName}.${safeNewSlug}.${contentId}${ext}`
            const parentDir = path.dirname(currentPath)
            const newPath = path.join(parentDir, newFilename)

            // Check if any file with the new slug already exists (regardless of ID)
            // This catches same-slug-different-ID conflicts that link() alone cannot prevent
            try {
              const entries = await fs.readdir(parentDir, { withFileTypes: true })
              for (const entry of entries) {
                if (entry.isDirectory()) continue
                const existingSlug = extractSlugFromFilename(entry.name, entryTypeName)
                if (existingSlug === safeNewSlug) {
                  throw new ContentStoreError(
                    `Entry with slug "${safeNewSlug}" already exists in collection "${collectionPath}"`,
                    'VALIDATION',
                  )
                }
              }
            } catch (err) {
              if (err instanceof ContentStoreError) throw err
              // Ignore filesystem errors (e.g. ENOENT if parent dir doesn't exist)
            }

            // [URL] Contested-URL guard. A rename moves the entry to a NEW url, so the same
            // check a create gets applies here -- including the index direction, since
            // renaming an entry TO `index` is how a collection acquires a landing page.
            //
            // Runs AFTER the same-slug scan above, deliberately: in an already-contested tree
            // both refusals apply and the same-slug one is the more immediate and actionable.
            // Still before link(), so either refusal leaves the tree untouched.
            await this.assertUrlPathAvailable(parentDir, safeNewSlug)

            // link()+unlink() rather than rename(), so a concurrent cross-process rename to
            // the exact same destination path fails with EEXIST instead of silently
            // overwriting.
            //
            // Tradeoff: two steps, not one atomic syscall. If unlink() fails after a
            // successful link() (a transient EFS error), both slug files exist pointing at one
            // inode; the index holds the new path so reads work, and the orphaned source
            // persists until the next rename or deletion of that entry. Acceptable: the EEXIST
            // protection prevents silent data loss on concurrent renames, and the partial
            // failure is detectable and recoverable. write()/delete()/renameEntry() all lock
            // on content ID, so only a process acting on the filesystem outside this store can
            // observe that window.
            await heldContentWriteLease(this.root).assertHeld()
            try {
              await fs.link(currentPath, newPath)
            } catch (err) {
              if (isNodeError(err) && err.code === 'EEXIST') {
                throw new ContentStoreError(
                  `Entry with slug "${safeNewSlug}" already exists in collection "${collectionPath}"`,
                  'VALIDATION',
                )
              }
              throw err
            }
            await fs.unlink(currentPath)

            // Update the LIVE index — lookup and mutation in one synchronous window,
            // since a concurrent rebuild may swap instances across awaits.
            const newRelativePath = path.relative(this.root, newPath) as PhysicalPath
            const liveIndex = this._idIndex
            const entryId = liveIndex.findByPath(currentRelPath)
            if (entryId) {
              liveIndex.updatePath(entryId, newRelativePath)
            }
            await this.recordOwnMutation(liveIndex)

            return { newPath: `${collectionPath}/${safeNewSlug}` as LogicalPath }
          },
        )
        if (typeof outcome !== 'symbol') return outcome
      }
      // Ten foreign mutations in our acquisition gaps in a row: contention, so let the caller
      // reload and retry.
      throw new ContentConflictError()
    })
  }

  /**
   * Resolve a schema collection referenced by name or logical path.
   *
   * Accepts a full logical path ("content/authors") or a bare collection name ("authors") --
   * the contract reference fields use for `collections: [...]` (see README). The single
   * normalization point shared by reference-option loading and reference validation, so the
   * dropdown and the write boundary can never disagree.
   *
   * CAVEAT: the bare-name fallback matches on the LAST path segment and returns the first hit
   * in schema order, so with two collections sharing a leaf name (content/blog/posts,
   * content/news/posts) a bare 'posts' is ambiguous. Use the full logical path in schemas that
   * nest same-named collections.
   */
  resolveCollectionItem(collectionPath: string): FlatSchemaItem | undefined {
    const normalized = normalizeFilesystemPath(collectionPath as LogicalPath)
    let item = this.schemaIndex.get(normalized)

    if (!item) {
      for (const schemaItem of this.schemaIndex.values()) {
        if (schemaItem.type === 'collection') {
          const lastSegment = schemaItem.logicalPath.split('/').pop()
          if (lastSegment === collectionPath) {
            item = schemaItem
            break
          }
        }
      }
    }

    return item && item.type === 'collection' ? item : undefined
  }

  /**
   * Every entry in a collection tree, including subcollections: 'content/data-catalog'
   * returns entries from it and from 'content/data-catalog/partner-a' and so on. Empty when
   * the collection does not exist.
   */
  async getCollectionEntryPaths(collectionPath: LogicalPath): Promise<
    Array<{
      relativePath: PhysicalPath
      collection: LogicalPath
      slug: Slug
    }>
  > {
    const idIndex = await this.idIndex()

    const collection = this.resolveCollectionItem(collectionPath)
    if (!collection) {
      return []
    }

    const treeEntries = idIndex.getEntriesInCollectionTree(collection.logicalPath)

    const entries: Array<{
      relativePath: PhysicalPath
      collection: LogicalPath
      slug: Slug
    }> = []

    for (const location of treeEntries) {
      if (location.type === 'entry' && location.slug && location.collection) {
        entries.push({
          relativePath: location.relativePath,
          collection: location.collection,
          slug: location.slug,
        })
      }
    }

    return entries
  }

  /**
   * Resolve every `reference` field in `data` against `fields`, returning a copy.
   *
   * What `read()` applies automatically (unless `resolveReferences: false`), exposed so BATCH
   * surfaces can opt into the same resolution without duplicating the walk: the listing
   * primitives in content-listing.ts and content-tree.ts read entry files straight off disk
   * and never touch this store. Pass one {@link ReferenceResolveCache} across a whole batch so
   * a target referenced by many entries is read once; omit `cache` for exactly `read()`'s
   * unmemoized behavior.
   *
   * `access` applies to every target exactly as in `read()`; see {@link ReferenceTargetAccess}.
   * `origin`, the referring entry's logical path, names it in the dangling-reference warning.
   */
  public async resolveReferences(
    data: Record<string, unknown>,
    fields: EntrySchema,
    cache?: ReferenceResolveCache,
    access?: ReferenceTargetAccess,
    origin?: string,
  ): Promise<Record<string, unknown>> {
    return this.resolveReferencesInData(data, fields, cache, access, { entry: origin, prefix: '' })
  }

  /**
   * Resolve one reference id the way a reference field resolves it, for callers with ids but no
   * field to walk: the editor's live-preview endpoint (api/resolve-references.ts) and the AI
   * export (ai/references.ts). An id
   * naming no readable entry resolves to a `MissingReference`, as in `read()`. No body is
   * embedded, since there is no field to ask for one.
   */
  public async resolveReferenceTarget(
    id: string,
    access?: ReferenceTargetAccess,
  ): Promise<Record<string, unknown>> {
    return this.resolveSingleReference(id, await this.idIndex(), false, undefined, access)
  }

  /**
   * `trail` names where `data` sits, for the dangling-reference warning: the referring entry and
   * the field path so far, in `traverseFields`' format (`blocks[2].author`, `reviewers[1]`).
   */
  private async resolveReferencesInData(
    data: Record<string, unknown>,
    fields: EntrySchema,
    cache: ReferenceResolveCache | undefined,
    access: ReferenceTargetAccess | undefined,
    trail: { entry?: string; prefix: string },
  ): Promise<Record<string, unknown>> {
    const resolved = { ...data }
    const idIndex = await this.idIndex()
    const at = (name: string) => (trail.prefix ? `${trail.prefix}.${name}` : name)
    const resolveAt = async (id: string, includeBody: boolean, fieldPath: string) => {
      const value = await this.resolveSingleReference(id, idIndex, includeBody, cache, access)
      if (isMissingReference(value)) {
        warnDanglingReference({ root: this.root, entry: trail.entry, path: fieldPath, id })
      }
      return value
    }

    for (const field of fields) {
      // Inline groups are transparent — recurse into their children at the same data level
      if (field.type === 'group') {
        const groupResolved = await this.resolveReferencesInData(
          resolved,
          (field as InlineGroupFieldConfig).fields,
          cache,
          access,
          trail,
        )
        Object.assign(resolved, groupResolved)
        continue
      }

      const value = data[field.name]
      const fieldPath = at(field.name)

      if (field.type === 'reference') {
        // Whether this reference EMBEDS its target (wants the target's body) or merely LINKS
        // to it is a property of the field, declared once in the schema -- not of the call,
        // which routinely contains both kinds at once. See ReferenceFieldConfig.includeBody.
        const includeBody = (field as ReferenceFieldConfig).includeBody === true
        if (typeof value === 'string' && value) {
          resolved[field.name] = await resolveAt(value, includeBody, fieldPath)
        } else if (field.list && Array.isArray(value)) {
          resolved[field.name] = await Promise.all(
            value.map((id, index) =>
              typeof id === 'string' && id
                ? resolveAt(id, includeBody, `${fieldPath}[${index}]`)
                : null,
            ),
          )
        }
      } else if (field.type === 'object' && value) {
        const objectField = field as ObjectFieldConfig
        if (!objectField.fields) continue
        if (objectField.list && Array.isArray(value)) {
          resolved[field.name] = await Promise.all(
            value.map((item, index) =>
              isPlainRecord(item)
                ? this.resolveReferencesInData(item, objectField.fields, cache, access, {
                    entry: trail.entry,
                    prefix: `${fieldPath}[${index}]`,
                  })
                : item,
            ),
          )
        } else if (isPlainRecord(value)) {
          resolved[field.name] = await this.resolveReferencesInData(
            value,
            objectField.fields,
            cache,
            access,
            { entry: trail.entry, prefix: fieldPath },
          )
        }
      } else if (field.type === 'block' && Array.isArray(value)) {
        const blockField = field as BlockFieldConfig
        resolved[field.name] = await Promise.all(
          (value as unknown[]).map(async (block, index) => {
            // An item or value that is not a record (null, an array, a scalar) passes through
            // untouched: it has no named fields, and reshaping it here would be saved to the file.
            if (!isPlainRecord(block) || !isPlainRecord(block.value)) return block
            const template = blockField.templates.find((t) => t.name === block.template)
            if (!template) return block

            return {
              ...block,
              value: await this.resolveReferencesInData(
                block.value,
                template.fields,
                cache,
                access,
                { entry: trail.entry, prefix: `${fieldPath}[${index}]` },
              ),
            }
          }),
        )
      }
    }

    return resolved
  }

  /**
   * Resolve a single reference ID to full entry data, memoized when a batch cache is supplied.
   * Without a cache this is a straight pass-through, so `read()` behaves as it always has.
   *
   * Every occurrence gets its OWN deep copy, even on a cache hit. Without that, the memo would
   * hand one shared object to all 40 entries referencing the same block -- a mutation in one
   * caller's `extract` would silently rewrite it for every sibling, and both `list: true`
   * elements of `[id, id]` would be the same instance. The copy is what keeps the cache a pure
   * performance optimization instead of a semantic change.
   *
   * The uncached path is NOT the clean baseline it looks like: for md/mdx, gray-matter serves
   * `data` from a process-global content-keyed cache, so `resolveSingleReferenceOnce`'s
   * top-level spread severs exactly one level and NESTED frontmatter objects alias across
   * occurrences, calls and requests. Pre-existing `read()` behavior, deliberately out of scope
   * here; see safeinsights/canopycms#708.
   *
   * Measured (2000 occurrences of one target, local disk, the friendliest case for NOT
   * caching): cloning a snippet-sized target is ~63x cheaper than re-reading and parsing it, a
   * 265KB JSON target ~0.8x -- a wash at the pathological end, never a blow-up, and on the
   * EFS/NFS this targets the syscall the memo removes dominates both. A target resolves
   * without its body (an md/mdx target to its frontmatter, a json/yaml one without its `isBody`
   * field) unless the field sets `includeBody`, which is why `includeBody` is opt-in per
   * field: an embedded body sits inside the memoized object and is cloned once per referencing
   * entry.
   */
  private resolveSingleReference(
    id: string,
    idIndex: ContentIdIndex,
    includeBody: boolean,
    cache?: ReferenceResolveCache,
    access?: ReferenceTargetAccess,
  ): Promise<Record<string, unknown>> {
    if (!cache) return this.resolveSingleReferenceUncached(id, idIndex, includeBody, access)
    // The key carries `includeBody`, not just the id: two fields can reference the SAME target
    // with different settings, and sharing one entry between them would make the shape depend
    // on which field the walk reached first.
    const key = includeBody ? `${id}:body` : id
    let pending = cache.get(key)
    if (!pending) {
      // Store the in-flight promise with no `await` in between, so concurrent lookups from
      // one Promise.all batch find it and collapse onto a single read. Memoizing the promise
      // also shares the self-healing retry below rather than repeating it.
      pending = this.resolveSingleReferenceUncached(id, idIndex, includeBody, access)
      cache.set(key, pending)
    }
    // The cached promise always has this handler attached, so it is never an unhandled
    // rejection; entry data is plain parsed JSON/YAML/frontmatter and so always cloneable (a
    // `!!binary` Buffer is the sole shape not preserved exactly: it clones to a Uint8Array).
    return pending.then((resolved) => structuredClone(resolved))
  }

  /**
   * The target's data with its reference metadata, a `RestrictedReference` for a denied target,
   * or a `MissingReference` when the id names no readable entry.
   *
   * A suspicious result (ID missing from the index, or an index hit whose file is gone)
   * triggers one forced index refresh and a retry — self-healing for mutations by other
   * processes inside the marker's residual windows. The forced refresh is itself throttled
   * (see refreshIndexForSuspiciousLookup) but the retry against the live index always runs:
   * every miss in a `list: true` Promise.all shares one stale snapshot, and idIndex() dedupes
   * concurrent builds, so a sibling that wins the throttle heals the whole batch.
   *
   * A {@link ReferenceResolveCache} sits ABOVE this, never inside it, so every distinct id
   * still runs the full refresh-and-retry; a cache only makes repeats of the SAME id share it.
   */
  private async resolveSingleReferenceUncached(
    id: string,
    idIndex: ContentIdIndex,
    includeBody: boolean,
    access?: ReferenceTargetAccess,
  ): Promise<Record<string, unknown>> {
    const first = await this.resolveSingleReferenceOnce(id, idIndex, includeBody, access)
    if (first !== STALE_LOOKUP) return first
    // Force a rebuild (throttled). Even when this caller loses the throttle, retry against the
    // live index: a sibling lookup in the same batch may have won it and rebuilt (idIndex()
    // dedupes in-flight builds), so every miss in a Promise.all batch heals.
    await this.refreshIndexForSuspiciousLookup()
    const second = await this.resolveSingleReferenceOnce(
      id,
      await this.idIndex(),
      includeBody,
      access,
    )
    return second === STALE_LOOKUP ? buildMissingReference(id) : second
  }

  /**
   * Throw {@link SchemaUnavailableError} when an entry exists at `slug` and is of an
   * `unavailable` entry type, for a handler to refuse before any other check answers first.
   */
  async assertEntryAvailable(collectionPath: LogicalPath, slug: Slug | '' = ''): Promise<void> {
    const schemaItem = this.assertSchemaItem(collectionPath)
    const { existed, entryTypeName } = await this.buildPaths(schemaItem, slug)
    if (existed) this.assertEntryTypeAvailable(schemaItem, entryTypeName)
  }

  /**
   * Throw {@link SchemaUnavailableError} when the entry type an entry is read or written as --
   * `entryTypeName`, else the collection's default -- is `unavailable`. A name the collection
   * does not declare is never charged to the default type, which it was not written as.
   */
  private assertEntryTypeAvailable(schemaItem: FlatSchemaItem, entryTypeName?: string): void {
    const entryType =
      schemaItem.type === 'entry-type'
        ? schemaItem
        : entryTypeName
          ? schemaItem.entries?.find((e) => e.name === entryTypeName)
          : getDefaultEntryType(schemaItem.entries)
    if (entryType?.unavailable) {
      throw new SchemaUnavailableError(entryType.name, entryType.unavailable)
    }
  }

  /**
   * The entry type an entry file was written as, by its filename's type token, falling back to
   * the collection's default the way `read()` does for a legacy untyped file.
   */
  private entryTypeOf(
    collectionPath: LogicalPath,
    relativePath: string,
  ): { schema: EntrySchema; label?: string } | undefined {
    const schemaItem = this.assertSchemaItem(collectionPath)
    if (schemaItem.type === 'entry-type') return schemaItem
    const entries = schemaItem.entries as readonly EntryTypeConfig[] | undefined
    const typeName = extractEntryTypeFromFilename(path.basename(relativePath))
    return entries?.find((e) => e.name === typeName) ?? getDefaultEntryType(schemaItem.entries)
  }

  private async resolveSingleReferenceOnce(
    id: string,
    idIndex: ContentIdIndex,
    includeBody: boolean,
    access?: ReferenceTargetAccess,
  ): Promise<Record<string, unknown> | typeof STALE_LOOKUP> {
    try {
      const location = idIndex.findById(id)

      if (!location) return STALE_LOOKUP
      if (location.type !== 'entry' || !location.collection || !location.slug) {
        return buildMissingReference(id)
      }

      // Read the referenced entry WITHOUT resolving its references (prevent infinite loops)
      const doc = await this.read(location.collection, location.slug, {
        resolveReferences: false,
        allowUnavailableEntryType: true,
      })
      // `urlPath` is what makes a resolved reference linkable without a second listing pass to
      // build a contentId -> url table. Deliberately `computeEntryUrl` (utils/entry-url.ts), the
      // forward collection+slug -> url rule `listEntries` publishes as `item.urlPath` and
      // `entry-link-resolver.ts` uses for `entry:ID` links -- NOT the reverse url -> entry
      // resolver in url-path-resolver.ts: this is the surface that DEFINES an entry's URL, so
      // sourcing it from the resolver that consumes that definition would invert the dependency.
      const meta = {
        id,
        slug: location.slug,
        collection: location.collection,
        urlPath: computeEntryUrl(location.collection, location.slug, this.contentRootName),
      }

      // Checked on the target's logical path, the space path rules are written in. The title is
      // the same `resolveEntryTitle` chain the entries API labels a listed entry with.
      if (access && !access(entryLogicalPath(location.collection, location.slug))) {
        const entryType = this.entryTypeOf(location.collection, location.relativePath)
        return buildRestrictedReference(
          meta,
          resolveEntryTitle(doc.data, {
            schema: entryType?.schema,
            entryTypeLabel: entryType?.label,
            slug: location.slug,
          }),
        )
      }

      // `buildResolvedReference` owns the assembly order (data, embedded body, reserved
      // metadata); its doc comment says why the order is the contract.
      //
      // `'body' in doc` narrows the ContentDocument union to its markdown variant, so
      // `doc.body`/`doc.bodyFieldName` are reachable at all -- a type guard, not a redundant
      // runtime check. Only a field that asked to EMBED its target passes a body at all, and
      // only such a field keeps a json/yaml target's `isBody` field.
      const bodyForEmbed =
        includeBody && 'body' in doc ? { fieldName: doc.bodyFieldName, value: doc.body } : undefined
      const data = includeBody
        ? doc.data
        : linkOnlyReferenceData(
            doc.data,
            doc.format,
            this.entryTypeOf(location.collection, location.relativePath)?.schema,
          )

      return buildResolvedReference(data, meta, bodyForEmbed)
    } catch (error) {
      // Index hit but the file is gone — the typical symptom of an external
      // rename/delete this store hasn't observed yet.
      if (isNodeError(error) && error.code === 'ENOENT') return STALE_LOOKUP
      // Still the id, so a save of the referring entry keeps it.
      canopyLogError(`Failed to resolve reference ${id}:`, error)
      return buildMissingReference(id)
    }
  }
}
