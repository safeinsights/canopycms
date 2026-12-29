/**
 * Schema API - endpoints for managing collection structure.
 *
 * All mutations require Admin group membership.
 * Schema changes are branch-specific (like content edits).
 */

import * as z from 'zod'
import path from 'node:path'

import type { ApiContext, ApiRequest, ApiResponse } from './types'
import type { BranchContext, BranchContextWithSchema } from '../types'
import { defineEndpoint } from './route-builder'
import { getErrorMessage, sanitizeErrorMessage } from '../utils/error'
import { branchNameSchema, logicalPathSchema } from './validators'
import { stringListSchema } from '../utils/request-lists'
import {
  SchemaOps,
  SchemaStoreBusyError,
  createCollectionInputSchema,
  updateCollectionInputSchema,
  entryTypeInputSchema,
  updateEntryTypeInputSchema,
  type CreateCollectionInput,
  type UpdateCollectionInput,
  type CreateEntryTypeInput,
  type UpdateEntryTypeInput,
} from '../schema/schema-store'
import type {
  CollectionConfig,
  EntryTypeConfig,
  EntryTypeUnavailable,
  FlatSchemaItem,
  ContentFormat,
  EntrySchema,
} from '../config'
import { type LogicalPath, type ContentId } from '../paths'

// Wire Types — API response shapes with schemaRef instead of resolved schema

/** Entry type in wire format: schemaRef instead of resolved schema */
interface WireEntryType {
  readonly name: string
  readonly format: ContentFormat
  readonly schemaRef: string
  readonly label?: string
  readonly default?: boolean
  readonly maxItems?: number
  readonly unavailable?: EntryTypeUnavailable
}

/** Collection in wire format (entry types carry schemaRef, not resolved schema) */
interface WireCollectionConfig {
  readonly name: string
  readonly path: string
  readonly label?: string
  readonly entries?: readonly WireEntryType[]
  readonly collections?: readonly WireCollectionConfig[]
  readonly order?: readonly string[]
}

/**
 * Flat schema item in wire format.
 *
 * Collection items intentionally carry NO nested `collections` subtree: child
 * collections appear as their own flat items, linked via `parentPath`.
 * Embedding subtrees would re-serialize every collection once per ancestor.
 */
type WireFlatSchemaItem =
  | {
      type: 'collection'
      logicalPath: LogicalPath
      name: string
      label?: string
      contentId?: ContentId
      parentPath?: LogicalPath
      entries?: readonly WireEntryType[]
      order?: readonly string[]
    }
  | {
      type: 'entry-type'
      logicalPath: LogicalPath
      name: string
      label?: string
      parentPath: LogicalPath
      format: ContentFormat
      schemaRef: string
      default?: boolean
      maxItems?: number
      unavailable?: EntryTypeUnavailable
    }

type Registry = Record<string, EntrySchema>

/** Strip `resolvedSchema` (type-inference-only) from fields before sending over the wire. */
function stripResolvedSchema(registry: Registry): Registry {
  return Object.fromEntries(
    Object.entries(registry).map(([key, fields]) => [key, stripFieldsDeep(fields)]),
  )
}

/** Recurse into .fields (object) and .templates[].fields (block) — the only field types with nested FieldConfig arrays. */
function stripFieldsDeep(fields: EntrySchema): EntrySchema {
  return fields.map((field) => {
    const raw = field as unknown as Record<string, unknown>
    const { resolvedSchema: _, ...rest } = raw
    if (Array.isArray(rest.fields)) {
      rest.fields = stripFieldsDeep(rest.fields as unknown as EntrySchema)
    }
    if (Array.isArray(rest.templates)) {
      rest.templates = (rest.templates as Array<Record<string, unknown>>).map((t) => ({
        ...t,
        ...(Array.isArray(t.fields) && {
          fields: stripFieldsDeep(t.fields as unknown as EntrySchema),
        }),
      }))
    }
    return rest as unknown as (typeof fields)[number]
  })
}

/**
 * Resolve the schemaRef for an entry type. Uses the explicit schemaRef if set,
 * otherwise does a reverse lookup in the registry by matching the schema array.
 */
function resolveSchemaRef(et: EntryTypeConfig, registry: Registry): string {
  if (et.schemaRef) return et.schemaRef
  // Reverse lookup: find which registry key maps to this entry type's schema
  for (const [key, value] of Object.entries(registry)) {
    if (value === et.schema) return key
  }
  throw new Error(
    `Cannot resolve schemaRef for entry type "${et.name}". ` +
      `No matching entry found in the entry schema registry. ` +
      `This may indicate a stale schema cache — try invalidating it.`,
  )
}

function toWireEntryType(et: EntryTypeConfig, registry: Registry): WireEntryType {
  return {
    name: et.name,
    format: et.format,
    schemaRef: resolveSchemaRef(et, registry),
    ...(et.label !== undefined && { label: et.label }),
    ...(et.default !== undefined && { default: et.default }),
    ...(et.maxItems !== undefined && { maxItems: et.maxItems }),
    ...(et.unavailable && { unavailable: et.unavailable }),
  }
}

function toWireCollection(col: CollectionConfig, registry: Registry): WireCollectionConfig {
  return {
    name: col.name,
    path: col.path,
    ...(col.label !== undefined && { label: col.label }),
    ...(col.entries && {
      entries: col.entries.map((et) => toWireEntryType(et, registry)),
    }),
    ...(col.collections && {
      collections: col.collections.map((c) => toWireCollection(c, registry)),
    }),
    ...(col.order && { order: col.order }),
  }
}

function toWireFlatSchema(items: FlatSchemaItem[], registry: Registry): WireFlatSchemaItem[] {
  return items.map((item): WireFlatSchemaItem => {
    if (item.type === 'collection') {
      return {
        type: 'collection',
        logicalPath: item.logicalPath,
        name: item.name,
        ...(item.label !== undefined && { label: item.label }),
        ...(item.contentId !== undefined && { contentId: item.contentId }),
        ...(item.parentPath !== undefined && { parentPath: item.parentPath }),
        ...(item.entries && {
          entries: item.entries.map((et) => toWireEntryType(et, registry)),
        }),
        ...(item.order && { order: item.order }),
      }
    }
    return {
      type: 'entry-type',
      logicalPath: item.logicalPath,
      name: item.name,
      ...(item.label !== undefined && { label: item.label }),
      parentPath: item.parentPath,
      format: item.format,
      schemaRef: resolveSchemaRef(item, registry),
      ...(item.default !== undefined && { default: item.default }),
      ...(item.maxItems !== undefined && { maxItems: item.maxItems }),
      ...(item.unavailable && { unavailable: item.unavailable }),
    }
  })
}

interface SchemaResponse {
  flatSchema: WireFlatSchemaItem[]
  /** Entry schema definitions keyed by registry name */
  entrySchemas: Record<string, EntrySchema>
}

interface EntryTypeWithUsage {
  name: string
  label?: string
  format: ContentFormat
  schemaRef: string
  default?: boolean
  maxItems?: number
  /** Number of entries using this entry type (for locking validation) */
  usageCount: number
}

interface CollectionResponse {
  collection: WireCollectionConfig | null
  /** Entry types with usage counts (only present when collection exists) */
  entryTypesWithUsage?: EntryTypeWithUsage[]
}

interface CreateCollectionResponse {
  /** The logical path to the created collection (e.g., "posts" or "blog/posts") */
  collectionPath: LogicalPath
  /** The unique 12-character content ID for the collection */
  contentId: ContentId
}

interface UpdateCollectionResponse {
  success: boolean
}

interface DeleteCollectionResponse {
  success: boolean
}

interface AddEntryTypeResponse {
  success: boolean
}

interface UpdateEntryTypeResponse {
  success: boolean
}

interface RemoveEntryTypeResponse {
  success: boolean
}

interface UpdateOrderResponse {
  success: boolean
}

interface InvalidateSchemaCacheResponse {
  success: boolean
  message: string
}

export type GetSchemaApiResponse = ApiResponse<SchemaResponse>
export type GetCollectionApiResponse = ApiResponse<CollectionResponse>
export type CreateCollectionApiResponse = ApiResponse<CreateCollectionResponse>
export type UpdateCollectionApiResponse = ApiResponse<UpdateCollectionResponse>
export type DeleteCollectionApiResponse = ApiResponse<DeleteCollectionResponse>
export type AddEntryTypeApiResponse = ApiResponse<AddEntryTypeResponse>
export type UpdateEntryTypeApiResponse = ApiResponse<UpdateEntryTypeResponse>
export type RemoveEntryTypeApiResponse = ApiResponse<RemoveEntryTypeResponse>
export type UpdateOrderApiResponse = ApiResponse<UpdateOrderResponse>
export type InvalidateSchemaCacheApiResponse = ApiResponse<InvalidateSchemaCacheResponse>

const branchParamsSchema = z.object({
  branch: branchNameSchema,
})

const collectionParamsSchema = z.object({
  branch: branchNameSchema,
  collectionPath: logicalPathSchema,
})

const entryTypeParamsSchema = z.object({
  branch: branchNameSchema,
  collectionPath: logicalPathSchema,
  entryTypeName: z.string().min(1),
})

// Body schemas for mutations
const createCollectionBodySchema = createCollectionInputSchema

const updateCollectionBodySchema = updateCollectionInputSchema

const addEntryTypeBodySchema = entryTypeInputSchema

const updateEntryTypeBodySchema = updateEntryTypeInputSchema

const updateOrderBodySchema = z.object({
  order: stringListSchema,
})

/**
 * Get a SchemaOps instance for a branch
 */
async function getSchemaOps(
  ctx: ApiContext,
  branchName: string,
): Promise<{ store: SchemaOps; branchRoot: string } | { error: string; status: number }> {
  const context = await ctx.getBranchContext(branchName)
  if (!context) {
    return { error: 'Branch not found', status: 404 }
  }

  const contentRootName = ctx.services.config.contentRoot || 'content'
  const contentRoot = path.join(context.branchRoot, contentRootName)
  const store = new SchemaOps(
    contentRoot,
    ctx.services.entrySchemaRegistry,
    ctx.services,
    context.branchRoot,
  )
  return { store, branchRoot: context.branchRoot }
}

/**
 * `collectionPath` is already decoded exactly once by matchRoute (uniformly for `:param` and
 * catch-all segments) and re-validated for traversal by `collectionParamsSchema`'s
 * `logicalPathSchema` before this handler runs. Decoding it again here would be a second,
 * unauthorized decode pass — the "double-encoding smuggles a traversal sequence" hazard this
 * function exists to guard against. A passthrough today; kept as a named function so a future
 * re-validation need has one place to add it back.
 */
function decodeCollectionPath(
  collectionPath: LogicalPath,
): { ok: true; path: LogicalPath } | { ok: false; error: string } {
  return { ok: true, path: collectionPath }
}

const getSchemaHandler = async (
  gc: { branchContext: BranchContextWithSchema },
  ctx: ApiContext,
  _req: ApiRequest,
  _params: z.infer<typeof branchParamsSchema>,
): Promise<GetSchemaApiResponse> => {
  const { branchContext } = gc

  return {
    ok: true,
    status: 200,
    data: {
      flatSchema: toWireFlatSchema(branchContext.flatSchema, ctx.services.entrySchemaRegistry),
      entrySchemas: stripResolvedSchema(ctx.services.entrySchemaRegistry),
    },
  }
}

const getCollectionHandler = async (
  gc: { branchContext: BranchContextWithSchema },
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof collectionParamsSchema>,
): Promise<GetCollectionApiResponse> => {
  const { branchContext } = gc

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  // Find collection in per-branch flat schema
  const flatSchema = branchContext.flatSchema
  const item = flatSchema.find((i) => i.type === 'collection' && i.logicalPath === collectionPath)

  if (!item || item.type !== 'collection') {
    return {
      ok: true,
      status: 200,
      data: { collection: null },
    }
  }

  // Build wire-format collection from FlatSchemaItem
  const registry = ctx.services.entrySchemaRegistry
  const collection: WireCollectionConfig = {
    name: item.name,
    path: item.logicalPath,
    ...(item.label !== undefined && { label: item.label }),
    ...(item.entries && {
      entries: item.entries.map((et) => toWireEntryType(et, registry)),
    }),
    ...(item.collections && {
      collections: item.collections.map((c) => toWireCollection(c, registry)),
    }),
    ...(item.order && { order: item.order }),
  }

  // Compute usage counts for each entry type
  // Read from raw collection meta to get entry schema registry keys (strings), not resolved EntrySchema
  let entryTypesWithUsage: EntryTypeWithUsage[] | undefined
  if (item.entries && item.entries.length > 0) {
    const storeResult = await getSchemaOps(ctx, params.branch)
    if ('error' in storeResult) {
      return { ok: false, status: storeResult.status, error: storeResult.error }
    }

    // Read raw collection meta to get string schema references
    const rawMeta = await storeResult.store.readCollectionMeta(collectionPath)
    if (rawMeta?.entries) {
      entryTypesWithUsage = await Promise.all(
        rawMeta.entries.map(async (et) => {
          const usageCount = await storeResult.store.countEntriesUsingType(collectionPath, et.name)
          return {
            name: et.name,
            label: et.label,
            format: et.format,
            schemaRef: et.schema, // String reference to entry schema registry
            default: et.default,
            maxItems: et.maxItems,
            usageCount,
          }
        }),
      )
    }
  }

  return {
    ok: true,
    status: 200,
    data: { collection, entryTypesWithUsage },
  }
}

const createCollectionHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof branchParamsSchema>,
  body: z.infer<typeof createCollectionBodySchema>,
): Promise<CreateCollectionApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  try {
    const result = await storeResult.store.createCollection(body as CreateCollectionInput)
    return {
      ok: true,
      status: 201,
      data: result,
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const updateCollectionHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof collectionParamsSchema>,
  body: z.infer<typeof updateCollectionBodySchema>,
): Promise<UpdateCollectionApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  try {
    await storeResult.store.updateCollection(collectionPath, body as UpdateCollectionInput)
    return {
      ok: true,
      status: 200,
      data: { success: true },
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const deleteCollectionHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof collectionParamsSchema>,
): Promise<DeleteCollectionApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  try {
    await storeResult.store.deleteCollection(collectionPath)
    return {
      ok: true,
      status: 200,
      data: { success: true },
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const addEntryTypeHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof collectionParamsSchema>,
  body: z.infer<typeof addEntryTypeBodySchema>,
): Promise<AddEntryTypeApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  try {
    await storeResult.store.addEntryType(collectionPath, body as CreateEntryTypeInput)
    return {
      ok: true,
      status: 201,
      data: { success: true },
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const updateEntryTypeHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof entryTypeParamsSchema>,
  body: z.infer<typeof updateEntryTypeBodySchema>,
): Promise<UpdateEntryTypeApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  // The breaking-change usage guard (blocking format/schema changes while entries still use this
  // type) lives in SchemaOps.updateEntryType, not here: the usage count must be read under the
  // same schema lock that guards the write, or a concurrent write could land a new entry between
  // this handler's count and the store call (TOCTOU). See schema-store.ts's updateEntryTypeInner.
  try {
    await storeResult.store.updateEntryType(
      collectionPath,
      params.entryTypeName,
      body as UpdateEntryTypeInput,
    )
    return {
      ok: true,
      status: 200,
      data: { success: true },
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const removeEntryTypeHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof entryTypeParamsSchema>,
): Promise<RemoveEntryTypeApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  try {
    await storeResult.store.removeEntryType(collectionPath, params.entryTypeName)
    return {
      ok: true,
      status: 200,
      data: { success: true },
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const updateOrderHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof collectionParamsSchema>,
  body: z.infer<typeof updateOrderBodySchema>,
): Promise<UpdateOrderApiResponse> => {
  const storeResult = await getSchemaOps(ctx, params.branch)
  if ('error' in storeResult) {
    return { ok: false, status: storeResult.status, error: storeResult.error }
  }

  const decodedPath = decodeCollectionPath(params.collectionPath)
  if (!decodedPath.ok) {
    return { ok: false, status: 400, error: decodedPath.error }
  }
  const collectionPath = decodedPath.path

  try {
    await storeResult.store.updateOrder(collectionPath, body.order)
    return {
      ok: true,
      status: 200,
      data: { success: true },
    }
  } catch (err) {
    if (err instanceof SchemaStoreBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    return {
      ok: false,
      status: 400,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

const invalidateSchemaCacheHandler = async (
  gc: { branchContext: BranchContext },
  ctx: ApiContext,
  _req: ApiRequest,
  _params: z.infer<typeof branchParamsSchema>,
): Promise<InvalidateSchemaCacheApiResponse> => {
  const { branchContext } = gc

  try {
    await ctx.services.branchSchemaCache.invalidate(branchContext.branchRoot)
    return {
      ok: true,
      status: 200,
      data: {
        success: true,
        message: 'Schema cache invalidated. Next schema load will regenerate cache.',
      },
    }
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(err)),
    }
  }
}

/**
 * GET /:branch/schema - Get full schema
 * @internal Exported for tests.
 */
export const getSchema = defineEndpoint({
  namespace: 'schema',
  name: 'get',
  method: 'GET',
  path: '/:branch/schema',
  params: branchParamsSchema,
  responseType: 'GetSchemaApiResponse',
  response: {} as GetSchemaApiResponse,
  defaultMockData: { flatSchema: [], entrySchemas: {} },
  guards: ['branchAccessWithSchema'] as const,
  handler: getSchemaHandler,
})

/**
 * GET /:branch/schema/collection/...collectionPath - Get single collection
 * Note: Uses 'collection' (singular) with catch-all to support paths with slashes
 * @internal Exported for tests.
 */
export const getCollection = defineEndpoint({
  namespace: 'schema',
  name: 'getCollection',
  method: 'GET',
  path: '/:branch/schema/collection/...collectionPath',
  params: collectionParamsSchema,
  responseType: 'GetCollectionApiResponse',
  response: {} as GetCollectionApiResponse,
  defaultMockData: { collection: null },
  guards: ['branchAccessWithSchema'] as const,
  handler: getCollectionHandler,
})

/**
 * POST /:branch/schema/collections - Create collection
 * @internal Exported for tests.
 */
export const createCollection = defineEndpoint({
  namespace: 'schema',
  name: 'createCollection',
  method: 'POST',
  path: '/:branch/schema/collections',
  params: branchParamsSchema,
  body: createCollectionBodySchema,
  bodyType: 'CreateCollectionInput',
  responseType: 'CreateCollectionApiResponse',
  response: {} as CreateCollectionApiResponse,
  defaultMockData: { collectionPath: '', contentId: '' },
  mockDataCasts: {
    collectionPath: 'createLogicalPath',
    contentId: 'as ContentId',
  },
  guards: ['admin', 'writableBranch'] as const,
  handler: createCollectionHandler,
})

/**
 * PATCH /:branch/schema/collection/...collectionPath - Update collection
 * Note: Uses 'collection' (singular) with catch-all to support paths with slashes
 * @internal Exported for tests.
 */
export const updateCollection = defineEndpoint({
  namespace: 'schema',
  name: 'updateCollection',
  method: 'PATCH',
  path: '/:branch/schema/collection/...collectionPath',
  params: collectionParamsSchema,
  body: updateCollectionBodySchema,
  bodyType: 'UpdateCollectionInput',
  responseType: 'UpdateCollectionApiResponse',
  response: {} as UpdateCollectionApiResponse,
  defaultMockData: { success: true },
  guards: ['admin', 'writableBranch'] as const,
  handler: updateCollectionHandler,
})

/**
 * DELETE /:branch/schema/collection/...collectionPath - Delete collection
 * Note: Uses 'collection' (singular) with catch-all to support paths with slashes
 * @internal Exported for tests.
 */
export const deleteCollection = defineEndpoint({
  namespace: 'schema',
  name: 'deleteCollection',
  method: 'DELETE',
  path: '/:branch/schema/collection/...collectionPath',
  params: collectionParamsSchema,
  responseType: 'DeleteCollectionApiResponse',
  response: {} as DeleteCollectionApiResponse,
  defaultMockData: { success: true },
  guards: ['admin', 'writableBranch'] as const,
  handler: deleteCollectionHandler,
})

/**
 * POST /:branch/schema/entry-types/...collectionPath - Add entry type
 * Note: Restructured URL with catch-all at end to support paths with slashes
 * @internal Exported for tests.
 */
export const addEntryType = defineEndpoint({
  namespace: 'schema',
  name: 'addEntryType',
  method: 'POST',
  path: '/:branch/schema/entry-types/...collectionPath',
  params: collectionParamsSchema,
  body: addEntryTypeBodySchema,
  bodyType: 'CreateEntryTypeInput',
  responseType: 'AddEntryTypeApiResponse',
  response: {} as AddEntryTypeApiResponse,
  defaultMockData: { success: true },
  guards: ['admin', 'writableBranch'] as const,
  handler: addEntryTypeHandler,
})

/**
 * PATCH /:branch/schema/entry-types/:entryTypeName/...collectionPath - Update entry type
 * Note: Restructured URL with entry type name before catch-all path
 * @internal Exported for tests.
 */
export const updateEntryType = defineEndpoint({
  namespace: 'schema',
  name: 'updateEntryType',
  method: 'PATCH',
  path: '/:branch/schema/entry-types/:entryTypeName/...collectionPath',
  params: entryTypeParamsSchema,
  body: updateEntryTypeBodySchema,
  bodyType: 'UpdateEntryTypeInput',
  responseType: 'UpdateEntryTypeApiResponse',
  response: {} as UpdateEntryTypeApiResponse,
  defaultMockData: { success: true },
  guards: ['admin', 'writableBranch'] as const,
  handler: updateEntryTypeHandler,
})

/**
 * DELETE /:branch/schema/entry-types/:entryTypeName/...collectionPath - Remove entry type
 * Note: Restructured URL with entry type name before catch-all path
 * @internal Exported for tests.
 */
export const removeEntryType = defineEndpoint({
  namespace: 'schema',
  name: 'removeEntryType',
  method: 'DELETE',
  path: '/:branch/schema/entry-types/:entryTypeName/...collectionPath',
  params: entryTypeParamsSchema,
  responseType: 'RemoveEntryTypeApiResponse',
  response: {} as RemoveEntryTypeApiResponse,
  defaultMockData: { success: true },
  guards: ['admin', 'writableBranch'] as const,
  handler: removeEntryTypeHandler,
})

/**
 * PATCH /:branch/schema/order/...collectionPath - Update item order
 * Note: Restructured URL with catch-all at end to support paths with slashes
 * @internal Exported for tests.
 */
export const updateOrder = defineEndpoint({
  namespace: 'schema',
  name: 'updateOrder',
  method: 'PATCH',
  path: '/:branch/schema/order/...collectionPath',
  params: collectionParamsSchema,
  body: updateOrderBodySchema,
  bodyType: 'UpdateOrderBody',
  responseType: 'UpdateOrderApiResponse',
  response: {} as UpdateOrderApiResponse,
  defaultMockData: { success: true },
  guards: ['admin', 'writableBranch'] as const,
  handler: updateOrderHandler,
})

/**
 * POST /:branch/schema/invalidate-cache - Invalidate schema cache
 */
const invalidateSchemaCache = defineEndpoint({
  namespace: 'schema',
  name: 'invalidateSchemaCache',
  method: 'POST',
  path: '/:branch/schema/invalidate-cache',
  params: branchParamsSchema,
  responseType: 'InvalidateSchemaCacheApiResponse',
  response: {} as InvalidateSchemaCacheApiResponse,
  defaultMockData: { success: true, message: 'Cache invalidated' },
  guards: ['admin', 'branch'] as const,
  handler: invalidateSchemaCacheHandler,
})

/** Body type for updateOrder endpoint */
export type UpdateOrderBody = z.infer<typeof updateOrderBodySchema>

export const SCHEMA_ROUTES = {
  get: getSchema,
  getCollection,
  createCollection,
  updateCollection,
  deleteCollection,
  addEntryType,
  updateEntryType,
  removeEntryType,
  updateOrder,
  invalidateSchemaCache,
} as const
