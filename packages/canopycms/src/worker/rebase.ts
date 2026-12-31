import fs from 'node:fs/promises'
import path from 'node:path'
import type { SimpleGit } from 'simple-git'
import {
  BranchMetadataFileManager,
  buildMergedBranchUpdate,
  getBranchMetadataFileManager,
  type BranchMetadataFile,
} from '../branch-metadata'
import { invalidateBranchContentCaches } from '../content-index-generation'
import { MergeConflictStore } from '../merge-conflicts'
import { isSettingsBranchName, sanitizeBranchName } from '../paths/branch-name'
import { mayHaveCopies } from '../recovered-copies'
import type { BaseUpdateOutcome, BranchMetadata, PullRequestHold, PullRequestState } from '../types'
import {
  BASE_UPDATE_CLOCK_SKEW_MS,
  BASE_UPDATE_EARLY_RETRY_MS,
  isBaseUpdatePending,
} from '../base-update'
import {
  tryAcquireContentWriteLock,
  type ContentWriteLockRelease,
} from '../utils/content-write-lock'
import {
  holdProvisionedWorkspace,
  releaseProvisionedWorkspace,
  type ProvisionedWorkspaceHold,
} from './provisioned-workspace'
import { getErrorMessage, isNodeError, isNotFoundError, redactCredentials } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { CANOPY_META_DIR, isCanopyInternalPath, isRebaseInProgress } from '../utils/git'
import { isTreeMidSync } from '../utils/sync-marker'
import {
  TRACKED_CANOPY_STATE_FIX,
  restoreRetiredSchemaCache,
  splitByUpstreamTracking,
  trackedCanopyStateChanges,
  describeForStatus,
  refuseIncomingCanopyState,
} from './canopy-state'
import {
  enqueueGitHubPush,
  forcePublishToLocalRemote,
  markHistoryRewritten,
  readPublishedSha,
  reconcilePendingRewrite,
} from './history-rewrite'
import { publishesBranch, type BranchPolicyDescription } from './branch-policy'
import { commitsApart, contains, mergesAsGitDoes, planMerge } from './branch-merge'
import type { GitHubPullRequest } from './github-gateway'
import {
  bringInGitHubCommits,
  catchUpWithPublished,
  isPublished,
  mergeIntoBranch,
  reconcileMergeConflicts,
  returnToReview,
  rewriteCleared,
  type GitHubCommitsArgs,
  type GitHubSnapshot,
} from './github-commits'
import { workerLog, workerLogWarn } from './log'
import {
  FreshGitLockError,
  assertNoUnexplainedLock,
  clearLeftoverLocks,
  clearRebaseMarker,
  expireRecoveredCopies,
  findRewrite,
  isTreeUnfinished,
  readCloneRef,
  readRebaseMarker,
  recoverUpdate,
  writeRebaseMarker,
} from './rebase-recovery'
import {
  SHARED_REPO_STATUS_ARGS,
  UnreadableIndexError,
  assertNoIncomingSubmodules,
  assertSharedRepoConfig,
  fetchFromRemoteGit,
  sharedRepoGit,
} from './shared-repo-git'
import type { WorkerContext } from './worker-context'

/**
 * The rebase loop: the deepest leaf of the git-sync cluster, and the most
 * safety-critical part of the worker. `syncGit` (git-sync.ts) calls
 * `runRebaseCycle` once per cycle; every branch workspace behind the base
 * branch takes it in: by a rebase where git and the field merge agree there is
 * nothing to decide, and by a merge (github-commits.ts' `mergeIntoBranch`)
 * wherever there is. Three things make it the part most likely to misbehave under real EFS
 * and spot conditions, all documented at the point they happen:
 *
 * - it holds the [SYNC-C1] cross-host content-write lock for the whole rebase,
 *   so an editor's save cannot be destroyed mid-replay;
 * - it recovers a rebase INTERRUPTED by a crash, OOM or spot interruption, for
 *   every status, keeping a copy of what it found (rebase-recovery.ts);
 * - it carries a rewritten history forward into remote.git and GitHub under a
 *   lease keyed to the exact commit it replaced ([SYNC-H1], history-rewrite.ts).
 *
 * Ahead of the rebase it brings commits made on GitHub into the clone, for every
 * status (github-commits.ts): the rebase would otherwise rewrite the clone away
 * from a tip it never had.
 *
 * `pollMergeState` lives here rather than in git-sync.ts because the rebase
 * loop is its only caller: submitted/approved branches are skipped for rebasing
 * but still need their PR's resolution polled, and this loop is the only thing
 * that walks every branch workspace.
 */
export type RebaseContext = Pick<
  WorkerContext,
  | 'baseBranch'
  | 'sanitizedBaseBranch'
  | 'contentBranchesPath'
  | 'contentRoot'
  | 'remoteGitPath'
  | 'taskDir'
  | 'taskTimeoutMs'
  | 'github'
  | 'ensureStatusReport'
  | 'afterConflictDetectedForTesting'
  | 'afterRebaseCompletedForTesting'
  | 'ensureSettingsBranch'
  | 'isDraining'
  | 'requestBranchSync'
>

/**
 * Per-cycle outcome of `rebaseActiveBranches()`, folded by `syncGit()` into the
 * worker's self-reported status (`WorkerStatusReport.lastGitSync`, see
 * worker-status.ts) alongside a `durationMs` for the whole sync cycle.
 */
export interface RebaseSummary {
  /**
   * Branches that were behind and caught up with the base branch, by a rebase or
   * by merging it, whether or not conflicts were resolved. Branches already up to
   * date are NOT listed here.
   */
  rebased: string[]
  /** Branches skipped this cycle because their working tree had uncommitted changes. */
  skippedDirty: string[]
  /**
   * [SYNC-C1] Branches skipped this cycle for a content-write-lock reason,
   * either of which is a RETRY rather than a failure:
   *
   * - a content write already held the branch's cross-host content-write lock
   *   (utils/content-write-lock.ts) -- the worker yields on contention, since
   *   the editor on the other side is a person waiting on a save; or
   * - the lock was LOST mid-rebase (compromised), so the worker stopped before
   *   the next destructive git step. Only when the rebase had not completed:
   *   a completed rebase must still run its completion path, or it strands the
   *   [SYNC-H1] marker on a branch nothing will revisit.
   */
  skippedLocked: string[]
  /** Branches whose rebase attempt failed (fetch error, unexpected rebase error, or MAX_REBASE_ROUNDS exceeded). */
  failed: { branch: string; error: string }[]
}

/**
 * Poll GitHub for a submitted/approved branch's PR resolution. Those branches
 * sit outside the rebase loop and get no other signal that their PR resolved --
 * nothing pushes a merge/close webhook back into the branch workspace.
 *
 * merged -> auto-archive via buildMergedBranchUpdate, shared with the manual
 * markAsMerged API so both paths produce identical archived-branch metadata.
 * closed-without-merge -> record pullRequestState only; an admin decides the
 * workflow transition. Best-effort: a failure is logged, swallowed and retried
 * next sync cycle. Resolves GitHub's answer for a pull request not merged.
 */
export async function pollMergeState(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  metaFile: BranchMetadataFile | null,
): Promise<GitHubPullRequest | null> {
  const prNumber = metaFile?.branch.pullRequestNumber
  if (!prNumber) return null
  // Recorded only on a branch.json that still names the branch this poll read: never a missing
  // one, nor another branch's that shares the key.
  const sameBranch = (current: BranchMetadataFile | null) =>
    current?.branch.name === metaFile?.branch.name

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ctx.taskTimeoutMs)
  try {
    const data = await ctx.github().getPullRequest(prNumber, controller.signal)

    if (data.merged) {
      const meta = getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath)
      // GitHub's actual merge time when available; buildMergedBranchUpdate
      // falls back to "now" when merged_at is absent.
      const saved = await meta.update((current) =>
        current !== null && sameBranch(current)
          ? {
              branch: buildMergedBranchUpdate(
                current.branch,
                data.merged_at ? new Date(data.merged_at) : undefined,
              ),
            }
          : null,
      )
      if (saved) {
        workerLog(`  PR #${prNumber} for ${branchDir} is merged -> archived`)
        // The base most likely moved with it, after this cycle's fetch: the next cycle brings
        // that into the other branches without waiting out the interval.
        ctx.requestBranchSync()
      }
      return null
    }

    const newState: PullRequestState = data.state === 'closed' ? 'closed' : 'open'
    // Re-load fresh, not the `metaFile` snapshot passed in: a concurrent Lambda
    // write (an editor re-submitting) may have landed since it was taken.
    const currentMeta = await BranchMetadataFileManager.loadOnly(branchPath)
    if (currentMeta?.branch.pullRequestState === newState) return data

    const meta = getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath)
    const saved = await meta.saveIf({ branch: { pullRequestState: newState } }, sameBranch)
    if (saved) workerLog(`  PR #${prNumber} for ${branchDir}: pullRequestState -> ${newState}`)
    return data
  } catch (err) {
    // Non-fatal: transient GitHub/network errors are retried next cycle.
    workerLogWarn(`  Failed to poll PR #${prNumber} for ${branchDir}: ${getErrorMessage(err)}`)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Persist a per-branch rebase failure to branch.json, bounded to roughly one
 * save per failing branch per hour: a branch stuck failing every cycle must not
 * become save-per-cycle x N-failing-branches write amplification, since save()
 * eager-regenerates the branch registry (branch-metadata.ts's
 * invalidateRegistry(), O(branch count) EFS reads).
 *
 * Best-effort and non-fatal, like every metadata write in this loop's error
 * paths: a corrupt branch.json, lock contention or any other save failure must
 * never abort the per-branch iteration. One of the two call sites is inside the
 * outer per-branch catch with no further catch around it, so the WHOLE method
 * is wrapped, not just the load. It updates an existing branch.json only, never creating one,
 * and, given `branchRef`, only the one whose `name` is that ref.
 */
async function recordRebaseFailure(
  ctx: RebaseContext,
  branchPath: string,
  branchDir: string,
  message: string,
  branchRef?: string,
): Promise<void> {
  const RECORD_REFRESH_MS = 60 * 60 * 1000 // 1 hour

  // [REDACT] Defense in depth: rebaseFailure.message is persisted to
  // branch.json and served to the browser by the branch-health admin endpoint.
  // Both call sites already redact before passing in, but redactCredentials is
  // idempotent, so redacting here is free and keeps this method safe alone.
  const redactedMessage = redactCredentials(message)

  try {
    const existing = await BranchMetadataFileManager.loadOnly(branchPath)
    const prior = existing?.branch.rebaseFailure
    const sameMessage = prior?.message === redactedMessage

    const now = new Date()
    if (sameMessage) {
      const lastAtMs = Date.parse(prior.lastAt)
      if (!Number.isNaN(lastAtMs) && now.getTime() - lastAtMs < RECORD_REFRESH_MS) {
        // Same failure, refreshed within the last hour -- skip the save.
        return
      }
    }

    const nowIso = now.toISOString()
    const firstAt = sameMessage ? prior.firstAt : nowIso

    const meta = getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath)
    await meta.saveIf(
      { branch: { rebaseFailure: { message: redactedMessage, firstAt, lastAt: nowIso } } },
      (current) =>
        current !== null && (branchRef === undefined || current.branch.name === branchRef),
    )
  } catch (err) {
    // Includes BranchMetadataCorruptError from the load above (a save() against
    // the same corrupt file would just throw again): recording is best-effort
    // observability, never allowed to abort the branch loop.
    workerLogWarn(`  Failed to record rebase failure for ${branchDir}: ${getErrorMessage(err)}`)
  }
}

/** Safety limit against a rebase that never converges. */
const MAX_REBASE_ROUNDS = 50

/**
 * Abort this run's own rebase, holding both locks: a writer live against the tree would lose its
 * saves to the reset, and {@link recoverTree} copies them first. It moves the tree back under any
 * snapshot a read resolved mid-replay, which the caches' markers must invalidate like any other
 * working-tree move, however the abort ended.
 */
async function abortRebase(git: SimpleGit, branchPath: string): Promise<void> {
  try {
    await git.rebase(['--abort'])
    await clearRebaseMarker(branchPath)
  } finally {
    await invalidateBranchContentCaches(branchPath)
  }
}

/** What starts every recorded failure to recover a clone, so that only that record is cleared. */
const NOT_RECOVERED = 'could not recover from an interrupted sync: '

/**
 * {@link recoverUpdate} for a clone that needs it. The caller holds the provisioning lock; the
 * content-write lock is taken here. Resolves null when there is nothing (left) to recover, else what
 * prevented it, a failure being on the branch's record too. Never throws.
 */
async function recoverTree(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  isProvisioningLockCompromised: () => boolean,
): Promise<BranchRebaseOutcome | null> {
  try {
    if (!(await isTreeUnfinished(branchPath))) {
      await assertNoUnexplainedLock(branchPath)
      return null
    }
    await assertSharedRepoConfig(branchPath, 'worktree')
    const outcome = await withContentLockOrSkip(
      branchDir,
      branchPath,
      isProvisioningLockCompromised,
      async (lockLost) => {
        try {
          await recoverUpdate(
            sharedRepoGit(branchPath, 'worktree'),
            branchPath,
            async () => !(await lockLost()),
          )
        } finally {
          await invalidateBranchContentCaches(branchPath)
        }
        return { kind: 'none' }
      },
    )
    if (outcome.kind !== 'none') return outcome
    await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath)
      .update((current) =>
        current?.branch.rebaseFailure?.message.startsWith(NOT_RECOVERED)
          ? { branch: { rebaseFailure: undefined } }
          : null,
      )
      .catch((err: unknown) =>
        workerLogWarn(`  Could not clear ${branchDir}'s failure: ${getErrorMessage(err)}`),
      )
    return null
  } catch (err: unknown) {
    // A merge that had finished: the lock is often a request's own git, gone in a moment.
    const attached = (await readCloneRef(branchPath)) !== null
    if (err instanceof FreshGitLockError && attached && !(await isTreeMidSync(branchPath))) {
      workerLog(`  Skipping ${branchDir}: ${err.message}`)
      return { kind: 'skippedLocked' }
    }
    const remedy = err instanceof UnreadableIndexError ? ` ${err.remedyMidRebase}` : ''
    const error = `${NOT_RECOVERED}${describeForStatus(err)}${redactCredentials(remedy)}`
    workerLogWarn(`  ${branchDir}: ${error}`)
    await recordRebaseFailure(ctx, branchPath, branchDir, error)
    return { kind: 'failed', error }
  }
}

/**
 * {@link recoverTree} for every clone, whatever its branch's status, and the end of old copies.
 * Needs nothing from GitHub, and reads only a clone's `.git` unless there is something to do. Never
 * throws but for an unreadable root.
 */
export async function recoverInterruptedRebases(ctx: RebaseContext): Promise<void> {
  const entries = await fs
    .readdir(ctx.contentBranchesPath, { withFileTypes: true })
    .catch((err) => {
      if (isNotFoundError(err)) return []
      throw err
    })
  for (const entry of entries) {
    if (ctx.isDraining()) return
    const branchDir = entry.name
    if (!entry.isDirectory() || branchDir.startsWith('.')) continue
    if (branchDir === ctx.sanitizedBaseBranch) continue
    if (isSettingsBranchName(branchDir, ctx.ensureSettingsBranch())) continue
    const branchPath = path.join(ctx.contentBranchesPath, branchDir)
    try {
      if (!(await mayHaveCopies(branchPath)) && !(await isTreeUnfinished(branchPath))) continue
      const hold = await holdProvisionedWorkspace(ctx.contentBranchesPath, branchDir)
      if (hold.kind !== 'held') continue
      try {
        await recoverTree(ctx, branchDir, branchPath, hold.isCompromised)
        await assertSharedRepoConfig(branchPath, 'worktree')
        await expireRecoveredCopies(sharedRepoGit(branchPath, 'worktree'), branchPath)
      } finally {
        await releaseProvisionedWorkspace(hold.release, branchDir)
      }
    } catch (err: unknown) {
      workerLogWarn(`  ${branchDir}: could not look for a rebase: ${getErrorMessage(err)}`)
    }
  }
}

/**
 * Record and publish the rewrite of a rebase that finished in a run that then died, which the
 * marker it left tells of; without it the branch's next submit can be refused as non-fast-forward. Moves
 * no file, so saves made since stay. Resolves null when nothing is (left) to do, else why the branch
 * takes nothing in. The caller holds the provisioning lock and has repaired `metaFile`'s name.
 */
async function finishRewrite(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  metaFile: BranchMetadataFile | null,
  isProvisioningLockCompromised: () => boolean,
  gatewayPolicy: BranchPolicyDescription | undefined,
): Promise<BranchRebaseOutcome | null> {
  await assertSharedRepoConfig(branchPath, 'worktree')
  await assertSharedRepoConfig(ctx.remoteGitPath, 'bare')
  const git = sharedRepoGit(branchPath, 'worktree')
  const outcome = await withContentLockOrSkip(
    branchDir,
    branchPath,
    isProvisioningLockCompromised,
    async () => {
      const marker = await readRebaseMarker(branchPath)
      const ours = marker !== null && (await readCloneRef(branchPath)) === marker.branch
      const rewritten = ours ? await findRewrite(git, branchPath, marker) : null
      // A stale marker says nothing of a lock: it can stand over a merge cut off since.
      const isCurrent =
        ours && (rewritten !== null || (await git.revparse(['HEAD'])).trim() === marker.tip)
      try {
        if (isCurrent) await clearLeftoverLocks(branchPath, marker)
      } catch (err: unknown) {
        // Often a request's own git, gone in a moment.
        if (!(err instanceof FreshGitLockError)) throw err
        workerLog(`  Skipping ${branchDir}: ${err.message}`)
        return { kind: 'skippedLocked' }
      }
      // The run that died may not have told the caches of the tree its rebase moved.
      await invalidateBranchContentCaches(branchPath)
      if (ours && rewritten !== null && metaFile?.branch.status !== 'archived') {
        // Unlike `readPublishedSha`, it throws when it cannot read: taken for unpublished, the
        // marker would go and the rewrite with it.
        const refs = await sharedRepoGit(ctx.remoteGitPath, 'bare').raw([
          'for-each-ref',
          '--format=%(objectname)',
          `refs/heads/${marker.branch}`,
        ])
        if (refs.trim() === marker.tip) {
          workerLog(`  ${branchDir}: a rebase finished before its worker died; publishing it`)
          const published = await carryForwardRewrittenHistory(ctx, {
            branchPath,
            branchDir,
            branchRef: marker.branch,
            publishedSha: marker.tip,
            preRebaseHead: marker.tip,
            rebasedHead: rewritten,
            gatewayPolicy,
          })
          if (published.kind === 'failed') return published
        }
      }
      await clearRebaseMarker(branchPath)
      return { kind: 'none' }
    },
  )
  if (outcome.kind !== 'none') return outcome
  // A stale marker has kept this from being looked for.
  await assertNoUnexplainedLock(branchPath)
  return null
}

/** What {@link runRebaseRounds} observed. */
interface RebaseRoundsResult {
  /** Whether `git rebase` reached a finished state. */
  completed: boolean
  /**
   * A round met a conflict, so the rebase was aborted: one commit's replay can conflict where the
   * whole merge does not, and the caller takes the base in by a merge instead.
   */
  conflicted: boolean
  /**
   * Set ONLY on the "unexpected error" exit. MAX_REBASE_ROUNDS exhaustion is a
   * distinct exit with no message of its own, and the caller's warning text
   * must not conflate the two.
   */
  failureReason?: string
}

/**
 * Whether the rebase of `branchRef` from `preRebaseHead` onto `baseTip` finished, though the git
 * running it failed: killed after it moved the branch and removed its state. The history is rewritten
 * then, so it must be published as a completed rebase; reporting a failure strands it (see
 * `rebaseOneBranch`). A yes publishes HEAD over the branch, so HEAD must be on the branch: git
 * replays on a detached HEAD and returns to the branch last, so a detached one holds some of the
 * commits or none.
 */
async function rebaseFinished(
  git: SimpleGit,
  branchPath: string,
  branchRef: string,
  preRebaseHead: string,
  baseTip: string,
): Promise<boolean> {
  if (await isRebaseInProgress(branchPath)) return false
  // `-q` makes a detached HEAD an empty answer.
  const on = (await git.raw(['symbolic-ref', '-q', 'HEAD'])).trim()
  if (on !== `refs/heads/${branchRef}`) return false
  const head = (await git.revparse(['HEAD'])).trim()
  return head !== preRebaseHead && (await contains(git, head, baseTip))
}

/**
 * Drive `git rebase` to a finished state, stopping at the first conflict, and
 * report what happened. A conflict is never resolved here: settling one by rule
 * in a round's replay reverts base's change, and the merge the caller falls back
 * to decides each value against the fork point.
 *
 * ABORT OWNERSHIP is split across several sites, none redundant; "the caller
 * owns the abort" would be wrong in a way that invites deleting a live one:
 * - the **unexpected-error** exit aborts HERE, before breaking, so the caller's
 *   `!completed` abort is a caught no-op for that path;
 * - the **conflict** exit aborts HERE too, and the caller's `conflicted` branch,
 *   which returns before `!completed`, merges only if that abort worked;
 * - the **lock-compromised** exit leaves the rebase in progress, and so does
 *   every other once a lock is lost: the next cycle's {@link recoverTree} keeps
 *   a copy of what other writers have saved since, which an abort discards;
 * - the **MAX_REBASE_ROUNDS** exit is the only one the caller's `!completed`
 *   abort actually covers;
 * - a THROW (`branchGit.status()` is the first statement of the round catch, so
 *   a vanished `.git` or an EFS error escapes, as can the test hook beside it)
 *   unwinds to `rebaseOneBranch`'s outer catch, where the last-resort abort in
 *   its `finally` is the backstop -- not dead code.
 *
 * `isLockCompromised` is re-read every round rather than passed as a value:
 * [SYNC-C1] the content-write lock can be lost BETWEEN rounds, and `--skip` is
 * as destructive as the initial rebase.
 */
async function runRebaseRounds(
  ctx: Pick<RebaseContext, 'afterConflictDetectedForTesting'>,
  branchGit: SimpleGit,
  branchDir: string,
  branchPath: string,
  branchRef: string,
  preRebaseHead: string,
  fetchedBaseTip: string,
  isLockCompromised: () => Promise<boolean>,
): Promise<RebaseRoundsResult> {
  let nextAction: 'start' | 'skip' = 'start'
  let completed = false
  let conflicted = false
  // Captured only on the "unexpected error" exit below, for the failed-summary
  // entry pushed at the `if (!completed)` check.
  let failureReason: string | undefined
  // A failure is left to the caller, or to the next cycle's recovery.
  const abortOwn = async () => {
    if (await isLockCompromised()) return
    await abortRebase(branchGit, branchPath).catch(() => {})
  }

  for (let round = 0; round < MAX_REBASE_ROUNDS && !completed; round++) {
    // Re-checked every round: the compromise can land between rounds, and
    // `--skip` is as destructive as the initial rebase. Handled
    // after the loop so it cannot be mistaken for the `!completed`
    // rebase-FAILURE path below.
    if (await isLockCompromised()) break
    try {
      if (nextAction === 'start') {
        // The pinned base tip fetched above; a fetch by path updates no
        // remote-tracking ref.
        await branchGit.rebase([fetchedBaseTip])
      } else {
        await branchGit.rebase(['--skip'])
      }
      completed = true
    } catch (rebaseErr) {
      const st = await branchGit.status([...SHARED_REPO_STATUS_ARGS])

      if (st.conflicted.length > 0) {
        await ctx.afterConflictDetectedForTesting()
        workerLog(`  ${branchDir}: a replayed commit conflicts, so the base comes in by a merge`)
        conflicted = true
        await abortOwn()
        break
      }
      const msg = rebaseErr instanceof Error ? rebaseErr.message : ''
      if (
        msg.toLowerCase().includes('nothing to commit') ||
        msg.toLowerCase().includes('apply --skip')
      ) {
        // A replayed commit base already holds: skip it.
        nextAction = 'skip'
      } else if (
        // Past a lost lock, another writer can have moved the branch.
        !(await isLockCompromised()) &&
        (await rebaseFinished(branchGit, branchPath, branchRef, preRebaseHead, fetchedBaseTip))
      ) {
        workerLogWarn(
          `  ${branchDir}: git died as its rebase finished, so it counts as done: ${msg || 'Unknown error'}`,
        )
        completed = true
      } else {
        // Unexpected error — abort and leave the branch behind.
        // conflictStatus/conflictFiles are deliberately not updated: the
        // rebase did not complete, so it replaced nothing to record.
        workerLogWarn(`  Unexpected rebase error in ${branchDir}: ${msg || 'Unknown error'}`)
        failureReason = msg || 'Unknown error'
        await abortOwn()
        break
      }
    }
  }

  return { completed, conflicted, failureReason }
}

/**
 * [SYNC-H1] Carry a just-rebased history forward into `remote.git`, and queue
 * the GitHub hop.
 *
 * Only runs when the pre-rebase history had ALREADY been published
 * (`publishedSha !== null`); otherwise nothing downstream knows about the
 * commits the rebase replaced. Without it, the editor's next submit is rejected
 * non-fast-forward forever.
 *
 * `preRebaseHead` and `publishedSha` must BOTH be read before the rebase -- the
 * clone's pre-rebase tip is exactly what the rebase destroys.
 *
 * Resolves `failed` only for a push that was tried and failed, after which the rebase's marker
 * stays for {@link finishRewrite} to try again.
 */
async function carryForwardRewrittenHistory(
  ctx: RebaseContext,
  args: {
    branchPath: string
    branchDir: string
    branchRef: string
    publishedSha: string | null
    preRebaseHead: string
    rebasedHead: string
    gatewayPolicy: BranchPolicyDescription | undefined
  },
): Promise<{ kind: 'done' } | { kind: 'failed'; error: string }> {
  const { branchPath, branchDir, branchRef, publishedSha, preRebaseHead, gatewayPolicy } = args
  const { rebasedHead } = args
  if (publishedSha !== null) {
    if (publishedSha === preRebaseHead) {
      // ARMING GUARD: remote.git holds EXACTLY what this clone just rebased
      // away and nothing more, so a lease keyed to it can only undo our own
      // rewrite.
      //
      // The inequality case below is not defensive padding. Branch clones never
      // fetch their own branch (GitManager's clone is --single-branch and
      // checkoutBranch only checks out an existing local branch), while
      // reconcileTrackedBranches fast-forwards remote.git to GitHub's tip, so
      // after a direct push of a fixup to the PR branch remote.git legitimately
      // holds a commit this clone has never seen. Leasing on "whatever
      // remote.git currently holds" would be SATISFIED there and would silently
      // delete that fixup from remote.git and then GitHub. Keying the lease to
      // the pre-rebase tip turns that case into the visible divergence it is.
      //
      // Order matters: mark, then push, then queue, and a mark that declines
      // (no branch.json names this ref) publishes nothing. A crash after any step
      // leaves the marker set with the work unfinished, which
      // reconcilePendingRewrite() completes on a later cycle. Pushing first
      // would leave remote.git rewritten, GitHub stale and nothing recorded --
      // unrecoverable, and diagnosed as a false "another deployment" collision.
      if (!(await markHistoryRewritten(ctx, branchPath, branchRef, publishedSha, rebasedHead))) {
        workerLogWarn(
          `  ${branchDir}: rebased, but its branch.json is gone or names another branch than ` +
            `${branchRef}, so the rewrite is not published`,
        )
        return { kind: 'done' }
      }
      const publish = await forcePublishToLocalRemote(
        ctx,
        branchPath,
        branchRef,
        publishedSha,
        rebasedHead,
      )
      if (publish.kind === 'published') {
        await enqueueGitHubPush(ctx, branchRef, gatewayPolicy)
      } else if (publish.kind === 'failed') {
        const reason = redactCredentials(
          `this branch's rebased history could not be published into the deployment's repository: ${publish.message}`,
        )
        await recordRebaseFailure(ctx, branchPath, branchDir, reason, branchRef)
        return { kind: 'failed', error: reason }
      }
    } else {
      const divergence =
        `rebased locally, but remote.git holds ${publishedSha} for ${branchRef}, which this ` +
        `clone never had (a direct push to the branch?). Left untouched -- reconcile it ` +
        `before submitting again.`
      workerLogWarn(`  ${branchDir}: ${divergence}`)
      await recordRebaseFailure(ctx, branchPath, branchDir, divergence, branchRef)
    }
  }
  return { kind: 'done' }
}

/**
 * What one branch contributed to the cycle summary. A return value rather than
 * a push to one of four arrays in scope, so the compiler checks that each of
 * {@link rebaseOneBranch}'s many exits produces exactly one outcome.
 */
type BranchRebaseOutcome =
  /** Nothing to do: a skipped status, or already up to date. Not reported. */
  | { kind: 'none' }
  /** Was behind and completed a rebase, with or without conflict resolution. */
  | { kind: 'rebased' }
  /** Working tree had uncommitted changes. Retried next cycle. */
  | { kind: 'skippedDirty' }
  /** [SYNC-C1] Content-write lock busy or lost mid-rebase. Retried next cycle. */
  | { kind: 'skippedLocked' }
  | {
      kind: 'failed'
      error: string
      /**
       * True when the rebase itself COMPLETED and the branch was already
       * counted as rebased before the failure. Only reachable from the
       * [SYNC-H1] carry-forward block, the sole code that runs after that point
       * and can still throw (via markHistoryRewritten's metadata save).
       *
       * Not a tidying-up detail: a branch genuinely belongs in BOTH buckets
       * there, because its history moved and publishing the move failed, and
       * collapsing it to `failed` alone would drop a real rebase from
       * worker-status.json.
       *
       * KNOWN COVERAGE GAP: only the `false` direction is exercised. Reaching
       * `true` needs `markHistoryRewritten`'s metadata save to fail AFTER a
       * completed rebase, and there is no seam for that -- the save sits
       * between two other saves with no hook between them, and adding a
       * production hook purely to reach it would cost more than the gap.
       */
      rebased?: boolean
    }

/**
 * What one branch's sync tells a request for the latest changes standing on it
 * (base-update.ts), filled in by {@link rebaseOneBranch} as it goes.
 */
interface BaseUpdateProbe {
  /** The branch's ref and its unanswered request, as read when its sync began. */
  request?: { branchRef: string; requestedAt: string }
  /** The base commit the branch was compared with. */
  baseSha?: string
  /** It already contained that commit. */
  upToDate?: boolean
  /** Entries the merge that took the base in left a conflict in for a person. */
  keptEntries?: number
}

/** What an outcome answers a request with; undefined when it settles nothing. */
function answerFor(
  outcome: BranchRebaseOutcome,
  probe: BaseUpdateProbe,
): BaseUpdateOutcome | undefined {
  // `rebased` on a failure: the base came in, and only publishing the rewrite failed.
  if (outcome.kind === 'rebased' || (outcome.kind === 'failed' && outcome.rebased)) {
    return probe.keptEntries ? 'conflicts' : 'merged'
  }
  if (outcome.kind === 'none') return probe.upToDate ? 'up-to-date' : undefined
  // A save since the request, which the sync never commits: the editor's Retry commits it.
  if (outcome.kind === 'failed' || outcome.kind === 'skippedDirty') return 'failed'
  return undefined
}

/** Whether a request is unanswered and recent enough for the worker to chase with early cycles. */
function worthAnotherCycle(
  branch: Pick<BranchMetadata, 'status' | 'baseUpdateRequestedAt' | 'lastBaseUpdate'>,
): boolean {
  const age = Date.now() - Date.parse(branch.baseUpdateRequestedAt ?? '')
  return (
    branch.status === 'editing' &&
    isBaseUpdatePending(branch) &&
    age >= -BASE_UPDATE_CLOCK_SKEW_MS &&
    age < BASE_UPDATE_EARLY_RETRY_MS
  )
}

/**
 * What a request for the latest changes is answered from: the fetch of the base that the branch
 * was brought up to. The worker's cycle takes it from its GitHub fetch; a run in the request
 * ({@link syncBranchNow}) from its own start, its base being `remote.git`'s.
 */
interface BaseUpdateSource {
  /** When that fetch began. */
  fetchedAt: number
  /** The base commit it found; undefined when it reported none. */
  baseTip?: string
}

/**
 * Answer the branch's request for the latest changes in `lastBaseUpdate`, which ends the editor's
 * wait. Only from a fetch begun at or after the request, and only once the branch holds the base
 * that fetch found: an earlier fetch may predate the changes asked for, and a base ref that didn't
 * move (a held or failed update) isn't the latest. While the schema gate holds the base the request
 * stands. Anything else that settles nothing, a lock or a GitHub step on its way among them, asks
 * for another early cycle while the request is recent. Never throws.
 */
async function answerBaseUpdate(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  probe: BaseUpdateProbe,
  outcome: BranchRebaseOutcome,
  source: BaseUpdateSource | undefined,
  requested: boolean,
): Promise<void> {
  const { request } = probe
  if (!request) {
    // Skipped before its request was read: a provisioning lock held elsewhere.
    if (requested && outcome.kind === 'skippedLocked') {
      const meta = await BranchMetadataFileManager.loadOnly(branchPath).catch(() => null)
      if (meta && worthAnotherCycle(meta.branch)) ctx.requestBranchSync(branchDir)
    }
    return
  }
  if (!source || ctx.ensureStatusReport().baseHold) return
  const askAgain = () => {
    if (worthAnotherCycle({ status: 'editing', baseUpdateRequestedAt: request.requestedAt })) {
      ctx.requestBranchSync(request.branchRef)
    }
  }
  // The request's time is the Lambda's clock and the fetch's this host's: both keep NTP time.
  if (source.fetchedAt < Date.parse(request.requestedAt)) return askAgain()
  const answer = answerFor(outcome, probe)
  if (answer === undefined) return askAgain()
  if (answer !== 'failed' && source.baseTip !== undefined && probe.baseSha !== source.baseTip) {
    return askAgain()
  }
  const lastBaseUpdate = {
    at: new Date(source.fetchedAt).toISOString(),
    outcome: answer,
    ...(probe.baseSha !== undefined && { baseSha: probe.baseSha }),
    ...(answer === 'conflicts' && { keptEntries: probe.keptEntries }),
  }
  try {
    // A newer request, made after this fetch began, waits for the next cycle's answer.
    const saved = await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
      (existing) =>
        existing?.branch.name === request.branchRef &&
        existing.branch.status === 'editing' &&
        existing.branch.baseUpdateRequestedAt === request.requestedAt
          ? { branch: { lastBaseUpdate } }
          : null,
      { keepUpdatedAt: true },
    )
    if (saved) workerLog(`  ${branchDir}: answered the request for the latest changes (${answer})`)
  } catch (err) {
    workerLogWarn(
      `  ${branchDir}: could not record the answer to its request for the latest changes: ${getErrorMessage(err)}`,
    )
  }
}

/** A run with no GitHub publishes nothing there: an empty namespace is a gateway that pushes nothing. */
const NO_GITHUB_POLICY: BranchPolicyDescription = {
  configured: [],
  githubDefault: null,
  namespace: '',
  legacy: [],
  settingsBranch: null,
}

/** The GitHub fetch's answer source: when it began, and the base it found. */
const sourceOf = (ctx: RebaseContext, gitHub: GitHubSnapshot): BaseUpdateSource => ({
  fetchedAt: gitHub.fetchedAt,
  baseTip: gitHub.tips.get(ctx.baseBranch),
})

/**
 * Rebase every branch workspace that is behind the base branch, one cycle.
 *
 * The per-branch work is {@link syncBranchDir}; what stays here is the walk
 * over `content-branches/` and folding each branch's outcome into the summary.
 * `source` answers requests for the latest changes; the GitHub fetch's by default. `local` is a
 * run with no GitHub (see {@link syncBranchDir}).
 *
 * Deliberately sequential rather than concurrent: each branch's rebase holds
 * that branch's cross-host content-write lock and runs a series of git
 * subprocesses against a shared filesystem.
 */
export async function runRebaseCycle(
  ctx: RebaseContext,
  gatewayPolicy?: BranchPolicyDescription,
  gitHub?: GitHubSnapshot,
  requested: ReadonlySet<string> = new Set(),
  source: BaseUpdateSource | undefined = gitHub && sourceOf(ctx, gitHub),
  local = false,
): Promise<RebaseSummary> {
  const rebased: string[] = []
  const skippedDirty: string[] = []
  const skippedLocked: string[] = []
  const failed: { branch: string; error: string }[] = []

  let branchDirs: string[]
  try {
    branchDirs = await fs.readdir(ctx.contentBranchesPath)
  } catch {
    return { rebased, skippedDirty, skippedLocked, failed }
  }
  // Branches someone is waiting on go first; the sort is stable, so the rest keep their order.
  branchDirs.sort((a, b) => Number(requested.has(b)) - Number(requested.has(a)))

  for (const branchDir of branchDirs) {
    // A draining worker finishes the branch it is rebasing and starts no other:
    // a rebase killed mid-branch is recovered lossily on the next boot.
    if (ctx.isDraining()) {
      workerLog('  Rebase cycle stopped: the worker is draining')
      break
    }
    const outcome = await syncBranchDir(
      ctx,
      branchDir,
      gatewayPolicy,
      gitHub,
      source,
      requested.has(branchDir),
      {},
      local,
    )
    if (outcome === null) continue
    if (outcome.kind === 'rebased') rebased.push(branchDir)
    else if (outcome.kind === 'skippedDirty') skippedDirty.push(branchDir)
    else if (outcome.kind === 'skippedLocked') skippedLocked.push(branchDir)
    else if (outcome.kind === 'failed') {
      // A branch can legitimately land in BOTH buckets -- see the `rebased`
      // rider on BranchRebaseOutcome.
      if (outcome.rebased) rebased.push(branchDir)
      failed.push({ branch: branchDir, error: outcome.error })
    }
  }

  return { rebased, skippedDirty, skippedLocked, failed }
}

/**
 * One entry of `content-branches/`: the structural pre-filter (entries that are not branch
 * workspaces at all, the base branch's own clone, a settings branch), then
 * {@link holdAndRebaseOneBranch} and the answer to its request. Null for an entry skipped before
 * any of that. Never throws. A `local` run has no GitHub: it publishes nothing there, and
 * `remote.git` is where a branch's work is published.
 */
async function syncBranchDir(
  ctx: RebaseContext,
  branchDir: string,
  gatewayPolicy: BranchPolicyDescription | undefined,
  gitHub: GitHubSnapshot | undefined,
  source: BaseUpdateSource | undefined,
  requested: boolean,
  probe: BaseUpdateProbe,
  local = false,
): Promise<BranchRebaseOutcome | null> {
  // Known structural entries under content-branches/, not branch workspaces:
  // branches.json (registry snapshot) and dot-prefixed entries
  // (.canopy-meta/, transient lock dirs). Skipped SILENTLY so the no-.git
  // skip logs below don't fire for them every cycle; everything else still
  // logs loudly on skip.
  if (branchDir.startsWith('.') || branchDir === 'branches.json') return null

  const branchPath = path.join(ctx.contentBranchesPath, branchDir)
  const gitDir = path.join(branchPath, '.git')

  try {
    const stat = await fs.stat(gitDir)
    if (!stat.isDirectory()) {
      workerLog(`  Skipping ${branchDir}: .git is not a directory`)
      return null
    }
  } catch {
    workerLog(`  Skipping ${branchDir}: no .git directory (not a branch workspace)`)
    return null
  }

  // The base branch's own clone is refreshed ff-only by
  // refreshBaseBranchWorkspace() earlier in syncGit(). Routing it through
  // this loop could rewrite its history (the rebase below) and stamp
  // meaningless conflict metadata on it. Compare
  // sanitized-vs-sanitized: branchDir is a filesystem name, ctx.baseBranch
  // is raw.
  if (branchDir === ctx.sanitizedBaseBranch) {
    workerLog(`  Skipping ${branchDir}: base branch (refreshed separately)`)
    return null
  }
  // A settings branch is an orphan: rebasing it onto the base would give it content
  // history. The API refuses to provision one, so a directory under that name is a
  // leftover and is left alone.
  if (isSettingsBranchName(branchDir, ctx.ensureSettingsBranch())) {
    workerLogWarn(`  Skipping ${branchDir}: settings branch, never a content workspace`)
    return null
  }
  const outcome = await holdAndRebaseOneBranch(
    ctx,
    branchDir,
    branchPath,
    local ? NO_GITHUB_POLICY : gatewayPolicy,
    gitHub,
    probe,
    local,
  )
  await answerBaseUpdate(ctx, branchDir, branchPath, probe, outcome, source, requested)
  return outcome
}

/**
 * Bring the base into one branch now and answer its request for the latest changes, for a mode that
 * runs no worker loop (operating-mode `baseUpdateRunsInRequest`). With no GitHub, the base is
 * `remote.git`'s, so the answer is from this run's start. A run that answers nothing writes
 * `failed`, since nothing else ever will: `busy` says a lock held it back, which a retry in a moment
 * gets past. Never throws but for the metadata write of that fallback.
 */
export async function syncBranchNow(
  ctx: RebaseContext,
  branchName: string,
): Promise<'answered' | 'busy'> {
  const startedAt = Date.now()
  const branchDir = sanitizeBranchName(branchName)
  const probe: BaseUpdateProbe = {}
  const outcome = await syncBranchDir(
    ctx,
    branchDir,
    undefined,
    undefined,
    { fetchedAt: startedAt },
    true,
    probe,
    true,
  )
  const busy = outcome?.kind === 'skippedLocked'
  const branchPath = path.join(ctx.contentBranchesPath, branchDir)
  await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
    (existing) =>
      existing?.branch.name === branchName &&
      existing.branch.status === 'editing' &&
      existing.branch.baseUpdateRequestedAt !== undefined &&
      Date.parse(existing.branch.baseUpdateRequestedAt) <= startedAt &&
      isBaseUpdatePending(existing.branch)
        ? {
            branch: {
              lastBaseUpdate: { at: new Date(startedAt).toISOString(), outcome: 'failed' },
            },
          }
        : null,
    { keepUpdatedAt: true },
  )
  return busy ? 'busy' : 'answered'
}

/**
 * Restore `name` to the clone's own ref when a worker that predates the namespace renamed a
 * namespace branch to its directory (`canopycms-prod-x` for `canopycms/prod/x`), which no request
 * resolves. Only when the ref is in `namespace` and the directory is that ref sanitized, so the
 * ref is the name the branch was created with. Runs for every status, so a branch in review heals
 * too. Resolves the metadata the rest of the cycle reads; a branch left alone, or a write that
 * fails, keeps `metaFile`.
 */
async function restoreRenamedBranch(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  metaFile: BranchMetadataFile | null,
  namespace: string | undefined,
): Promise<BranchMetadataFile | null> {
  // A name already in the namespace was never renamed; one that differs from the ref shares its
  // key with another branch, which this does not decide.
  if (metaFile === null || namespace === undefined || metaFile.branch.name.startsWith(namespace)) {
    return metaFile
  }
  const staleName = metaFile.branch.name
  const ref = await readCloneRef(branchPath)
  if (ref === null || !ref.startsWith(namespace) || sanitizeBranchName(ref) !== branchDir) {
    return metaFile
  }
  try {
    const restored = await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
      (existing) => (existing?.branch.name === staleName ? { branch: { name: ref } } : null),
      { keepUpdatedAt: true },
    )
    if (restored === null) return BranchMetadataFileManager.loadOnly(branchPath)
    workerLog(
      `  ${branchDir}: restored its name ${escapeForLog(ref)} from ${escapeForLog(staleName)}`,
    )
    return restored
  } catch (err) {
    workerLogWarn(
      `  ${branchDir}: could not restore its name ${escapeForLog(ref)}: ${getErrorMessage(err)}`,
    )
    return metaFile
  }
}

/**
 * {@link rebaseOneBranch} under the branch's provisioning lock, so no git step races a clone of
 * this directory. A branch whose lock is held elsewhere is `skippedLocked` and retried next cycle;
 * one with no `branch.json` is skipped. Lock order: provisioning, then the
 * content-write lock inside it; see `provisioned-workspace.ts` for why that order cannot deadlock.
 * Never throws, like rebaseOneBranch.
 */
async function holdAndRebaseOneBranch(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  gatewayPolicy: BranchPolicyDescription | undefined,
  gitHub: GitHubSnapshot | undefined,
  probe: BaseUpdateProbe,
  local: boolean,
): Promise<BranchRebaseOutcome> {
  let hold: ProvisionedWorkspaceHold
  try {
    hold = await holdProvisionedWorkspace(ctx.contentBranchesPath, branchDir)
  } catch (err: unknown) {
    // [REDACT] failed[] is served to the browser via worker-status.json.
    const error = redactCredentials(`could not take the provisioning lock: ${getErrorMessage(err)}`)
    workerLogWarn(`  Skipping ${branchDir}: ${error}`)
    return { kind: 'failed', error }
  }
  if (hold.kind === 'locked') {
    workerLog(`  Skipping ${branchDir}: provisioning lock held elsewhere (retrying next cycle)`)
    return { kind: 'skippedLocked' }
  }
  // Silent: a directory without branch.json is a staging-era leftover, which
  // repairBranchDirResidue (git-sync.ts) quarantines and logs at the cycle's start.
  if (hold.kind === 'not-provisioned') return { kind: 'none' }
  try {
    return await rebaseOneBranch(
      ctx,
      branchDir,
      branchPath,
      hold.isCompromised,
      gatewayPolicy,
      gitHub,
      probe,
      local,
    )
  } finally {
    await releaseProvisionedWorkspace(hold.release, branchDir)
  }
}

/**
 * Clear a recorded failure and any recorded rewrite, the caller knowing neither stands, with
 * `alsoClear` in the same write.
 */
async function clearRebaseFailure(
  ctx: RebaseContext,
  branchPath: string,
  branchRef: string,
  alsoClear: Partial<BranchMetadata> = {},
): Promise<void> {
  await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update((current) =>
    current?.branch.name === branchRef
      ? { branch: { rebaseFailure: undefined, ...rewriteCleared(current.branch), ...alsoClear } }
      : null,
  )
}

/**
 * {@link recordLatestChangesWaiting} for a branch the sync skips for its saved work: marked while it
 * lacks the base `remote.git` holds. Read from `remote.git` rather than fetched, so the skip moves no
 * ref. Best-effort, so the skip stays a skip.
 */
async function noteLatestChangesWaiting(
  ctx: RebaseContext,
  git: SimpleGit,
  branchPath: string,
  metaFile: BranchMetadataFile,
): Promise<void> {
  if (metaFile.branch.status !== 'editing') return
  let baseTip: string | null
  let behind: boolean
  try {
    baseTip = await readPublishedSha(ctx, ctx.baseBranch)
    behind = baseTip !== null && !(await contains(git, 'HEAD', baseTip))
  } catch (err) {
    workerLogWarn(
      `  Could not compare ${escapeForLog(metaFile.branch.name)} with the base: ${getErrorMessage(err)}`,
    )
    return
  }
  await recordLatestChangesWaiting(
    ctx,
    branchPath,
    metaFile,
    behind ? (baseTip ?? undefined) : undefined,
  )
}

/**
 * Mark the branch `metaFile` names as lacking `baseSha`, the base commit the sync first left out, or
 * clear the mark when undefined: the automatic sync never commits saved work, so a branch holding
 * some waits for its author's "Get latest changes" (base-update.ts). Written only when the mark comes
 * or goes, as every save regenerates the branch registry, and as bookkeeping, which leaves
 * `updatedAt`. Best-effort: a failure leaves the hint as it was until the next cycle.
 */
async function recordLatestChangesWaiting(
  ctx: RebaseContext,
  branchPath: string,
  metaFile: BranchMetadataFile,
  baseSha?: string,
): Promise<void> {
  const { name } = metaFile.branch
  const flips = (current: string | undefined) => (current === undefined) !== (baseSha === undefined)
  if (!flips(metaFile.branch.latestChangesWaiting)) return
  try {
    await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
      (current) =>
        current?.branch.name === name && flips(current.branch.latestChangesWaiting)
          ? { branch: { latestChangesWaiting: baseSha } }
          : null,
      { keepUpdatedAt: true },
    )
  } catch (err) {
    workerLogWarn(
      `  Could not record the latest changes waiting for ${escapeForLog(name)}: ${getErrorMessage(err)}`,
    )
  }
}

/** A branch github-commits.ts left for a person: logged, recorded, and in the cycle's summary. */
async function recordBlocked(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  branchRef: string,
  reason: string,
): Promise<BranchRebaseOutcome> {
  // [REDACT] failed[] folds into worker-status.json, served to the browser, and these reasons name
  // paths from commits.
  const error = redactCredentials(reason)
  workerLogWarn(`  ${branchDir}: ${error}`)
  await recordRebaseFailure(ctx, branchPath, branchDir, error, branchRef)
  return { kind: 'failed', error }
}

/** Whether `remote.git` holds commits for `branchRef` that this clone lacks. */
async function lacksPublishedCommits(
  ctx: RebaseContext,
  git: SimpleGit,
  branchRef: string,
): Promise<boolean> {
  const published = await readPublishedSha(ctx, branchRef)
  if (published === null) return false
  await fetchFromRemoteGit(git, ctx.remoteGitPath, `refs/heads/${branchRef}`)
  return (await commitsApart(git, 'HEAD', published)).onlyB > 0
}

/**
 * {@link reconcileMergeConflicts} for a submitted or approved branch, whose merges of GitHub's
 * commits can leave records too, under the content-write lock as for a branch being edited. Only
 * for a clone with a record, or with `conflictFiles` to clear, so others cost one stat. Never
 * throws.
 */
async function reconcileInReview(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  metaFile: BranchMetadataFile,
  isProvisioningLockCompromised: () => boolean,
): Promise<void> {
  try {
    const flagged = (metaFile.branch.conflictFiles?.length ?? 0) > 0
    if (!flagged && !(await new MergeConflictStore(branchPath).exists())) return
    await assertSharedRepoConfig(branchPath, 'worktree')
    await withContentLockOrSkip(branchDir, branchPath, isProvisioningLockCompromised, async () => {
      await reconcileMergeConflicts(ctx, {
        git: sharedRepoGit(branchPath, 'worktree'),
        branchPath,
        branchDir,
        branchRef: await readCloneRef(branchPath),
      })
      return { kind: 'none' }
    })
  } catch (err) {
    workerLogWarn(
      `  ${branchDir}: could not reconcile its conflict record: ${getErrorMessage(err)}`,
    )
  }
}

/**
 * {@link bringInGitHubCommits} for a submitted or approved branch, which skips the rest of the
 * rebase loop. Under the content-write lock, zero-retry, as a save or a submit can hold it. A
 * branch GitHub holds as it is costs no lock. Never throws, so the caller's merge poll still runs.
 */
async function bringInCommitsForBranchInReview(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  metaFile: BranchMetadataFile,
  isProvisioningLockCompromised: () => boolean,
  gatewayPolicy: BranchPolicyDescription | undefined,
  gitHub: GitHubSnapshot | undefined,
): Promise<BranchRebaseOutcome> {
  try {
    const branchRef = await readCloneRef(branchPath)
    if (branchRef === null) return { kind: 'none' }
    const gitHubTip = gitHub?.tips.get(branchRef)
    // No branch on GitHub leaves nothing to bring in, and nothing a past failure can still be about.
    if (gitHubTip === undefined) {
      if (gitHub === undefined) return { kind: 'none' }
      const { rebaseFailure, rewrittenOnGitHub, pullRequestNumber } = metaFile.branch
      // A merge can delete the head branch, so with a PR recorded a rewrite stays for the
      // merge poll to find: it is what holds the branch from deletion by age (branch-archive.ts).
      if (rewrittenOnGitHub !== undefined && pullRequestNumber !== undefined)
        return { kind: 'none' }
      if (rebaseFailure !== undefined || rewrittenOnGitHub !== undefined) {
        await clearRebaseFailure(ctx, branchPath, branchRef)
      }
      return { kind: 'none' }
    }

    await assertSharedRepoConfig(branchPath, 'worktree')
    const branchGit = sharedRepoGit(branchPath, 'worktree')
    const head = (await branchGit.revparse(['HEAD'])).trim()
    if (
      head === gitHubTip &&
      metaFile.branch.lastGitHubTip === gitHubTip &&
      metaFile.branch.rebaseFailure === undefined &&
      metaFile.branch.rewrittenOnGitHub === undefined &&
      (await readPublishedSha(ctx, branchRef)) === gitHubTip
    ) {
      return { kind: 'none' }
    }

    return await withContentLockOrSkip(
      branchDir,
      branchPath,
      isProvisioningLockCompromised,
      async (lockLost) => {
        const status = await branchGit.status([...SHARED_REPO_STATUS_ARGS])
        const commitArgs: GitHubCommitsArgs = {
          git: branchGit,
          branchPath,
          branchDir,
          branchRef,
          metaFile,
          gitHub,
          dirty: status.files.some((f) => !isCanopyInternalPath(f.path)),
          gatewayPolicy,
          lockLost,
        }
        const outcome = await bringInGitHubCommits(ctx, commitArgs)
        if (outcome.kind === 'blocked') {
          // What is on GitHub is not what was approved, and the verdict must not say otherwise.
          await returnToReview(ctx, commitArgs)
          return recordBlocked(ctx, branchDir, branchPath, branchRef, outcome.reason)
        }
        if (outcome.kind === 'in-step' && metaFile.branch.rebaseFailure !== undefined) {
          await clearRebaseFailure(ctx, branchPath, branchRef)
        }
        return { kind: 'none' }
      },
    )
  } catch (err) {
    const message = describeForStatus(err)
    workerLogWarn(`  ${branchDir}: could not bring in commits from GitHub: ${message}`)
    await recordRebaseFailure(ctx, branchPath, branchDir, message)
    return { kind: 'failed', error: message }
  }
}

/**
 * What GitHub's answer says keeps this pull request behind its base and needs a person, undefined
 * for nothing, or null for no information: GitHub answers `unknown` until it has computed the
 * state, which it redoes after every push to the base. A base other than the branch's own comes
 * first, because withdrawing resolves nothing there: the worker rebases onto the recorded base.
 * Pure.
 */
function pullRequestHoldOf(
  pullRequest: GitHubPullRequest,
  recordedBase: string,
): PullRequestHold | undefined | null {
  const { state, mergeable_state: mergeState, baseRef } = pullRequest
  if (state !== 'open') return undefined
  if (mergeState === undefined || mergeState === 'unknown') return null
  if (mergeState !== 'behind' && mergeState !== 'dirty') return undefined
  if (baseRef !== undefined && baseRef !== recordedBase)
    return { kind: 'retargeted', base: baseRef }
  return mergeState === 'dirty' ? { kind: 'conflicts' } : undefined
}

/**
 * Record {@link pullRequestHoldOf} for the branch card, when it changed: every save regenerates the
 * branch registry. It's bookkeeping, so it leaves `updatedAt`, which the card shows as an edit.
 * `tookBase` says this cycle merged the base in, which GitHub measured the pull request before, so
 * nothing holds it. Best-effort: a failure leaves the card as it was until the next cycle.
 */
async function recordPullRequestHold(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  metaFile: BranchMetadataFile,
  pullRequest: GitHubPullRequest,
  tookBase: boolean,
): Promise<void> {
  const { name, baseBranch, pullRequestHold, submittedAt } = metaFile.branch
  try {
    let hold = tookBase ? undefined : pullRequestHoldOf(pullRequest, baseBranch ?? ctx.baseBranch)
    // A conflict counts only on the commit the clone holds: one measured on an older head, as while
    // the worker's own merge is on its way to GitHub, says nothing about the branch now.
    if (hold?.kind === 'conflicts' && pullRequest.headSha !== (await cloneHead(branchPath))) {
      hold = pullRequestHold?.kind === 'conflicts' ? null : undefined
    }
    if (hold === null || JSON.stringify(hold) === JSON.stringify(pullRequestHold)) return
    await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
      // A newer submit's pull request isn't the one measured.
      (current) =>
        current?.branch.name === name && current.branch.submittedAt === submittedAt
          ? { branch: { pullRequestHold: hold } }
          : null,
      { keepUpdatedAt: true },
    )
  } catch (err) {
    workerLogWarn(`  ${branchDir}: could not record the PR's state: ${getErrorMessage(err)}`)
  }
}

/** The commit a branch clone holds. */
async function cloneHead(branchPath: string): Promise<string> {
  await assertSharedRepoConfig(branchPath, 'worktree')
  return (await sharedRepoGit(branchPath, 'worktree').revparse(['HEAD'])).trim()
}

/**
 * Merge the base into a submitted or approved branch whose open pull request GitHub reports
 * `behind` or `dirty`, so it can merge. A submitted branch stays submitted: the pull request's diff
 * is still the author's changes. An approved branch keeps its approval only for git's own clean
 * merge; any merge the field merge settled sends it back to review (`mergeIntoBranch`). Only from a
 * clone, `remote.git` and GitHub all at one commit, since anything else is work still on its way,
 * and only for the base GitHub measured against: a pull request someone retargeted would gain
 * another branch's commits under its approval. A branch with a failed sync is left for its next
 * submit or a retry of the task, as a push here would clear that failure with the PR still stale. A
 * merge that leaves a value or file for a person leaves the branch as it is (`mergeIntoBranch`'s
 * `inReview`), and withdrawing it lets the merge for a branch being edited record the conflicts,
 * where an editor can resolve them. A failure goes in the cycle's summary only: the step before
 * this one clears `rebaseFailure` each cycle, so recording it would reset its age every time.
 * Never throws.
 */
async function updateBranchInReviewFromBase(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  pullRequest: GitHubPullRequest,
  isProvisioningLockCompromised: () => boolean,
  gatewayPolicy: BranchPolicyDescription | undefined,
  gitHub: GitHubSnapshot | undefined,
): Promise<BranchRebaseOutcome> {
  try {
    const branchRef = await readCloneRef(branchPath)
    const gitHubTip = branchRef === null ? undefined : gitHub?.tips.get(branchRef)
    if (branchRef === null || gitHubTip === undefined) return { kind: 'none' }
    if (ctx.ensureStatusReport().baseHold) return { kind: 'none' }
    if (gatewayPolicy && !publishesBranch(gatewayPolicy, branchRef)) return { kind: 'none' }

    await assertSharedRepoConfig(branchPath, 'worktree')
    const branchGit = sharedRepoGit(branchPath, 'worktree')
    return await withContentLockOrSkip(
      branchDir,
      branchPath,
      isProvisioningLockCompromised,
      async (lockLost) => {
        // Read fresh: the poll above can have archived it, and a person withdrawn it.
        const metaFile = await BranchMetadataFileManager.loadOnly(branchPath)
        const { status: state, name, baseBranch, syncStatus } = metaFile?.branch ?? {}
        if (metaFile === null || name !== branchRef) return { kind: 'none' }
        if (state !== 'submitted' && state !== 'approved') return { kind: 'none' }
        if (syncStatus === 'sync-failed') return { kind: 'none' }
        const base = baseBranch ?? ctx.baseBranch
        if (pullRequest.baseRef !== base) return { kind: 'none' }
        const head = (await branchGit.revparse(['HEAD'])).trim()
        if (head !== gitHubTip || (await readPublishedSha(ctx, branchRef)) !== head) {
          return { kind: 'none' }
        }
        const status = await branchGit.status([...SHARED_REPO_STATUS_ARGS])
        if (status.files.some((f) => !isCanopyInternalPath(f.path))) return { kind: 'none' }

        await fetchFromRemoteGit(branchGit, ctx.remoteGitPath, base)
        const baseTip = (await branchGit.revparse(['FETCH_HEAD'])).trim()
        if ((await commitsApart(branchGit, head, baseTip)).onlyB === 0) return { kind: 'none' }
        const commitArgs: GitHubCommitsArgs = {
          git: branchGit,
          branchPath,
          branchDir,
          branchRef,
          metaFile,
          gitHub,
          dirty: false,
          gatewayPolicy,
          lockLost,
        }
        const outcome = await mergeIntoBranch(ctx, commitArgs, {
          head,
          other: baseTip,
          message: `Merge ${base} into ${branchRef}`,
          fromGitHub: false,
          inReview: true,
        })
        if (outcome.kind === 'blocked') {
          const error = redactCredentials(outcome.reason)
          workerLogWarn(`  ${branchDir}: ${error}`)
          return { kind: 'failed', error }
        }
        return outcome.kind === 'merged' ? { kind: 'rebased' } : { kind: 'none' }
      },
    )
  } catch (err) {
    const message = describeForStatus(err)
    workerLogWarn(`  ${branchDir}: could not update it from the base: ${message}`)
    return { kind: 'failed', error: message }
  }
}

/**
 * Run `work` under a branch's content-write lock, taken zero-retry, as a save or a submit can hold
 * it: busy is `skippedLocked`, retried next cycle. `work` gets whether either lock was lost.
 */
async function withContentLockOrSkip(
  branchDir: string,
  branchPath: string,
  isProvisioningLockCompromised: () => boolean,
  work: (lockLost: () => Promise<boolean>) => Promise<BranchRebaseOutcome>,
): Promise<BranchRebaseOutcome> {
  let contentLockCompromised = false
  let releaseContentLock: ContentWriteLockRelease
  try {
    releaseContentLock = await tryAcquireContentWriteLock(branchPath, (lockErr) => {
      contentLockCompromised = true
      workerLogWarn(`  Content-write lock lost for ${branchDir}: ${getErrorMessage(lockErr)}`)
    })
  } catch (lockErr: unknown) {
    if (isNodeError(lockErr) && lockErr.code === 'ELOCKED') {
      workerLog(`  Skipping ${branchDir}: content write in progress (retrying next cycle)`)
      return { kind: 'skippedLocked' }
    }
    throw lockErr
  }
  try {
    return await work(
      async () =>
        contentLockCompromised ||
        isProvisioningLockCompromised() ||
        !(await releaseContentLock.isHeld()),
    )
  } finally {
    await releaseContentLock().catch((releaseErr: unknown) => {
      workerLogWarn(
        `  Failed to release content-write lock for ${branchDir}: ${getErrorMessage(releaseErr)}`,
      )
    })
  }
}

/**
 * Bring the base branch into ONE branch workspace: by a rebase where nothing
 * needs a person, else by a merge that leaves each value both sides changed
 * differently for one.
 *
 * `branchDir` is the sanitized directory name and `branchPath` its absolute
 * path; the caller has already established that this is a real branch
 * workspace and not the base branch's own clone.
 *
 * Never throws: every failure is caught, recorded on branch metadata and
 * returned as `{ kind: 'failed' }`, so one unreadable branch cannot halt the
 * rest of the cycle ([SYNC-M2]).
 */
async function rebaseOneBranch(
  ctx: RebaseContext,
  branchDir: string,
  branchPath: string,
  isProvisioningLockCompromised: () => boolean,
  gatewayPolicy: BranchPolicyDescription | undefined,
  gitHub: GitHubSnapshot | undefined,
  probe: BaseUpdateProbe = {},
  local = false,
): Promise<BranchRebaseOutcome> {
  // Read only by the catch below. See the `rebased` rider on
  // BranchRebaseOutcome.
  let didRebase = false

  try {
    // First of all: everything below reads HEAD, the branch's ref or the tree.
    const stuck = await recoverTree(ctx, branchDir, branchPath, isProvisioningLockCompromised)
    // Restored first: everything below this cycle compares `name`.
    const restored = await restoreRenamedBranch(
      ctx,
      branchDir,
      branchPath,
      await BranchMetadataFileManager.loadOnly(branchPath),
      gatewayPolicy?.namespace,
    )
    let unfinished = stuck
    let metaFile = restored
    if (stuck === null && (await readRebaseMarker(branchPath)) !== null) {
      unfinished = await finishRewrite(
        ctx,
        branchDir,
        branchPath,
        restored,
        isProvisioningLockCompromised,
        gatewayPolicy,
      )
      // Read again: judged by a record from before the rewrite, GitHub's copy of the replaced
      // commits would be merged back in.
      metaFile = await BranchMetadataFileManager.loadOnly(branchPath)
    }
    const branchStatus = metaFile?.branch.status
    // Only an editing branch takes the base in, so only its request can be answered.
    const requestedAt = metaFile?.branch.baseUpdateRequestedAt
    if (
      metaFile !== null &&
      branchStatus === 'editing' &&
      requestedAt !== undefined &&
      isBaseUpdatePending(metaFile.branch)
    ) {
      probe.request = { branchRef: metaFile.branch.name, requestedAt }
    }
    if (unfinished) {
      // A merge on GitHub is noticed all the same: it touches no file here.
      if (metaFile !== null && (branchStatus === 'submitted' || branchStatus === 'approved')) {
        await pollMergeState(ctx, branchDir, branchPath, metaFile)
      }
      return unfinished
    }

    // Skip branches that must not be mutated:
    // - submitted/approved: in review, so never rewrite history under an active
    //   PR -- but do poll GitHub for the PR's resolution, since nothing else
    //   tells the worker a merge/close happened;
    // - archived: finished, with no PR left to poll.
    if (metaFile !== null && (branchStatus === 'submitted' || branchStatus === 'approved')) {
      workerLog(`  Skipping ${branchDir} (${branchStatus})`)
      // Submit committed the saved work; a withdraw lets the next skip mark it again.
      await recordLatestChangesWaiting(ctx, branchPath, metaFile)
      await reconcileInReview(ctx, branchDir, branchPath, metaFile, isProvisioningLockCompromised)
      const outcome = await bringInCommitsForBranchInReview(
        ctx,
        branchDir,
        branchPath,
        metaFile,
        isProvisioningLockCompromised,
        gatewayPolicy,
        gitHub,
      )
      const pullRequest = await pollMergeState(ctx, branchDir, branchPath, metaFile)
      // GitHub reports `behind` only where up-to-date branches are required, and `dirty` only where
      // git's merge conflicts, so a pull request that merges as it is gets no commits or CI runs.
      const updated =
        outcome.kind === 'none' &&
        pullRequest?.state === 'open' &&
        (pullRequest.mergeable_state === 'behind' || pullRequest.mergeable_state === 'dirty')
          ? await updateBranchInReviewFromBase(
              ctx,
              branchDir,
              branchPath,
              pullRequest,
              isProvisioningLockCompromised,
              gatewayPolicy,
              gitHub,
            )
          : outcome
      if (pullRequest !== null) {
        const tookBase = updated.kind === 'rebased'
        await recordPullRequestHold(ctx, branchDir, branchPath, metaFile, pullRequest, tookBase)
      }
      return updated
    }
    if (branchStatus === 'archived') {
      workerLog(`  Skipping ${branchDir} (${branchStatus})`)
      return { kind: 'none' }
    }

    // Throws into the catch below, which records the refusal on the branch: a planted key here
    // would run in this worker's rebase, merge and checkout.
    await assertSharedRepoConfig(branchPath, 'worktree')
    // The pins also keep git non-interactive (core.editor=true): a rebase never waits on an editor.
    const branchGit = sharedRepoGit(branchPath, 'worktree')

    // [SYNC-C1] Take the branch's cross-host content-write lock BEFORE the
    // dirty check, and hold it for the whole rebase or merge. The dirty check
    // alone is check-then-act, and its residual window spans fetch, replay and
    // the merge's awaited git subprocesses on EFS. A save landing in there makes
    // the next replayed commit fail, and the `rebase --abort` that follows
    // hard-resets the tree, discarding it. The editor already got its 200.
    //
    // Zero-retry acquisition, deliberately: on contention this branch is
    // skipped and retried next sync cycle (~5 min), the same principle as the
    // skip-dirty-branches behaviour below. Writers get the patient side of the
    // asymmetry -- see utils/content-write-lock.ts.
    //
    // The heartbeat keeping this lock fresh (proper-lockfile refreshes every
    // `stale`/2 = 15s) is a timer on this event loop, and every git step below
    // is an awaited subprocess rather than a synchronous block, so the refresh
    // keeps firing for the whole hold.
    let releaseContentLock: ContentWriteLockRelease
    // [SYNC-C1] If the lock is lost mid-hold, a writer may now be live
    // against this same tree. Every git step below is destructive, so
    // record it and bail before the next one rather than replaying over
    // an editor's concurrent save.
    let contentLockCompromised = false
    // Either lock lost means another writer may be live against this tree;
    // both get the same bail-before-the-next-destructive-step treatment.
    const lockCompromised = async () =>
      contentLockCompromised ||
      isProvisioningLockCompromised() ||
      !(await releaseContentLock.isHeld())
    try {
      releaseContentLock = await tryAcquireContentWriteLock(branchPath, (lockErr) => {
        contentLockCompromised = true
        workerLogWarn(
          `  Content-write lock compromised mid-rebase for ${branchDir}: ${getErrorMessage(lockErr)}`,
        )
      })
    } catch (lockErr: unknown) {
      if (isNodeError(lockErr) && lockErr.code === 'ELOCKED') {
        workerLog(`  Skipping ${branchDir}: content write in progress (retrying next cycle)`)
        return { kind: 'skippedLocked' }
      }
      // Anything else (ENOENT on a branch dir deleted mid-cycle, EACCES,
      // ...) is a real failure: let the outer catch record it.
      throw lockErr
    }

    try {
      // Skip dirty branches — the editor has changes that cannot be rebased.
      // Inside the lock, so no write can land between this check and the rebase
      // below. canopycms's own untracked state is not dirt.
      let dirtyCheck = await branchGit.status([...SHARED_REPO_STATUS_ARGS])
      if (await restoreRetiredSchemaCache(branchGit, dirtyCheck)) {
        workerLog(`  ${branchDir}: restored the retired in-tree schema cache`)
        dirtyCheck = await branchGit.status([...SHARED_REPO_STATUS_ARGS])
      }
      const editorDirt = dirtyCheck.files.filter((f) => !isCanopyInternalPath(f.path))

      // The clone's own ref name: branchDir is the sanitized DIRECTORY name and
      // need not match it. A literal 'HEAD' means a detached clone (a crashed
      // rebase can leave one), where nothing below can safely name a ref, so
      // every publish path stays disarmed -- the safe direction.
      const branchRef = (await branchGit.revparse(['--abbrev-ref', 'HEAD'])).trim()
      const canPublish = branchRef.length > 0 && branchRef !== 'HEAD'
      await reconcileMergeConflicts(ctx, {
        git: branchGit,
        branchPath,
        branchDir,
        branchRef: canPublish ? branchRef : null,
      })

      const commitArgs: GitHubCommitsArgs | null =
        canPublish && metaFile !== null
          ? {
              git: branchGit,
              branchPath,
              branchDir,
              branchRef,
              metaFile,
              gitHub,
              dirty: editorDirt.length > 0,
              gatewayPolicy,
              lockLost: lockCompromised,
            }
          : null

      const skipIfDirty = async (): Promise<BranchRebaseOutcome> => {
        if (editorDirt.length === 0) return { kind: 'none' }
        if (metaFile !== null) await noteLatestChangesWaiting(ctx, branchGit, branchPath, metaFile)
        return { kind: 'skippedDirty' }
      }

      // A merge of GitHub's commits whose result holds the base `remote.git` holds answers a request
      // for the latest changes as a merge of the base does, conflicts included.
      const tookInByGitHubMerge = async (keptEntries: number): Promise<BranchRebaseOutcome> => {
        if (editorDirt.length > 0) return await skipIfDirty()
        const baseTip = await readPublishedSha(ctx, ctx.baseBranch).catch(() => null)
        const holdsBase =
          baseTip !== null && (await contains(branchGit, 'HEAD', baseTip).catch(() => false))
        if (!holdsBase) return { kind: 'none' }
        probe.baseSha = baseTip
        probe.keptEntries = keptEntries
        await clearRebaseFailure(ctx, branchPath, branchRef, { latestChangesWaiting: undefined })
        return { kind: 'rebased' }
      }

      // Before the dirty return: a fast-forward passes saves that touch other files.
      let unpushed = false
      if (commitArgs !== null) {
        const outcome = await bringInGitHubCommits(ctx, commitArgs)
        if (outcome.kind === 'blocked') {
          return recordBlocked(ctx, branchDir, branchPath, branchRef, outcome.reason)
        }
        if (outcome.kind === 'unpushed') unpushed = true
        else if (outcome.kind === 'merged') return await tookInByGitHubMerge(outcome.keptEntries)
        else if (outcome.kind !== 'in-step') return await skipIfDirty()
        // A merge of the base this worker published and never moved the clone to comes first.
        const caughtUp = await catchUpWithPublished(ctx, commitArgs)
        if (caughtUp?.kind === 'blocked') {
          return recordBlocked(ctx, branchDir, branchPath, branchRef, caughtUp.reason)
        }
        if (caughtUp) return await skipIfDirty()
      }

      if (editorDirt.length > 0) {
        workerLog(`  Skipping ${branchDir}: has uncommitted changes`)
        return await skipIfDirty()
      }

      // `git rebase` refuses to start over ANY modified tracked file, so
      // tracked canopycms state blocks. The worker never untracks it here:
      // replaying a branch commit that touched it writes historical bytes over
      // the live file, and the abort that follows deletes it. So the index and
      // the bytes stay untouched, and the wedge is recorded for an operator.
      const trackedState = trackedCanopyStateChanges(dirtyCheck)
      if (trackedState.length > 0) {
        await fetchFromRemoteGit(branchGit, ctx.remoteGitPath, ctx.baseBranch)
        const baseTip = (await branchGit.revparse(['FETCH_HEAD'])).trim()
        const { stillTracked } = await splitByUpstreamTracking(branchGit, trackedState, baseTip)
        const reason =
          stillTracked.length > 0
            ? `git cannot rebase over modified canopycms state the repo tracks ` +
              `(${trackedState.join(', ')}). To fix, ${TRACKED_CANOPY_STATE_FIX}.`
            : `git cannot rebase over modified canopycms state this clone still tracks ` +
              `(${trackedState.join(', ')}), though the base branch no longer does; ` +
              `the clone needs manual repair`
        workerLogWarn(`  Skipping ${branchDir}: ${reason}`)
        await recordRebaseFailure(ctx, branchPath, branchDir, reason)
        return { kind: 'failed', error: reason }
      }

      // [SYNC-H1] Self-heal: finish a publish that never left remote.git at
      // the marker's commit, even when this branch is not behind base -- a
      // crash in the arming sequence below, or a failed push. Gated on the
      // loop-top snapshot, so unmarked branches (nearly all of them, every
      // cycle) cost nothing.
      if (canPublish && metaFile?.branch.historyRewrittenFrom) {
        const pending = await reconcilePendingRewrite(ctx, {
          branchPath,
          branchDir,
          branchRef,
          headSha: (await branchGit.revparse(['HEAD'])).trim(),
          marker: metaFile.branch.historyRewrittenFrom,
          target: metaFile.branch.historyRewrittenTo,
          gatewayPolicy,
        })
        // A rebase now would replace the rewrite remote.git still waits for, along with any commit
        // made on top of it since, which only a submit may publish.
        if (pending.kind === 'failed') {
          // [REDACT] failed[] is served to the browser via worker-status.json.
          const reason = redactCredentials(pending.reason)
          workerLogWarn(`  Skipping ${branchDir}: ${reason}`)
          await recordRebaseFailure(ctx, branchPath, branchDir, reason, branchRef)
          return { kind: 'failed', error: reason }
        }
        if (pending.kind === 'waiting') return { kind: 'none' }
      }

      await fetchFromRemoteGit(branchGit, ctx.remoteGitPath, ctx.baseBranch)

      // rev-list, not status.behind, which needs an upstream tracking branch
      // that checkoutBranch's fallback paths do not always configure. Against
      // the just-fetched tip: a fetch by path updates no remote-tracking ref.
      // Pinned to a SHA immediately — FETCH_HEAD is one shared mutable file per
      // repo, repointed by any concurrent fetch.
      const fetchedBaseTip = (await branchGit.revparse(['FETCH_HEAD'])).trim()
      const behindCount = parseInt(
        (await branchGit.raw(['rev-list', '--count', `HEAD..${fetchedBaseTip}`])).trim(),
        10,
      )
      const meta = getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath)
      probe.baseSha = fetchedBaseTip

      if (behindCount === 0) {
        probe.upToDate = true
        // Already in sync -- the overwhelmingly common outcome per branch per
        // cycle, so skip the save entirely when metadata already reflects a
        // clean state. save() eager-regenerates the branch registry
        // (branch-metadata.ts's invalidateRegistry(), O(branch count) EFS
        // reads), so an unconditional save here makes every rebase cycle
        // O(N^2) registry work for a true no-op. Re-load fresh, not the
        // `metaFile` snapshot from before the fetch/rev-list above, so a
        // concurrent editor-driven metadata change in that window is not
        // clobbered by a stale skip decision.
        //
        // Catching up leaves the conflict record alone: it names values a person
        // has yet to choose, which stays true until they do. A lingering rebaseFailure
        // is cleared, or it sticks as a stale warning forever: nothing else
        // touches a caught-up branch, so no other save site clears it. One
        // whose cause stands stays: remote.git still holds a commit this clone
        // lacks, and the next submit is refused for it.
        const currentMeta = await BranchMetadataFileManager.loadOnly(branchPath)
        if (currentMeta !== null) await recordLatestChangesWaiting(ctx, branchPath, currentMeta)
        if (currentMeta?.branch.rebaseFailure === undefined) {
          return { kind: 'none' }
        }
        if (canPublish && (await lacksPublishedCommits(ctx, branchGit, branchRef))) {
          return { kind: 'none' }
        }
        const storedName = currentMeta.branch.name
        await meta.saveIf(
          { branch: { rebaseFailure: undefined } },
          (existing) => existing?.branch.name === storedName,
        )
        return { kind: 'none' }
      }

      // `git rebase` drops merge commits and replays what they merged, so whatever one settled
      // (a value a person chose, a maintainer's conflict resolution) would be undone, then
      // force-published. A branch holding one merges the base instead. So does one whose commits
      // touch canopycms state: a replay writes their bytes over the live files, and a pair that
      // adds then removes a file deletes it.
      const aboveBase = `${fetchedBaseTip}..HEAD`
      const countAboveBase = async (args: string[]) =>
        (await branchGit.raw(['rev-list', '--count', ...args])).trim()
      const cannotReplay =
        (await countAboveBase(['--merges', '--end-of-options', aboveBase])) !== '0' ||
        (await countAboveBase(['--end-of-options', aboveBase, '--', CANOPY_META_DIR])) !== '0'
      const head = (await branchGit.revparse(['HEAD'])).trim()
      // Commits on top of what this branch published, as "Get latest changes" makes from saved work
      // on a branch submitted once, or a submit whose push failed: a rebase would rewrite the
      // published commit under them, which reads as a push this clone never saw. A merge keeps
      // them, unpublished until the submit pushes it (publish-decision.ts). A same-named ref at a
      // commit the base holds is no work of this branch.
      const published = canPublish ? await readPublishedSha(ctx, branchRef) : null
      // With no GitHub, a commit of the branch's in remote.git is published however it got there.
      const aheadOfPublished =
        published !== null &&
        metaFile?.branch.name === branchRef &&
        (local ||
          (published !== head &&
            // A rewrite's tip is this branch's own publish, on GitHub or not.
            (isPublished(metaFile) || published === metaFile.branch.historyRewrittenTo))) &&
        (await contains(branchGit, head, published)) &&
        !(await contains(branchGit, fetchedBaseTip, published))
      /**
       * The base taken in by a merge (github-commits.ts), which decides each value against the fork
       * point and leaves what both sides changed differently for a person, rather than a rebase,
       * whose rounds can only settle a conflict by rule. A clone with no branch checked out, or no
       * `branch.json`, cannot name the ref the merge publishes, so it stays behind.
       */
      const takeBaseByMerge = async (): Promise<BranchRebaseOutcome> => {
        if (commitArgs === null) {
          const reason =
            `the base conflicts with this clone's work, and the clone has no branch checked out, ` +
            `or no branch.json, to merge it into`
          workerLogWarn(`  Skipping ${branchDir}: ${reason}`)
          await recordRebaseFailure(ctx, branchPath, branchDir, reason)
          return { kind: 'failed', error: reason }
        }
        const outcome = await mergeIntoBranch(ctx, commitArgs, {
          head,
          other: fetchedBaseTip,
          message: `Merge ${ctx.baseBranch} into ${branchRef}`,
          fromGitHub: false,
        })
        if (outcome.kind === 'blocked') {
          return recordBlocked(ctx, branchDir, branchPath, branchRef, outcome.reason)
        }
        if (outcome.kind !== 'merged') {
          if (!(await lockCompromised())) return { kind: 'none' }
          workerLogWarn(
            `  Skipping ${branchDir}: a lock it held was lost mid-merge (retrying next cycle)`,
          )
          return { kind: 'skippedLocked' }
        }
        probe.keptEntries = outcome.keptEntries
        await clearRebaseFailure(ctx, branchPath, branchRef, { latestChangesWaiting: undefined })
        return { kind: 'rebased' }
      }
      if (commitArgs !== null && (cannotReplay || unpushed || aheadOfPublished)) {
        return await takeBaseByMerge()
      }
      // A rebase only where it takes in exactly what a merge would, with nothing for a person: git
      // conflicts nowhere, and the field merge decides no file otherwise than git does.
      if (
        commitArgs !== null &&
        !mergesAsGitDoes(
          await planMerge(branchGit, branchPath, {
            head,
            other: fetchedBaseTip,
            contentRoot: ctx.contentRoot,
            timeoutMs: ctx.taskTimeoutMs,
          }),
        )
      ) {
        return await takeBaseByMerge()
      }

      workerLog(`Rebasing ${branchDir} (${behindCount} commits behind)...`)

      // Read BOTH sides before rewriting anything: the arming guard after the
      // rebase compares what remote.git published against what this clone is
      // about to rebase away, and the clone's pre-rebase tip is exactly what
      // the rebase makes unreadable.
      const preRebaseHead = head
      const publishedSha = published
      await assertNoIncomingSubmodules(branchGit, branchPath, preRebaseHead, fetchedBaseTip)
      // A branch whose own commits touch this state merges instead (`cannotReplay`) where it can.
      const refused = await refuseIncomingCanopyState(branchGit, preRebaseHead, fetchedBaseTip)
      if (refused) return recordBlocked(ctx, branchDir, branchPath, branchRef, refused)

      if (await lockCompromised()) {
        workerLogWarn(`  Skipping ${branchDir}: a lock it held was lost (retrying next cycle)`)
        return { kind: 'skippedLocked' }
      }
      if (canPublish) {
        const marker = { branch: branchRef, tip: preRebaseHead, onto: fetchedBaseTip }
        await writeRebaseMarker(branchPath, marker)
      }
      const { completed, conflicted, failureReason } = await runRebaseRounds(
        ctx,
        branchGit,
        branchDir,
        branchPath,
        branchRef,
        preRebaseHead,
        fetchedBaseTip,
        lockCompromised,
      )

      // The tip the rebase made, read before anything else awaits: past a lost lock a commit can
      // land on it, and only this tip may be published as the rewrite.
      const rebasedHead = (await branchGit.revparse(['HEAD'])).trim()

      // Outside the round loop's try/catch, so a throwing test hook can
      // never be misread as a rebase error.
      if (completed) await ctx.afterRebaseCompletedForTesting()

      // [SYNC-C1] A lost lock is a RETRY, not a rebase failure: nothing is
      // wrong with the branch, we simply can no longer prove we were the only
      // writer. Handled ahead of the `!completed` block so it never records a
      // user-visible rebaseFailure or lands in `failed[]`.
      //
      // ONLY when the rebase did not complete, or another run has since dealt
      // with it, which its own marker being gone says. Bailing out of any other
      // COMPLETED rebase is worse than useless: the history is already rewritten
      // (so `--abort` is a no-op), and skipping the completion path below strands
      // three things the next cycle never redoes, because a caught-up branch
      // short-circuits at the `behindCount === 0` check above -- the [SYNC-H1]
      // `markHistoryRewritten` marker (without which the editor's next submit
      // is rejected non-fast-forward and mis-diagnosed as another deployment),
      // the content-cache invalidation for a tree that DID change, and the
      // conflictStatus save. That turns a transient lock compromise into a
      // permanently wedged published branch.
      //
      // Nor does bailing protect a racing save: a rebase replays committed history, and a
      // save is uncommitted working-tree state. So when it completed, log the lost exclusivity
      // loudly and finish.
      if (!completed && (await lockCompromised())) {
        workerLogWarn(
          `  Skipping ${branchDir}: a lock it held was compromised mid-rebase (retrying next cycle)`,
        )
        return { kind: 'skippedLocked' }
      }
      if (await lockCompromised()) {
        if (canPublish && (await readRebaseMarker(branchPath))?.tip !== preRebaseHead) {
          workerLogWarn(`  Skipping ${branchDir}: a lock was lost, and another run took over`)
          return { kind: 'skippedLocked' }
        }
        workerLogWarn(
          `  A lock held for ${branchDir} was compromised, but its rebase had already completed -- finishing the sync (history is rewritten; skipping now would strand the history-rewrite marker and wedge the branch)`,
        )
      }

      if (conflicted) {
        if (await isRebaseInProgress(branchPath)) {
          throw new Error('git could not abort the rebase, so the base cannot be merged instead')
        }
        return await takeBaseByMerge()
      }

      if (!completed) {
        // failureReason is only set on the "unexpected error" break above;
        // MAX_REBASE_ROUNDS exhaustion is a distinct exit with no message of
        // its own, so the warn text must not conflate the two.
        workerLogWarn(
          failureReason !== undefined
            ? `  Rebase of ${branchDir} aborted due to unexpected error: ${failureReason}`
            : `  Rebase of ${branchDir} did not complete within ${MAX_REBASE_ROUNDS} rounds, aborting`,
        )
        await abortRebase(branchGit, branchPath).catch(() => {})
        const rebaseFailureMessage =
          failureReason ?? `did not complete within ${MAX_REBASE_ROUNDS} rounds`
        // [REDACT] failed[] folds into worker-status.json's lastGitSync.failed,
        // served to the browser -- failureReason can be an arbitrary git error
        // message that embeds the bot token.
        const redactedRebaseFailureMessage = redactCredentials(rebaseFailureMessage)
        // Record ONCE here for the "!completed" exit: the unexpected-error
        // break above always falls through to this block, so recording at the
        // break itself would double-record. The outer catch below is the only
        // other record site, covering a disjoint failure class -- errors
        // outside the round loop, e.g. fetch/rev-list failures.
        await recordRebaseFailure(ctx, branchPath, branchDir, redactedRebaseFailureMessage)
        return { kind: 'failed', error: redactedRebaseFailureMessage }
      }

      // The rebase rewrote the clone's working tree — mark ContentStore ID
      // indexes rooted here stale so lookups rebuild from disk, in this process
      // and (via the on-disk generation marker) in the Lambda containers
      // sharing this filesystem.
      await invalidateBranchContentCaches(branchPath)

      probe.keptEntries = 0
      workerLog(`  Rebased ${branchDir} successfully`)
      // Recorded only on a branch.json that still names the branch this cycle read. The cycle
      // completed, so any prior failure record goes, whatever conflicts stay on record.
      await meta.update((existing) =>
        existing !== null && existing.branch.name === metaFile?.branch.name
          ? {
              branch: {
                conflictStatus:
                  (existing.branch.conflictFiles?.length ?? 0) > 0 ? 'conflicts-detected' : 'clean',
                rebaseFailure: undefined,
                latestChangesWaiting: undefined,
              },
            }
          : null,
      )
      didRebase = true

      const carried = await carryForwardRewrittenHistory(ctx, {
        branchPath,
        branchDir,
        branchRef,
        publishedSha,
        preRebaseHead,
        rebasedHead,
        gatewayPolicy,
      })
      // Past a lost lock, the marker can be another run's by now.
      const isOurs = (await readRebaseMarker(branchPath))?.tip === preRebaseHead
      if (carried.kind !== 'failed' && isOurs) await clearRebaseMarker(branchPath)

      return { kind: 'rebased' }
    } finally {
      // Last resort against leaving this clone mid-rebase, on any exit path,
      // including an unexpected throw from any git step above.
      //
      // It must live HERE rather than in the outer catch: that catch runs AFTER
      // this finally has released the content-write lock, so aborting there
      // would hard-reset a working tree an editor's save could already be
      // racing -- precisely the [SYNC-C1] hazard the lock exists to prevent.
      // Where it was lost mid-hold, a writer may be live, so the next cycle's
      // recovery, which copies what it saved, deals with the rebase instead.
      //
      // Guarded on actual rebase state, so the happy path and the early returns
      // cost one stat and do nothing.
      try {
        if ((await isRebaseInProgress(branchPath)) && !(await lockCompromised())) {
          workerLogWarn(
            `  ${branchDir}: rebase still in progress on exit -- aborting so the clone is not left wedged`,
          )
          await abortRebase(branchGit, branchPath)
        }
      } catch (abortErr: unknown) {
        // Best effort: the next cycle's recovery check retries this.
        workerLogWarn(
          `  Failed to abort in-progress rebase for ${branchDir}: ${getErrorMessage(abortErr)}`,
        )
      }

      // [SYNC-C1] Released on EVERY exit -- the early returns above, a throw
      // into the outer catch, and the happy path alike. A stranded lock would
      // wedge every write to this branch until it went stale.
      await releaseContentLock().catch((releaseErr: unknown) => {
        workerLogWarn(
          `  Failed to release content-write lock for ${branchDir}: ${getErrorMessage(releaseErr)}`,
        )
      })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    workerLogWarn(`  Failed to sync ${branchDir}: ${message}`)
    // [REDACT] Same rationale as the `if (!completed)` site above: this catches
    // fetch/rev-list/unexpected errors, whose message can embed the bot token.
    const redactedMessage = describeForStatus(err)
    // Second and only other record site -- see the `if (!completed)` block
    // above for why the two are disjoint.
    await recordRebaseFailure(ctx, branchPath, branchDir, redactedMessage)
    return { kind: 'failed', error: redactedMessage, rebased: didRebase }
  }
}
