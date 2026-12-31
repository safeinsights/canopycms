import path from 'node:path'

import type { SimpleGit } from 'simple-git'

import {
  BranchMetadataFileManager,
  awaitsSubmitRetry,
  getBranchMetadataFileManager,
  type BranchMetadataFile,
} from '../branch-metadata'
import { CommentStore } from '../comment-store'
import { invalidateBranchContentCaches } from '../content-index-generation'
import { GITHUB_TRACKING_REF_PREFIX } from '../git-manager'
import {
  MergeConflictStore,
  MergeConflictsFileMalformedError,
  conflictFilesOf,
  withFoundConflicts,
  withRemappedItemKeys,
  withoutMergesGone,
  type MergeConflictEntry,
  type MergeConflictState,
} from '../merge-conflicts'
import { SYNC_PR_COMMENTS_ACTION } from '../pr-comments'
import { enqueueTask } from '../task-queue/cms-task-queue'
import type { BranchMetadata } from '../types'
import { getErrorMessage } from '../utils/error'
import { filePathExists } from '../utils/fs'
import { isCanopyInternalPath } from '../utils/git'
import {
  MERGE_MARKER,
  clearSyncMarker,
  readSyncMarker,
  writeSyncMarker,
  type SyncMarker,
} from '../utils/sync-marker'
import { publishesBranch, type BranchPolicyDescription } from './branch-policy'
import {
  buildRekey,
  commitMerge,
  commitsApart,
  contains,
  holdsCommit,
  isCleanMergeOf,
  planMerge,
  publishPlainToLocalRemote,
  type BuiltMerge,
} from './branch-merge'
import { listPaths, readIncomingCanopyState, writtenCanopyStateReason } from './canopy-state'
import { enqueueGitHubPush, readPublishedSha, recordSeenOnGitHub } from './history-rewrite'
import { workerLog, workerLogWarn } from './log'
import { decidePublish } from './publish-decision'
import { FreshGitLockError, recoverUpdate } from './rebase-recovery'
import {
  SHARED_REPO_STATUS_ARGS,
  assertNoIncomingSubmodules,
  fetchFromRemoteGit,
} from './shared-repo-git'
import type { WorkerContext } from './worker-context'

/**
 * Commits that reach a branch on GitHub without passing through its clone: Update branch, a
 * maintainer's fix, or a push this worker made. `reconcileTrackedBranches` fast-forwards
 * `remote.git` to them, but branch clones never fetch their own branch, so without this step the
 * clone's next rebase or commit diverges from `remote.git` and every submit after that is refused.
 *
 * Brings them in once per cycle for every branch this deployment has published, in every status
 * but archived, under the provisioning and content-write locks the caller holds, ahead of the rebase.
 * It never forces anything: a clone behind GitHub fast-forwards, and a clone with commits GitHub
 * lacks gets a real merge (branch-merge.ts), which keeps every commit on both sides.
 *
 * Two commits are compared. `remote.git`'s head is what the clone must contain for its next push,
 * and it stays behind GitHub only while a head is diverged; GitHub's tip, from this cycle's fetch,
 * is the one a diverged head is reconciled against.
 *
 * A merge commit in a branch's history, or a commit touching canopycms state, is why the rebase
 * loop merges base into it rather than rebasing (rebase.ts): `git rebase` drops merge commits, and
 * with them whatever they settled, and replays commits over the live files.
 */
export type GitHubCommitsContext = Pick<
  WorkerContext,
  | 'baseBranch'
  | 'contentBranchesPath'
  | 'contentRoot'
  | 'remoteGitPath'
  | 'taskDir'
  | 'taskTimeoutMs'
  | 'ensureStatusReport'
>

/** GitHub's branches as a sync cycle's fetch reported them, and when that fetch began. */
export interface GitHubSnapshot {
  tips: ReadonlyMap<string, string>
  fetchedAt: number
}

export type GitHubCommitsOutcome =
  /** GitHub's commits are in the clone, or there are none to bring in. */
  | { kind: 'in-step' }
  /** Looked at again next cycle. Nothing else in this cycle may move the branch. */
  | { kind: 'wait' }
  /**
   * `remote.git` holds commits GitHub lacks, whose push failed for good. A rebase would replace
   * commits GitHub never received, so the base comes in by a merge, which keeps them.
   */
  | { kind: 'unpushed' }
  /**
   * A merge landed. A rebase now would replace a merge GitHub has not received. `keptEntries`
   * counts the entries with a conflict it left for a person.
   */
  | { kind: 'merged'; keptEntries: number }
  /** Left as it is until a person acts. `reason` says what to do. */
  | { kind: 'blocked'; reason: string }

export interface GitHubCommitsArgs {
  git: SimpleGit
  branchPath: string
  branchDir: string
  branchRef: string
  metaFile: BranchMetadataFile
  gitHub: GitHubSnapshot | undefined
  /** Whether the working tree holds saves, which only a fast-forward can pass. */
  dirty: boolean
  gatewayPolicy: BranchPolicyDescription | undefined
  /** Whether a lock the caller holds was lost; checked before each step that moves a ref. */
  lockLost: () => Promise<boolean>
}

export const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/

/** Why a push was refused while a rewrite stands (task-runner.ts); editors read it as a failed sync. */
export const REWRITTEN_PUSH_REFUSAL =
  "This branch was changed on GitHub in a way CanopyCMS can't combine with the work here, so nothing was pushed. Nothing is lost."

/** A rewrite recorded on `branch`, naming a commit or not, refuses every push (task-runner.ts). */
export const refusesPushAsRewritten = (
  branch: Pick<BranchMetadata, 'rewrittenOnGitHub'>,
): boolean => branch.rewrittenOnGitHub !== undefined

/** Why a push was refused before any sync had seen the rewrite (task-runner.ts). */
export const SEEN_COMMIT_GONE_PUSH_REFUSAL =
  'A commit this branch had on GitHub is no longer there, so nothing was pushed. Nothing is lost.'

/**
 * What clears a rewrite: the flag, and the refusal's text, which would go on saying the work can't
 * be combined. The failed sync it left goes too, unless {@link awaitsSubmitRetry}.
 */
export function rewriteCleared(branch: BranchMetadata): Partial<BranchMetadata> {
  const reason = branch.syncFailureReason
  if (
    !reason?.includes(REWRITTEN_PUSH_REFUSAL) &&
    !reason?.includes(SEEN_COMMIT_GONE_PUSH_REFUSAL)
  ) {
    return { rewrittenOnGitHub: undefined }
  }
  return awaitsSubmitRetry(branch)
    ? { rewrittenOnGitHub: undefined, syncFailureReason: undefined }
    : { rewrittenOnGitHub: undefined, syncStatus: 'synced', syncFailureReason: undefined }
}

/** A branch this deployment put on GitHub. Any other GitHub branch of that name is not its own. */
export function isPublished({ branch }: BranchMetadataFile): boolean {
  return branch.pushedToGitHubAt !== undefined || branch.pullRequestNumber !== undefined
}

/**
 * Fast-forward the clone to the merge this worker was landing, when `remote.git` holds it on top of
 * the clone, as a crash or a lost lock between publishing it and moving the clone leaves it,
 * whether or not the branch is on GitHub. Resolves why it stopped, or null when there was nothing
 * to catch up with or it caught up.
 */
export async function catchUpWithPublished(
  ctx: GitHubCommitsContext,
  args: GitHubCommitsArgs,
): Promise<GitHubCommitsOutcome | null> {
  const { git, branchPath, branchRef } = args
  const published = await readPublishedSha(ctx, branchRef)
  if (published === null) return null
  // Only the merge this worker stamped as landing: `remote.git` can also hold a same-named branch,
  // or a reviewer's commit, that it never wrote, which other steps judge.
  const landing = await new MergeConflictStore(branchPath).read().then(
    (record) => record?.landing?.mergeSha,
    () => undefined,
  )
  if (landing !== published) return null
  const head = (await git.revparse(['HEAD'])).trim()
  if (published === head) return null
  if (!(await holdsCommit(git, published))) {
    await fetchFromRemoteGit(git, ctx.remoteGitPath, `refs/heads/${branchRef}`)
  }
  const parents = (
    await git.raw(['rev-list', '--parents', '-n', '1', '--end-of-options', published])
  )
    .trim()
    .split(' ')
  // A merge built on the clone's head, or a re-key built on GitHub's commits past it.
  const builtOnHead = parents.length === 3 && parents[1] === head
  const rekeyPastHead = parents.length === 2 && (await contains(git, published, head))
  if (!builtOnHead && !rekeyPastHead) return null
  return fastForward(ctx, args, head, published)
}

/** Bring GitHub's commits into the clone. Throws what git throws; the caller records it. */
export async function bringInGitHubCommits(
  ctx: GitHubCommitsContext,
  args: GitHubCommitsArgs,
): Promise<GitHubCommitsOutcome> {
  const { git, branchRef, metaFile, dirty, gatewayPolicy } = args
  const { branch } = metaFile
  // A branch.json naming another ref is that branch's, which shares this directory's name.
  if (branch.name !== branchRef) return { kind: 'in-step' }

  const gitHubTip = args.gitHub?.tips.get(branchRef)
  // No GitHub branch leaves nothing a push could restore. Ahead of `isPublished`: withdrawing drops
  // a closed PR's number, which can be all that marked the branch published.
  if (args.gitHub !== undefined && gitHubTip === undefined && refusesPushAsRewritten(branch)) {
    await clearRewritten(ctx, args)
  }
  if (!isPublished(metaFile)) return { kind: 'in-step' }
  const published = await readPublishedSha(ctx, branchRef)
  const tip = gitHubTip ?? published
  if (tip === null) return { kind: 'in-step' }
  let head = (await git.revparse(['HEAD'])).trim()
  if (tip === head && (published === null || published === head)) {
    await recordGitHubTip(ctx, args, tip)
    return { kind: 'in-step' }
  }

  // Holding base keeps content the serving editor has no schema for out of every clone, and a
  // merge of base on GitHub would carry it in here.
  if (ctx.ensureStatusReport().baseHold) return { kind: 'wait' }

  if (published !== null && published !== head) {
    await fetchFromRemoteGit(git, ctx.remoteGitPath, `refs/heads/${branchRef}`)
  }
  if (tip !== head && tip !== published) {
    await fetchFromRemoteGit(git, ctx.remoteGitPath, `${GITHUB_TRACKING_REF_PREFIX}${branchRef}`)
  }

  // First, before any step reads this tip as commits to take in or a push to make: both would
  // restore what someone removed.
  let rewriteResolved = false
  if (args.gitHub !== undefined && gitHubTip !== undefined) {
    // Unreadable means the tip's objects did not reach this clone, which says nothing about GitHub.
    if (!(await holdsCommit(git, tip))) return { kind: 'wait' }
    const lastSeen = await rewrittenFrom(args, tip, head, published)
    if (lastSeen !== null) {
      return (await pushedSinceFetch(args, args.gitHub.fetchedAt))
        ? { kind: 'wait' }
        : blockAsRewritten(ctx, args, lastSeen)
    }
    if (branch.rewrittenOnGitHub !== undefined) {
      await clearRewritten(ctx, args)
      rewriteResolved = true
    }
  }

  // A crash after a merge reached remote.git leaves the clone behind it, like any fast-forward
  // reconcile made, and the check above has ruled out a head GitHub dropped. Taken first, so a merge
  // below builds on remote.git's head whenever it can.
  if (published !== null && published !== head) {
    if ((await commitsApart(git, head, published)).onlyA === 0) {
      // GitHub's commits, which reconcile moved `remote.git` to, come in re-keyed where they need it.
      if (gitHubTip === published) {
        const rekeyed = await rekeyTakenIn(ctx, args, head, published)
        if (rekeyed) return rekeyed
      }
      const stopped = await fastForward(ctx, args, head, published)
      if (stopped) return stopped
      head = published
    }
  }

  if (tip !== head) {
    const { onlyA, onlyB } = await commitsApart(git, head, tip)
    if (onlyB > 0 && onlyA === 0) {
      // Reconcile didn't take this tip in. The clone stays level with `remote.git`, or the next
      // force-push would find a commit in the clone that neither the record nor `remote.git` names.
      if (gitHubTip !== undefined && published !== null && published !== tip) {
        return { kind: 'wait' }
      }
      const stopped = await fastForward(ctx, args, head, tip)
      if (stopped) return stopped
      head = tip
    } else if (onlyB > 0) {
      // The worker's own rewrite with its push still on the way: GitHub stands at the commit it
      // replaced, and history-rewrite.ts completes that hop.
      if (branch.historyRewrittenFrom === tip) {
        if (rewriteResolved) await enqueueGitHubPush(ctx, branchRef, gatewayPolicy)
        return { kind: 'in-step' }
      }
      if (dirty) return { kind: 'wait' }
      // Nothing it made could reach GitHub, and each base move would make another.
      if (gatewayPolicy && !publishesBranch(gatewayPolicy, branchRef)) return { kind: 'in-step' }
      return mergeIntoBranch(ctx, args, {
        head,
        other: tip,
        message: `Merge commits from GitHub into ${branchRef}`,
        fromGitHub: true,
      })
    }
  }

  await recordGitHubTip(ctx, args, tip)

  // A merge or a submit that reached remote.git with no GitHub push queued, as after a crash
  // between the two. A rebase now would strand the push, which leases on a commit GitHub never
  // held, and read as a rewrite on GitHub once it failed. So the branch waits for the push, or takes
  // the base by a merge when the push failed for good, which isn't queued again unless a cleared
  // rewrite was all that stopped it: a new attempt would fail the same way every cycle.
  if (
    gitHubTip !== undefined &&
    published !== null &&
    published !== tip &&
    (!gatewayPolicy || publishesBranch(gatewayPolicy, branchRef)) &&
    (await contains(git, published, tip))
  ) {
    if (branch.syncStatus === 'sync-failed' && !rewriteResolved) return { kind: 'unpushed' }
    await enqueueGitHubPush(ctx, branchRef, gatewayPolicy)
    return { kind: 'wait' }
  }
  return { kind: 'in-step' }
}

/**
 * Whether the task loop pushed this branch after the cycle's fetch began, which makes the cycle's
 * tip old news rather than a rewrite. Read fresh: the caller's metadata is from the cycle's start.
 */
async function pushedSinceFetch(
  { branchPath }: GitHubCommitsArgs,
  fetchedAt: number,
): Promise<boolean> {
  const pushedAt = (await BranchMetadataFileManager.loadOnly(branchPath))?.branch.pushedToGitHubAt
  return pushedAt !== undefined && Date.parse(pushedAt) >= fetchedAt
}

/**
 * The commit a rewrite on GitHub removed, or null. A commit removed on GitHub stays removed: its
 * clone and `remote.git` may still hold it, and nothing here may put it back. Any commit GitHub is
 * known to hold counts: the last tip seen, and the commit a pending rewrite of the worker's own
 * replaced, since GitHub stays there until that push lands. A tip holding everything the clone and
 * `remote.git` hold has nothing to restore, whatever the record says. A commit in neither was
 * never taken in, so `remote.git`'s head has to be part of that test: the clone can lag it for a
 * cycle, and the fast-forward below would then bring back what GitHub dropped. A standing marker
 * naming no commit, as repair leaves one, has nothing to compare, so it stands until that last test
 * passes: its own value is returned.
 */
async function rewrittenFrom(
  { git, metaFile }: GitHubCommitsArgs,
  tip: string,
  head: string,
  published: string | null,
): Promise<string | null> {
  const { lastGitHubTip, historyRewrittenFrom, rewrittenOnGitHub } = metaFile.branch
  // A branch with no record yet: a `remote.git` head the clone lags, diverged from GitHub, is a
  // commit reconcile took in before a force-push, barring a crash mid-merge on that first cycle.
  const unrecorded =
    lastGitHubTip === undefined &&
    published !== null &&
    published !== head &&
    (await contains(git, published, head)) &&
    !(await contains(git, published, tip))
      ? published
      : undefined
  // The marker first: what is named here must be a commit GitHub really held, and a rewrite's
  // stamp may not have reached it yet.
  // A marker naming a commit names one GitHub held, so its return there resolves it too.
  const known = [historyRewrittenFrom, lastGitHubTip ?? unrecorded, rewrittenOnGitHub].filter(
    (sha): sha is string => sha !== undefined && COMMIT_ID.test(sha),
  )
  if (known.length === 0 && rewrittenOnGitHub === undefined) return null
  if (
    (await contains(git, tip, head)) &&
    (published === null || (await contains(git, tip, published)))
  ) {
    return null
  }
  for (const sha of known) if (await contains(git, tip, sha)) return null
  // Git says a commit is missing when a pack it lives in can't be read, so only a full read of the
  // tip's history makes "not contained" an answer.
  const walked = await git.raw(['rev-list', '--count', '--end-of-options', tip])
  if (walked.trim() === '') throw new Error(`No answer reading the history of ${tip}`)
  return known[0] ?? rewrittenOnGitHub ?? null
}

/** Record the rewrite, which refuses pushes (task-runner.ts) for as long as it stands. */
async function blockAsRewritten(
  ctx: GitHubCommitsContext,
  { branchPath, branchRef, metaFile }: GitHubCommitsArgs,
  lastSeen: string,
): Promise<GitHubCommitsOutcome> {
  if (metaFile.branch.rewrittenOnGitHub !== lastSeen) {
    await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).saveIf(
      { branch: { rewrittenOnGitHub: lastSeen } },
      (current) => current?.branch.name === branchRef,
    )
  }
  return {
    kind: 'blocked',
    reason: COMMIT_ID.test(lastSeen)
      ? `GitHub's ${branchRef} no longer contains ${lastSeen}, the last commit this deployment saw ` +
        `there: it was force-pushed or rewritten. Nothing was merged or pushed, so the rewrite ` +
        `stands, and this branch's changes cannot reach GitHub. To continue, a developer merges ` +
        `that commit back into the branch on GitHub.`
      : `CanopyCMS can't confirm that GitHub's ${branchRef} holds this branch's commits, as its ` +
        `record of that branch was lost, so nothing was merged or pushed. To continue, a ` +
        `developer merges this branch's commits into the branch on GitHub. If they exist only ` +
        `here, delete the branch on GitHub instead: with no pull request recorded, the next sync ` +
        `clears this; with one, withdraw the branch once CanopyCMS has seen that pull request ` +
        `closed. A branch being edited with a pull request still recorded needs an admin to ` +
        `remove rewrittenOnGitHub from its branch.json by hand.`,
  }
}

async function clearRewritten(
  ctx: GitHubCommitsContext,
  { branchPath, branchRef }: GitHubCommitsArgs,
): Promise<void> {
  await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update((current) =>
    current?.branch.name === branchRef ? { branch: rewriteCleared(current.branch) } : null,
  )
}

/**
 * What stops `to` entering this clone, or null. `.git/info/exclude` hides canopycms's own state, and
 * git overwrites an ignored file without asking, so a commit that changes it would replace the live
 * branch.json and comments. A deletion counts: taken in, it would delete the live file, and
 * untracking it first leaves the branch holding a commit that does.
 */
async function refuseIncoming(
  { git, branchPath }: GitHubCommitsArgs,
  from: string,
  to: string,
): Promise<GitHubCommitsOutcome | null> {
  await assertNoIncomingSubmodules(git, branchPath, from, to)
  const { written, deleted } = await readIncomingCanopyState(git, from, to)
  if (written.length > 0) return { kind: 'blocked', reason: writtenCanopyStateReason(written) }
  if (deleted.length > 0) {
    return {
      kind: 'blocked',
      reason:
        `Commits coming into this branch stop tracking canopycms state this clone still tracks ` +
        `(${listPaths(deleted)}). Nothing was brought in; the clone needs manual repair.`,
    }
  }
  return null
}

/**
 * Move the clone to `to`, or say why it did not. Saves that touch a file the commits change make
 * git refuse before it writes anything, and those commits wait for the submit that commits them.
 * Any other failure throws: the message is git's, in the C locale `sharedRepoGit` pins.
 */
async function fastForward(
  ctx: GitHubCommitsContext,
  args: GitHubCommitsArgs,
  from: string,
  to: string,
): Promise<GitHubCommitsOutcome | null> {
  const { git, branchPath, branchDir, lockLost } = args
  const refused = await refuseIncoming(args, from, to)
  if (refused) return refused
  if (await lockLost()) return { kind: 'wait' }
  if (await changesWhatWasReviewed(ctx, args, from, to)) await returnToReview(ctx, args)
  try {
    await moveClone(args, to)
  } catch (err) {
    if (!overwritesSaves(err)) throw err
    workerLog(`  ${branchDir}: local changes overlap commits from GitHub, which wait for a submit`)
    return { kind: 'wait' }
  }
  workerLog(`  ${branchDir}: brought in commits from GitHub (now at ${to.slice(0, 7)})`)
  // A merge this worker was landing, which the clone now holds, has landed.
  const landing = await new MergeConflictStore(branchPath).read().then(
    (record) => record?.landing?.mergeSha,
    () => undefined,
  )
  if (landing !== undefined && (await contains(git, to, landing))) {
    await landed(ctx, args, landing).catch((err: unknown) =>
      workerLogWarn(
        `  ${branchDir}: what a merge kept is noted on the next cycle: ${getErrorMessage(err)}`,
      ),
    )
  }
  return null
}

/**
 * GitHub's commits brought in under the item keys a field merge gives, where a merge among them
 * left an item under a key that names another item (branch-merge.ts `buildRekey`): one commit on
 * `tip`, recorded, published and moved to in {@link mergeIntoBranch}'s order, its remaps moving the
 * branch's comment threads once it lands. Null, for the caller to fast-forward to `tip` as git
 * keyed it, where no item needs a new key, where the commit could not be published (gateway policy,
 * {@link decidePublish}, a `remote.git` head it doesn't contain), or where the clone's saves would
 * keep the clone from moving to it ({@link savesMeet}).
 */
async function rekeyTakenIn(
  ctx: GitHubCommitsContext,
  args: GitHubCommitsArgs,
  head: string,
  tip: string,
): Promise<GitHubCommitsOutcome | null> {
  const { git, branchPath, branchDir, branchRef, gatewayPolicy, lockLost } = args
  if (gatewayPolicy && !publishesBranch(gatewayPolicy, branchRef)) return null
  const published = await readPublishedSha(ctx, branchRef)
  if ((await decidePublish(git, { head, published })).kind !== 'publish') return null
  const built = await rekeyOf(ctx, args, head, tip)
  if (built === null) return null
  const { sha } = built
  // A re-key the clone can't move to stays unpublished; the commits come in once the saves do.
  if (args.dirty && (await savesMeet(git, head, sha)).length > 0) return null
  if (published !== null && !(await contains(git, sha, published))) return null
  const refused = await refuseIncoming(args, head, sha)
  if (refused) return refused
  if (await lockLost()) return { kind: 'wait' }
  // Judged on content: the commit changes item keys only, which `isCleanMergeOf` sets aside.
  if (await changesWhatWasReviewed(ctx, args, head, sha)) await returnToReview(ctx, args)
  await recordMerge(ctx, args, built, { head, also: tip, fromGitHub: true })
  if (await lockLost()) return { kind: 'wait' }
  await recordSeenOnGitHub(ctx, branchRef, tip)
  if (!(await publishPlainToLocalRemote(ctx, branchPath, branchRef, sha))) return { kind: 'wait' }
  await enqueueGitHubPush(ctx, branchRef, gatewayPolicy)
  if (await lockLost()) return { kind: 'wait' }
  try {
    await moveClone(args, sha)
  } catch (err) {
    if (!overwritesSaves(err)) throw err
    // Unreached: `savesMeet` looked under the content-write lock this cycle still holds.
    workerLog(`  ${branchDir}: local changes overlap commits from GitHub, which wait for a submit`)
    return { kind: 'wait' }
  }
  await landed(ctx, args, sha).catch((err: unknown) =>
    workerLogWarn(
      `  ${branchDir}: what this re-key moves is noted on the next cycle: ${getErrorMessage(err)}`,
    ),
  )
  await recordGitHubTip(ctx, args, tip)
  workerLog(
    `  ${branchDir}: brought in commits from GitHub, with the items its merges brought in keyed anew (now at ${sha.slice(0, 7)})`,
  )
  return { kind: 'merged', keptEntries: 0 }
}

/** {@link buildRekey} on GitHub's commits from `head` to `tip`, or null when none needs a new key. */
function rekeyOf(
  ctx: GitHubCommitsContext,
  { git, branchPath, branchRef }: GitHubCommitsArgs,
  head: string,
  tip: string,
  unchangedIn?: { head: string; since: string },
): Promise<BuiltMerge | null> {
  return buildRekey(git, branchPath, {
    from: head,
    tip,
    contentRoot: ctx.contentRoot,
    timeoutMs: ctx.taskTimeoutMs,
    message: `Key the items that merges on GitHub brought into ${branchRef}`,
    ...(unchangedIn && { unchangedIn }),
  })
}

/**
 * The clone's saves (changes, deletions, new files) at a path `from..to` changes, or above or under
 * one: the clone can't move to `to` until they are committed, and that commit merges against
 * `from`'s keys.
 */
async function savesMeet(git: SimpleGit, from: string, to: string): Promise<string[]> {
  const saved = new Set(
    (await git.status([...SHARED_REPO_STATUS_ARGS])).files
      .flatMap((f) => (f.from ? [f.path, f.from] : [f.path]))
      .filter((file) => !isCanopyInternalPath(file)),
  )
  if (saved.size === 0) return []
  const changed = new Set(
    (await git.raw(['diff-tree', '-r', '-z', '--name-only', '--end-of-options', from, to]))
      .split('\0')
      .filter(Boolean),
  )
  const above = (file: string) =>
    file.split('/').flatMap((_, i, parts) => (i === 0 ? [] : [parts.slice(0, i).join('/')]))
  const aboveChanged = new Set([...changed].flatMap(above))
  return [...saved].filter(
    (file) =>
      changed.has(file) || aboveChanged.has(file) || above(file).some((dir) => changed.has(dir)),
  )
}

/** A move of the clone refused for saves it would overwrite. */
class SavesInTheWay extends Error {}

/** Git's refusals over files in the way, ahead of its first write. */
const REFUSED_FOR_FILES = /would be overwritten|would lose untracked files|unmerged files/
/** Its refusal over other work left open, ahead of its first write too: no submit ends that. */
const REFUSED_FOR_OPEN_WORK = /(MERGE|CHERRY_PICK)_HEAD exists/
/** Git's message for an index another git has locked, ahead of its first write too. */
const REFUSED_FOR_LOCK = /index\.lock': File exists/

/** Whether `err` is a move refused for the clone's saves: {@link moveClone}'s refusal, or git's own. */
const overwritesSaves = (err: unknown): boolean =>
  err instanceof SavesInTheWay || REFUSED_FOR_FILES.test(getErrorMessage(err))

/**
 * Fast-forward the clone to `to`. The caches' markers move after it, as for any bulk mutation, and
 * before it too: nothing repairs a marker lost after the move, as the next cycle sees a clone in
 * step, and the earlier bump leaves only a read racing the move able to stamp the old tree.
 *
 * Refused while a save meets what the move changes ({@link SavesInTheWay}), until it is submitted.
 * Git refuses most of these itself, but writes a deleted file back; and the recovery of a move cut
 * off (rebase-recovery.ts), which the marker written here asks for, takes any such save for one made
 * since. A git that fails part-way leaves the same half-moved tree, so it is recovered at once.
 */
async function moveClone(
  { git, branchPath, branchDir, branchRef, lockLost }: GitHubCommitsArgs,
  to: string,
): Promise<void> {
  const tip = (await git.revparse(['HEAD'])).trim()
  const met = await savesMeet(git, tip, to)
  if (met.length > 0) throw new SavesInTheWay(`saves are in the way: ${listPaths(met)}`)
  // A marker beside a merge begun by hand would have the recovery end that merge too.
  if (await filePathExists(path.join(branchPath, '.git', 'MERGE_HEAD'))) {
    throw new Error(
      'a merge begun by hand in this clone is unfinished (.git/MERGE_HEAD exists), so no commits can come in. ' +
        'Finish it, or end it with `git merge --abort`',
    )
  }
  await invalidateBranchContentCaches(branchPath)
  const marker: SyncMarker = { branch: branchRef, tip, onto: to }
  await writeSyncMarker(branchPath, MERGE_MARKER, marker)
  try {
    await git.raw(['merge', '--ff-only', '--end-of-options', to])
    await clearMergeMarker(branchPath, marker)
  } catch (err) {
    const message = getErrorMessage(err)
    if (REFUSED_FOR_FILES.test(message) || REFUSED_FOR_OPEN_WORK.test(message)) {
      await clearMergeMarker(branchPath, marker)
      throw err
    }
    // Over a lock git wrote nothing either, but one that a killed git left goes only this way.
    await recoverUpdate(git, branchPath, async () => !(await lockLost())).catch(
      async (recoverErr: unknown) => {
        if (REFUSED_FOR_LOCK.test(message) && recoverErr instanceof FreshGitLockError) {
          return clearMergeMarker(branchPath, marker)
        }
        workerLogWarn(
          `  ${branchDir}: left half moved for the next sync to recover: ${getErrorMessage(recoverErr)}`,
        )
      },
    )
    throw err
  } finally {
    await invalidateBranchContentCaches(branchPath)
  }
}

/** Past a lost lock, the marker can be another run's by now. */
async function clearMergeMarker(branchPath: string, ours: SyncMarker): Promise<void> {
  const now = await readSyncMarker(branchPath, MERGE_MARKER)
  if (now?.tip === ours.tip && now.onto === ours.onto) {
    await clearSyncMarker(branchPath, MERGE_MARKER)
  }
}

/**
 * `other` merged into the branch: built, recorded, published to `remote.git` and queued for GitHub
 * unless it holds unsubmitted work (publish-decision.ts), and the clone moved to it, in that order,
 * so each step leaves what the next cycle picks up and only the last touches the working tree. `fromGitHub` says `other` is GitHub's tip rather than the
 * base. `inReview` takes only a merge with nothing for a person to choose; any other leaves the
 * branch as it is and records nothing, and GitHub's own conflict notice stands on the pull request. A lock lost before the clone moves leaves it where it was: `wait`.
 */
export async function mergeIntoBranch(
  ctx: GitHubCommitsContext,
  args: GitHubCommitsArgs,
  merge: {
    head: string
    other: string
    message: string
    fromGitHub: boolean
    inReview?: boolean
  },
): Promise<GitHubCommitsOutcome> {
  const { git, branchPath, branchDir, branchRef, gatewayPolicy, lockLost } = args
  const { head, other, message, fromGitHub, inReview } = merge
  // GitHub's merges come in under the field merge's keys, as a fast-forward takes them in, for the
  // entries the merge takes from GitHub whole: one the branch changed too merges by git's keys.
  const bases = fromGitHub
    ? (await git.raw(['merge-base', '--all', '--end-of-options', head, other]))
        .split('\n')
        .filter((line) => COMMIT_ID.test(line))
    : []
  // With one merge base, as the field merge needs; none or several leave git's merge as it is.
  const rekey =
    bases.length === 1 ? await rekeyOf(ctx, args, head, other, { head, since: bases[0] }) : null
  const into = rekey?.sha ?? other
  const plan = await planMerge(git, branchPath, {
    head,
    other: into,
    contentRoot: ctx.contentRoot,
    timeoutMs: ctx.taskTimeoutMs,
  })
  // Nobody is at the editor of a branch in review to choose: a value or file kept over the other
  // side's change would stand unseen in the pull request. Held before any commit is written, as a
  // branch can stay held for days.
  if (
    inReview &&
    (plan.kind === 'unsettled' || plan.conflicts.length > 0 || plan.keptPaths.length > 0)
  ) {
    workerLog(`  ${branchDir}: conflicts with ${other.slice(0, 7)}, so it stays as it is`)
    return { kind: 'wait' }
  }
  if (plan.kind === 'unsettled') {
    return {
      kind: 'blocked',
      reason:
        `Git cannot merge ${other} into ${branchRef} by rule: ${plan.conflicts.join(', ')}` +
        `${plan.paths.length > 0 ? ` (${listPaths(plan.paths)})` : ''}. Nothing was changed. ` +
        `To continue, a developer merges them by hand.`,
    }
  }
  const merged = await commitMerge(git, plan, { head, other: into, message })
  // The re-key's remaps cover entries the branch left alone, the merge's those both changed.
  const built = rekey ? { ...merged, keyRemaps: [...rekey.keyRemaps, ...merged.keyRemaps] } : merged
  const { sha, conflicts } = built
  const refused = await refuseIncoming(args, head, sha)
  if (refused) return refused
  if (await lockLost()) return { kind: 'wait' }
  // A field merge of the base settles what git could not, which no reviewer has seen either.
  // Approving waits for the content-write lock the caller holds, so none lands after this check.
  if (await changesWhatWasReviewed(ctx, args, head, sha)) await returnToReview(ctx, args)

  const published = await readPublishedSha(ctx, branchRef)
  const unpublishable =
    `This deployment's repository holds commits for ${branchRef} that neither this clone nor ` +
    `GitHub has, so a merge of the two cannot be published. Nothing was changed. Compare the ` +
    `copies with a developer before submitting again.`
  if (published !== null && !(await contains(git, sha, published))) {
    return { kind: 'blocked', reason: unpublishable }
  }
  // Recorded before the merge is visible anywhere: the next cycle only fast-forwards to it, and
  // the conflicts cannot be read back from the merge. A merge that never lands leaves records the
  // next cycle's reconcile turns back.
  await recordMerge(ctx, args, built, { head, ...(fromGitHub && { also: other }), fromGitHub })
  if (await lockLost()) return { kind: 'wait' }
  // Before `remote.git` holds it, as reconcile does: a crash past this point leaves GitHub's commit
  // in `remote.git`, and a removal then has to read as one (`rewrittenFrom`).
  if (fromGitHub) await recordSeenOnGitHub(ctx, branchRef, other)
  const publish = await decidePublish(git, { head, published })
  if (publish.kind === 'publish') {
    if (!(await publishPlainToLocalRemote(ctx, branchPath, branchRef, sha))) {
      return { kind: 'blocked', reason: unpublishable }
    }
    await enqueueGitHubPush(ctx, branchRef, gatewayPolicy)
  } else if (publish.kind === 'hold') {
    workerLog(`  ${branchDir}: holds work not yet submitted, so the merge stays unpublished`)
  }
  // Published and not yet in the clone: the next cycle brings it in, by `bringInGitHubCommits` or
  // `catchUpWithPublished`.
  if (await lockLost()) return { kind: 'wait' }
  try {
    await moveClone(args, sha)
  } catch (err) {
    if (!overwritesSaves(err)) throw err
    // Callers move a clean tree. Published, the next cycle catches up with it once the saves are
    // committed; held, reconcile turns it back.
    workerLog(`  ${branchDir}: local changes overlap the merge, which waits for a submit`)
    return { kind: 'wait' }
  }
  // Landed: a failure here leaves the remaps and the stamp for the next cycle's reconcile.
  await landed(ctx, args, sha).catch((err: unknown) =>
    workerLogWarn(
      `  ${branchDir}: what this merge kept is noted on the next cycle: ${getErrorMessage(err)}`,
    ),
  )
  if (fromGitHub) await recordGitHubTip(ctx, args, other)
  const keptEntries = new Set(conflicts.map(({ contentId }) => contentId)).size
  workerLog(
    keptEntries > 0
      ? `  ${branchDir}: merged ${other.slice(0, 7)} (${keptEntries} entr${keptEntries === 1 ? 'y' : 'ies'} with values for a person to choose: ${listPaths(conflicts.map(({ path }) => path))})`
      : `  ${branchDir}: merged ${other.slice(0, 7)}`,
  )
  return { kind: 'merged', keptEntries }
}

/**
 * Whether moving an approved branch to `to` changes what was approved: yes unless `to` is exactly
 * the approved commit with the base up to where `to` has it, which leaves the pull request's diff
 * as it was reviewed. The approved commit is the one the approval recorded, so clean merges since
 * it are judged together; `from`, the head before this move, stands in for an approval that
 * recorded none. A recorded commit this clone doesn't hold counts as a change, as does a
 * hand-made change inside a merge commit. Read fresh, so an approval given since the cycle's
 * start counts too.
 */
async function changesWhatWasReviewed(
  ctx: GitHubCommitsContext,
  { git, branchPath }: GitHubCommitsArgs,
  from: string,
  to: string,
): Promise<boolean> {
  const fresh = (await BranchMetadataFileManager.loadOnly(branchPath))?.branch
  if (fresh?.status !== 'approved') return false
  const approved = fresh.review?.commit ?? from
  if (!(await holdsCommit(git, approved))) return true
  await fetchFromRemoteGit(git, ctx.remoteGitPath, fresh.baseBranch ?? ctx.baseBranch)
  const base = (await git.revparse(['FETCH_HEAD'])).trim()
  const forkPoint = (await git.raw(['merge-base', '--end-of-options', to, base])).trim()
  return forkPoint === '' || !(await isCleanMergeOf(git, to, approved, forkPoint, ctx.contentRoot))
}

/**
 * Send an approved branch back to review and clear the verdict from the PR body. Called before the
 * clone moves, where a failed save throws, so a crash or a failure leaves the commits for the next
 * cycle to judge again rather than an approval standing over them.
 */
export async function returnToReview(
  ctx: GitHubCommitsContext,
  { branchPath, branchDir, branchRef, metaFile }: GitHubCommitsArgs,
): Promise<void> {
  const saved = await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).saveIf(
    { branch: { status: 'submitted', review: undefined } },
    (current) => current?.branch.name === branchRef && current.branch.status === 'approved',
  )
  if (saved === null) return
  workerLog(`  ${branchDir}: back in review, as what was approved changed`)
  await enqueueReviewBlockSync(ctx, branchRef, metaFile)
}

/**
 * Record what a merge left for a person in merge-conflicts.json, with the item keys it changed for
 * the branch's comment threads to take once it lands and the merge as `landing`, and the content
 * IDs it names in `branch.json` `conflictFiles`. The record is first settled against `head`, which
 * the merge builds on, so a record of a merge that never landed can't carry into this one. Before
 * the merge is visible: one that never lands leaves records the next
 * {@link reconcileMergeConflicts} turns back. A merge `also` holds, GitHub's tip the merge takes in,
 * is landing rather than gone. An earlier landing either commit holds is published, and this one
 * replaces it: what it kept over GitHub's commits is noted for the pull request body now.
 */
async function recordMerge(
  ctx: GitHubCommitsContext,
  args: GitHubCommitsArgs,
  built: BuiltMerge,
  merge: { head: string; also?: string; fromGitHub: boolean },
): Promise<void> {
  const { git, branchPath, branchRef } = args
  const { sha, conflicts, keptPaths, keyRemaps, paths } = built
  const inHead = await settleRecord(git, branchPath, merge.head, merge.also)
  const earlier = (await new MergeConflictStore(branchPath).read())?.landing
  if (earlier && earlier.mergeSha !== sha && inHead(earlier.mergeSha)) {
    await noteKeptOverGitHub(ctx, args, earlier.keptOverGitHub ?? [])
  }
  const state = await new MergeConflictStore(branchPath).update((current) => ({
    entries: withFoundConflicts(
      withRemappedItemKeys(
        current ? withoutMergesGone(current.entries, inHead) : {},
        keyRemaps,
        sha,
      ),
      conflicts,
      sha,
      paths,
    ),
    remaps: [
      ...(current?.remaps ?? []),
      ...keyRemaps.map(({ entryPath, remaps }) => ({ mergeSha: sha, entryPath, remaps })),
    ],
    landing: {
      mergeSha: sha,
      ...(merge.fromGitHub && keptPaths.length > 0 && { keptOverGitHub: keptPaths }),
    },
  }))
  if (state === null) return
  await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update((existing) =>
    existing?.branch.name === branchRef ? { branch: conflictFilesOf(state.entries) } : null,
  )
}

/**
 * After the clone moved to `sha`, the merge being landed: the remaps of every merge it holds apply,
 * in the order recorded, the paths it kept over GitHub's commits go in `keptOverGitHub` for the PR
 * body, and it is no longer landing. A remap that fails waits for the next cycle, and keeps nothing
 * else from being noted.
 */
async function landed(
  ctx: GitHubCommitsContext,
  {
    git,
    branchPath,
    branchRef,
    branchDir,
    metaFile,
  }: Pick<GitHubCommitsArgs, 'git' | 'branchPath' | 'branchRef' | 'branchDir' | 'metaFile'>,
  sha: string,
): Promise<void> {
  const store = new MergeConflictStore(branchPath)
  const current = await store.read()
  if (current === null) return
  const [inSha] = await mergesHeld(git, current, [sha])
  await applyRemaps(branchPath, (mergeSha) => inSha.has(mergeSha)).catch((err: unknown) =>
    workerLogWarn(
      `  ${branchDir}: comment threads keep their item keys for now: ${getErrorMessage(err)}`,
    ),
  )
  const landing = current.landing
  if (landing?.mergeSha !== sha) return
  await noteKeptOverGitHub(ctx, { branchPath, branchRef, metaFile }, landing.keptOverGitHub ?? [])
  await store.update((now) => {
    if (now?.landing?.mergeSha !== sha) return null
    const { landing: _done, ...rest } = now
    return rest
  })
}

/** `kept`, paths a merge kept over GitHub's commits, in `keptOverGitHub` for the PR body. */
async function noteKeptOverGitHub(
  ctx: GitHubCommitsContext,
  {
    branchPath,
    branchRef,
    metaFile,
  }: Pick<GitHubCommitsArgs, 'branchPath' | 'branchRef' | 'metaFile'>,
  kept: readonly string[],
): Promise<void> {
  if (kept.length === 0) return
  await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update((existing) =>
    existing?.branch.name === branchRef
      ? {
          branch: {
            keptOverGitHub: [...new Set([...(existing.branch.keptOverGitHub ?? []), ...kept])],
          },
        }
      : null,
  )
  await enqueueReviewBlockSync(ctx, branchRef, metaFile)
}

/** Every merge a record names, its earlier versions' included. */
function mergesNamedBy(entry: MergeConflictEntry): string[] {
  return [
    entry.mergeSha,
    ...(entry.fields ?? []).map((f) => f.mergeSha),
    ...(entry.previous ? mergesNamedBy(entry.previous) : []),
  ]
}

/** The merges merge-conflicts.json names, and which of them each of `tips` holds. */
async function mergesHeld(
  git: SimpleGit,
  state: MergeConflictState,
  tips: readonly string[],
): Promise<Array<Set<string>>> {
  const shas = new Set([
    ...Object.values(state.entries).flatMap(mergesNamedBy),
    ...(state.remaps ?? []).map(({ mergeSha }) => mergeSha),
    ...(state.landing ? [state.landing.mergeSha] : []),
  ])
  const held = tips.map(() => new Set<string>())
  for (const sha of shas) {
    for (const [n, tip] of tips.entries()) {
      if (await contains(git, tip, sha)) held[n].add(sha)
    }
  }
  return held
}

/**
 * The record as `head` has it, or `also` with it: comment threads take the item keys of merges
 * `head` holds, the remaps of merges neither holds go, and records changed by merges neither holds
 * give back the ones they replaced. Resolves whether either holds a merge the record named then; a
 * merge recorded since counts as held, as nothing settled it.
 */
async function settleRecord(
  git: SimpleGit,
  branchPath: string,
  head: string,
  also?: string,
): Promise<(mergeSha: string) => boolean> {
  const store = new MergeConflictStore(branchPath)
  const current = await store.read()
  if (current === null) return () => true
  const [held, alsoHeld] = await mergesHeld(git, current, also ? [head, also] : [head])
  const known = new Set([
    ...Object.values(current.entries).flatMap(mergesNamedBy),
    ...(current.remaps ?? []).map(({ mergeSha }) => mergeSha),
  ])
  const inHead = (sha: string) => held.has(sha) || !known.has(sha)
  const kept = (sha: string) => inHead(sha) || (alsoHeld?.has(sha) ?? false)
  // Threads move only to merges the clone holds; the rest wait, unless neither commit holds them.
  await applyRemaps(branchPath, inHead, (sha) => !kept(sha)).catch((err: unknown) =>
    workerLogWarn(`  comment threads keep their item keys for now: ${getErrorMessage(err)}`),
  )
  return kept
}

/**
 * Point the branch's comment threads at the item keys the merges in `landed` gave their items, in
 * the order they were recorded, then drop those remaps from the record, and those `gone` names
 * unapplied.
 */
async function applyRemaps(
  branchPath: string,
  landed: (mergeSha: string) => boolean,
  gone: (mergeSha: string) => boolean = () => false,
): Promise<void> {
  const store = new MergeConflictStore(branchPath)
  const pending = (await store.read())?.remaps ?? []
  const due = pending.filter(({ mergeSha }) => landed(mergeSha))
  if (due.length === 0 && !pending.some(({ mergeSha }) => gone(mergeSha))) return
  const comments = new CommentStore(branchPath)
  for (const { entryPath, remaps } of due) await comments.remapItemKeys(entryPath, remaps)
  await store.update(
    (current) =>
      current && {
        ...current,
        remaps: (current.remaps ?? []).filter(
          ({ mergeSha }) => !landed(mergeSha) && !gone(mergeSha),
        ),
      },
  )
}

/** `branch.json` `conflictFiles` as `entries` has them, written only when the two differ. */
async function followRecord(
  ctx: GitHubCommitsContext,
  branchPath: string,
  branchDir: string,
  branchRef: string | null,
  entries: Readonly<Record<string, MergeConflictEntry>>,
): Promise<void> {
  const { conflictFiles, conflictStatus } = conflictFilesOf(entries)
  const same = (ids: readonly string[] | undefined) =>
    JSON.stringify([...(ids ?? [])].sort()) === JSON.stringify(conflictFiles)
  // Read first: the locked update costs every branch a lock each cycle, and nearly all agree.
  const read = (await BranchMetadataFileManager.loadOnly(branchPath))?.branch
  if (read === undefined || (branchRef !== null && read.name !== branchRef)) return
  if (same(read.conflictFiles)) return
  const saved = await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
    (existing) =>
      existing !== null &&
      (branchRef === null || existing.branch.name === branchRef) &&
      !same(existing.branch.conflictFiles)
        ? { branch: { conflictFiles, conflictStatus } }
        : null,
    { keepUpdatedAt: true },
  )
  if (saved) workerLog(`  ${branchDir}: ${conflictFiles.length} entries with conflicts on record`)
}

/**
 * Bring merge-conflicts.json in line with the branch's history: a record changed by a merge the
 * branch never got gives back the one it replaced (`withoutMergesGone`), and `branch.json`
 * `conflictFiles` follows the record when the two differ. A merge counts as held while the clone or
 * `remote.git` holds it, since a clone behind its published merge catches up with it; comment
 * threads take a merge's item keys only once the clone holds it. While either can't be read in the
 * clone, nothing is judged. A record that does not parse is moved aside, so the branch's merges
 * carry on with a new one. Each cycle, before the branch takes anything in. A clone with no record
 * has no conflict open, so `conflictFiles` written before the record existed clears. Never throws.
 */
export async function reconcileMergeConflicts(
  ctx: GitHubCommitsContext,
  {
    git,
    branchPath,
    branchDir,
    branchRef,
  }: Pick<GitHubCommitsArgs, 'git' | 'branchPath' | 'branchDir'> & { branchRef: string | null },
): Promise<void> {
  try {
    const store = new MergeConflictStore(branchPath)
    let current
    try {
      current = await store.read()
    } catch (err) {
      if (!(err instanceof MergeConflictsFileMalformedError)) throw err
      const aside = await store.quarantine()
      if (aside !== null) {
        workerLogWarn(`  ${branchDir}: its conflict record does not parse; copied it to ${aside}`)
      }
      // The held record, or one another writer left in its place.
      current = await store.read()
    }
    if (current === null) {
      await followRecord(ctx, branchPath, branchDir, branchRef, {})
      return
    }
    const published = branchRef === null ? null : await readPublishedSha(ctx, branchRef)
    if (published !== null && !(await holdsCommit(git, published))) {
      await fetchFromRemoteGit(git, ctx.remoteGitPath, `refs/heads/${branchRef}`)
    }
    const tips = ['HEAD', ...(published === null ? [] : [published])]
    for (const tip of tips) if (!(await holdsCommit(git, tip))) return
    const [inHead, inPublished = new Set<string>()] = await mergesHeld(git, current, tips)
    const held = (sha: string) => inHead.has(sha) || inPublished.has(sha)
    const entries =
      (
        await store.update((now) => {
          if (now === null) return null
          const kept = withoutMergesGone(now.entries, held)
          const { landing, ...rest } = now
          // A clone catches up only with a merge `remote.git` holds; one it holds lands below.
          // Without `remote.git`'s head to read, a published merge can't be told from a lost one.
          const stays = landing !== undefined && (branchRef === null || held(landing.mergeSha))
          if (JSON.stringify(kept) === JSON.stringify(now.entries) && (stays || !landing)) {
            return null
          }
          return { ...rest, entries: kept, ...(stays && { landing }) }
        })
      )?.entries ?? current.entries
    await followRecord(ctx, branchPath, branchDir, branchRef, entries)
    await applyRemaps(
      branchPath,
      (sha) => inHead.has(sha),
      (sha) => !held(sha),
    )
    if (current.landing && inHead.has(current.landing.mergeSha) && branchRef !== null) {
      const metaFile = await BranchMetadataFileManager.loadOnly(branchPath)
      if (metaFile) {
        await landed(
          ctx,
          { git, branchPath, branchRef, branchDir, metaFile },
          current.landing.mergeSha,
        )
      }
    }
  } catch (err) {
    workerLogWarn(
      `  ${branchDir}: could not reconcile its conflict record: ${getErrorMessage(err)}`,
    )
  }
}

/**
 * Re-render the PR body's review block alone: the worker has no `config.editorUrl`, so a full
 * sync from here would strip the comment summary's links. Best-effort: a failure leaves the block
 * until the branch's next sync.
 */
export async function enqueueReviewBlockSync(
  ctx: Pick<GitHubCommitsContext, 'taskDir'>,
  branchRef: string,
  { branch }: BranchMetadataFile,
): Promise<void> {
  if (branch.pullRequestNumber === undefined) return
  try {
    await enqueueTask(ctx.taskDir, {
      action: SYNC_PR_COMMENTS_ACTION,
      payload: {
        branch: branchRef,
        pullRequestNumber: branch.pullRequestNumber,
        reviewBlockOnly: true,
      },
    })
  } catch (err) {
    workerLogWarn(`  Failed to queue a PR body update for ${branchRef}: ${getErrorMessage(err)}`)
  }
}

/**
 * Skipped when nothing changes: every save regenerates the branch registry. Bookkeeping, so it
 * leaves `updatedAt`, which the card shows as an edit.
 */
async function recordGitHubTip(
  ctx: GitHubCommitsContext,
  { branchPath, branchRef, metaFile, gitHub }: GitHubCommitsArgs,
  tip: string,
): Promise<void> {
  const { lastGitHubTip, rewrittenOnGitHub } = metaFile.branch
  if (gitHub?.tips.get(branchRef) !== tip) return
  if (lastGitHubTip === tip && rewrittenOnGitHub === undefined) return
  await getBranchMetadataFileManager(branchPath, ctx.contentBranchesPath).update(
    (current) => {
      if (current?.branch.name !== branchRef) return null
      // A stamp newer than this cycle's fetch is a push that landed since, which GitHub holds.
      const seen = current.branch.lastGitHubTip === lastGitHubTip ? { lastGitHubTip: tip } : {}
      return { branch: { ...seen, ...rewriteCleared(current.branch) } }
    },
    { keepUpdatedAt: true },
  )
}
