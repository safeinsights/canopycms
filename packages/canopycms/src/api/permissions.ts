import * as z from 'zod'

import type { ApiContext, ApiRequest, ApiResponse } from './types'
import type { PathPermission } from '../config'
import type { UserSearchResult, PermissionGroupOption } from '../auth/types'
import {
  loadPermissionsFile,
  mutatePermissionsFile,
  loadGroupsFile,
  deriveInternalGroups,
  permissionRuleProblem,
  quoteRulePath,
  SettingsVersionConflictError,
  SettingsFileConflictError,
} from '../authorization'
import { permissionPathSchema } from './validators'
import { objectListSchema, stringListSchema } from '../utils/request-lists'
import { MAX_ENTRIES_PER_PAGE } from './entries-constants'
import { MAX_USER_METADATA_BATCH } from './users-constants'
import { lookupUsersMetadata } from '../auth/user-metadata-lookup'
import { defineEndpoint } from './route-builder'
import { getSettingsBranchContext, commitSettings } from './settings-helpers'
import { getErrorMessage, sanitizeErrorMessage } from '../utils/error'

/** Response type for getting permissions */
export type PermissionsResponse = ApiResponse<{ permissions: PathPermission[]; version: number }>

/** Response type for user search */
export type SearchUsersResponse = ApiResponse<{ users: UserSearchResult[] }>

/** Response type for list groups */
export type ListGroupsResponse = ApiResponse<{ groups: PermissionGroupOption[] }>

/** Response type for get user metadata */
export type GetUserMetadataResponse = ApiResponse<{
  user: UserSearchResult | null
}>

/** Response type for batch user metadata: the users found, in no guaranteed order; unknown ids are absent */
export type BatchGetUserMetadataResponse = ApiResponse<{ users: UserSearchResult[] }>

const permissionTargetSchema = z.object({
  allowedUsers: stringListSchema.optional(),
  allowedGroups: stringListSchema.optional(),
})

const pathPermissionSchema = z.object({
  path: permissionPathSchema,
  read: permissionTargetSchema.optional(),
  edit: permissionTargetSchema.optional(),
  review: permissionTargetSchema.optional(),
})

const updatePermissionsBodySchema = z.object({
  permissions: objectListSchema(pathPermissionSchema),
  expectedContentVersion: z.number().optional(),
})

const searchUsersParamsSchema = z.object({
  q: z.string(),
  // Coerced + range-checked, not z.string() + an unchecked parseInt() (which silently produced
  // NaN for a non-numeric limit): capped like entries.ts's listEntriesParamsSchema so a caller
  // can't request an unbounded page from the auth provider.
  limit: z.coerce.number().int().min(1).max(MAX_ENTRIES_PER_PAGE).optional(),
})

const getUserMetadataParamsSchema = z.object({
  userId: z.string(),
})

const userIdSchema = z.string().min(1).max(256)

const batchGetUserMetadataBodySchema = z.object({
  userIds: z.array(userIdSchema).min(1).max(MAX_USER_METADATA_BATCH),
})

export type UpdatePermissionsBody = z.infer<typeof updatePermissionsBodySchema>
/** @internal No importer; deletion candidate in safeinsights/canopycms#725. */
export type SearchUsersParams = z.infer<typeof searchUsersParamsSchema>
export type BatchGetUserMetadataBody = z.infer<typeof batchGetUserMetadataBodySchema>
/** @internal No importer; deletion candidate in safeinsights/canopycms#725. */
export type GetUserMetadataParams = z.infer<typeof getUserMetadataParamsSchema>

/** A new rule the save refuses; the message names the rule and what to change. */
class PermissionRuleRefusedError extends Error {}

/**
 * Refuse a rule that `permissionRuleProblem` refuses, unless it is stored already: every save
 * sends the whole list, so an old rule must not block changes to the others.
 */
const assertNewRulesAccepted = (
  rules: readonly PathPermission[],
  stored: readonly PathPermission[],
): void => {
  const storedPaths = new Set(stored.map((rule) => rule.path))
  for (const { path } of rules) {
    const problem = storedPaths.has(path) ? undefined : permissionRuleProblem(path)
    if (problem !== undefined) {
      throw new PermissionRuleRefusedError(`The rule ${quoteRulePath(path)} ${problem}`)
    }
  }
}

const getPermissionsHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
): Promise<PermissionsResponse> => {
  try {
    const result = await getSettingsBranchContext(ctx)
    if ('error' in result) {
      return { ok: false, status: result.status, error: result.error }
    }

    const { context, mode } = result
    const file = await loadPermissionsFile(context.branchRoot, mode)

    return {
      ok: true,
      status: 200,
      data: { permissions: file?.pathPermissions ?? [], version: file?.version ?? 0 },
    }
  } catch (error) {
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(error)),
    }
  }
}

const updatePermissionsHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  body: z.infer<typeof updatePermissionsBodySchema>,
): Promise<ApiResponse> => {
  if (!body?.permissions) {
    return { ok: false, status: 400, error: 'permissions array required' }
  }

  try {
    const result = await getSettingsBranchContext(ctx)
    if ('error' in result) {
      return { ok: false, status: result.status, error: result.error }
    }

    const { context, mode } = result

    // Load -> compare -> write happens atomically under the cross-host
    // layered lock (see authorization/settings-file-store.ts) — no separate
    // pre-read here, so there's no TOCTOU window between the version check
    // and the write.
    await mutatePermissionsFile(context.branchRoot, mode, (current, version) => {
      if (body.expectedContentVersion !== undefined && body.expectedContentVersion !== version) {
        throw new SettingsVersionConflictError(
          'Permissions were modified by another user. Please reload and try again.',
        )
      }
      assertNewRulesAccepted(body.permissions, current?.pathPermissions ?? [])

      return {
        updatedAt: new Date().toISOString(),
        updatedBy: req.user.userId,
        pathPermissions: body.permissions,
      }
    })

    // Commit and push (mode-aware): a push failure means the change is saved to the branch
    // working tree but NOT durably persisted — surface that to the client, not a bare 200.
    const commitResult = await commitSettings(ctx, {
      context,
      branchRoot: context.branchRoot,
      fileName: 'permissions.json',
      message: 'Update permissions',
      actor: req.user,
      mode,
    })

    if (!commitResult.pushed) {
      return {
        ok: false,
        status: 502,
        error: `Permissions were saved but failed to sync to git: ${commitResult.error ?? 'unknown error'}`,
      }
    }

    return { ok: true, status: 200, data: {} }
  } catch (error) {
    if (error instanceof PermissionRuleRefusedError) {
      return { ok: false, status: 400, error: error.message }
    }
    if (error instanceof SettingsVersionConflictError) {
      return { ok: false, status: 409, error: error.message, code: 'SETTINGS_CHANGED' }
    }
    if (error instanceof SettingsFileConflictError) {
      return { ok: false, status: 409, error: 'Settings are busy, please try again.' }
    }
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(error)),
    }
  }
}

/**
 * Search users (for permission UI)
 */
const searchUsersHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof searchUsersParamsSchema>,
): Promise<SearchUsersResponse> => {
  const authPlugin = ctx.authPlugin
  if (!authPlugin) {
    return { ok: false, status: 501, error: 'Auth plugin not configured' }
  }

  const query = params.q
  const limit = params.limit

  try {
    const users = await authPlugin.searchUsers(query, limit)
    return { ok: true, status: 200, data: { users } }
  } catch (error) {
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(error)),
    }
  }
}

/**
 * List groups (for permission UI). Merges BOTH group universes — the auth provider's and
 * Canopy's own internal groups from groups.json (see PermissionGroupOption in auth/types.ts) —
 * since both are valid `allowedGroups` targets.
 *
 * Internal entries are name-only (no members, no memberCount): this endpoint is `privileged`
 * (admin or reviewer) whereas `groups.getInternal` is admin-only, so member identities and
 * counts must not leak through here.
 */
const listGroupsHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
): Promise<ListGroupsResponse> => {
  const authPlugin = ctx.authPlugin
  if (!authPlugin) {
    return { ok: false, status: 501, error: 'Auth plugin not configured' }
  }

  try {
    const externalGroups = await authPlugin.listGroups()

    const result = await getSettingsBranchContext(ctx)
    if ('error' in result) {
      return { ok: false, status: result.status, error: result.error }
    }

    const { context, mode } = result
    const file = await loadGroupsFile(context.branchRoot, mode)
    const internalGroups = deriveInternalGroups(file?.groups ?? [], ctx.services.bootstrapAdminIds)

    // Deduplicate by ID, internal first so it wins a collision: the two ID spaces aren't
    // namespaced against each other, but `checkPathPermission` matches `allowedGroups` by ID
    // string against one flattened `user.groups` list, so two same-ID groups ARE a single
    // permission target — emitting both would misrepresent enforcement. (Reserved IDs never
    // arrive from the provider: stripReservedGroups in user.ts removes them first.)
    const byId = new Map<string, PermissionGroupOption>()

    for (const group of internalGroups) {
      byId.set(group.id, {
        id: group.id,
        name: group.name,
        description: group.description,
        source: 'internal',
      })
    }

    for (const group of externalGroups) {
      const collision = byId.get(group.id)
      if (collision) {
        // Keep the internal entry, but record that granting this ID ALSO reaches the provider
        // group's membership, so the picker doesn't show an admin a narrower set than the
        // grant's real reach.
        collision.source = 'both'
        continue
      }
      byId.set(group.id, { ...group, source: 'external' })
    }

    return { ok: true, status: 200, data: { groups: Array.from(byId.values()) } }
  } catch (error) {
    // Deliberately NOT degrading to an external-only list on a groups.json read
    // failure: a silently incomplete picker is the exact bug this merge fixes.
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(error)),
    }
  }
}

/**
 * Get user metadata by ID (for UI display)
 */
const getUserMetadataHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof getUserMetadataParamsSchema>,
): Promise<GetUserMetadataResponse> => {
  const authPlugin = ctx.authPlugin
  if (!authPlugin) {
    return { ok: false, status: 501, error: 'Auth plugin not configured' }
  }

  try {
    const users = await lookupUsersMetadata(authPlugin, [params.userId])
    return { ok: true, status: 200, data: { user: users.get(params.userId) ?? null } }
  } catch (error) {
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(error)),
    }
  }
}

/**
 * Get metadata for many users at once (for UI display)
 */
const batchGetUserMetadataHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  body: BatchGetUserMetadataBody,
): Promise<BatchGetUserMetadataResponse> => {
  const authPlugin = ctx.authPlugin
  if (!authPlugin) {
    return { ok: false, status: 501, error: 'Auth plugin not configured' }
  }

  try {
    const found = await lookupUsersMetadata(authPlugin, body.userIds)
    const users = [...found.values()].filter((user): user is UserSearchResult => user !== null)
    return { ok: true, status: 200, data: { users } }
  } catch (error) {
    return {
      ok: false,
      status: 500,
      error: sanitizeErrorMessage(getErrorMessage(error)),
    }
  }
}

/**
 * Get current permissions (admin only)
 * GET /permissions
 */
const getPermissions = defineEndpoint({
  namespace: 'permissions',
  name: 'get',
  method: 'GET',
  path: '/permissions',
  responseType: 'PermissionsResponse',
  response: {} as PermissionsResponse,
  defaultMockData: { permissions: [], version: 0 },
  guards: ['admin'] as const,
  handler: getPermissionsHandler,
})

/**
 * Update permissions (admin only)
 * PUT /permissions
 */
const updatePermissions = defineEndpoint({
  namespace: 'permissions',
  name: 'update',
  method: 'PUT',
  path: '/permissions',
  body: updatePermissionsBodySchema,
  bodyType: 'UpdatePermissionsBody',
  responseType: 'PermissionsResponse',
  response: {} as PermissionsResponse,
  defaultMockData: { permissions: [] },
  guards: ['admin'] as const,
  handler: updatePermissionsHandler,
})

/**
 * Search for users (admin/reviewer only)
 * GET /users/search?q=...
 */
const searchUsers = defineEndpoint({
  namespace: 'permissions',
  name: 'searchUsers',
  method: 'GET',
  path: '/users/search',
  params: searchUsersParamsSchema,
  responseType: 'SearchUsersResponse',
  response: {} as SearchUsersResponse,
  defaultMockData: { users: [] },
  guards: ['privileged'] as const,
  handler: searchUsersHandler,
})

/**
 * List groups (admin/reviewer only)
 * GET /groups
 */
const listGroups = defineEndpoint({
  namespace: 'permissions',
  name: 'listGroups',
  method: 'GET',
  path: '/groups',
  responseType: 'ListGroupsResponse',
  response: {} as ListGroupsResponse,
  defaultMockData: { groups: [] },
  guards: ['privileged'] as const,
  handler: listGroupsHandler,
})

/**
 * Get user metadata by ID (admin/reviewer only)
 * GET /users/:userId
 */
const getUserMetadata = defineEndpoint({
  namespace: 'permissions',
  name: 'getUserMetadata',
  method: 'GET',
  path: '/users/:userId',
  params: getUserMetadataParamsSchema,
  responseType: 'GetUserMetadataResponse',
  response: {} as GetUserMetadataResponse,
  defaultMockData: { user: null },
  guards: ['privileged'] as const,
  handler: getUserMetadataHandler,
})

/**
 * Get metadata for up to MAX_USER_METADATA_BATCH users (admin/reviewer only)
 * POST /users/batch
 */
const batchGetUserMetadata = defineEndpoint({
  namespace: 'permissions',
  name: 'batchGetUserMetadata',
  method: 'POST',
  readOnly: true,
  path: '/users/batch',
  body: batchGetUserMetadataBodySchema,
  bodyType: 'BatchGetUserMetadataBody',
  responseType: 'BatchGetUserMetadataResponse',
  response: {} as BatchGetUserMetadataResponse,
  defaultMockData: { users: [] },
  guards: ['privileged'] as const,
  handler: batchGetUserMetadataHandler,
})

/**
 * Exported routes for router registration
 */
export const PERMISSION_ROUTES = {
  get: getPermissions,
  update: updatePermissions,
  searchUsers: searchUsers,
  listGroups: listGroups,
  getUserMetadata: getUserMetadata,
  batchGetUserMetadata: batchGetUserMetadata,
} as const
