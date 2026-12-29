/**
 * Declarative guard system for API endpoints: guards run before the handler and either return an
 * error response (404/403/500) to short-circuit, or produce a guard context (e.g. branch context
 * with schema) for the handler. See api/AGENTS.md for the full guard reference.
 */

import type { BranchContext, BranchContextWithSchema } from '../types'
import type { ApiContext, ApiRequest, ApiResponse } from './types'
import {
  BRANCH_METADATA_CORRUPT_MESSAGE,
  BranchMetadataCorruptError,
} from '../branch-metadata-error'
import { UnfinishedRebaseError } from '../utils/content-write-lock'
import { canopyLogError } from '../utils/logger'
import { isAdmin, isReviewer, isPrivileged, isLockedOutOfBranch } from '../authorization/helpers'
import type { CanopyUser } from '../user'
import { getBranchProtection, getBranchWriteProtection } from '../authorization/protected-branch'

/** All available guard identifiers */
export type GuardId =
  | 'branch'
  | 'branchAccess'
  | 'schema'
  | 'branchAccessWithSchema'
  | 'admin'
  | 'reviewer'
  | 'privileged'
  | 'writableBranch'
  | 'submittableBranch'

/** Maps each guard ID to the context it contributes */
interface GuardContextMap {
  branch: { branchContext: BranchContext }
  branchAccess: { branchContext: BranchContext }
  schema: { branchContext: BranchContextWithSchema }
  branchAccessWithSchema: { branchContext: BranchContextWithSchema }
  admin: Record<string, never>
  reviewer: Record<string, never>
  privileged: Record<string, never>
  writableBranch: { branchContext: BranchContext }
  submittableBranch: { branchContext: BranchContext }
}

/** Helper: convert union to intersection */
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never

/** Compute the guard context type from a tuple of guard IDs */
export type ComputeGuardContext<T extends readonly GuardId[]> = UnionToIntersection<
  GuardContextMap[T[number]]
>

/** Result of a single guard execution */
type GuardRunnerResult =
  | { ok: true; context: Partial<GuardContext> }
  | { ok: false; response: ApiResponse<never> }

/** Accumulated guard context (runtime shape) */
interface GuardContext {
  branchContext?: BranchContext | BranchContextWithSchema
}

/** A guard runner function */
type GuardRunner = (
  ctx: ApiContext,
  req: ApiRequest,
  params: Record<string, unknown>,
  accumulated: GuardContext,
) => Promise<GuardRunnerResult>

function extractBranchName(params: Record<string, unknown>): string | ApiResponse<never> {
  const branch = params.branch
  if (typeof branch !== 'string' || !branch) {
    return { ok: false, status: 400, error: 'Branch parameter required' }
  }
  return branch
}

/** Resolve branch context, reusing from accumulated if available */
async function resolveBranchContext(
  ctx: ApiContext,
  params: Record<string, unknown>,
  accumulated: GuardContext,
  options?: { loadSchema?: boolean },
): Promise<BranchContext | null> {
  // Reuse accumulated context if it has everything we need
  if (accumulated.branchContext) {
    if (!options?.loadSchema || accumulated.branchContext.flatSchema) {
      return accumulated.branchContext
    }
    // Need schema but accumulated doesn't have it — re-fetch with schema
  }

  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return null
  return ctx.getBranchContext(branch, options)
}

const runBranchGuard: GuardRunner = async (ctx, _req, params, accumulated) => {
  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return { ok: false, response: branch }

  const context = accumulated.branchContext ?? (await ctx.getBranchContext(branch))
  if (!context) {
    return { ok: false, response: { ok: false, status: 404, error: 'Branch not found' } }
  }
  return { ok: true, context: { branchContext: context } }
}

/** A refusal to someone the branch's access check turns away. */
export interface BranchAccessDenial {
  status: 403
  code: 'BRANCH_ACCESS_DENIED' | 'BRANCH_LOCKED_DOWN'
  error: string
}

/**
 * Why `user` may not open the branch, or null when they may. Every branch-scoped refusal of
 * someone the access check turns away answers with it. A lockdown is named only to someone the
 * list would otherwise admit, so the code tells no one else anything about the branch.
 */
export function branchAccessDenial(
  ctx: ApiContext,
  context: BranchContext,
  user: CanopyUser,
): BranchAccessDenial | null {
  if (ctx.services.checkBranchAccess(context, user).allowed) return null
  const unlocked: BranchContext = {
    ...context,
    branch: {
      ...context.branch,
      access: { ...context.branch.access, managerOrAdminAllowed: false },
    },
  }
  return isLockedOutOfBranch(context.branch.access, user.groups) &&
    ctx.services.checkBranchAccess(unlocked, user).allowed
    ? {
        status: 403,
        code: 'BRANCH_LOCKED_DOWN',
        error: 'An admin has limited this branch to admins and reviewers.',
      }
    : { status: 403, code: 'BRANCH_ACCESS_DENIED', error: "You don't have access to this branch." }
}

const runBranchAccessGuard: GuardRunner = async (ctx, req, params, accumulated) => {
  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return { ok: false, response: branch }

  const context = accumulated.branchContext ?? (await ctx.getBranchContext(branch))
  if (!context) {
    return { ok: false, response: { ok: false, status: 404, error: 'Branch not found' } }
  }

  const denied = branchAccessDenial(ctx, context, req.user)
  if (denied) return { ok: false, response: { ok: false, ...denied } }

  return { ok: true, context: { branchContext: context } }
}

const runSchemaGuard: GuardRunner = async (ctx, _req, params, accumulated) => {
  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return { ok: false, response: branch }

  const context = await resolveBranchContext(ctx, params, accumulated, { loadSchema: true })
  if (!context) {
    return { ok: false, response: { ok: false, status: 404, error: 'Branch not found' } }
  }
  if (!context.flatSchema) {
    return {
      ok: false,
      response: { ok: false, status: 500, error: 'Schema not loaded for branch' },
    }
  }

  return { ok: true, context: { branchContext: context as BranchContextWithSchema } }
}

const runBranchAccessWithSchemaGuard: GuardRunner = async (ctx, req, params, accumulated) => {
  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return { ok: false, response: branch }

  const context = await resolveBranchContext(ctx, params, accumulated, { loadSchema: true })
  if (!context) {
    return { ok: false, response: { ok: false, status: 404, error: 'Branch not found' } }
  }

  const denied = branchAccessDenial(ctx, context, req.user)
  if (denied) return { ok: false, response: { ok: false, ...denied } }

  if (!context.flatSchema) {
    return {
      ok: false,
      response: { ok: false, status: 500, error: 'Schema not loaded for branch' },
    }
  }

  return { ok: true, context: { branchContext: context as BranchContextWithSchema } }
}

/**
 * Admit a write to `context`'s branch, after `undoInterruptedRebase`. That moves the tree, so a
 * context it was needed for is read again.
 */
async function readyToWrite(
  ctx: ApiContext,
  context: BranchContext | BranchContextWithSchema,
): Promise<GuardRunnerResult> {
  try {
    if (!(await ctx.services.undoInterruptedRebase?.(context))) {
      return { ok: true, context: { branchContext: context } }
    }
  } catch (err: unknown) {
    if (!(err instanceof UnfinishedRebaseError)) throw err
    return {
      ok: false,
      response: { ok: false, status: 409, code: 'BRANCH_SYNCING', error: err.message },
    }
  }
  const loadSchema = context.flatSchema !== undefined
  const moved = await ctx.getBranchContext(context.branch.name, { loadSchema })
  return { ok: true, context: { branchContext: moved ?? context } }
}

/**
 * A success records the user as an editor the next submit credits (route-builder.ts), so give
 * this guard only to endpoints that change the branch's working tree.
 */
const runWritableBranchGuard: GuardRunner = async (ctx, _req, params, accumulated) => {
  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return { ok: false, response: branch }

  const context = await resolveBranchContext(ctx, params, accumulated)
  if (!context) {
    return { ok: false, response: { ok: false, status: 404, error: 'Branch not found' } }
  }

  const protection = getBranchWriteProtection(
    ctx.services.config,
    context.branch.name,
    context.branch.baseBranch,
    context.branch.status,
  )
  // readOnly first: the base branch is protected for a different reason than a
  // status lock, and its message points at branch creation rather than withdraw.
  if (protection.readOnly) {
    return {
      ok: false,
      response: {
        ok: false,
        status: 403,
        error: `The base branch "${context.branch.name}" is read-only. Create a branch to make changes.`,
      },
    }
  }

  if (protection.writeBlocked) {
    const branchStatus = context.branch.status
    const error =
      branchStatus === 'submitted'
        ? `Branch "${context.branch.name}" is submitted for review and cannot be edited. Withdraw it or request changes to resume editing.`
        : // A branch.json without a status is refused as corrupt before this
          // point; a context built elsewhere can still lack one. Refuse rather than guess.
          branchStatus === undefined
          ? `Branch "${context.branch.name}" has no readable workflow status and cannot be edited until its metadata is repaired.`
          : `Branch "${context.branch.name}" is ${branchStatus} and cannot be edited.`
    return {
      ok: false,
      response: { ok: false, status: 403, error },
    }
  }

  return readyToWrite(ctx, context)
}

const runSubmittableBranchGuard: GuardRunner = async (ctx, _req, params, accumulated) => {
  const branch = extractBranchName(params)
  if (typeof branch !== 'string') return { ok: false, response: branch }

  const context = await resolveBranchContext(ctx, params, accumulated)
  if (!context) {
    return { ok: false, response: { ok: false, status: 404, error: 'Branch not found' } }
  }

  const protection = getBranchProtection(
    ctx.services.config,
    context.branch.name,
    context.branch.baseBranch,
  )
  if (protection.submitBlocked) {
    return {
      ok: false,
      response: {
        ok: false,
        status: 403,
        error:
          'The base branch cannot be submitted for review. Create a branch and submit that instead.',
      },
    }
  }

  return readyToWrite(ctx, context)
}

const runAdminGuard: GuardRunner = async (_ctx, req) => {
  if (!isAdmin(req.user.groups)) {
    return {
      ok: false,
      response: { ok: false, status: 403, error: 'Admin access required' },
    }
  }
  return { ok: true, context: {} }
}

const runReviewerGuard: GuardRunner = async (_ctx, req) => {
  if (!isReviewer(req.user.groups)) {
    return {
      ok: false,
      response: { ok: false, status: 403, error: 'Reviewer access required' },
    }
  }
  return { ok: true, context: {} }
}

const runPrivilegedGuard: GuardRunner = async (_ctx, req) => {
  if (!isPrivileged(req.user.groups)) {
    return {
      ok: false,
      response: { ok: false, status: 403, error: 'Privileged access required' },
    }
  }
  return { ok: true, context: {} }
}

const GUARD_RUNNERS: Record<GuardId, GuardRunner> = {
  branch: runBranchGuard,
  branchAccess: runBranchAccessGuard,
  schema: runSchemaGuard,
  branchAccessWithSchema: runBranchAccessWithSchemaGuard,
  admin: runAdminGuard,
  reviewer: runReviewerGuard,
  privileged: runPrivilegedGuard,
  writableBranch: runWritableBranchGuard,
  submittableBranch: runSubmittableBranchGuard,
}

/** Result of executeGuards */
export type ExecuteGuardsResult<T extends readonly GuardId[]> =
  | { ok: true; guardContext: ComputeGuardContext<T> }
  | { ok: false; response: ApiResponse<never> }

/**
 * Execute a chain of guards in order.
 * Returns the accumulated guard context on success, or the first error response on failure.
 */
export async function executeGuards<T extends readonly GuardId[]>(
  guards: T,
  ctx: ApiContext,
  req: ApiRequest,
  params: Record<string, unknown>,
): Promise<ExecuteGuardsResult<T>> {
  const accumulated: GuardContext = {}

  for (const guardId of guards) {
    const runner = GUARD_RUNNERS[guardId]
    let result: GuardRunnerResult
    try {
      result = await runner(ctx, req, params, accumulated)
    } catch (err: unknown) {
      // Every branch guard resolves the branch from its branch.json, and a
      // corrupt one has no status or ACL anyone can trust: deny, whatever the guard.
      if (!(err instanceof BranchMetadataCorruptError)) throw err
      canopyLogError(`CanopyCMS: ${err.message}`)
      return {
        ok: false,
        response: { ok: false, status: 500, error: BRANCH_METADATA_CORRUPT_MESSAGE },
      }
    }
    if (!result.ok) {
      return { ok: false, response: result.response }
    }
    // Merge context contributions
    Object.assign(accumulated, result.context)
  }

  return { ok: true, guardContext: accumulated as ComputeGuardContext<T> }
}
