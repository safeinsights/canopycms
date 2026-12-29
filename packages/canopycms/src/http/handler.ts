import type { CanopyBinaryResponse, CanopyRequest, CanopyResponse } from './types'
import { jsonResponse, isCanopyBinaryResponse } from './types'
import { workerNotReadyResponse } from './worker-not-ready'
import { SchemaUnavailableError } from '../schema/schema-unavailable-error'
import { createCanopyRouter } from './router'
import type { ApiContext, ApiResponse } from '../api/types'
import { assertAuthPluginAllowedForMode, type AuthPlugin } from '../auth/plugin'
import { createCanopyServices, type CanopyServices } from '../services'
import type { CanopyConfig } from '../config'
import type { BranchContext } from '../types'
import { recordConfiguredSparseCone } from '../branch-sparse'
import { recordServedSchemaRegistry } from '../schema-registry-record'
import { BranchWorkspaceManager } from '../branch-workspace'
import { resolveBranchParam } from '../branch-param'
import { BranchMetadataCorruptError } from '../branch-metadata'
import { BRANCH_METADATA_CORRUPT_MESSAGE } from '../branch-metadata-error'
import { resolveCanopyUser } from '../resolve-canopy-user'
import { authResultToCanopyUser } from '../user'
import { isAdmin } from '../authorization'
import { isSettingsBranchName } from '../paths/branch-name'
import { exactBranchName } from '../paths/validation'
import { clientOperatingStrategy, operatingStrategy } from '../operating-mode'
import { getErrorMessage, redactCredentials, sanitizeErrorMessage } from '../utils/error'
// canopyLogError, not console.error: this is shared code and not guaranteed to
// stay out of the worker's runtime import closure, so new log lines here go
// through the indirection (utils/logger.ts).
import { canopyLogError, canopyLogWarn } from '../utils/logger'
import {
  EDITOR_MODE_HEADER,
  EDITOR_MODE_MISMATCH_STATUS,
  editorModeMismatchMessage,
  parseEditorModeHeader,
} from '../operating-mode/editor-mode-check'
import {
  EDITOR_USER_HEADER,
  EDITOR_USER_MISMATCH_MESSAGE,
  EDITOR_USER_MISMATCH_STATUS,
  isEditorUserMismatch,
} from '../auth/editor-user-check'
import {
  runWithRequestTiming,
  setRequestTimingRoute,
  timeRequestPhase,
} from '../utils/request-timing'
import { baseBranchOf } from '../utils/base-branch'
import { SYSTEM_USER_ID } from '../system-users'

/** Framework-agnostic: adapters convert to and from CanopyRequest/Response. */
export interface CanopyHandlerOptions {
  services?: CanopyServices
  config?: CanopyConfig
  assetStore?: ApiContext['assetStore']
  getBranchContext?: (branch: string) => Promise<BranchContext | null>
  authPlugin: AuthPlugin
}

const buildContext = async (options: CanopyHandlerOptions): Promise<ApiContext> => {
  const services =
    options.services ?? (options.config ? await createCanopyServices(options.config) : undefined)
  if (!services) {
    throw new Error('CanopyCMS: config or services is required')
  }
  await recordConfiguredSparseCone(services.config)
  await recordServedSchemaRegistry(services.config, services.entrySchemaRegistry)
  const operatingMode = services.config.mode
  // Derived from the strategy, which resolves deploymentName; a literal here
  // would miss a deployment-namespaced settings branch (say canopycms-settings-acme).
  const settingsBranch = operatingStrategy(operatingMode).getSettingsBranchName(services.config)

  const getBranchContext =
    options.getBranchContext ??
    (async (branch: string, opts?: { loadSchema?: boolean }): Promise<BranchContext | null> => {
      const existing = await resolveBranchParam(branch, services.config)
      if (existing) {
        if (opts?.loadSchema) {
          const contentRootName = services.config.contentRoot || 'content'
          const cached = await services.branchSchemaCache.getSchema(
            existing.branchRoot,
            services.entrySchemaRegistry,
            contentRootName,
          )
          existing.flatSchema = cached.flatSchema
        }
        return existing
      }

      // Read from services.config per-request, not a captured variable, so a
      // refreshActiveBranch() update takes effect immediately.
      const baseBranch = baseBranchOf(services.config)
      const activeBranch = services.config.defaultActiveBranch ?? baseBranch
      // The exact form names its full name's branch, and the editor sends a name holding a `/` so.
      const named = exactBranchName(branch) ?? branch
      const shouldAutoCreate =
        clientOperatingStrategy(operatingMode).supportsBranching() &&
        (named === baseBranch || named === activeBranch)

      if (shouldAutoCreate) {
        const manager = new BranchWorkspaceManager(services.config)
        const context = await manager.openOrCreateBranch({
          branchName: named,
          mode: operatingMode,
          createdBy: SYSTEM_USER_ID,
        })

        if (opts?.loadSchema && context) {
          const contentRootName = services.config.contentRoot || 'content'
          const cached = await services.branchSchemaCache.getSchema(
            context.branchRoot,
            services.entrySchemaRegistry,
            contentRootName,
          )
          context.flatSchema = cached.flatSchema
        }

        return context
      }

      return null
    })

  return {
    services,
    assetStore: options.assetStore,
    // The settings branch lives only in the settings workspace. Resolving it as a
    // content branch would let any request clone a content-history copy that a
    // submit pushes under the settings name, which settings provisioning then refuses,
    // leaving settings unavailable.
    // Not found, like any branch the caller cannot resolve, even a workspace left on disk. The
    // exact form (`exactBranchSegment`) names the same branch, so it is refused by that name.
    getBranchContext: (branch, opts) =>
      isSettingsBranchName(exactBranchName(branch) ?? branch, settingsBranch)
        ? Promise.resolve(null)
        : timeRequestPhase('branchContext', () => getBranchContext(branch, opts)),
    authPlugin: options.authPlugin,
  }
}

const parseQueryParams = (url: string): Record<string, string> => {
  try {
    const urlObj = new URL(url, 'http://localhost')
    return Object.fromEntries(urlObj.searchParams.entries())
  } catch {
    return {}
  }
}

/**
 * The answer to a request with no accepted session. The body's `status: 401` is what the client
 * detects sign-out from, so it stays 401 whatever HTTP status `unauthenticatedStatus` picks.
 */
const unauthenticatedResponse = (
  config: CanopyConfig,
  error: string | undefined,
): CanopyResponse<ApiResponse> =>
  jsonResponse(
    { ok: false, status: 401, error: error ?? 'Unauthorized' },
    config.unauthenticatedStatus ?? 401,
  )

/**
 * Includes `CanopyBinaryResponse` so byte-streaming routes (asset serving) flow
 * through untouched alongside JSON ones — see `isCanopyBinaryResponse` below.
 */
export type CanopyRequestHandler = (
  req: CanopyRequest,
  pathSegments: string[],
) => Promise<CanopyResponse<ApiResponse> | CanopyBinaryResponse>

/**
 * The core handler behind every Canopy API request. A framework adapter
 * (Next.js, Express, Hono) converts its request to a CanopyRequest, extracts
 * the path segments, calls this, and converts the CanopyResponse back.
 */
export function createCanopyRequestHandler(options: CanopyHandlerOptions): CanopyRequestHandler {
  // Fail closed (SEC-C1): a dev/insecure auth plugin must never serve prod traffic.
  // Throws at handler creation time so misconfigured deployments fail at startup.
  const mode = options.services?.config.mode ?? options.config?.mode
  assertAuthPluginAllowedForMode(options.authPlugin, mode)

  const router = createCanopyRouter()

  // Before auth, because a dev bundle against a prod server cannot authenticate: see
  // editor-mode-check.ts.
  let modeMismatchLogged = false
  const editorModeMismatchResponse = (req: CanopyRequest): CanopyResponse<ApiResponse> | null => {
    const editorMode = parseEditorModeHeader(req.header(EDITOR_MODE_HEADER))
    if (!mode || !editorMode || editorMode === mode) return null
    if (!modeMismatchLogged) {
      modeMismatchLogged = true
      canopyLogWarn(
        `CanopyCMS: an editor built with NEXT_PUBLIC_CANOPY_MODE="${editorMode}" called this server, ` +
          `which runs in "${mode}" mode. Its requests are refused with ${EDITOR_MODE_MISMATCH_STATUS} ` +
          `until the editor is rebuilt with NEXT_PUBLIC_CANOPY_MODE=${mode}. Logged once per request handler.`,
      )
    }
    return jsonResponse(
      {
        ok: false,
        status: EDITOR_MODE_MISMATCH_STATUS,
        code: 'EDITOR_MODE_MISMATCH',
        error: editorModeMismatchMessage(editorMode),
      },
      EDITOR_MODE_MISMATCH_STATUS,
    )
  }

  // Built once and reused across requests in the same warm container. On
  // rejection (transient cold start, EFS not yet mounted) the cache is cleared
  // (API-H3) so the NEXT request retries instead of replaying the rejection.
  let apiCtxPromise: Promise<ApiContext> | null = null
  const getContext = () => {
    if (!apiCtxPromise) {
      apiCtxPromise = buildContext(options).catch((err: unknown) => {
        apiCtxPromise = null
        throw err
      })
    }
    return apiCtxPromise
  }

  // Wrapped below by a top-level try/catch (API-C1). Nothing in here is
  // individually try/catched, and some handlers deliberately re-throw
  // unrecognized errors, so without that outer boundary an unhandled throw
  // would escape the adapter as a generic 500 and break the uniform
  // { ok, status, error } contract the editor depends on.
  const handleRequest = async (
    req: CanopyRequest,
    pathSegments: string[],
  ): Promise<CanopyResponse<ApiResponse> | CanopyBinaryResponse> => {
    const match = router.match(req.method, pathSegments)
    if (!match) {
      return jsonResponse({ ok: false, status: 404, error: 'Not found' }, 404)
    }
    setRequestTimingRoute(match.pattern.join('/') || '(malformed path)')

    const modeMismatch = editorModeMismatchResponse(req)
    if (modeMismatch) return modeMismatch

    const apiCtx = await timeRequestPhase('context', getContext)

    // In dev mode, re-check if the developer switched git branches
    await timeRequestPhase('refreshBranch', () => apiCtx.services.refreshActiveBranch())

    const authResult = await timeRequestPhase('auth', () => options.authPlugin.authenticate(req))

    // API routes require authentication. Anonymous callers are rejected BEFORE
    // any workspace provisioning below, so they can neither trigger expensive
    // git operations nor read provisioning error details.
    if (!authResult.success || !authResult.user) {
      return unauthenticatedResponse(apiCtx.services.config, authResult.error)
    }

    // whoami is exempt: see editor-user-check.ts. By its route, as a branch may bear that name.
    if (
      match.pattern.join('/') !== 'whoami' &&
      isEditorUserMismatch(req.header(EDITOR_USER_HEADER), authResult.user.userId)
    ) {
      return jsonResponse<ApiResponse>(
        {
          ok: false,
          status: EDITOR_USER_MISMATCH_STATUS,
          code: 'EDITOR_USER_MISMATCH',
          error: EDITOR_USER_MISMATCH_MESSAGE,
        },
        EDITOR_USER_MISMATCH_STATUS,
      )
    }

    // Whether a worker's recorded failure may be named in a not-ready 503: admins only, as in
    // System health. With no remote there are no internal groups, so this is the bootstrap
    // admins, and /admin is behind the same 503, so this answer is where they read it.
    const mayReadWorkerFailure = () =>
      isAdmin(authResultToCanopyUser(authResult, apiCtx.services.bootstrapAdminIds).groups)

    // A prod base branch still pending since creation resolves here, once the
    // worker has created the remote; until then this answers the not-ready 503.
    try {
      await timeRequestPhase('baseBranch', () => apiCtx.services.resolvePendingBaseBranch())
    } catch (err) {
      const notReady = workerNotReadyResponse(err, {
        workerFailureDetail: mayReadWorkerFailure(),
      })
      if (notReady) return notReady
      throw err
    }

    // Provision the base/active branch workspace on first request, so the many
    // endpoints that assume it exists (registry reads and the like) don't return
    // confusing empty results on a cold start. A real provisioning error fails
    // loudly here rather than surprising a later handler.
    const baseBranch = baseBranchOf(apiCtx.services.config)
    try {
      await apiCtx.getBranchContext(baseBranch)
    } catch (err) {
      const message = getErrorMessage(err)
      if (err instanceof BranchMetadataCorruptError) {
        // Corrupt BASE branch metadata must not take down every endpoint,
        // since /admin is how it gets fixed. Keep routing instead: internal
        // groups come from the settings workspace below, independent of this
        // branch's health.
        console.error(
          `CanopyCMS: Base branch '${baseBranch}' has corrupt metadata; serving without base-branch provisioning until repaired: ${redactCredentials(message)}`,
        )
      } else {
        // Full path detail to server logs, sanitized detail to the
        // (authenticated) client. Credentials, which git errors can embed, are
        // redacted even from the server logs.
        console.error(
          `CanopyCMS: Failed to provision workspace for base branch '${baseBranch}': ${redactCredentials(message)}`,
        )
        const notReady = workerNotReadyResponse(err, {
          workerFailureDetail: mayReadWorkerFailure(),
        })
        if (notReady) return notReady
        return jsonResponse(
          {
            ok: false,
            status: 503,
            error: `Branch workspace provisioning failed for '${baseBranch}': ${sanitizeErrorMessage(message)}`,
          },
          503,
        )
      }
    }

    // Internal groups are the single source of truth for group-based privilege
    // and MUST come from the settings workspace (the pattern in
    // authorization/content.ts's createContentAccessChecker), never from a
    // content branch clone, which nothing writes groups.json into. A failure
    // throws, mapped to a 503 below, rather than degrading to an empty group
    // list: "no groups" reads as "no privileges", so a silent fallback would be
    // a silent authorization change.
    let user
    try {
      user = await timeRequestPhase('user', () =>
        resolveCanopyUser(authResult, {
          getSettingsBranchRoot: apiCtx.services.getSettingsBranchRoot,
          mode: apiCtx.services.config.mode,
          bootstrapAdminIds: apiCtx.services.bootstrapAdminIds,
        }),
      )
    } catch (err) {
      const message = getErrorMessage(err)
      canopyLogError(
        `CanopyCMS: Failed to resolve internal groups from the settings workspace: ${redactCredentials(message)}`,
      )

      // No remote means no settings workspace, so /admin cannot load either:
      // the worker has not created the remote yet, so every caller gets the
      // not-ready 503, bootstrap admins included.
      const notReady = workerNotReadyResponse(err, {
        workerFailureDetail: mayReadWorkerFailure(),
      })
      if (notReady) return notReady

      // Same trade as the base-branch degradation above: /admin is the recovery
      // surface for exactly this failure (a renamed settings branch trips
      // assertSettingsWorkspaceIdentity until a human intervenes), so 503ing it
      // too would leave an operator no in-product way to see what is down.
      //
      // Safe because it can only REMOVE privilege, never grant it:
      // `authResultToCanopyUser` merges internal groups ADDITIVELY, and path
      // rules select on the user MATCHING a target, never on the user LACKING a
      // group, so dropping them flips allowed -> denied and not the reverse. The
      // one surviving privilege is bootstrap admin, which comes from
      // CANOPY_BOOTSTRAP_ADMIN_IDS and never touches the settings workspace.
      //
      // A non-bootstrap admin still gets the 503, deliberately: the admin guard
      // would answer them 403, and "settings workspace unavailable" is the more
      // actionable of the two.
      const degradedUser = authResultToCanopyUser(authResult, apiCtx.services.bootstrapAdminIds)
      if (pathSegments[0] === 'admin' && isAdmin(degradedUser.groups)) {
        canopyLogError(
          `CanopyCMS: Serving ${req.method} /admin for a bootstrap admin with group-based privileges UNRESOLVED (settings workspace unavailable) so the recovery endpoints stay reachable.`,
        )
        user = degradedUser
      } else {
        // Name the settings branch: this usually means a changed deploymentName
        // pointing the deployment at a branch other than the one its workspace
        // was cloned for, and the branch name is the part of that an operator
        // can act on without CloudWatch (paths are redacted from client-facing
        // messages).
        const settingsBranch = operatingStrategy(apiCtx.services.config.mode).getSettingsBranchName(
          apiCtx.services.config,
        )
        return jsonResponse(
          {
            ok: false,
            status: 503,
            error: `Settings workspace unavailable (settings branch '${settingsBranch}'): ${sanitizeErrorMessage(message)}`,
          },
          503,
        )
      }
    }

    if (user.type === 'anonymous') {
      return unauthenticatedResponse(apiCtx.services.config, authResult.error)
    }

    const queryParams = parseQueryParams(req.url)
    const mergedParams = { ...queryParams, ...match.params }

    // Multipart routes opt out via bodyFormat so their handler can read the
    // single-use body stream itself: calling req.json() first would consume it.
    let body: unknown
    if (req.method !== 'GET' && match.bodyFormat !== 'multipart') {
      try {
        body = await req.json()
      } catch {
        body = undefined
      }
    }

    const branch =
      (mergedParams as Record<string, string>)?.branch ??
      (body as Record<string, unknown> | undefined)?.branch
    const apiReq = { user, body, branch, query: queryParams, rawRequest: req }

    if (match.validate) {
      const validationResult = match.validate({ params: mergedParams, body })
      if (!validationResult.ok) {
        return jsonResponse({ ok: false, status: 400, error: validationResult.error }, 400)
      }

      const handlerArgs: unknown[] = [apiCtx, apiReq]
      if (validationResult.params !== undefined) {
        handlerArgs.push(validationResult.params)
      }
      if (validationResult.body !== undefined) {
        handlerArgs.push(validationResult.body)
      }

      const result = await timeRequestPhase('route', () => match.handler(...handlerArgs))
      // Binary routes carry their own status and headers and MUST reach the
      // adapter untouched: jsonResponse would serialize raw bytes and drop
      // contentType/contentDisposition.
      if (isCanopyBinaryResponse(result)) return result
      return jsonResponse(result, result.status)
    } else {
      // Every route should use defineEndpoint; this is the safety net for one
      // that carries no validate function.
      const result = await timeRequestPhase('route', () =>
        match.handler(apiCtx as unknown, apiReq as unknown, mergedParams as unknown),
      )
      if (isCanopyBinaryResponse(result)) return result
      return jsonResponse(result, result.status)
    }
  }

  return async (
    req: CanopyRequest,
    pathSegments: string[],
  ): Promise<CanopyResponse<ApiResponse> | CanopyBinaryResponse> => {
    try {
      return await runWithRequestTiming(
        req.method,
        () => handleRequest(req, pathSegments),
        (response) => response.status,
      )
    } catch (err) {
      // Last-resort boundary (API-C1): see handleRequest's doc comment above.
      const message = getErrorMessage(err)
      // Not per refused request: branch-schema-cache.ts logs each missing schema once per process.
      if (!(err instanceof SchemaUnavailableError)) {
        console.error('CanopyCMS: Unhandled error in API request handler:', message)
      }
      const notReady = workerNotReadyResponse(err)
      if (notReady) return notReady
      // Its message is a path and a parse error, neither of which helps an editor.
      if (err instanceof BranchMetadataCorruptError) {
        return jsonResponse({ ok: false, status: 500, error: BRANCH_METADATA_CORRUPT_MESSAGE }, 500)
      }
      return jsonResponse({ ok: false, status: 500, error: sanitizeErrorMessage(message) }, 500)
    }
  }
}

export async function createCanopyRequestHandlerFromConfig(
  options: { config: CanopyConfig } & Omit<CanopyHandlerOptions, 'services' | 'config'>,
): Promise<CanopyRequestHandler> {
  return createCanopyRequestHandler({
    ...options,
    services: await createCanopyServices(options.config),
  })
}
