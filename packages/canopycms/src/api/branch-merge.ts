import * as z from 'zod'
import { branchNameSchema } from './validators'
import type { ApiContext, ApiRequest, ApiResponse } from './types'
import type { BranchContext } from '../types'
import { getBranchMetadataFileManager, buildMergedBranchUpdate } from '../branch-metadata'
import { defineEndpoint } from './route-builder'

const markAsMergedParamsSchema = z.object({
  branch: branchNameSchema,
})

/** @internal No importer; deletion candidate in safeinsights/canopycms#725. */
export interface MarkAsMergedParams {
  branch: string
}

/** Response type for branch merge operations */
export type BranchMergeResponse = ApiResponse<{
  branch: { name: string; status: string }
}>

const markAsMergedHandler = async (
  gc: { branchContext: BranchContext },
  ctx: ApiContext,
  _req: ApiRequest,
  params: z.infer<typeof markAsMergedParamsSchema>,
): Promise<BranchMergeResponse> => {
  const { branchContext } = gc
  const { branch: branchName } = params

  // Verify branch is submitted or approved with a PR. Approved is included
  // because the worker's merge-poll (pollMergeState) archives merged PRs
  // from either state — the manual fallback must reach everything the
  // automatic path does (worker down, PR merged then branch deleted on
  // GitHub before the poll, dev mode).
  if (branchContext.branch.status !== 'submitted' && branchContext.branch.status !== 'approved') {
    return {
      ok: false,
      status: 400,
      error: `Cannot mark as merged: branch status is "${branchContext.branch.status}", expected "submitted" or "approved"`,
    }
  }

  if (!branchContext.branch.pullRequestNumber) {
    return {
      ok: false,
      status: 400,
      error: 'Cannot mark as merged: no pull request associated with this branch',
    }
  }

  let verifiedMerged = false
  if (ctx.services.githubService) {
    try {
      const pr = await ctx.services.githubService.getPullRequest(
        branchContext.branch.pullRequestNumber,
      )
      if (!pr.merged) {
        return {
          ok: false,
          status: 400,
          error: `Cannot mark as merged: PR #${branchContext.branch.pullRequestNumber} is not merged on GitHub`,
        }
      }
      verifiedMerged = true
    } catch (err) {
      console.error(`CanopyCMS: Failed to verify PR merge status for ${branchName}:`, err)
      // Don't fail if we can't verify - allow manual override
    }
  }

  // Update branch status to 'archived'
  const meta = getBranchMetadataFileManager(branchContext.branchRoot, branchContext.baseRoot)
  const saved = await meta.update((current) =>
    current === null ||
    (current.branch.pullRequestState === 'closed' && !verifiedMerged) ||
    (current.branch.status !== 'submitted' && current.branch.status !== 'approved')
      ? null
      : { branch: buildMergedBranchUpdate(current.branch) },
  )
  // `mergedAt` is what lets a branch be deleted by age (branch-archive.ts), so a branch GitHub
  // reported closed unmerged never takes one on an admin's word.
  if (saved === null) {
    return {
      ok: false,
      status: 409,
      error:
        'Cannot mark as merged: its pull request was closed without merging, or its status changed. Archive the branch instead.',
    }
  }

  // Optionally delete remote branch (disabled by default for safety)
  // if (ctx.services.githubService && req.body?.deleteRemoteBranch) {
  //   try {
  //     await ctx.services.githubService.deleteBranch(branchName)
  //   } catch (err) {
  //     console.error(`CanopyCMS: Failed to delete remote branch ${branchName}:`, err)
  //   }
  // }

  // Comments.json is already in the branch workspace at .canopy-meta/comments.json
  // It will be preserved with the archived branch - no action needed

  return {
    ok: true,
    status: 200,
    data: {
      branch: {
        name: branchContext.branch.name,
        status: 'archived',
      },
    },
  }
}

/**
 * Mark a branch as merged and archived after PR is merged on GitHub
 *
 * Deliberately no 'submittableBranch' guard: needs no new guard because the
 * handler above already requires status === 'submitted' AND a recorded
 * pullRequestNumber, both unreachable for the base branch once the submit
 * guard lands (and a deployed instance's stranded main has no PR number, so
 * it's refused there too).
 */
export const markAsMerged = defineEndpoint({
  namespace: 'workflow',
  name: 'markMerged',
  method: 'POST',
  path: '/:branch/mark-merged',
  params: markAsMergedParamsSchema,
  responseType: 'BranchMergeResponse',
  response: {} as BranchMergeResponse,
  defaultMockData: { branch: { name: 'test-branch', status: 'archived' } },
  guards: ['admin', 'branch'] as const,
  handler: markAsMergedHandler,
})
