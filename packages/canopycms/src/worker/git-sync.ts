import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { simpleGit } from 'simple-git'
import { BranchMetadataFileManager, getBranchMetadataFileManager } from '../branch-metadata'
import { BRANCH_META_DIR, BRANCH_META_FILE } from '../branch-metadata-file'
import { ORPHAN_YOUTH_THRESHOLD_MS } from '../branch-health'
import {
  classifyFinalDir,
  parseDirStamp,
  quarantineResidueAt,
  sweepProvisioningLeftovers,
} from '../branch-provisioning'
import { invalidateBranchContentCaches } from '../content-index-generation'
import { ensureGitExcludePattern } from '../git-manager'
import { RESERVED_SETTINGS_BRANCH_PREFIX } from '../paths/branch-name'
import {
  tryAcquireContentWriteLock,
  type ContentWriteLockRelease,
} from '../utils/content-write-lock'
import { branchProvisioningLockName, tryAcquireProvisioningLock } from '../utils/provisioning-lock'
import { getErrorMessage, isNodeError, redactCredentials } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { CANOPY_META_DIR, isCanopyInternalPath, isNonFastForwardRejection } from '../utils/git'
import type { BaseRefreshReport, BaseSchemaHold } from '../types'
import {
  MAX_REPORTED_PATHS,
  TRACKED_CANOPY_STATE_FIX,
  isUntracked,
  listTrackedCanopyState,
  restoreRetiredSchemaCache,
  splitByUpstreamTracking,
  untrackInIndex,
  describeForStatus,
  refuseIncomingCanopyState,
} from './canopy-state'
import { sweepArchivedBranches } from './archived-sweep'
import { setConflictsStatuses } from './conflicts-status'
import { hasPendingHistoryRewrite, recordSeenOnGitHub } from './history-rewrite'
import { recoverUnfinishedRebases, runRebaseCycle, type RebaseContext } from './rebase'
import { describeMove, type GitHubGatewayHealth } from './github-gateway'
import { fetchGitHubIntoRemoteGit, pushToGitHub } from './github-transfer'
import { cleanupOldTasks } from '../task-queue/cms-task-queue'
import { writeWorkerStatus } from '../task-queue/worker-status'
import { workerLog, workerLogError, workerLogWarn } from './log'
import { holdProvisionedWorkspace, releaseProvisionedWorkspace } from './provisioned-workspace'
import { maintainRemoteGit } from './remote-git-maintenance'
import { decideBaseAdvance } from './schema-gate'
import {
  SHARED_REPO_STATUS_ARGS,
  assertNoIncomingSubmodules,
  assertSharedRepoConfig,
  fetchFromRemoteGit,
  sharedRepoGit,
} from './shared-repo-git'
import { reapplySparseCones } from './sparse-cone'
import { findUnpublishableBranches } from './unpublishable-branches'
import {
  readEditorWork,
  settleStaleMirror,
  type EditorState,
  type EditorWorkSnapshot,
  type MirrorSettlement,
} from './stale-mirror'
import type { WorkerContext } from './worker-context'

/**
 * The git-sync cluster: everything reachable from `CmsWorker.syncGit()`, the
 * slower of the worker's two poll loops (default 5 minutes, against the task
 * queue's 5 seconds).
 *
 * One cycle, in order: repair what killed provisioning and deletes left under
 * the branches root (`repairBranchDirResidue`), undo rebases a kill left (rebase.ts), move
 * sparse clones to a changed content root's cone (sparse-cone.ts), repack `remote.git` when it needs it
 * (remote-git-maintenance.ts), fetch every GitHub branch into the tracking namespace,
 * bring `refs/heads/*` toward GitHub's branches without touching editor work
 * (`reconcileTrackedBranches`, which holds the base branch while schema-gate.ts
 * says the serving editor lacks a schema the incoming content names), push this
 * deployment's own settings
 * branch, fast-forward the base branch's workspace, ask the gateway for its branch policy,
 * rebase every branch that is behind it (rebase.ts), set each pull request's conflicts status
 * (conflicts-status.ts), then sweep old tasks, expired trashed
 * branch directories and, where retention is on, expired archived branches.
 *
 * One ordering is load-bearing and nothing enforces it: `runRebaseCycle` MUST
 * follow `reconcileTrackedBranches`. Branch clones fetch the base tip from
 * `remote.git`, and `reconcileTrackedBranches` is what advances
 * `remote.git`'s `refs/heads/*` toward the tips the fetch above reported;
 * reorder them and every branch rebases onto the PREVIOUS cycle's
 * base tip -- not corrupting, but silently a cycle behind.
 * (`pushSettingsBranches` consuming the fetch's tips is a DATA dependency its
 * signature already enforces; `refreshBaseBranchWorkspace` and the sweeps
 * are order-independent.)
 *
 * The whole cycle is wrapped so both outcomes record a worker-status.json
 * snapshot, since an operator's only view of this loop is the admin panel.
 */
export type GitSyncContext = Pick<
  WorkerContext,
  | 'baseBranch'
  | 'sanitizedBaseBranch'
  | 'contentBranchesPath'
  | 'remoteGitPath'
  | 'schemaHoldMaxMs'
  | 'archivedBranchRetentionDays'
  | 'taskDir'
  | 'taskTimeoutMs'
  | 'log'
  | 'github'
  | 'ensureSettingsBranch'
  | 'ensureStatusReport'
  | 'warnedDivergences'
  | 'conflictsStatusesSet'
  | 'isRunning'
  | 'takeBranchSyncRequests'
  | 'isDraining'
  | 'shutdownSignal'
> &
  // syncGit hands its own context straight to runRebaseCycle, so the rebase
  // loop's own requirements are part of this cluster's surface.
  RebaseContext

/**
 * [C1] Retention window for `.trash-*` branch directories left behind by the
 * admin purge action (api/admin-branch-health.ts). Matches
 * cleanupOldTasks's default task retention for consistency.
 */
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60_000

/**
 * Per-cycle outcome of `reconcileTrackedBranches()`, folded by `syncGit()` into
 * the worker's self-reported status (`WorkerStatusReport.lastGitSync.tracked`,
 * see task-queue/worker-status.ts).
 */
interface TrackedBranchSummary {
  /** GitHub branches with no corresponding local `refs/heads/<name>` yet -- created at GitHub's tip. */
  created: string[]
  /** Local heads that were strict ancestors of GitHub's tip -- fast-forwarded to it. */
  fastForwarded: string[]
  /** Local heads AHEAD of GitHub's tip -- unpushed editor/settings work, left untouched. */
  ahead: string[]
  /**
   * Local heads that diverged from GitHub's tip (neither side is an ancestor of
   * the other) while holding editor work here (stale-mirror.ts's `EditorState`)
   * -- left untouched and warned about once per pair of tips. Commits added on
   * GitHub are merged by this cycle's rebase loop (github-commits.ts); a rewrite
   * or another deployment moving the same name stays, and pushes are rejected
   * non-fast-forward, which is the correct, visible outcome.
   */
  diverged: string[]
  /** Diverged heads holding no editor work: stale copies, moved to GitHub's tip. */
  repointed: string[]
  /** Heads of branches GitHub no longer has, holding no editor work: deleted. */
  pruned: string[]
  /**
   * Local heads that diverged because THIS worker's rebase loop rewrote them
   * and published the rewrite into `remote.git`, with the GitHub push still
   * outstanding (`BranchMetadata.historyRewrittenFrom` is set). Identical to
   * `diverged` at the ref level, but known and self-resolving -- its own bucket
   * so the collision warning stays meaningful.
   */
  rewritten: string[]
}

/**
 * Push THIS deployment's own settings branch (`ensureSettingsBranch()`) from
 * remote.git to GitHub. Non-fatal. Skipped when `trackedTips`, GitHub's tips
 * as fetched this cycle, already has the local head, so an unchanged branch
 * costs no GitHub round trip; every push that does happen still passes the
 * refusal checks in `MirrorSession.pushToGitHub`.
 *
 * Narrowed to that ONE branch, never every local `canopycms-settings-*`:
 * `reconcileTrackedBranches` creates local heads for branches that exist on
 * GitHub, so ANOTHER deployment's settings branch (sharing this GitHub repo)
 * can legitimately show up as a local head here. Pushing it would be this
 * deployment shipping settings state it does not own.
 */
export async function pushSettingsBranches(
  ctx: GitSyncContext,
  git: ReturnType<typeof simpleGit>,
  trackedTips: ReadonlyMap<string, string>,
): Promise<void> {
  try {
    const settingsBranch = ctx.ensureSettingsBranch()
    const branches = await git.branch()
    const settingsBranches = branches.all.filter((b) =>
      b.startsWith(RESERVED_SETTINGS_BRANCH_PREFIX),
    )
    const foreign = settingsBranches.filter((b) => b !== settingsBranch)
    if (foreign.length > 0) {
      // Signal, not an error: this is exactly the "two deployments, one repo"
      // condition this workstream exists to make visible. Never push these.
      workerLogWarn(
        `Found settings branch(es) not owned by this deployment (${settingsBranch}): ` +
          `${foreign.join(', ')}. Another CanopyCMS deployment may share this GitHub repo. Not pushing them.`,
      )
    }

    // Check the full branch list, not the `canopycms-settings-*` subset: an
    // adopter-supplied `settingsBranch` override need not carry that prefix.
    const ownBranchMissing = !branches.all.includes(settingsBranch)

    // [SYNC-M3] A settings branch in remote.git but absent from GitHub's
    // tracking refs was pushed here LOCALLY (only this deployment's own API
    // writes to remote.git) and has never reached GitHub. That absence is the
    // discriminating signature: in the SUPPORTED two-deployments-one-repo case
    // the foreign branch arrives through the GitHub fetch and so always has a
    // tracking ref, while an "owned-branch-absent" test alone would fire on
    // every deployment that has simply had no settings edit yet.
    //
    // With this deployment's own branch also missing, the API and this worker
    // have resolved different deploymentNames, and every settings change the
    // API commits is stranded in remote.git forever.
    const strandedLocal = foreign.filter((b) => !trackedTips.has(b))
    if (strandedLocal.length > 0) {
      workerLogWarn(
        ownBranchMissing
          ? `Settings branch mismatch: this worker owns "${settingsBranch}", which does not ` +
              `exist in remote.git, while ${strandedLocal.join(', ')} exist(s) here and has never ` +
              `been pushed to GitHub. The API and this worker disagree about deploymentName, so ` +
              `settings changes are NOT reaching GitHub. Set CANOPYCMS_DEPLOYMENT_NAME (or ` +
              `settingsBranch) on this worker to match what the API resolves.`
          : `Settings branch(es) ${strandedLocal.join(', ')} exist in remote.git but not on ` +
              `GitHub, and are not owned by this deployment (${settingsBranch}) -- nothing ` +
              `will ever push them onward. Check that deploymentName matches across this ` +
              `deployment's API and worker.`,
      )
    }

    if (ownBranchMissing) {
      // Not created locally yet — nothing to push.
      return
    }

    try {
      // `git` is remote.git, read for the commit to send; the push itself goes through the
      // GitHub gateway, which alone ever sees the credential.
      const readSha = async () =>
        (await git.revparse(['--verify', `refs/heads/${settingsBranch}`])).trim()
      const sha = await readSha()
      const outcome =
        trackedTips.get(settingsBranch) === sha
          ? null
          : (
              await pushToGitHub(
                ctx,
                {
                  branch: settingsBranch,
                  prerequisiteBranches: [settingsBranch],
                },
                readSha,
                ctx.shutdownSignal(),
              )
            ).outcome
      if (outcome?.moved) {
        workerLog(`Pushed settings branch ${settingsBranch} to GitHub (${describeMove(outcome)})`)
      } else {
        ctx.log.debug(`Settings branch ${settingsBranch} already up to date on GitHub`)
      }
    } catch (err) {
      // Non-fatal: this call site has no task to throw a PermanentTaskError
      // into (unlike pushBranchToGitHub).
      // A non-fast-forward rejection here still gets its own wording: it means
      // another deployment's worker already pushed ITS OWN state to this
      // settings-branch name on GitHub -- an actual collision, not just the
      // "foreign branch found locally" case warned about above.
      const message = getErrorMessage(err)
      if (isNonFastForwardRejection(message)) {
        workerLogWarn(
          `Settings push for ${settingsBranch} was rejected (non-fast-forward): another ` +
            `CanopyCMS deployment appears to own this settings branch on GitHub. Settings from ` +
            `that deployment will NOT be overwritten; this deployment's local settings changes ` +
            `were not pushed. Rename this deployment's settings branch (config.settingsBranch or ` +
            `deploymentName) to resolve the collision.`,
        )
      } else {
        workerLogWarn(`Settings push for ${settingsBranch}:`, message)
      }
    }
  } catch (err) {
    workerLogWarn(
      'Failed to list branches for settings push:',
      err instanceof Error ? err.message : err,
    )
  }
}

/**
 * Bring `refs/heads/*` in `remote.git` toward GitHub's branches as this cycle's fetch reported them
 * (`githubTips`), WITHOUT ever rewinding or deleting a head in which stale-mirror.ts finds editor
 * work (`EditorState`; see git-manager.ts's `GITHUB_TRACKING_REF_PREFIX` for the two failure modes
 * a `+refs/heads/*:refs/heads/*` fetch refspec causes).
 *
 * Per GitHub branch: no local `refs/heads/<name>` -> create it at GitHub's tip; local behind ->
 * fast-forward; equal -> nothing to do; local AHEAD -> LEAVE IT ALONE, since that is unpushed
 * editor/settings work the queued push task (or pushSettingsBranches) ships; diverged -> our own
 * rebase loop's published rewrite with the GitHub push still queued goes to `rewritten`, and
 * anything else to stale-mirror.ts's `settleStaleMirror`. A head holding no editor work there is a
 * stale copy of a branch rebased and force-pushed on GitHub, and is moved to GitHub's tip
 * (`repointed`); one holding editor work is a real collision (another deployment moved the same
 * branch name, or GitHub's branch was rewritten under an editor's work), never resolved by picking
 * a winner: it stays `diverged`, and github-commits.ts decides whether a merge can reconcile it.
 *
 * A head GitHub has no branch for is deleted through the same function when it holds no editor work
 * and shares history with the base (`pruned`), and only when GitHub's answer names the base branch:
 * an answer without it is not GitHub's branch list. A held `packed-refs.lock`, which every deletion
 * needs, ends that cycle's deletions at the first.
 *
 * Concurrency: `remote.git` is bare and on EFS, and the Lambda pushes into it while this runs.
 * Every `update-ref` below passes the expected old value (the all-zeros OID for "must not exist
 * yet" on creation, the just-read SHA otherwise), so a concurrent Lambda write landing between the
 * read and the write loses the ref update instead of silently clobbering it -- that branch is
 * simply revisited next cycle.
 */
async function reconcileTrackedBranches(
  ctx: GitSyncContext,
  git: ReturnType<typeof simpleGit>,
  githubTips: ReadonlyMap<string, string>,
): Promise<{
  summary: TrackedBranchSummary
  /**
   * The schema gate's state for the base branch, or undefined when this cycle could not classify
   * the base and the previous state stands.
   */
  baseHold: { hold: BaseSchemaHold | undefined } | undefined
}> {
  const GIT_ZERO_OID = '0000000000000000000000000000000000000000'
  const created: string[] = []
  const fastForwarded: string[] = []
  const ahead: string[] = []
  const diverged: DivergedHead[] = []
  const uncheckedOrphans: { name: string; error: string }[] = []
  const repointed: string[] = []
  const pruned: string[] = []
  const rewritten: string[] = []
  let baseHold: { hold: BaseSchemaHold | undefined } | undefined

  // A symbolic ref under refs/heads/ is none CanopyCMS writes. One for-each-ref lists is left out
  // of `heads` and never written, since an update through it would move the ref it points at;
  // one whose target is missing is not listed at all, and every update below passes
  // `--no-deref`, so writing its name replaces the symbolic ref itself, never its target.
  const raw = await git.raw([
    'for-each-ref',
    '--format=%(refname) %(objectname) %(symref)',
    'refs/heads/',
  ])
  const heads = new Map<string, string>()
  const symbolicHeads = new Set<string>()
  for (const line of raw.split('\n')) {
    const [refname, sha, symref] = line.split(' ')
    if (!refname || !sha) continue
    const name = refname.slice('refs/heads/'.length)
    if (symref) symbolicHeads.add(name)
    else heads.set(name, sha)
  }

  // Undefined when this deployment's settings branch cannot be named (pushSettingsBranches
  // reports why): any head may then be it, so every head is kept.
  let ownSettingsBranch: string | undefined
  try {
    ownSettingsBranch = ctx.ensureSettingsBranch()
  } catch {
    ownSettingsBranch = undefined
  }
  let editorWork: Promise<EditorWorkSnapshot> | undefined
  const settle = async (
    name: string,
    from: string,
    to: string | null,
  ): Promise<MirrorSettlement> => {
    if (ownSettingsBranch === undefined) return { kind: 'kept', state: 'unresolved-settings' }
    try {
      return await settleStaleMirror(
        ctx,
        git,
        { name, from, to },
        ownSettingsBranch,
        () => (editorWork ??= readEditorWork(ctx)),
        githubTips.get(ctx.baseBranch) ?? '',
      )
    } catch (err) {
      return { kind: 'kept', state: 'unchecked', error: getErrorMessage(err) }
    }
  }
  const reportMovedMeanwhile = (name: string, error: string) =>
    workerLogWarn(
      `  Tracked-branch reconcile: ${escapeForLog(name)} was moved or locked while it was checked, so it was left as it is until the next cycle: ${escapeForLog(error.trim())}`,
    )

  for (const [name, trackedSha] of githubTips) {
    if (symbolicHeads.has(name)) continue
    const localSha = heads.get(name)
    const localRef = `refs/heads/${name}`

    if (!localSha) {
      try {
        // The zero old-value asserts the ref does not already exist, guarding
        // against a concurrent Lambda push creating this exact branch name
        // between the for-each-ref read above and this update.
        await git.raw(['update-ref', '--no-deref', localRef, trackedSha, GIT_ZERO_OID])
        created.push(name)
      } catch (err) {
        workerLogWarn(
          `  Tracked-branch reconcile: failed to create local ref for ${escapeForLog(name)} (concurrent update?): ${escapeForLog(getErrorMessage(err))}`,
        )
      }
      continue
    }

    if (localSha === trackedSha) {
      if (name === ctx.baseBranch) baseHold = { hold: undefined }
      continue
    }

    // [SYNC-M2] Everything below is per-branch best-effort: one unreadable ref
    // must cost its own branch, not the whole sync cycle. A ref pointing at a
    // missing or partially written object is plausible on EFS with the Lambda
    // writing concurrently, and an unguarded throw here escapes syncGit()'s try
    // -- skipping pushSettingsBranches(), refreshBaseBranchWorkspace() and the
    // rebase cycle, with nothing to self-heal it on the next pass.
    try {
      // Commits unique to each side in one call: left = local's (ahead), right
      // = tracked's (behind). Exits 0 regardless of ancestry direction, unlike
      // `merge-base --is-ancestor`, whose non-zero exit for the common "not an
      // ancestor" case simple-git would throw on.
      const counts = (
        await git.raw(['rev-list', '--left-right', '--count', `${localSha}...${trackedSha}`])
      ).trim()
      const [leftStr, rightStr] = counts.split(/\s+/)
      const localAheadCount = parseInt(leftStr, 10)
      const localBehindCount = parseInt(rightStr, 10)

      if (!Number.isInteger(localAheadCount) || !Number.isInteger(localBehindCount)) {
        // Unparseable output means this branch could not be read, NOT that it
        // diverged: falling through to the `diverged` bucket (parseInt yields
        // NaN, which fails both comparisons) would warn operators about a
        // cross-deployment collision that never happened.
        workerLogWarn(
          `  Tracked-branch reconcile: skipping ${escapeForLog(name)}: unparseable rev-list output ${escapeForLog(JSON.stringify(counts))}`,
        )
        continue
      }

      if (localAheadCount === 0 && localBehindCount > 0) {
        // The base branch's fast-forward is the one source of new content for the base
        // workspace, every rebased branch and every new clone, so the schema gate sits here.
        if (name === ctx.baseBranch) {
          const decision = await decideBaseAdvance({
            git,
            contentBranchesPath: ctx.contentBranchesPath,
            baseBranch: name,
            currentSha: localSha,
            incomingSha: trackedSha,
            previous: ctx.ensureStatusReport().baseHold,
            maxHoldMs: ctx.schemaHoldMaxMs,
          })
          baseHold = { hold: decision.kind === 'advance' ? undefined : decision.hold }
          if (decision.kind === 'hold') {
            workerLog(
              `  Tracked-branch reconcile: holding ${name} for an editor deploy defining ${decision.hold.missingSchemas.join(', ')}`,
            )
            continue
          }
        }
        try {
          if (name !== ctx.baseBranch) await recordSeenOnGitHub(ctx, name, trackedSha)
          await git.raw(['update-ref', '--no-deref', localRef, trackedSha, localSha])
          fastForwarded.push(name)
        } catch (err) {
          // Concurrent Lambda push moved the ref since the read above -- the guard did its job
          // -- or the record couldn't be written. Either way the ref stays, and this branch is
          // simply revisited next cycle.
          workerLogWarn(
            `  Tracked-branch reconcile: failed to fast-forward ${escapeForLog(name)} (concurrent update, or its branch.json?): ${escapeForLog(getErrorMessage(err))}`,
          )
        }
      } else if (localBehindCount === 0 && localAheadCount > 0) {
        // Unpushed local work. Leave it.
        ahead.push(name)
        if (name === ctx.baseBranch) baseHold = { hold: undefined }
      } else if (await hasPendingHistoryRewrite(ctx, name)) {
        // [SYNC-H1] Our own rebase published a rewrite into remote.git and the
        // GitHub push has not landed yet. Ref-level this is identical to a
        // collision, but expected and self-resolving, so it must not fire the
        // collision warning below.
        rewritten.push(name)
        if (name === ctx.baseBranch) baseHold = { hold: undefined }
      } else {
        if (name === ctx.baseBranch) baseHold = { hold: undefined }
        const outcome = await settle(name, localSha, trackedSha)
        if (outcome.kind === 'settled') repointed.push(name)
        else if (outcome.kind === 'kept') {
          diverged.push({ name, local: localSha, github: trackedSha, ...outcome })
        } else {
          // `packed-refs-locked` belongs to deletions; a move is not expected to meet it.
          reportMovedMeanwhile(
            name,
            outcome.kind === 'moved-meanwhile' ? outcome.error : 'packed-refs.lock is held',
          )
        }
      }
    } catch (err) {
      workerLogWarn(
        `  Tracked-branch reconcile: skipping ${escapeForLog(name)} (unreadable ref or object?): ${escapeForLog(getErrorMessage(err))}`,
      )
      continue
    }
  }

  if (githubTips.has(ctx.baseBranch)) {
    for (const [name, localSha] of heads) {
      if (githubTips.has(name)) continue
      const outcome = await settle(name, localSha, null)
      if (outcome.kind === 'settled') pruned.push(name)
      else if (outcome.kind === 'moved-meanwhile') reportMovedMeanwhile(name, outcome.error)
      // Every later deletion would wait for the same lock and fail the same way.
      else if (outcome.kind === 'packed-refs-locked') break
      else if (outcome.error !== undefined) uncheckedOrphans.push({ name, error: outcome.error })
    }
  }

  warnOnce(ctx.warnedDivergences(), [
    ...diverged.map(divergedWarning),
    ...uncheckedOrphans.map(({ name, error }) => ({
      // ':' cannot appear in a ref name, so this key never collides with a branch's.
      key: `orphan:${name}`,
      said: error,
      line:
        `  Tracked-branch reconcile: ${escapeForLog(name)}, which GitHub no longer has, was ` +
        `kept because it could not be checked: ${escapeForLog(error)}`,
    })),
  ])
  if (repointed.length > 0) {
    workerLog(
      `  Tracked-branch reconcile: moved ${repointed.length} stale branch copy(ies) to GitHub's rewritten tip: ${repointed.map(escapeForLog).join(', ')}`,
    )
  }
  if (pruned.length > 0) {
    workerLog(
      `  Tracked-branch reconcile: deleted ${pruned.length} branch copy(ies) GitHub no longer has: ${pruned.map(escapeForLog).join(', ')}`,
    )
  }
  if (rewritten.length > 0) {
    workerLog(
      `  Tracked-branch reconcile: ${rewritten.length} branch(es) rebased locally with the GitHub push still pending: ${rewritten.map(escapeForLog).join(', ')}`,
    )
  }

  // A base GitHub no longer has can be held for nothing.
  if (!githubTips.has(ctx.baseBranch)) baseHold = { hold: undefined }

  return {
    summary: {
      created,
      fastForwarded,
      ahead,
      diverged: diverged.map((entry) => entry.name),
      repointed,
      pruned,
      rewritten,
    },
    baseHold,
  }
}

const EDITOR_STATE_WORDS: Record<EditorState, string> = {
  base: 'it is the base branch',
  settings: 'it is a settings branch',
  workspace: 'it has a branch workspace',
  'queued-push': 'a push of it is queued',
  busy: 'its workspace is being created, repaired or purged',
  'unrelated-history': 'it shares no history with the base branch',
  'unresolved-settings': "this deployment's settings branch cannot be named",
  unchecked: 'it could not be checked',
}

interface DivergedHead {
  name: string
  local: string
  github: string
  state: EditorState
  error?: string
}

function divergedWarning({ name, local, github, state, error }: DivergedHead) {
  return {
    key: name,
    // The reason is part of what was said, so a head first kept as `busy` is reported again with
    // the reason that keeps it.
    said: `${local} ${github} ${state}`,
    line:
      `  Tracked-branch reconcile: ${escapeForLog(name)} diverged from GitHub and was left untouched, ` +
      `because ${EDITOR_STATE_WORDS[state]}${error === undefined ? '' : ` (${escapeForLog(error)})`} ` +
      `(here ${local}, GitHub ${github}). The next rebase cycle merges commits added on GitHub; ` +
      `otherwise publishing it fails until the two are reconciled. System health lists it.`,
  }
}

/**
 * Warn each line once while what it says stays the same: a diverged head's tips and reason, an
 * unchecked orphan's error. `warned` is this worker's memory of what it has said, by key, and
 * forgets a key once its line is no longer due.
 */
function warnOnce(
  warned: Map<string, string>,
  lines: readonly { key: string; said: string; line: string }[],
): void {
  const current = new Set(lines.map((entry) => entry.key))
  for (const key of warned.keys()) if (!current.has(key)) warned.delete(key)
  for (const { key, said, line } of lines) {
    if (warned.get(key) === said) continue
    warned.set(key, said)
    workerLogWarn(line)
  }
}

export async function syncGit(ctx: GitSyncContext): Promise<void> {
  if (!ctx.isRunning()) return
  // Taken first, so a cycle that fails before its fetch can't leave the loop waking early for good.
  // A request made later in the cycle waits for the next one, whose fetch begins after it.
  const requested = ctx.takeBranchSyncRequests()

  // The CDK worker-down alarm counts this line (WORKER_SYNC_LOG_PHRASE in
  // canopycms-cdk worker-lifecycle.ts); changing its text breaks the alarm.
  workerLog('Syncing git...')
  const cycleStartedAt = Date.now()
  // remote.git's config is Lambda-writable: every git here runs pinned (worker/shared-repo-git.ts),
  // and everything that carries the credential runs in the GitHub gateway's state directory instead.
  const git = sharedRepoGit(ctx.remoteGitPath, 'bare', {
    // DEP-H1: a hung git would stall the sync loop forever (scheduleLoop only
    // reschedules after completion). Inactivity-based, so a slow-but-flowing
    // transfer is unaffected.
    timeout: { block: ctx.taskTimeoutMs },
  })

  // The whole cycle is wrapped so both outcomes -- success and hard failure
  // (e.g. the fetch throwing against a poisoned remote.git) -- record a
  // worker-status.json snapshot. The status write itself is always best-effort
  // (.catch below): it must never turn a successful cycle into a failure, nor
  // mask the real error on a failed one. Failures rethrow, so scheduleLoop's
  // per-cycle catch stays the loud path.
  try {
    // Best-effort and ahead of the GitHub fetch, so a GitHub outage never
    // stalls upkeep and a failure here never costs the cycle. start() runs a
    // cycle at once, so residue repair also runs on boot.
    try {
      await repairBranchDirResidue(ctx)
    } catch (err) {
      workerLogWarn(`Branch directory residue repair failed: ${getErrorMessage(err)}`)
    }
    // Ahead of the cones, which wait for it.
    try {
      await recoverUnfinishedRebases(ctx)
    } catch (err) {
      workerLogWarn(`Unfinished-rebase recovery failed: ${getErrorMessage(err)}`)
    }
    try {
      await reapplySparseCones(ctx)
    } catch (err) {
      workerLogWarn(`Sparse-checkout cone update failed: ${getErrorMessage(err)}`)
    }
    // Refuses the whole cycle: everything after this runs git in remote.git, and every branch
    // clone fetches from it.
    await assertSharedRepoConfig(ctx.remoteGitPath, 'bare')
    try {
      await maintainRemoteGit(ctx.remoteGitPath)
    } catch (err) {
      workerLogWarn(`remote.git maintenance failed: ${getErrorMessage(err)}`)
    }
    if (stoppedForDrain(ctx, 'the GitHub fetch')) return

    // Into remote.git's GITHUB_TRACKING_REF_PREFIX namespace rather than refs/heads/* -- see that
    // constant's doc comment for the destructive-fetch bug this avoids. Aborted at the drain
    // deadline: the wait for the gateway's GitHub fetch, which runs on detached, then the gateway's
    // bundle, the unbundle and the ref update; a killed ref update leaves each ref as it was or
    // fully moved.
    // A woken cycle takes no GitHub fetch the gateway began earlier: answers to a request for the
    // latest changes are timed by this fetch's start (worker/rebase.ts, answerBaseUpdate).
    const {
      refs: githubTips,
      fetchedAt,
      needsOperator,
    } = await fetchGitHubIntoRemoteGit(ctx, ctx.shutdownSignal(), requested.requested)
    workerLog('Fetched from GitHub')
    if (needsOperator !== null) workerLogError(needsOperator)

    const { summary: trackedSummary, baseHold } = await reconcileTrackedBranches(
      ctx,
      git,
      githubTips,
    )
    // Recorded at once, so a step below that throws still persists the hold through the catch.
    if (baseHold) {
      const report = ctx.ensureStatusReport()
      if (baseHold.hold) report.baseHold = baseHold.hold
      else delete report.baseHold
    }

    // Push settings branches to GitHub (belt-and-suspenders for task queue).
    // Ensures settings reach GitHub even if a task queue entry is lost. After
    // the fetch, whose tips (`githubTips`) let it skip a branch GitHub holds.
    await pushSettingsBranches(ctx, git, githubTips)

    if (stoppedForDrain(ctx, 'the base-branch refresh')) return
    const baseRefresh = await refreshBaseBranchWorkspace(ctx)

    if (stoppedForDrain(ctx, 'the rebase cycle')) return
    // The gateway's policy, which the rebase loop needs to tell its own namespace and what the
    // gateway would refuse to publish. A gateway that cannot answer, or answers with no namespace
    // (a failed boot), gives none.
    let health: GitHubGatewayHealth | undefined
    try {
      health = await ctx.github().health(ctx.shutdownSignal())
    } catch (err) {
      workerLogWarn(`Could not read the GitHub gateway's branch policy: ${getErrorMessage(err)}`)
    }
    const branchPolicy =
      health && health.branchPolicy.namespace !== '' ? health.branchPolicy : undefined
    // The namespace System health compares with the one the CMS creates branches in, and the
    // names creation refuses. Written at once, as the catch below writes on a failure: branch
    // creation waits for the namespace (api/branch.ts), so it must not wait on the rest of the
    // cycle succeeding. Without a policy the last values stand.
    if (branchPolicy) {
      const report = ctx.ensureStatusReport()
      report.gatewayBranchNamespace = branchPolicy.namespace
      report.gatewayProtectedBranches = branchPolicy.configured.filter((n) => !n.includes('*'))
      await writeWorkerStatus(ctx.taskDir, report).catch((writeErr) =>
        workerLogError('Failed to write worker status:', getErrorMessage(writeErr)),
      )
    }
    const rebaseSummary = await runRebaseCycle(
      ctx,
      branchPolicy,
      { tips: githubTips, fetchedAt },
      requested.branches,
    )
    if (stoppedForDrain(ctx, 'the cleanup sweeps')) return
    // After the rebase cycle, whose merges can change a branch's conflicts. Heads the cycle's own
    // pushes move are set by the cycle each push wakes.
    const conflictsStatusFailure = await setConflictsStatuses(ctx, githubTips)

    await cleanupOldTasks(ctx.taskDir, undefined, ctx.log)

    // For System health: the branches the gateway would refuse to publish, read after the rebase
    // cycle, which archives merged branches and restores renamed ones. Without a policy, a fatal
    // error, or a branches directory or branch.json that cannot be read, the last report stands.
    if (health && branchPolicy) {
      const report = ctx.ensureStatusReport()
      if (health.fatalError === null) {
        try {
          const unpublishable = await findUnpublishableBranches(ctx, branchPolicy)
          if (unpublishable.count > 0) {
            report.unpublishableBranches = { ...unpublishable, at: new Date().toISOString() }
          } else delete report.unpublishableBranches
        } catch (err) {
          workerLogWarn(
            `Could not list the branches the gateway will not publish: ${getErrorMessage(err)}`,
          )
        }
      }
    }

    // [C1] Sweep branch directories the admin purge action trashed more than
    // TRASH_RETENTION_MS ago. Worker-only by design: purge itself never deletes
    // anything (it stays reversible), and this is the sole place removal
    // actually happens.
    const trashRemoved = await cleanupTrashedBranchDirs(ctx)
    if (trashRemoved > 0) {
      workerLog(`Removed ${trashRemoved} expired trashed branch dir(s)`)
    }

    const archivedSweep = await sweepArchivedBranches(ctx)

    const report = ctx.ensureStatusReport()
    report.lastGitSyncAt = new Date().toISOString()
    delete report.lastGitSyncError
    // null: the stage could not say, so the last report stands.
    if (conflictsStatusFailure) report.conflictsStatusFailure = conflictsStatusFailure
    else if (conflictsStatusFailure === undefined) delete report.conflictsStatusFailure
    // Recorded once the cycle has done everything it can, so System health shows it.
    if (needsOperator !== null) {
      report.lastGitSyncError = { message: needsOperator, at: report.lastGitSyncAt }
    }
    report.lastGitSync = {
      durationMs: Date.now() - cycleStartedAt,
      rebased: rebaseSummary.rebased,
      ...(archivedSweep && { archivedSweep }),
      skippedDirty:
        baseRefresh.outcome === 'skipped-dirty'
          ? [ctx.sanitizedBaseBranch, ...rebaseSummary.skippedDirty]
          : rebaseSummary.skippedDirty,
      skippedLocked:
        baseRefresh.outcome === 'skipped-locked'
          ? [ctx.sanitizedBaseBranch, ...rebaseSummary.skippedLocked]
          : rebaseSummary.skippedLocked,
      failed: rebaseSummary.failed,
      baseRefresh,
      tracked: trackedSummary,
    }
    await writeWorkerStatus(ctx.taskDir, report).catch((writeErr) =>
      workerLogError('Failed to write worker status:', getErrorMessage(writeErr)),
    )
    // The CDK sync-failing alarm counts this line against the one above
    // (WORKER_SYNC_DONE_LOG_PHRASE in canopycms-cdk worker-lifecycle.ts); changing its text
    // breaks the alarm. Only a cycle that ran to its end logs it: not a drain's early return,
    // not a throw.
    workerLog('Git sync complete')
  } catch (err) {
    const report = ctx.ensureStatusReport()
    // [REDACT] Persisted to worker-status.json and served to the browser
    // by the admin panel -- a fetch/push failure's message can embed the
    // bot token from the gateway's git URL.
    report.lastGitSyncError = {
      message: describeForStatus(err),
      at: new Date().toISOString(),
    }
    await writeWorkerStatus(ctx.taskDir, report).catch((writeErr) =>
      workerLogError('Failed to write worker status:', getErrorMessage(writeErr)),
    )
    throw err
  }
}

/**
 * A draining worker ends the sync cycle at the next stage boundary, never
 * mid-stage. The early return leaves the previous cycle's `lastGitSync` in
 * worker-status.json; the shutdown itself is recorded as `lastShutdown`.
 */
function stoppedForDrain(ctx: Pick<GitSyncContext, 'isDraining'>, nextStage: string): boolean {
  if (!ctx.isDraining()) return false
  workerLog(`Git sync stopped before ${nextStage}: the worker is draining`)
  return true
}

/** Foreign repositories already reported by this process, so each is logged once. */
const reportedForeignDirs = new Set<string>()

/**
 * Repair what killed provisioning and deletes left under the branches root: quarantine residue
 * at a branch's name (branch-provisioning.ts's `classifyFinalDir`) once it has been quiet for
 * {@link ORPHAN_YOUTH_THRESHOLD_MS}, then sweep stale `.prov-*`, `.deleting-*` and `.repair-*`
 * siblings and settings leftovers. Each directory is best-effort, like [SYNC-M2]. The provisioning
 * lock is taken zero-retry, so a live provisioner or admin action wins and the directory is
 * revisited next cycle.
 * @internal Exported for tests; `syncGit` runs it.
 */
export async function repairBranchDirResidue(
  ctx: Pick<GitSyncContext, 'contentBranchesPath' | 'remoteGitPath'>,
  now = Date.now(),
): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(ctx.contentBranchesPath, { withFileTypes: true })
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return
    throw err
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      await repairOneBranchDir(ctx, entry.name, now)
    } catch (err: unknown) {
      workerLogWarn(`  Residue check of ${entry.name} failed: ${getErrorMessage(err)}`)
    }
  }

  const leftovers = await sweepProvisioningLeftovers(
    ctx.contentBranchesPath,
    path.dirname(ctx.contentBranchesPath),
    now,
  )
  for (const { name, action, detail } of leftovers) {
    const line = `  Leftover ${name}: ${action}${detail ? ` (${detail})` : ''}`
    if (action === 'removed') workerLog(line)
    else if (action === 'failed') workerLogWarn(line)
    else workerLogError(line)
  }
}

async function repairOneBranchDir(
  ctx: Pick<GitSyncContext, 'contentBranchesPath' | 'remoteGitPath'>,
  dirName: string,
  now: number,
): Promise<void> {
  const dirPath = path.join(ctx.contentBranchesPath, dirName)
  // One stat for the common case: a live (or corrupt) branch is never residue.
  const hasMeta = await fs.access(path.join(dirPath, BRANCH_META_DIR, BRANCH_META_FILE)).then(
    () => true,
    () => false,
  )
  if (hasMeta) return

  const state = await classifyFinalDir(dirPath, ctx.remoteGitPath)
  if (state.kind === 'foreign' && !reportedForeignDirs.has(dirPath)) {
    reportedForeignDirs.add(dirPath)
    workerLogWarn(
      `  ${dirName} holds a git repository this deployment did not create; left for an admin`,
    )
  }
  if (state.kind !== 'residue') return

  let release: () => Promise<void>
  try {
    release = await tryAcquireProvisioningLock(
      ctx.contentBranchesPath,
      branchProvisioningLockName(dirName),
    )
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ELOCKED') return
    throw err
  }
  try {
    await quarantineResidueAt(ctx.contentBranchesPath, dirName, {
      minQuietMs: ORPHAN_YOUTH_THRESHOLD_MS,
      expectedRemoteUrl: ctx.remoteGitPath,
      now,
    })
  } finally {
    await releaseProvisionedWorkspace(release, dirName)
  }
}

/**
 * [C1] Remove `.trash-*` branch directories (created by the admin purge action,
 * api/admin-branch-health.ts, and by residue quarantine, branch-provisioning.ts)
 * whose name-embedded stamp is older than {@link TRASH_RETENTION_MS}. A name
 * whose trailing stamp fails to parse is left alone and logged once per cycle:
 * both writers end every name with one, so it is worth a human looking.
 */
export async function cleanupTrashedBranchDirs(
  ctx: Pick<GitSyncContext, 'contentBranchesPath'>,
): Promise<number> {
  let entries: string[]
  try {
    entries = await fs.readdir(ctx.contentBranchesPath)
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return 0
    throw err
  }

  const now = Date.now()
  let removed = 0
  let loggedUnparseable = false

  for (const name of entries) {
    if (!name.startsWith('.trash-')) continue

    const stampDate = parseDirStamp(name)
    if (!stampDate) {
      if (!loggedUnparseable) {
        workerLog(`CanopyCMS: Skipping trash dir with unparseable stamp: ${name}`)
        loggedUnparseable = true
      }
      continue
    }

    if (now - stampDate.getTime() < TRASH_RETENTION_MS) continue

    try {
      await fs.rm(path.join(ctx.contentBranchesPath, name), {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      })
      removed++
    } catch (err: unknown) {
      workerLogError(
        `CanopyCMS: Failed to remove trashed branch dir ${name}:`,
        getErrorMessage(err),
      )
    }
  }

  return removed
}

/**
 * Warned (base path + tracked file list) pairs, so a repo that tracks
 * `.canopy-meta/` is called out once per worker process rather than every cycle;
 * worker-status.json carries it every cycle regardless.
 */
const warnedTrackedCanopyState = new Set<string>()

/**
 * Fast-forward the base branch's own working-tree clone
 * (content-branches/<baseBranch>) to match remote.git's <baseBranch>, every sync
 * cycle, so the drift window is bounded by gitSyncInterval.
 *
 * A dedicated, explicit and LOUD step rather than a side effect of the rebase
 * loop, whose skip paths (a dirty tree, a missing .git) are silent: a wedged
 * base clone otherwise leaves no diagnosable signal, and an editor forking a
 * new branch "from base" silently gets a stale snapshot. The returned outcome
 * goes to worker-status.json for the same reason.
 *
 * ff-only on purpose: this clone must stay a linear mirror of remote.git's
 * <baseBranch>, so a merge that isn't a fast-forward (diverged local
 * history) is left untouched rather than force-resolved.
 *
 * Holds the provisioning lock and then, like the rebase loop, the [SYNC-C1]
 * content-write lock, both try-only: the base branch is writable in dev, and
 * a save racing the merge's working-tree update can be overwritten by it.
 */
export async function refreshBaseBranchWorkspace(ctx: GitSyncContext): Promise<BaseRefreshReport> {
  // Sanitized name for the workspace directory (a base branch containing
  // e.g. '/' would otherwise stat a wrong nested path here forever).
  const basePath = path.join(ctx.contentBranchesPath, ctx.sanitizedBaseBranch)
  let trackedCanopyMeta: string[] | undefined
  let releaseProvisioning: (() => Promise<void>) | undefined
  let releaseContentLock: ContentWriteLockRelease | undefined

  try {
    // Held to the end, so no git step below races a clone of this directory.
    const hold = await holdProvisionedWorkspace(ctx.contentBranchesPath, ctx.sanitizedBaseBranch)
    if (hold.kind === 'locked') {
      workerLog(
        `Base branch workspace (${ctx.baseBranch}): provisioning lock held elsewhere, skipping refresh`,
      )
      return { outcome: 'skipped-locked' }
    }
    if (hold.kind === 'not-provisioned') {
      workerLog(`Base branch workspace (${ctx.baseBranch}): not yet provisioned, skipping refresh`)
      return { outcome: 'skipped-not-provisioned' }
    }
    releaseProvisioning = hold.release

    let contentLockCompromised = false
    try {
      releaseContentLock = await tryAcquireContentWriteLock(basePath, (lockErr) => {
        contentLockCompromised = true
        workerLogWarn(
          `Base branch workspace (${ctx.baseBranch}): content-write lock compromised mid-refresh: ${getErrorMessage(lockErr)}`,
        )
      })
    } catch (lockErr: unknown) {
      if (isNodeError(lockErr) && lockErr.code === 'ELOCKED') {
        workerLog(
          `Base branch workspace (${ctx.baseBranch}): content write in progress, skipping refresh`,
        )
        return { outcome: 'skipped-locked' }
      }
      throw lockErr
    }

    // Checked before each destructive step: a lost provisioning lock means
    // another process may be cloning into this directory, a lost content lock
    // that an editor save may be landing in it.
    const lockLost = async (): Promise<BaseRefreshReport | null> => {
      const held = !contentLockCompromised && ((await releaseContentLock?.isHeld()) ?? false)
      if (!hold.isCompromised() && held) return null
      const lost = hold.isCompromised() ? 'provisioning' : 'content-write'
      workerLogWarn(
        `Base branch workspace (${ctx.baseBranch}): ${lost} lock lost mid-refresh, stopping`,
      )
      return { outcome: 'skipped-locked', trackedCanopyMeta }
    }

    // Idempotent, and applied every cycle so any clone lacking it gets it.
    await ensureGitExcludePattern(basePath, `${CANOPY_META_DIR}/`)

    // A planted key would run in this worker's merge or checkout; the catch below reports it.
    await assertSharedRepoConfig(basePath, 'worktree')
    // The pins also keep the merge non-interactive (core.editor=true).
    const baseGit = sharedRepoGit(basePath, 'worktree', {
      // DEP-H1: a hung fetch/merge against this EFS-backed clone would stall
      // the sync loop forever (scheduleLoop only reschedules after completion).
      // Inactivity-based, so a slow-but-flowing transfer is unaffected.
      timeout: { block: ctx.taskTimeoutMs },
    })

    const trackedState = await listTrackedCanopyState(baseGit)
    if (trackedState.length > 0) {
      trackedCanopyMeta = trackedState.slice(0, MAX_REPORTED_PATHS)
      const warnKey = `${basePath}\0${trackedState.join('\0')}`
      if (!warnedTrackedCanopyState.has(warnKey)) {
        warnedTrackedCanopyState.add(warnKey)
        workerLogWarn(
          `Base branch (${ctx.baseBranch}) tracks canopycms state that must not be committed: ` +
            `${trackedState.join(', ')}. To fix, ${TRACKED_CANOPY_STATE_FIX}.`,
        )
      }
    }

    let status = await baseGit.status([...SHARED_REPO_STATUS_ARGS])
    const lostBeforeRestore = await lockLost()
    if (lostBeforeRestore) return lostBeforeRestore
    if (await restoreRetiredSchemaCache(baseGit, status)) {
      workerLog(
        `Base branch workspace (${ctx.baseBranch}): restored the retired in-tree schema cache`,
      )
      status = await baseGit.status([...SHARED_REPO_STATUS_ARGS])
    }

    // Nothing makes this clone read-only, and a direct edit here wedges every
    // editor's view of the base branch until an operator intervenes, so a dirty
    // tree is loud, not a quiet skip. Only TRACKED content changes block the
    // refresh: canopycms's own state never does, and neither does a stray
    // untracked file. A modified tracked file or an untracked one that would
    // collide with incoming content makes the --ff-only merge below refuse and
    // report `failed`; an IGNORED file, which every .canopy-meta file is, git
    // overwrites instead.
    const trackedDirty = status.files
      .filter((f) => !isUntracked(f) && !isCanopyInternalPath(f.path))
      .map((f) => f.path)
    if (trackedDirty.length > 0) {
      workerLogError(
        `Base branch workspace (${ctx.baseBranch}) has uncommitted changes -- skipping refresh. Dirty files: ${trackedDirty.join(', ')}`,
      )
      return {
        outcome: 'skipped-dirty',
        dirtyFiles: trackedDirty.slice(0, MAX_REPORTED_PATHS),
        message: `${trackedDirty.length} uncommitted tracked file(s) in the base branch workspace`,
        trackedCanopyMeta,
      }
    }

    // Raw (unsanitized) name from here on: these are git ref operations
    // against remote.git's <baseBranch>, not filesystem paths, so they must use
    // the same name GitHub knows the branch by.
    await fetchFromRemoteGit(baseGit, ctx.remoteGitPath, ctx.baseBranch)

    // rev-list, not status.behind, which needs an upstream tracking branch that
    // is not guaranteed here. Against the just-fetched tip: a fetch by path
    // updates no remote-tracking ref. Pin FETCH_HEAD to a SHA immediately -- it
    // is one shared mutable file per repo, silently repointed by any other fetch.
    const fetchedTip = (await baseGit.revparse(['FETCH_HEAD'])).trim()
    const behindCount = parseInt(
      (await baseGit.raw(['rev-list', '--count', `HEAD..${fetchedTip}`])).trim(),
      10,
    )

    if (behindCount > 0) {
      const refused = await refuseIncomingCanopyState(baseGit, 'HEAD', fetchedTip)
      if (refused) {
        workerLogError(`Base branch workspace (${ctx.baseBranch}): ${refused}`)
        return { outcome: 'failed', message: redactCredentials(refused), trackedCanopyMeta }
      }
      const lostBeforeMerge = await lockLost()
      if (lostBeforeMerge) return lostBeforeMerge
      // Untrack, in the index only, any state the tip has stopped tracking:
      // the merge would otherwise refuse to overwrite a modified copy, or
      // delete a clean one from disk. Safe here and not in the rebase loop,
      // because this clone has no commits of its own to replay. State still
      // tracked upstream is unchanged there, or was refused above.
      const { droppedUpstream } = await splitByUpstreamTracking(baseGit, trackedState, fetchedTip)
      if (droppedUpstream.length > 0) {
        await untrackInIndex(baseGit, droppedUpstream)
        workerLog(
          `Base branch workspace (${ctx.baseBranch}): stopped tracking ${droppedUpstream.join(', ')}, as upstream has`,
        )
      }
      // Outside the try below: a refusal is not a diverged history.
      await assertNoIncomingSubmodules(baseGit, basePath, 'HEAD', fetchedTip)
      try {
        await baseGit.merge(['--ff-only', fetchedTip])
      } catch (err) {
        workerLogError(
          `Base branch workspace (${ctx.baseBranch}) failed to fast-forward (diverged local history?): ${getErrorMessage(err)}`,
        )
        return {
          outcome: 'failed',
          // [REDACT] Served to the browser by the admin panel.
          message: redactCredentials(`failed to fast-forward: ${getErrorMessage(err)}`),
          trackedCanopyMeta,
        }
      }
      await invalidateBranchContentCaches(basePath)
    }

    // Hygiene: conflictStatus/conflictFiles are meaningless for the base
    // branch's own metadata, which is excluded from the rebase loop's
    // conflict-resolution pass. Guarded on already-clean, like that loop:
    // save() eager-regenerates the branch registry (O(branch count) EFS reads),
    // so skip it when there is nothing to clear.
    const currentMeta = await BranchMetadataFileManager.loadOnly(basePath)
    const conflictStatus = currentMeta?.branch.conflictStatus
    const conflictFiles = currentMeta?.branch.conflictFiles
    const alreadyClean =
      (conflictStatus === undefined || conflictStatus === 'clean') &&
      (conflictFiles === undefined || conflictFiles.length === 0)
    if (!alreadyClean) {
      const meta = getBranchMetadataFileManager(basePath, ctx.contentBranchesPath)
      await meta.save({
        branch: { name: ctx.baseBranch, conflictStatus: 'clean', conflictFiles: [] },
      })
    }

    // One concise per-cycle line -- the diagnostic for the next live deploy.
    workerLog(
      behindCount > 0
        ? `Base branch workspace (${ctx.baseBranch}): fast-forwarded ${behindCount} commit(s)`
        : `Base branch workspace (${ctx.baseBranch}): up to date`,
    )
    if (trackedCanopyMeta && behindCount > 0) {
      const stillTracked = await listTrackedCanopyState(baseGit)
      trackedCanopyMeta =
        stillTracked.length > 0 ? stillTracked.slice(0, MAX_REPORTED_PATHS) : undefined
    }
    return { outcome: behindCount > 0 ? 'refreshed' : 'up-to-date', trackedCanopyMeta }
  } catch (err) {
    workerLogError(
      `Base branch workspace (${ctx.baseBranch}) refresh failed: ${getErrorMessage(err)}`,
    )
    // [REDACT] Served to the browser by the admin panel.
    return {
      outcome: 'failed',
      message: describeForStatus(err),
      trackedCanopyMeta,
    }
  } finally {
    if (releaseContentLock) {
      await releaseContentLock().catch((err: unknown) => {
        workerLogWarn(
          `Base branch workspace (${ctx.baseBranch}): failed to release content-write lock: ${getErrorMessage(err)}`,
        )
      })
    }
    if (releaseProvisioning) {
      await releaseProvisionedWorkspace(releaseProvisioning, ctx.sanitizedBaseBranch)
    }
  }
}
