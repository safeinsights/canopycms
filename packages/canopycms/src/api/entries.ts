import path from 'node:path'

import * as z from 'zod'

import type { ContentFormat, EntryTypeConfig, FlatSchemaItem } from '../config'
import {
  BranchSyncingError,
  ContentConflictError,
  ContentStore,
  ContentStoreError,
} from '../content-store'
import type { ApiContext, ApiRequest, ApiResponse } from './types'
import type { BranchContextWithSchema } from '../types'
import { defineEndpoint } from './route-builder'
import { entryLogicalPath, normalizeFilesystemPath, parseSlug, parseLogicalPath } from '../paths'
import { getErrorMessage, isNotFoundError, sanitizeErrorMessage } from '../utils/error'
import { createDebugLogger } from '../utils/debug'
import { resolveEntryTitle } from '../utils/title-field'
import type { LogicalPath, PhysicalPath, Slug, ContentId } from '../paths/types'
import { branchNameSchema, logicalPathSchema, queryBooleanSchema } from './validators'
import {
  MAX_ENTRIES_PER_PAGE,
  DEFAULT_ENTRIES_LIMIT,
  ENTRY_CHANGED_MESSAGE,
} from './entries-constants'
import { SchemaOps, SchemaStoreBusyError } from '../schema/schema-store'
import {
  listCollectionEntries as listCollectionEntriesShared,
  listEntries as listContentEntries,
  sortByOrder,
  type CollectionListItem,
} from '../content-listing'
import { findReferencingEntries, type ReferenceScanEntry } from '../validation/deletion-checker'
import type { ContentAccessChecker } from '../authorization'

// Re-export pagination constants from the dependency-free module so they remain
// part of the entries API surface without pulling server deps into client bundles.

const log = createDebugLogger({ prefix: 'EntriesAPI' })

/**
 * Summary of an entry type for client display.
 * Simplified from EntryTypeConfig - doesn't include full field definitions.
 * @internal No importer; deletion candidate in safeinsights/canopycms#725.
 */
export interface EntryTypeSummary {
  name: string
  label?: string
  format: ContentFormat
  default?: boolean
  maxItems?: number
}

export interface CollectionItem {
  logicalPath: LogicalPath
  contentId: ContentId // 12-char content ID
  slug: Slug
  collectionPath: LogicalPath
  collectionName: string
  format: ContentFormat
  entryType: string // The entry type name (from typed entries)
  physicalPath: PhysicalPath
  title?: string
  updatedAt?: string
  exists?: boolean
  canEdit?: boolean
}

/** @internal No importer; deletion candidate in safeinsights/canopycms#725. */
export interface ListEntriesParams {
  branch: string
  collection?: LogicalPath
  limit?: number
  cursor?: string
  q?: string
  recursive?: boolean
}

/** Whether the caller may add an entry to a listed collection. */
export interface CollectionAccess {
  logicalPath: LogicalPath
  canAddEntry: boolean
}

export interface ListEntriesResponse {
  entries: CollectionItem[]
  /** One per listed collection, on every page. */
  collectionAccess?: CollectionAccess[]
  pagination: {
    cursor?: string
    hasMore: boolean
    limit: number
  }
}

/** Response type for listing entries */
export type EntriesResponse = ApiResponse<ListEntriesResponse>

const listEntriesParamsSchema = z.object({
  branch: branchNameSchema,
  collection: logicalPathSchema.optional(),
  // GET query params arrive as strings — coerce instead of rejecting them
  limit: z.coerce.number().int().min(1).optional(),
  cursor: z.string().optional(),
  q: z.string().optional(),
  recursive: queryBooleanSchema.optional(),
})

/** Extract a display title from entry data using the centralized fallback chain. */
const extractTitle = (
  data: Record<string, unknown>,
  entryType?: EntryTypeConfig,
  slug?: string,
): string =>
  resolveEntryTitle(data, {
    schema: entryType?.schema,
    entryTypeLabel: entryType?.label,
    slug,
  })

/** Map a CollectionListItem to the API's CollectionItem type. */
const toCollectionItem = (
  entry: CollectionListItem,
  collection: FlatSchemaItem,
): CollectionItem => {
  const entryType =
    collection.type === 'collection'
      ? collection.entries?.find((e) => e.name === entry.entryType)
      : undefined
  return {
    logicalPath: entry.logicalPath,
    contentId: entry.contentId,
    slug: entry.slug,
    collectionPath: entry.collectionPath,
    collectionName: entry.collectionName,
    format: entry.format,
    entryType: entry.entryType,
    physicalPath: entry.physicalPath,
    title: extractTitle(entry.data, entryType, entry.slug),
    updatedAt: entry.updatedAt,
    exists: true,
  }
}

/**
 * List entries in a single collection, mapped to API CollectionItem type.
 *
 * Deliberately does NOT resolve `reference` fields (unlike the `resolveReferences` option
 * elsewhere on the same primitive): this runs BEFORE pagination (`slice` happens at the end) on
 * a search request path, so resolving would cost a full ContentId scan plus one read per
 * referenced entry on every keystroke. Revisit only if a column needs to display a reference's
 * content.
 */
const listCollectionEntries = async (
  root: string,
  collection: FlatSchemaItem,
): Promise<CollectionItem[]> => {
  const entries = await listCollectionEntriesShared(root, collection)
  return entries.map((entry) => toCollectionItem(entry, collection))
}

/**
 * List entries from a collection and all its nested child collections
 */
const listCollectionEntriesRecursive = async (
  root: string,
  targetPath: string,
  flatCollections: FlatSchemaItem[],
): Promise<CollectionItem[]> => {
  const descendants = flatCollections.filter((item) => {
    return item.logicalPath === targetPath || item.logicalPath.startsWith(`${targetPath}/`)
  })

  const collectionsWithEntries = descendants.filter(
    (item) => item.type === 'collection' && item.entries,
  )
  const results = await Promise.all(
    collectionsWithEntries.map((item) => listCollectionEntries(root, item)),
  )

  return results.flat()
}

/**
 * Apply access control and search filtering to a list of entries.
 *
 * Uses a pre-built batch checker (see `createContentAccessChecker`) so permissions
 * are loaded once per request, not per entry. The read + edit checks are now cheap
 * synchronous calls.
 */
const filterWithAccessControl = (
  items: CollectionItem[],
  checkAccess: ContentAccessChecker,
  search: string | undefined,
): CollectionItem[] => {
  const results: CollectionItem[] = []
  for (const item of items) {
    const readAccess = checkAccess(item.logicalPath, 'read')
    if (!readAccess.allowed) continue
    if (search) {
      const haystack = `${item.slug} ${item.title ?? ''} ${item.collectionName ?? ''}`.toLowerCase()
      if (!haystack.includes(search)) continue
    }
    // Compute edit access only for items that survive the read + search filters.
    const editAccess = checkAccess(item.logicalPath, 'edit')
    results.push({ ...item, canEdit: editAccess.allowed })
  }
  return results
}

const listEntriesHandler = async (
  gc: { branchContext: BranchContextWithSchema },
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof listEntriesParamsSchema>,
): Promise<EntriesResponse> => {
  if (!params.branch) {
    return { ok: false, status: 400, error: 'branch is required' }
  }

  const { branchContext } = gc
  const root = branchContext.branchRoot
  const flatSchema = branchContext.flatSchema
  const flatCollections = flatSchema

  const targetPath = params.collection ? normalizeFilesystemPath(params.collection) : undefined
  let targetCollections = flatCollections

  if (targetPath) {
    const match = flatCollections.find((c) => c.logicalPath === targetPath)
    if (!match) {
      return { ok: false, status: 404, error: 'Collection not found' }
    }
    targetCollections = [match]
  }

  const limit = Math.min(Math.max(params.limit ?? DEFAULT_ENTRIES_LIMIT, 1), MAX_ENTRIES_PER_PAGE)
  // Offset-based pagination: items may be skipped or duplicated if content changes between pages.
  // Clamp to >= 0 (API-L1) - a negative cursor would otherwise flow straight into
  // Array.slice(offset, offset + limit), which interprets negative indices as
  // "from the end", returning unexpected/out-of-order results instead of erroring.
  const parsedCursor = Number(params.cursor)
  const offset = Number.isFinite(parsedCursor) ? Math.max(0, parsedCursor) : 0
  const search = params.q?.toLowerCase()
  const recursive = params.recursive ?? false

  let entries: CollectionItem[] = []
  let collectionAccess: CollectionAccess[] = []

  try {
    // Build the access checker once per request: permissions (and, in modes with a
    // separate settings branch, the settings workspace) are loaded a single time and
    // reused for every entry, instead of re-loading per entry inside the loop.
    const checkAccess = await ctx.services.createContentAccessChecker(branchContext, root, req.user)
    // A new entry's slug is unknown, so the probe is one no slug can be: a rule for the whole
    // collection decides, never one for a particular entry. The create itself is checked again.
    collectionAccess = targetCollections
      .filter((item) => item.type === 'collection')
      .map((item) => ({
        logicalPath: item.logicalPath,
        canAddEntry: checkAccess(`${item.logicalPath}/*` as LogicalPath, 'edit').allowed,
      }))

    if (recursive && targetPath) {
      // Recursive mode: list entries from target collection and all its children
      const items = await listCollectionEntriesRecursive(root, targetPath, flatCollections)
      // For recursive mode, we can't easily apply per-collection ordering
      // Sort alphabetically for now (ordering is collection-specific)
      items.sort((a, b) => a.slug.localeCompare(b.slug))
      entries = filterWithAccessControl(items, checkAccess, search)
    } else {
      // Non-recursive mode: list entries from target collections. Collections are
      // listed in parallel (mirrors the shared listEntries in content-listing.ts);
      // Promise.all preserves array order, so entry ordering matches a serial loop.
      // The fan-out is intentionally unbounded and consistent across all listing
      // sites; bounding it is deferred unless prod EFS throttling appears (BACKLOG #19).
      const collections = targetCollections.filter((item) => item.type === 'collection')
      const perCollection = await Promise.all(
        collections.map(async (item) => {
          const items = await listCollectionEntries(root, item)
          // Sort by collection's order array (items in order first, then alphabetically)
          sortByOrder(items, item.order, (i) => i.slug)
          return filterWithAccessControl(items, checkAccess, search)
        }),
      )
      entries = perCollection.flat()
    }
  } catch (err) {
    if (err instanceof ContentStoreError) {
      return { ok: false, status: 400, error: sanitizeErrorMessage(err.message) }
    }
    throw err
  }

  const paged = entries.slice(offset, offset + limit)
  const nextCursor = offset + limit < entries.length ? String(offset + limit) : undefined

  return {
    ok: true,
    status: 200,
    data: {
      entries: paged,
      collectionAccess,
      pagination: {
        cursor: nextCursor,
        hasMore: Boolean(nextCursor),
        limit,
      },
    },
  }
}

/**
 * List entries for a branch
 * GET /:branch/entries
 * @internal Exported for tests.
 */
export const listEntries = defineEndpoint({
  namespace: 'entries',
  name: 'list',
  method: 'GET',
  path: '/:branch/entries',
  params: listEntriesParamsSchema,
  responseType: 'EntriesResponse',
  response: {} as EntriesResponse,
  defaultMockData: {
    entries: [],
    pagination: {
      hasMore: false,
      limit: DEFAULT_ENTRIES_LIMIT,
    },
  },
  guards: ['branchAccessWithSchema'] as const,
  handler: listEntriesHandler,
})

/** A readable entry that references the entry a delete targets. */
interface ReferencingEntrySummary {
  entryPath: LogicalPath
  contentId: ContentId
  title: string
  /** Reference fields holding the target's id, e.g. `author` or `blocks[0].cta.target`. */
  fields: string[]
  /** Where its strings, the md/mdx body included, link to the target with `entry:<id>`. */
  links: string[]
}

/** Who references an entry, as far as the requesting user may know. */
export interface EntryReferencedBy {
  entries: ReferencingEntrySummary[]
  /** Referencing entries the user may not read: counted, never described. */
  hiddenCount: number
}

/** Response type for deleting an entry */
export type DeleteEntryResponse = ApiResponse<{
  deleted: boolean
  contentId?: string
  /**
   * Set, with status 409 and `deleted: false`, when other entries reference this one and the
   * request did not pass `confirmReferenced`. Its presence is what tells this 409 apart from
   * an edit conflict. Re-sending with `confirmReferenced=true` deletes anyway.
   */
  referencedBy?: EntryReferencedBy
  /**
   * Set when the entry deleted successfully but the collection's order array couldn't be updated
   * afterward (C6: best-effort hygiene after the delete, so its failure must not present as a
   * failed delete — see content.ts's `validationWarnings`). The order array keeps the
   * now-nonexistent id until the next schema mutation cleans it up.
   */
  warning?: string
}>

const deleteEntryParamsSchema = z.object({
  branch: branchNameSchema,
  entryPath: logicalPathSchema, // Format: collectionPath/slug
  /** Delete even though other entries reference this one (query param). */
  confirmReferenced: queryBooleanSchema.optional(),
})

/** What `findReferencedBy` scans and then summarizes. */
type ReferenceScanSource = ReferenceScanEntry & {
  slug: Slug
  collectionPath: LogicalPath
  entryType: string
}

/** Every entry of an `unavailable` entry type on the branch. */
const listUnavailableEntries = async (
  branchRoot: string,
  flatSchema: FlatSchemaItem[],
): Promise<CollectionListItem[]> => {
  const collections = flatSchema.filter(
    (item) => item.type === 'collection' && item.entries?.some((e) => e.unavailable),
  )
  const listed = await Promise.all(
    collections.map((collection) => listCollectionEntriesShared(branchRoot, collection)),
  )
  return listed.flat().filter((item) => {
    const collection = collections.find((c) => c.logicalPath === item.collectionPath)
    return (
      collection?.type === 'collection' &&
      collection.entries?.some((e) => e.name === item.entryType && e.unavailable)
    )
  })
}

/**
 * Every entry on the branch that references `contentId`, split by whether `user` may read it.
 * A full raw scan of the branch's content: references are stored only on the referencing
 * side, so there is no index to ask. Null when nothing references it.
 */
const findReferencedBy = async (
  branchContext: BranchContextWithSchema,
  ctx: ApiContext,
  req: ApiRequest,
  contentId: ContentId,
): Promise<EntryReferencedBy | null> => {
  const { branchRoot, flatSchema } = branchContext
  const listed = await listContentEntries(
    branchRoot,
    flatSchema,
    ctx.services.config.contentRoot || 'content',
  )
  // listEntries leaves out entries of an unavailable type; scanned raw, they still count.
  const unavailable = await listUnavailableEntries(branchRoot, flatSchema)
  const entries: ReferenceScanSource[] = [
    ...listed,
    ...unavailable.map((item) => ({
      entryPath: item.logicalPath,
      entryId: item.contentId,
      slug: item.slug,
      collectionPath: item.collectionPath,
      entryType: item.entryType,
      data: item.data,
      schemaUnavailable: true,
    })),
  ]
  const referencing = findReferencingEntries(entries, contentId)
  if (referencing.length === 0) return null

  const canAccess = await ctx.services.createContentAccessChecker(
    branchContext,
    branchRoot,
    req.user,
  )
  const visible: ReferencingEntrySummary[] = []
  for (const { entry, fields, links } of referencing) {
    if (!canAccess(entry.entryPath, 'read').allowed) continue
    const collection = flatSchema.find(
      (item) => item.type === 'collection' && item.logicalPath === entry.collectionPath,
    )
    const entryType =
      collection?.type === 'collection'
        ? collection.entries?.find((e) => e.name === entry.entryType)
        : undefined
    visible.push({
      entryPath: entry.entryPath,
      contentId: entry.entryId,
      title: extractTitle(entry.data, entryType, entry.slug),
      fields,
      links,
    })
  }
  return { entries: visible, hiddenCount: referencing.length - visible.length }
}

/**
 * Takes a deleted entry's id out of its collection's order, unless another editor has put the entry
 * back. Best-effort (C6): the entry is already gone, so a failure is returned, not thrown.
 */
const removeFromOrder = async (
  ctx: ApiContext,
  branchContext: BranchContextWithSchema,
  collectionPath: LogicalPath,
  contentId: string,
): Promise<string | undefined> => {
  // Construct exactly like api/schema.ts's getSchemaOps (content root, registry, services,
  // branch root) so changeOrder's write bumps the schema generation marker — without it, every
  // host keeps serving the stale cached order (still containing the deleted entry) until the
  // next unrelated schema mutation, since prod has no mtime backstop.
  const schemaStore = new SchemaOps(
    path.join(branchContext.branchRoot, ctx.services.config.contentRoot || 'content'),
    ctx.services.entrySchemaRegistry,
    ctx.services,
    branchContext.branchRoot,
  )
  try {
    await schemaStore.changeOrder(collectionPath, (order, entryIds) =>
      order.includes(contentId) && !entryIds.has(contentId)
        ? order.filter((id) => id !== contentId)
        : undefined,
    )
    return undefined
  } catch (err) {
    // An `'unknown'` outcome means the update ran to completion.
    if (err instanceof SchemaStoreBusyError && err.outcome === 'unknown') return undefined
    log.warn('delete-entry', 'Skipped order cleanup', {
      collectionPath,
      contentId,
      error: getErrorMessage(err),
    })
    return err instanceof SchemaStoreBusyError
      ? 'schema is busy'
      : sanitizeErrorMessage(getErrorMessage(err))
  }
}

/**
 * Delete an entry and update the collection's order array. An entry other entries reference
 * is deleted only with `confirmReferenced`; without it the response is a 409 naming them.
 * DELETE /:branch/entries/...entryPath
 * Note: Uses catch-all to support paths with slashes (e.g., content/posts/hello-world)
 */
const deleteEntryHandler = async (
  gc: { branchContext: BranchContextWithSchema },
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof deleteEntryParamsSchema>,
): Promise<DeleteEntryResponse> => {
  const { branchContext } = gc

  // Format: collectionPath/slug (e.g., "posts/hello-world" or "docs/api/getting-started")
  // params.entryPath is already decoded exactly once, uniformly with every
  // other route param, by http/router.ts's matchRoute (C5). Still re-validate the
  // final decoded value for traversal.
  const entryPathResult = parseLogicalPath(params.entryPath)
  if (!entryPathResult.ok) {
    return {
      ok: false,
      status: 400,
      error: `Invalid entry path: ${entryPathResult.error}`,
    }
  }
  const entryPath = entryPathResult.path

  const lastSlash = entryPath.lastIndexOf('/')
  if (lastSlash === -1) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid entry path format. Expected: collectionPath/slug',
    }
  }

  const collectionPath = entryPath.slice(0, lastSlash)
  const slug = entryPath.slice(lastSlash + 1)

  if (!collectionPath || !slug) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid entry path format. Expected: collectionPath/slug',
    }
  }

  const flatSchema = branchContext.flatSchema

  const collection = flatSchema.find(
    (item) => item.type === 'collection' && item.logicalPath === collectionPath,
  )
  if (!collection) {
    return { ok: false, status: 404, error: 'Collection not found' }
  }

  const contentStore = new ContentStore(branchContext.branchRoot, flatSchema, {
    contentRootName: ctx.services.config.contentRoot || 'content',
  })
  const collectionLogicalPath = collectionPath as LogicalPath
  // Validate slug extracted from the path
  const slugResult = parseSlug(slug)
  if (!slugResult.ok) {
    return {
      ok: false,
      status: 400,
      error: `Invalid entry slug: ${slugResult.error}`,
    }
  }
  const entrySlug = slugResult.slug

  // Resolution runs the store's slug and traversal checks before the permission check.
  try {
    await contentStore.resolveDocumentPath(collectionLogicalPath, entrySlug)
  } catch (err) {
    if (isNotFoundError(err)) {
      return { ok: false, status: 404, error: 'Entry not found' }
    }
    // C2: same rule as content.ts's writeContentHandler catch (ContentStoreError -> 400,
    // everything else -> 500).
    if (err instanceof ContentStoreError) {
      return { ok: false, status: 400, error: 'Invalid entry path' }
    }
    throw err
  }

  const editAccess = await ctx.services.checkContentAccess(
    branchContext,
    branchContext.branchRoot,
    entryLogicalPath(collection.logicalPath, entrySlug),
    req.user,
    'edit',
  )
  if (!editAccess.allowed) {
    return {
      ok: false,
      status: 403,
      error: 'Edit permission required to delete entry',
    }
  }

  // Before the reference scan, whose 409 would otherwise answer first; mapped to a 503.
  await contentStore.assertEntryAvailable(collectionLogicalPath, entrySlug)

  let orderCleanupWarning: string | undefined

  try {
    // Get the entry's content ID before deleting (for order update)
    const contentId = await contentStore.getIdForEntry(collectionLogicalPath, entrySlug)

    // Advisory: a reference saved between this scan and the delete below still dangles.
    if (contentId && !params.confirmReferenced) {
      let referencedBy: EntryReferencedBy | null
      try {
        referencedBy = await findReferencedBy(branchContext, ctx, req, contentId)
      } catch (err) {
        // Outside the catch below, which would report a file vanishing mid-scan as this entry.
        log.warn('delete-entry', 'Reference scan failed', {
          entryPath,
          error: getErrorMessage(err),
        })
        return {
          ok: false,
          status: 500,
          error: 'Could not check which entries reference this one; try again',
        }
      }
      if (referencedBy) {
        const count = referencedBy.entries.length + referencedBy.hiddenCount
        return {
          ok: false,
          status: 409,
          error: `Entry is referenced by ${count} other ${count === 1 ? 'entry' : 'entries'}`,
          data: { deleted: false, contentId, referencedBy },
        }
      }
    }

    try {
      await contentStore.delete(collectionLogicalPath, entrySlug)
    } catch (err) {
      // The file is gone, and a retry finds no entry whose id to take out of the order.
      if (contentId && err instanceof BranchSyncingError && err.outcome === 'unknown') {
        await removeFromOrder(ctx, branchContext, collectionLogicalPath, contentId)
      }
      throw err
    }

    const failure =
      contentId && (await removeFromOrder(ctx, branchContext, collectionLogicalPath, contentId))
    // An order that never held the entry, as far as this request knows, needs no cleanup.
    if (failure && collection.type === 'collection' && collection.order?.includes(contentId)) {
      orderCleanupWarning = `Entry deleted, but the collection order list could not be updated (${failure}); it will still list this entry until the next schema change.`
    }

    return {
      ok: true,
      status: 200,
      data: { deleted: true, contentId: contentId || undefined, warning: orderCleanupWarning },
    }
  } catch (err) {
    if (isNotFoundError(err)) {
      return { ok: false, status: 404, error: 'Entry not found' }
    }
    // [SYNC-C1] Contention with the worker's rebase (or another editor) is a retriable conflict,
    // not a server fault — 409, with the syncing variant's own "try again" message.
    if (err instanceof ContentConflictError) {
      return {
        ok: false,
        status: 409,
        error: err instanceof BranchSyncingError ? err.message : ENTRY_CHANGED_MESSAGE,
      }
    }
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(err instanceof Error ? err.message : 'Failed to delete entry'),
    }
  }
}

/** @internal Exported for tests. */
export const deleteEntry = defineEndpoint({
  namespace: 'entries',
  name: 'delete',
  method: 'DELETE',
  path: '/:branch/entries/...entryPath',
  params: deleteEntryParamsSchema,
  responseType: 'DeleteEntryResponse',
  response: {} as DeleteEntryResponse,
  defaultMockData: { deleted: true },
  guards: ['branchAccessWithSchema', 'writableBranch'] as const,
  handler: deleteEntryHandler,
})

/**
 * Exported routes for router registration
 */
export const ENTRY_ROUTES = {
  list: listEntries,
  delete: deleteEntry,
} as const
