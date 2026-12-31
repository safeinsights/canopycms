import * as z from 'zod'

import type { ApiContext, ApiRequest, ApiResponse } from './types'
import type { BranchContextWithSchema } from '../types'
import { ContentStore } from '../content-store'
import { defineEndpoint } from './route-builder'
import type { LogicalPath } from '../paths'
import { MAX_ENTRY_REFERENCE_COST, referenceCost } from '../utils/reference-budget'
import { branchNameSchema, contentIdSchema } from './validators'

export interface ResolveReferencesBody {
  ids: string[] // ContentId strings at runtime
}

export type ResolveReferencesResponse = ApiResponse<{
  resolved: Record<string, unknown>
  /** Ids left out because the targets asked for are together over the limit for one entry. */
  overLimit?: string[]
}>

/**
 * Resolution does sequential per-ID file I/O, so the request body caps how much filesystem work
 * a single caller can force. 100 is generous for real UI usage (a page's worth of reference
 * fields) while keeping worst-case latency/IO bounded (API-M1).
 */
const MAX_RESOLVE_REFERENCE_IDS = 100

const resolveReferencesParamsSchema = z.object({
  branch: branchNameSchema,
})

const resolveReferencesBodySchema = z.object({
  ids: z.array(contentIdSchema).min(1).max(MAX_RESOLVE_REFERENCE_IDS),
})

const resolveReferencesHandler = async (
  gc: { branchContext: BranchContextWithSchema },
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof resolveReferencesParamsSchema>,
  body: z.infer<typeof resolveReferencesBodySchema>,
): Promise<ResolveReferencesResponse> => {
  const { branchContext } = gc

  const { ids } = body

  const store = new ContentStore(branchContext.branchRoot, branchContext.flatSchema, {
    contentRootName: ctx.services.config.contentRoot || 'content',
  })

  // Built once for every id. A failure here (e.g. settings workspace unavailable) surfaces as a
  // handler error rather than being swallowed per id.
  const checkAccess = await ctx.services.createContentAccessChecker(
    branchContext,
    branchContext.branchRoot,
    req.user,
  )
  const access = (logicalPath: LogicalPath) => checkAccess(logicalPath, 'read').allowed

  // The resolution `read()` applies to a reference field, so live preview shows this user what
  // `read()` would: the target's data, a `RestrictedReference` for a target they may not read,
  // or a `MissingReference` for an id naming no entry. The target's own references stay ids, as
  // in `read()`.
  const resolved: Record<string, unknown> = {}
  const overLimit: string[] = []
  let total = 0
  for (const id of new Set(ids)) {
    try {
      const target = await store.resolveReferenceTarget(id, access)
      const cost = referenceCost(target)
      if (total + cost > MAX_ENTRY_REFERENCE_COST) {
        overLimit.push(id)
        continue
      }
      total += cost
      resolved[id] = target
    } catch (error) {
      // An id whose lookup throws is omitted rather than failing the whole request.
      console.error(`Failed to resolve reference ID ${id}:`, error)
    }
  }

  return {
    ok: true,
    status: 200,
    data: { resolved, ...(overLimit.length > 0 && { overLimit }) },
  }
}

/**
 * Resolve reference IDs as a reference field would: full target data, or title + URL tagged
 * `unavailable` for a target the user may not read, or `{ id, unavailable: true, reason: 'missing' }`
 * for an id naming no entry.
 * POST /:branch/resolve-references
 * Body: { ids: string[] }
 */
const resolveReferences = defineEndpoint({
  namespace: 'content',
  name: 'resolveReferences',
  method: 'POST',
  readOnly: true,
  path: '/:branch/resolve-references',
  params: resolveReferencesParamsSchema,
  body: resolveReferencesBodySchema,
  bodyType: 'ResolveReferencesBody',
  responseType: 'ResolveReferencesResponse',
  response: {} as ResolveReferencesResponse,
  defaultMockData: { resolved: {} },
  guards: ['branchAccessWithSchema'] as const,
  handler: resolveReferencesHandler,
})

/**
 * Exported routes for router registration
 */
export const RESOLVE_REFERENCES_ROUTES = {
  post: resolveReferences,
} as const
