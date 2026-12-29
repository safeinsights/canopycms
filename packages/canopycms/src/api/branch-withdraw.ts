import * as z from 'zod'
import { branchParamSchema } from './validators'
import type { ApiContext, ApiRequest } from './types'
import type { BranchContext } from '../types'
import { toBranchListItem, type BranchListItemResponse } from './branch'
import { getBranchMetadataFileManager } from '../branch-metadata'
import { defineEndpoint } from './route-builder'
import { branchAccessDenial } from './guards'
import { canPerformWorkflowAction, getBranchProtection } from '../authorization'
import { syncConvertToDraft } from './github-sync'
import { syncPrComments } from './pr-comment-sync'

const withdrawBranchHandler = async (
  gc: { branchContext: BranchContext },
  ctx: ApiContext,
  req: ApiRequest,
  _params: z.infer<typeof branchParamSchema>,
): Promise<BranchListItemResponse> => {
  const { branchContext } = gc

  // Check if user can perform workflow actions (creator OR ACL access). On the
  // protected base branch, the system-branch grant is disabled -- withdraw is
  // still allowed (it's the only self-serve recovery for a base branch wrongly
  // stuck in 'submitted'), but restricted to privileged/creator/ACL users.
  const defaultAccess = ctx.services.config.defaultBranchAccess ?? 'deny'
  const { isProtected } = getBranchProtection(
    ctx.services.config,
    branchContext.branch.name,
    branchContext.branch.baseBranch,
  )
  const canWithdraw = canPerformWorkflowAction(branchContext, req.user, defaultAccess, {
    isProtectedBranch: isProtected,
  })
  if (!canWithdraw) {
    const denied = branchAccessDenial(ctx, branchContext, req.user)
    if (denied) return { ok: false, ...denied }
    return {
      ok: false,
      status: 403,
      error: 'You do not have permission to withdraw this branch from review.',
    }
  }

  // 'approved' is accepted alongside 'submitted' because withdraw is the author's
  // way back from either: the editor offers an author no Request changes. Every
  // non-'editing' status blocks content writes, and a raw workflow.submit would
  // discard the approval, which the submit status gate refuses (api/branch-status.ts).
  //
  // 'archived' stays refused: an archive is the end of the branch, merged or not.
  const status = branchContext.branch.status
  if (status !== 'submitted' && status !== 'approved') {
    return {
      ok: false,
      status: 400,
      error: `Cannot withdraw branch with status '${status}'. Only 'submitted' or 'approved' branches can be withdrawn.`,
    }
  }

  // syncConvertToDraft converts the PR to draft, but a PR closed on GitHub
  // without merging can't be converted. Withdraw (back to 'editing') is the
  // deliberate recovery path for a closed-unmerged PR; a later resubmit
  // opens a fresh PR via createOrUpdatePullRequest, so skip the conversion
  // in that case.
  const wasClosed = branchContext.branch.pullRequestState === 'closed'
  if (!wasClosed) {
    await syncConvertToDraft(ctx, branchContext)
  }

  // A closed PR is dead after withdraw
  // (resubmit opens a fresh one), so drop its metadata rather than leaving a
  // stale PR chip on an editing branch; a drafted PR is still live, so keep it.
  const meta = getBranchMetadataFileManager(branchContext.branchRoot, branchContext.baseRoot)

  const updated = await meta.save({
    branch: {
      name: branchContext.branch.name,
      status: 'editing',
      // A verdict covers one submit; the next review starts blank.
      review: undefined,
      ...(wasClosed
        ? { pullRequestState: undefined, pullRequestNumber: undefined, pullRequestUrl: undefined }
        : {}),
    },
  })

  // The PR body still says "Approved" until it is re-rendered from the cleared review.
  // Against the branch the save returned, so a PR number recorded since the guard read is seen.
  // Best-effort: syncPrComments logs its failures and never throws.
  await syncPrComments(ctx, { ...branchContext, branch: updated.branch })

  return {
    ok: true,
    status: 200,
    data: { branch: toBranchListItem(ctx.services.config, updated.branch, req.user) },
  }
}

/**
 * Withdraw a submitted branch, converting the PR to draft and unlocking editing
 *
 * Deliberately no 'submittableBranch' guard: withdraw is the only self-serve
 * recovery path for a base branch wrongly stuck in 'submitted' (e.g. a failed
 * submit backstop, see services.ts submitBranch / github-sync.ts syncSubmitPr).
 * The handler restricts it on protected branches via canPerformWorkflowAction's
 * isProtectedBranch option instead of blocking it outright.
 */
export const withdrawBranch = defineEndpoint({
  namespace: 'workflow',
  name: 'withdraw',
  method: 'POST',
  path: '/:branch/withdraw',
  params: branchParamSchema,
  responseType: 'BranchListItemResponse',
  response: {} as BranchListItemResponse,
  defaultMockData: {
    branch: {
      name: 'test-branch',
      status: 'editing',
      access: {},
      createdBy: 'user-1',
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
    },
  },
  guards: ['branch'] as const,
  handler: withdrawBranchHandler,
})
