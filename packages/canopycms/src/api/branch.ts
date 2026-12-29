import path from 'node:path'
import * as z from 'zod'

import type { BranchAddBy, BranchContext, BranchHold, BranchMetadata } from '../types'
import { BranchWorkspaceManager, type ProvisionOutcome } from '../branch-workspace'
import { BranchDirOccupiedError, BranchProvisioningBusyError } from '../branch-provisioning'
import { deleteBranchWorkspace, type DeleteBranchWorkspaceOptions } from '../branch-delete'
import type { ApiContext, ApiRequest, ApiResponse } from './types'
import { isCreatorsRecentBranch } from './branch-create-window'
import { defineEndpoint } from './route-builder'
import { branchAccessDenial } from './guards'
import { isNobody } from '../system-users'
import { createDebugLogger } from '../utils/debug'
import { clientOperatingStrategy } from '../operating-mode'
import { DELETE_NEEDS_ADMIN_REASON } from '../editor/copy'
import { getErrorMessage } from '../utils/error'
import { isEmailAddress } from '../utils/email-address'
import { filePathExists } from '../utils/fs'
import { isNetworkRemoteUrl, readHeadCommitFromFiles } from '../utils/git'
import { isGitKilled } from '../utils/git-client'
import { parseCreatedBranchName, sanitizeBranchName, isSettingsBranchName } from '../paths'
import { GitManager } from '../git-manager'
import { syncDeleteRemoteBranch } from './github-sync'
import { branchNameSchema, branchParamSchema } from './validators'
import { baseBranchOf } from '../utils/base-branch'
import { shortNameOf } from '../branch-param'
import { namespaceAncestors } from '../operating-mode/branch-namespace'
import { getTaskQueueDir } from '../task-queue/task-queue-config'
import { readWorkerStatus } from '../task-queue/worker-status'
import type { UserProfile } from '../auth/types'
import { lookupUserProfiles } from '../auth/user-metadata-lookup'

const log = createDebugLogger({ prefix: 'BranchAPI' })

/**
 * A listed branch plus server-computed protected-base-branch flags (see
 * authorization/protected-branch.ts). Optional on the wire, matching the
 * `defaultBranch` precedent -- this server always emits all three, but an
 * older server won't. That optionality does not make the two directions
 * symmetric: the editor client now defaults every missing flag fail-closed
 * (`?? true`), so a NEW client talking to an OLD server that omits these
 * fields degrades to fully locked -- read-only, Submit hidden, and (see
 * `branchLockState`'s `branchDataUnavailable`) a "could not be loaded" status --
 * rather than silently behaving as if nothing changed. That is by design:
 * wire compatibility here means "doesn't break", not "behaves the same".
 */
export interface BranchListItem extends Omit<
  BranchMetadata,
  | 'review'
  | 'keptOverGitHub'
  | 'lastGitHubTip'
  | 'rewrittenOnGitHub'
  | 'submitUnfinished'
  | 'unpublishedAtMerge'
  | 'submitNotQueued'
  | 'rebaseFailure'
  | 'pullRequestHold'
> {
  /** What is stuck and needs a person, for the branch card. Names no file. */
  hold?: BranchHold
  /** The last submit didn't finish, which the server refuses Approve for. */
  approveBlocked?: boolean
  /**
   * What pull request links carry for this branch, which `?branch=` and the `/:branch` segment
   * accept beside `name` (branch-param.ts's `shortNameOf`): `name` less the namespace for a branch
   * in it, else the full `name`.
   */
  shortName?: string
  isProtected?: boolean
  readOnly?: boolean
  /**
   * True when content writes are rejected -- base-branch read-only OR a status
   * lock (submitted/approved/archived). The editor renders its locked state off
   * this instead of re-deriving the status rule client-side; `readOnly` still
   * distinguishes WHICH lock applies, for the status copy.
   */
  writeBlocked?: boolean
  /**
   * Populated from {@link BranchWriteProtection.submitBlockedIncludingStatus},
   * or true for a branch rewritten on GitHub
   * -- READ THAT DOC COMMENT before touching this field. On the wire this
   * name means the COMPOUND answer (base-branch OR non-'editing' status),
   * mirroring how `writeBlocked` above is the compound of `readOnly` + status
   * while `readOnly` alone is just the base-branch part: `isProtected` /
   * `submitBlocked` here is the same two-part shape (protected-branch.ts's
   * `submitBlockedIncludingStatus = protection.submitBlocked || status !==
   * 'editing'`). Do NOT "simplify" this to `protection.submitBlocked` --
   * that field means ONLY "is the base branch" (it is what
   * `api/guards.ts`'s `submittableBranch` guard reads, and that guard must
   * keep refusing the base branch regardless of status), so swapping it in
   * here would silently stop blocking submit on a submitted/approved/
   * archived non-base branch.
   */
  submitBlocked?: boolean
  /** What the viewer may do to the branch's access list (authorization/branch-sharing.ts). */
  sharing?: {
    isOwner: boolean
    canAdd: boolean
    canManage: boolean
    /** The list decides who may open the branch, even when empty. */
    restricted: boolean
    /**
     * No list or lockdown is in force, and the site default lets everyone who can sign in open it,
     * bar anyone excluded.
     */
    openToEveryone: boolean
    addBy: BranchAddBy
  }
  /**
   * The commit a branch in review held when it was listed, which Approve and Request changes send
   * back to say what the reviewer saw (api/branch-review.ts). Only on a listing.
   */
  headSha?: string
}

/**
 * Response type for branch creation and the workflow transitions. Carries the
 * list-item shape (server-computed flags included) so the editor can show the
 * result without waiting for a listing that may lag behind it.
 */
export type BranchListItemResponse = ApiResponse<{
  branch: BranchListItem
  /** Set when the request succeeded but a secondary effect failed; show it to the user. */
  warning?: string
}>

/** Response type for listing branches */
export type BranchListResponse = ApiResponse<{
  branches: BranchListItem[]
  /**
   * The server's effective default branch (the detected active branch in dev
   * mode). Clients without an explicitly pinned branch should open this one.
   * Optional on the wire so older servers remain compatible.
   */
  defaultBranch?: string
  /** Profiles of the listed branches' creators, in no order; unknown ids are absent. */
  users: UserProfile[]
  /**
   * The server's clock as it answered, in ms since the epoch, so the editor times a wait for the
   * latest changes against the clock that stamped the request rather than the browser's.
   */
  serverTime?: number
}>

/** Response type for branch deletion */
export type BranchDeleteResponse = ApiResponse<{
  deleted: boolean
  /**
   * Set when branch.json was removed (so the branch is logically gone from
   * the registry) but the full directory removal failed -- an orphan clone
   * persists on disk, invisible to the API, until manually cleaned up.
   */
  cleanupWarning?: string
}>

/** One change's worth of ids; a list of a few hundred is already more than a person reviews. */
const MAX_ACCESS_ENTRIES = 200
const accessIdSchema = z.string().min(1).max(256)
const accessEntriesSchema = z
  .object({
    users: z.array(accessIdSchema).max(MAX_ACCESS_ENTRIES).optional(),
    groups: z.array(accessIdSchema).max(MAX_ACCESS_ENTRIES).optional(),
  })
  .strict()

/** Addresses one request may look up; each counts against the email limit (api/people.ts). */
const MAX_ACCESS_EMAILS = 20
const accessAddSchema = z
  .object({
    users: z.array(accessIdSchema).max(MAX_ACCESS_ENTRIES).optional(),
    groups: z.array(accessIdSchema).max(MAX_ACCESS_ENTRIES).optional(),
    emails: z
      .array(z.string().trim().max(320).refine(isEmailAddress, 'Invalid email address'))
      .max(MAX_ACCESS_EMAILS)
      .optional(),
  })
  .strict()

const createBranchBodySchema = z.object({
  branch: branchNameSchema,
  title: z.string().optional(),
  description: z.string().optional(),
  access: z.object({ add: accessAddSchema.optional() }).strict().optional(),
})

const updateBranchAccessBodySchema = z
  .object({
    add: accessAddSchema.optional(),
    remove: accessEntriesSchema.optional(),
    restricted: z.boolean().optional(),
    addBy: z.enum(['members', 'owner', 'admins']).optional(),
    unexclude: accessEntriesSchema.optional(),
  })
  .strict()

import {
  accessForViewer,
  branchSharingRights,
  hasAccessList,
  isAllowedByTarget,
  isPrivileged,
  isAdmin,
  loadPathPermissions,
  resolveDefaultPathAccess,
  getBranchProtection,
  getBranchWriteProtection,
  resolveBranchSharing,
} from '../authorization'
import { changeBranchAccess, initialBranchAccess, recordRecentShares } from './branch-access'
import { logBranchAccessChange } from '../utils/access-log'
import type { DefaultPathAccess, PathPermission } from '../config'
import type { CanopyUser } from '../user'
import { operatingStrategy } from '../operating-mode'

/**
 * Whether `user` may create branches: admins and reviewers always; anyone else when the edit
 * default (`defaultPathAccess`) is `'allow'`, or when some rule's edit target admits them by the
 * test content access uses (`isAllowedByTarget`, authorization/path.ts). That approximates "may
 * edit at least one path" from above: content access applies the first rule a path matches, so an
 * earlier rule can shadow an admitting one, or cover every path the default would allow, and this
 * still answers yes. A site with no rules and a `'deny'` edit default leaves it to admins and
 * reviewers.
 * @internal Exported for tests.
 */
export const canCreateBranch = (
  user: CanopyUser,
  pathPermissions: PathPermission[],
  defaultPathAccess: DefaultPathAccess,
): { allowed: boolean; reason: string } => {
  if (isPrivileged(user.groups)) return { allowed: true, reason: 'privileged_user' }
  if (resolveDefaultPathAccess(defaultPathAccess, 'edit') === 'allow') {
    return { allowed: true, reason: 'default_allows_edit' }
  }
  if (pathPermissions.some((rule) => rule.edit && isAllowedByTarget(rule.edit, user))) {
    return { allowed: true, reason: 'path_access' }
  }
  return { allowed: false, reason: 'no_path_access' }
}

/**
 * {@link canCreateBranch} over the site's path permissions, read from the settings workspace as
 * content access reads them (authorization/content.ts `createContentAccessChecker`), and its
 * `defaultPathAccess`.
 */
export const branchCreatePermission = async (
  ctx: ApiContext,
  user: CanopyUser,
): Promise<{ allowed: boolean; reason: string }> => {
  const { config } = ctx.services
  const settingsRoot = await ctx.services.getSettingsBranchRoot()
  return canCreateBranch(
    user,
    await loadPathPermissions(settingsRoot, config.mode),
    config.defaultPathAccess ?? 'deny',
  )
}

export interface CreateBranchBody {
  branch: string
  title?: string
  description?: string
  /** People to share the new branch with at once, by the same rules as a later share. */
  access?: { add?: { users?: string[]; groups?: string[]; emails?: string[] } }
}

/**
 * Read-only resolution of the local `remote.git` mirror's path, or undefined
 * when none is configured/auto-detectable (ordinary dev mode) -- callers must
 * still check `isNetworkRemoteUrl`/`filePathExists` before touching it.
 *
 * Resolving remote.git's path must not have side effects:
 * GitManager.resolveRemoteUrl is NOT safe to call for this -- in dev mode its
 * shouldAutoInitLocal branch CREATES a simulated remote as a side effect of
 * merely asking where one would be. So this resolves read-only, mirroring
 * resolveRemoteUrl's own precedence for its first three sources only
 * (config.defaultRemoteUrl -> env var -> the strategy's auto-detect path);
 * resolveRemoteUrl's fourth source (auto-init) is exactly the side effect
 * being avoided, so it has no read-only equivalent here.
 *
 * Shared by createBranchHandler (create-time collision check against the
 * mirror) and remoteCopiesOf (removing the deleted branch's stale local
 * head from the mirror) -- the two halves of the same lifecycle: what create
 * checks, delete must clean up.
 */
const resolveReadOnlyMirrorPath = (
  ctx: ApiContext,
  strategy: ReturnType<typeof operatingStrategy>,
): string | undefined => {
  const remoteUrlConfig = strategy.getRemoteUrlConfig()
  return (
    ctx.services.config.defaultRemoteUrl ??
    process.env[remoteUrlConfig.envVarName] ??
    remoteUrlConfig.autoDetectRemotePath
  )
}

/**
 * A branch as `viewer` may see it, with server-computed protected-base-branch flags. Every
 * branch response outside the admin-only repairs goes through here. Reads config per call so
 * dev-mode refreshActiveBranch() updates are reflected.
 */
export const toBranchListItem = (
  config: ApiContext['services']['config'],
  branch: BranchMetadata,
  viewer: CanopyUser,
): BranchListItem => {
  const protection = getBranchWriteProtection(config, branch.name, branch.baseBranch, branch.status)
  const access = branch.access ?? {}
  const rights = branchSharingRights(viewer, branch, {
    isProtected: protection.isProtected,
    whoCanAdd: resolveBranchSharing(config).whoCanAdd,
  })
  const restricted = hasAccessList(access)
  // `review` names the reviewer, whom the editor has no use for. `keptOverGitHub` and
  // `rebaseFailure` can name files, which a viewer's path rules can hide; System Health reads
  // failures from the admin endpoint. The others are the worker's.
  const {
    review: _review,
    keptOverGitHub: _kept,
    lastGitHubTip: _tip,
    rewrittenOnGitHub: _rewritten,
    submitUnfinished: _unfinished,
    submitNotQueued,
    unpublishedAtMerge: _unpublished,
    rebaseFailure: _failure,
    pullRequestHold,
    ...listed
  } = branch
  const inReview = branch.status === 'submitted' || branch.status === 'approved'
  const rewritten = branch.rewrittenOnGitHub !== undefined && branch.status !== 'archived'
  const hold: BranchHold | undefined = rewritten
    ? { kind: 'rewritten' }
    : !inReview
      ? branch.unpublishedAtMerge
        ? { kind: 'unpublished-at-merge' }
        : branch.status === 'archived' && branch.rewrittenOnGitHub !== undefined
          ? { kind: 'rewritten-at-merge' }
          : undefined
      : branch.submitUnfinished
        ? {
            kind: 'submit-unfinished',
            opened: branch.pullRequestNumber !== undefined,
            notQueued: submitNotQueued,
          }
        : pullRequestHold
  return {
    ...listed,
    hold,
    approveBlocked: (inReview && branch.submitUnfinished) || undefined,
    shortName: shortNameOf(config, branch.name),
    access: accessForViewer(access, viewer, rights, isAdmin(viewer.groups)),
    sharing: {
      isOwner: rights.isOwner,
      canAdd: rights.canAdd,
      canManage: rights.canManage,
      restricted,
      openToEveryone:
        !restricted && config.defaultBranchAccess === 'allow' && !access.managerOrAdminAllowed,
      addBy: access.addBy ?? resolveBranchSharing(config).whoCanAdd,
    },
    isProtected: protection.isProtected,
    readOnly: protection.readOnly,
    writeBlocked: protection.writeBlocked,
    // The worker refuses to push such a branch, so a submit could only fail later.
    submitBlocked: protection.submitBlockedIncludingStatus || rewritten,
  }
}

/**
 * The API's static top-level route segments, which the router ranks above `/:branch`, so a branch
 * whose short name is one would be shadowed. `http/router.test.ts` holds this list to the router.
 * @internal Exported for tests.
 */
export const TOP_LEVEL_ROUTE_SEGMENTS: readonly string[] = [
  'admin',
  'assets',
  'branches',
  'groups',
  'permissions',
  'users',
  'whoami',
]

/**
 * The names of the branches outside `namespace` a URL can reach, which neither a new branch's
 * short name nor its ref may take, since the base and active branches resolve first and a short
 * name would shadow the rest (branch-param.ts): the base, the configured active branch, every
 * workspace outside the namespace, and the exact names the GitHub gateway protects as the last git
 * sync recorded them in worker-status.json. Namespace
 * workspaces are left out, so a creator's retry of a create that already landed reaches the key
 * check's idempotent answer instead of a refusal.
 */
const outsideBranchNames = (
  config: ApiContext['services']['config'],
  namespace: string,
  listed: readonly BranchContext[],
  gatewayProtected: readonly string[],
): Set<string> => {
  const base = baseBranchOf(config)
  return new Set([
    base,
    config.defaultActiveBranch ?? base,
    ...listed.map((context) => context.branch.name).filter((name) => !name.startsWith(namespace)),
    ...gatewayProtected,
  ])
}

/** @internal Exported for tests. */
export const createBranchHandler = async (
  ctx: ApiContext,
  req: ApiRequest,
  body: z.infer<typeof createBranchBodySchema>,
): Promise<BranchListItemResponse> => {
  return log.timed('api', 'createBranch', async () => {
    const { config } = ctx.services
    const strategy = operatingStrategy(config.mode)
    // Every branch an editor creates is in the namespace the GitHub gateway writes
    // (worker/branch-policy.ts): its ref is the namespace followed by the typed name, sanitized.
    let namespace: string
    try {
      namespace = strategy.getBranchNamespace(config)
    } catch (err: unknown) {
      return {
        ok: false,
        status: 500,
        error: `Branches cannot be created until an administrator fixes the branch namespace: ${getErrorMessage(err)}`,
      }
    }
    const { workerStatus } = await readWorkerStatus(getTaskQueueDir(config))
    const gatewayNamespace = workerStatus?.gatewayBranchNamespace
    // The worker reports the namespace once a git sync reads one from the gateway's health
    // (worker/git-sync.ts). A worker that predates the namespace never reports one, and its rebase
    // loop renames a namespace branch to its directory, which no request then resolves. Where
    // branches publish through the worker, creation waits for the report.
    if (gatewayNamespace === undefined && strategy.supportsPullRequests()) {
      return {
        ok: false,
        status: 503,
        error:
          "Branches cannot be created yet: the CMS worker has not reported the GitHub gateway's " +
          'branch namespace. Ask an administrator to check that the worker (canopycms-cdk) runs ' +
          'this release and that its git sync reaches the gateway, then try again.',
      }
    }
    if (gatewayNamespace !== undefined && gatewayNamespace !== namespace) {
      return {
        ok: false,
        status: 409,
        error:
          `Branches cannot be created: this CMS creates them in "${namespace}", but the GitHub ` +
          `gateway publishes only branches in "${gatewayNamespace}", so none could be published. ` +
          'Ask an administrator to make the two agree.',
      }
    }

    const named = parseCreatedBranchName(body.branch, namespace)
    if (!named.ok) return nameRefused(400, named.error)
    const { name: branchName, shortName } = named
    const key = sanitizeBranchName(branchName)
    log.debug('api', 'Create branch request', {
      branchName,
      userId: req.user.userId,
    })

    // Scope note: the remote-mirror check further down applies ONLY to this
    // user-facing creation path; http/handler.ts's auto-create (base/active
    // branches) and loadOrCreateBranchContext provision known names. Every
    // provisioning path, this one included, also refuses a settings branch in
    // BranchWorkspaceManager.openOrCreateBranch.

    // Settings live in a separate directory but share the git remote, so a content branch may not
    // take the settings branch's ref. Compared sanitized, the form git and disk use.
    if (strategy.usesSeparateSettingsBranch()) {
      const settingsBranchName = strategy.getSettingsBranchName(config)
      if (key === sanitizeBranchName(settingsBranchName)) {
        return nameRefused(
          400,
          'Cannot create content branch with settings branch name (git branch name collision)',
        )
      }
    }
    // The handler answers any `/:branch` segment in the settings range as not found
    // (http/handler.ts), so a branch with such a short name could never be opened.
    if (isSettingsBranchName(shortName, strategy.getSettingsBranchName(config))) {
      return nameRefused(
        400,
        `"${shortName}" is a name CanopyCMS keeps for its settings. Choose a different name.`,
      )
    }

    // Reject the base branch name outright, even before the base branch is
    // provisioned. No recorded fork point exists yet for a not-yet-created
    // branch, so this checks config protection only.
    const { isProtected } = getBranchProtection(config, branchName)
    if (isProtected) return nameRefused(400, 'Cannot create a branch with the base branch name')

    if (TOP_LEVEL_ROUTE_SEGMENTS.includes(shortName)) {
      return nameRefused(
        400,
        `"${shortName}" is a name CanopyCMS uses for itself. Choose a different name.`,
      )
    }

    if (!ctx.services.registry) {
      return {
        ok: false,
        status: 400,
        error: 'Branch registry not initialized — ensure the workspace has been initialized',
      }
    }
    const listed = await ctx.services.registry.list()
    const outside = outsideBranchNames(
      config,
      namespace,
      listed,
      workerStatus?.gatewayProtectedBranches ?? [],
    )
    if (outside.has(shortName) || outside.has(branchName)) {
      return nameRefused(
        409,
        `"${shortName}" is already the name of another branch. Choose a different name.`,
      )
    }

    // A name collision with ANY existing branch answers before a clone is paid
    // for. Provisioning never merges into an existing branch either: it reports
    // `exists`, mapped the same way below. Compared by key, the workspace directory.
    const existingBranch = await ctx.services.registry.getByKey(key)
    if (existingBranch) {
      return existingBranchResponse(ctx, req, existingBranch, named)
    }

    // L2: create-time collision check against this deployment's local
    // GitHub mirror (`remote.git`). The CMS Lambda has no internet access
    // (PRIVATE_ISOLATED subnets, no NAT -- see AGENTS.md), so a synchronous
    // GitHub API call at branch-create time is not possible. But remote.git
    // is BOTH this deployment's local git origin AND a mirror of GitHub's
    // view of the repo: worker/git-sync.ts's syncGit() fetches GitHub into it
    // (see GITHUB_TRACKING_REF_PREFIX's doc comment in git-manager.ts) and
    // then reconciles refs/heads/* without touching editor work, so it carries both
    // this deployment's local heads and GitHub's view -- readable offline by
    // this same Lambda, since it resolves to the same EFS inode the worker
    // uses. Reading it here catches a collision with a branch another
    // CanopyCMS deployment sharing this repo (or a direct push to GitHub)
    // already created -- something the local registry check above cannot
    // see -- and a branch named after part of the namespace, which git
    // cannot hold beside any branch in it.
    //
    const resolvedMirrorPath = resolveReadOnlyMirrorPath(ctx, strategy)

    if (!resolvedMirrorPath) {
      // No mirror configured or auto-detected at all. This is the ORDINARY
      // dev-mode case, not an anomaly: DevStrategy's getRemoteUrlConfig()
      // has no autoDetectRemotePath (its simulated remote lives at the
      // relative defaultRemotePath instead), so unless an adopter sets
      // defaultRemoteUrl this resolves to undefined on every create. Logged
      // at debug, not warn, so dev doesn't emit a warning per branch
      // creation for the expected shape. Cross-deployment collisions are a
      // prod concern; dev mode being uncovered here is deliberate.
      //
      // Purely additive guard either way: skip and let creation proceed
      // rather than fail closed -- a genuinely missing remote.git fails
      // loudly a moment later when the branch workspace is cloned from it.
      log.debug('api', 'No remote.git mirror resolved -- skipping create-time collision check')
    } else if (isNetworkRemoteUrl(resolvedMirrorPath)) {
      // A network URL (http(s)/ssh/git) means the internet-less Lambda
      // cannot reach it synchronously (see AGENTS.md's deployment
      // architecture) -- skip quietly, this is expected shape rather than a
      // misconfiguration worth warning about.
      log.debug('api', 'Resolved remote is a network URL -- skipping create-time collision check')
    } else if (!(await filePathExists(resolvedMirrorPath))) {
      // Distinct from "mirror unreadable" below: nothing exists at the
      // resolved path yet.
      log.warn(
        'api',
        'remote.git not found at resolved path -- skipping create-time collision check',
        { path: resolvedMirrorPath },
      )
    } else {
      try {
        for (const ancestor of namespaceAncestors(namespace)) {
          // Local heads too: remote.git cannot take the new branch beside one either.
          if (await GitManager.bareRemoteHasBranch(resolvedMirrorPath, ancestor)) {
            return {
              ok: false,
              status: 409,
              error:
                `Branches cannot be created: a branch named "${ancestor}" exists on the remote, ` +
                'and git cannot hold a branch inside another. Ask an administrator to rename or ' +
                'delete it.',
            }
          }
        }
        const [inside] = await GitManager.bareRemoteBranchesInside(resolvedMirrorPath, branchName)
        if (inside !== undefined) {
          return nameRefused(
            409,
            `"${shortName}" cannot be created: the remote has a branch named "${inside}" inside ` +
              'it, and git cannot hold both. Choose a different name.',
          )
        }
        const collision = await GitManager.bareRemoteHasBranch(
          resolvedMirrorPath,
          branchName,
          // GitHub's view only -- see bareRemoteHasBranch. A local head in
          // remote.git survives an editor-side branch delete forever, so
          // including refs/heads/* here would make the ordinary create ->
          // publish -> merge -> delete -> reuse cycle 409 permanently on a name
          // the user just deleted. Locally-live branches are already rejected
          // by the registry check above.
          { namespaces: 'tracking' },
        )
        if (collision) {
          return nameRefused(
            409,
            `A branch named "${shortName}" already exists on the remote. ` +
              `It may have been created by another CanopyCMS deployment sharing this ` +
              `repository, pushed directly to GitHub, or left behind by an earlier branch ` +
              `of the same name. Choose a different name.`,
          )
        }
        // No collision: GitHub does not have this name. Clear any STALE local
        // head the mirror still carries for it, so this new branch's first
        // publish can't be rejected non-fast-forward against a leftover tip.
        // remoteCopiesOf's cleanup (below) handles the common case, but
        // cannot cover every ordering: when the branch still existed on
        // GitHub at editor-delete time, the sync loop's reconcile re-creates
        // the local head from GitHub's branch within a cycle, and once the
        // GitHub side is later deleted that re-created head stays until the
        // sync loop's next prune, with no registry entry left for the delete
        // path to run against. Healing at REUSE time covers every ordering,
        // however the head got orphaned: the registry check above already
        // proved no live branch owns this name, and the tracking check just
        // proved GitHub doesn't either, so a remaining local head is stale by
        // definition. Best-effort (old-value-guarded
        // against a concurrent push): on failure, creation still proceeds --
        // that is today's status quo, and the publish-time 409 message names
        // this cause.
        try {
          await GitManager.deleteBareRemoteHead(resolvedMirrorPath, branchName)
        } catch (err: unknown) {
          log.warn('api', 'Failed to clear stale mirror head at branch reuse', {
            branch: branchName,
            path: resolvedMirrorPath,
            error: getErrorMessage(err),
          })
        }
      } catch (err: unknown) {
        // A killed git says nothing about the mirror, and asking again is likely to work.
        if (isGitKilled(err)) {
          return {
            ok: false,
            status: 503,
            error: `Couldn't check whether "${shortName}" is free. Try again in a moment.`,
          }
        }
        // Mirror EXISTS but is unreadable (corrupt, permissions, wrong git
        // version, ...) -- distinct from "not found" above. Same
        // purely-additive rationale: skip rather than fail closed; a
        // genuinely broken remote.git fails loudly a moment later when the
        // branch workspace is cloned from it.
        log.warn('api', 'remote.git mirror is unreadable -- skipping create-time collision check', {
          path: resolvedMirrorPath,
          error: getErrorMessage(err),
        })
      }
    }

    const canCreate = await branchCreatePermission(ctx, req.user)
    if (!canCreate.allowed) {
      log.debug('api', 'Permission denied', { reason: canCreate.reason })
      return {
        ok: false,
        status: 403,
        error: 'You do not have permission to create branches',
        code: 'BRANCH_CREATE_FORBIDDEN',
      }
    }

    const initialAccess = await initialBranchAccess(ctx, req.user, body.access?.add)
    if (!initialAccess.ok) {
      return {
        ok: false,
        status: initialAccess.refused.status,
        error: initialAccess.refused.error,
        code: initialAccess.refused.code,
        ...(initialAccess.refused.ids && { ids: initialAccess.refused.ids }),
      }
    }

    const manager = new BranchWorkspaceManager(ctx.services.config)
    let outcome: ProvisionOutcome
    try {
      outcome = await manager.provisionBranch({
        branchName,
        mode: ctx.services.config.mode,
        createdBy: req.user.userId,
        title: body.title,
        description: body.description,
        access: initialAccess.access,
      })
    } catch (err: unknown) {
      if (err instanceof BranchProvisioningBusyError) {
        return { ok: false, status: 503, error: err.message }
      }
      if (err instanceof BranchDirOccupiedError) return nameRefused(409, err.message)
      throw err
    }
    if (outcome.kind === 'exists') return existingBranchResponse(ctx, req, outcome.context, named)

    log.debug('api', 'Branch created', { branchName: outcome.context.branch.name })
    if (initialAccess.access) {
      logBranchAccessChange({
        branch: outcome.context.branch.name,
        actor: req.user.userId,
        added: {
          users: initialAccess.access.allowedUsers ?? [],
          groups: initialAccess.access.allowedGroups ?? [],
        },
        removed: { users: [], groups: [] },
        restricted: true,
      })
      await recordRecentShares(ctx, req.user, initialAccess.added)
    }
    return {
      ok: true,
      status: 200,
      data: { branch: toBranchListItem(ctx.services.config, outcome.context.branch, req.user) },
    }
  })
}

/**
 * A create whose key an existing workspace holds: 409, unless that workspace is the branch this
 * create names (`named.name`) and the create is the recent retry of a creator who may still open
 * it. A workspace with
 * another stored name only shares the key, so answering with it would hand back another branch.
 */
const existingBranchResponse = (
  ctx: ApiContext,
  req: ApiRequest,
  existing: BranchContext,
  named: { name: string; shortName: string },
): BranchListItemResponse => {
  if (existing.branch.name !== named.name) {
    return nameRefused(
      409,
      `"${named.shortName}" would clash with the existing branch ` +
        `"${shortNameOf(ctx.services.config, existing.branch.name)}". Choose a different name.`,
    )
  }
  if (
    isCreatorsRecentBranch(existing.branch, req.user.userId) &&
    ctx.services.checkBranchAccess(existing, req.user).allowed
  ) {
    return {
      ok: true,
      status: 200,
      data: { branch: toBranchListItem(ctx.services.config, existing.branch, req.user) },
    }
  }
  return nameRefused(409, `A branch named "${named.shortName}" already exists`)
}

/** A create refused for the name it was given, which the editor shows under its name field. */
const nameRefused = (status: 400 | 409, error: string): BranchListItemResponse => ({
  ok: false,
  status,
  error,
  code: 'BRANCH_NAME_REFUSED',
})

/** @internal Exported for tests. */
export const listBranchesHandler = async (
  ctx: ApiContext,
  req: ApiRequest,
): Promise<BranchListResponse> => {
  if (!ctx.services.registry) {
    return {
      ok: false,
      status: 400,
      error: 'Branch registry not initialized — ensure the workspace has been initialized',
    }
  }

  // A settings-branch workspace is never resolvable as a content branch (see
  // http/handler.ts), so one left on disk is hidden rather than listed unopenable.
  const settingsBranch = operatingStrategy(ctx.services.config.mode).getSettingsBranchName(
    ctx.services.config,
  )
  const allBranches = (await ctx.services.registry.list()).filter(
    (context) => !isSettingsBranchName(context.branch.name, settingsBranch),
  )

  // The branch the editor should open when none is pinned via URL/config: the name of the
  // workspace the active branch resolves to, which the editor finds in the list. Read
  // per-request so dev-mode refreshActiveBranch() updates are reflected.
  const activeBranch = ctx.services.config.defaultActiveBranch ?? baseBranchOf(ctx.services.config)
  const activeKey = sanitizeBranchName(activeBranch)
  const defaultBranch =
    allBranches.find((context) => path.basename(context.branchRoot) === activeKey)?.branch.name ??
    activeBranch

  // The access check is the rule: the list shows exactly the branches it grants, so the editor
  // never lists a branch it cannot open, nor leaves out one it can.
  const visibleBranches = allBranches.filter(
    (context) => ctx.services.checkBranchAccess(context, req.user).allowed,
  )

  return branchListResponse(ctx, req, visibleBranches, defaultBranch)
}

/**
 * The listing, with the profiles of each listed branch's creator and the people on its access
 * list. Looked up only for branches the requester may open, whose list they may read, so it names
 * no one they could not; profiles carry no email. A failed lookup costs the names, never the listing.
 */
const branchListResponse = async (
  ctx: ApiContext,
  req: ApiRequest,
  branches: readonly BranchContext[],
  defaultBranch: string,
): Promise<BranchListResponse> => {
  let users: UserProfile[] = []
  if (ctx.authPlugin) {
    try {
      users = await lookupUserProfiles(
        ctx.authPlugin,
        branches.flatMap((context) => [
          context.branch.createdBy,
          ...(context.branch.access?.allowedUsers ?? []),
        ]),
      )
    } catch (error) {
      console.error('CanopyCMS: Failed to look up branch owners:', getErrorMessage(error))
    }
  }
  const heads = await Promise.all(branches.map((context) => reviewedHead(ctx, context)))
  return {
    ok: true,
    status: 200,
    data: {
      branches: branches.map((context, i) => {
        const item = toBranchListItem(ctx.services.config, context.branch, req.user)
        const headSha = heads[i]
        return headSha ? { ...item, headSha } : item
      }),
      defaultBranch,
      users,
      serverTime: Date.now(),
    },
  }
}

/**
 * A branch in review's head commit, from the clone's files, so a listing of many spawns no git;
 * git reads only a layout the files can't answer. Undefined when unreadable: the editor then has
 * nothing to send, and the review is refused until a listing reads it.
 */
const reviewedHead = async (
  ctx: ApiContext,
  { branch, branchRoot }: BranchContext,
): Promise<string | undefined> => {
  if (branch.status !== 'submitted' && branch.status !== 'approved') return undefined
  try {
    const fromFiles = await readHeadCommitFromFiles(branchRoot)
    if (fromFiles) return fromFiles
    const git = ctx.services.createGitManagerFor(branchRoot, { baseBranch: branch.baseBranch })
    return await git.headSha()
  } catch (err) {
    console.error(`CanopyCMS: Could not read the head of ${branch.name}:`, getErrorMessage(err))
    return undefined
  }
}

/** A person's delete, as deletion by age never does, can take commits only the branch still has. */
const mayHoldLostCommits = (branch: BranchMetadata): boolean =>
  branch.unpublishedAtMerge === true ||
  (branch.status === 'archived' && branch.rewrittenOnGitHub !== undefined)

/**
 * Admins, and a creator who may still open the branch: one the list no longer admits, or a
 * lockdown shuts out, may not delete it.
 * @internal Exported for tests.
 */
export const canDeleteBranch = (
  user: CanopyUser,
  branchContext: BranchContext,
  creatorMayOpen = true,
): { allowed: boolean; reason: string } => {
  if (isAdmin(user.groups)) {
    return { allowed: true, reason: 'admin' }
  }

  if (branchContext.branch.createdBy === user.userId && !isNobody(user.userId) && creatorMayOpen) {
    return { allowed: true, reason: 'creator' }
  }

  return { allowed: false, reason: 'not_authorized' }
}

/** @internal Exported for tests. */
export const deleteBranchHandler = async (
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof branchParamSchema>,
): Promise<BranchDeleteResponse> => {
  const branchName = params.branch

  // Disallow delete in modes that don't support branching (branch = developer's git checkout)
  const operatingMode = ctx.services.config.mode
  if (!clientOperatingStrategy(operatingMode).supportsBranching()) {
    return {
      ok: false,
      status: 400,
      error: 'Cannot delete branches in this operating mode',
    }
  }

  const branchContext = await ctx.getBranchContext(branchName)
  if (!branchContext) {
    return { ok: false, status: 404, error: 'Branch not found' }
  }

  // Deleting the base branch would destroy the prod serving clone (and any
  // stranded edits on it) -- never valid, so this is checked before any
  // permission check below.
  const { isProtected } = getBranchProtection(
    ctx.services.config,
    branchContext.branch.name,
    branchContext.branch.baseBranch,
  )
  if (isProtected) {
    return { ok: false, status: 400, error: 'Cannot delete the base branch' }
  }

  const canDelete = canDeleteBranch(
    req.user,
    branchContext,
    ctx.services.checkBranchAccess(branchContext, req.user).allowed,
  )
  if (!canDelete.allowed) {
    const denied = branchAccessDenial(ctx, branchContext, req.user)
    if (denied) return { ok: false, ...denied }
    return {
      ok: false,
      status: 403,
      error: 'You do not have permission to delete this branch',
    }
  }

  // Block deletion if branch has an open PR -- 'submitted' OR 'approved'.
  // 'approved' means a reviewer has already signed off and the PR is
  // awaiting merge: deleting here unlinks metadata, removes the clone, and
  // removes the branch head from the local mirror, leaving that reviewed PR
  // dangling on GitHub with no branch left to merge it from (mark-merged
  // becomes impossible) -- and with no signal back to the reviewer. Same
  // status code and message as the pre-existing 'submitted' refusal: the
  // isProtected refusal above this one already uses 400 where the
  // writableBranch/submittableBranch guards elsewhere use 403 for the same
  // "protected" category (tracked as a deferred, deliberately out-of-scope
  // cleanup in
  // safeinsights/canopycms#781); extending
  // this check to 'approved' keeps it consistent with its own immediate
  // neighbour rather than introducing a fresh 400/403 split between two
  // arms of the same guard.
  if (branchContext.branch.status === 'submitted' || branchContext.branch.status === 'approved') {
    return {
      ok: false,
      status: 400,
      error: 'Cannot delete branch with open pull request',
    }
  }

  // It may hold the only copy of commits the merge left out, and deleting it would drop the alert
  // that says so.
  if (mayHoldLostCommits(branchContext.branch) && !isAdmin(req.user.groups)) {
    return { ok: false, status: 409, error: DELETE_NEEDS_ADMIN_REASON }
  }

  if (!ctx.services.registry) {
    return {
      ok: false,
      status: 400,
      error: 'Branch registry not initialized — ensure the workspace has been initialized',
    }
  }

  const outcome = await deleteBranchWorkspace({
    context: branchContext,
    registry: ctx.services.registry,
    remoteCopies: remoteCopiesOf(ctx, branchContext),
  })
  if (outcome.kind !== 'deleted') {
    const detail = outcome.kind === 'busy' ? outcome.error : 'it is already being deleted'
    return { ok: false, status: 409, error: `Branch is busy, try again: ${detail}` }
  }

  const { cleanupWarning } = outcome
  return {
    ok: true,
    status: 200,
    data: { deleted: true, ...(cleanupWarning && { cleanupWarning }) },
  }
}

/**
 * A person's delete also takes the branch off GitHub and the mirror: the sync loop's
 * reconcileTrackedBranches removes a head only once GitHub no longer has its branch, so while
 * GitHub does, this is the path that removes it. Without it the head outlives the branch, and
 * reusing the name after the GitHub side is gone has the reused branch's first publish rejected
 * non-fast-forward against the stale tip, and a retried submit ship that stale head to GitHub as
 * an apparent success (see GitManager.deleteBareRemoteHead). The tracking ref stays: while the
 * branch still exists on GitHub, the create-time collision check should keep matching it.
 * `branchContext` was read before the delete, so it still carries the PR number GitHub's delete
 * gates on.
 */
const remoteCopiesOf = (
  ctx: ApiContext,
  branchContext: BranchContext,
): DeleteBranchWorkspaceOptions['remoteCopies'] => ({
  baseBranch: branchContext.branch.baseBranch ?? baseBranchOf(ctx.services.config),
  deleteMirrorHead: async () => {
    const mirrorPath = resolveReadOnlyMirrorPath(ctx, operatingStrategy(ctx.services.config.mode))
    if (mirrorPath && !isNetworkRemoteUrl(mirrorPath) && (await filePathExists(mirrorPath))) {
      await GitManager.deleteBareRemoteHead(mirrorPath, branchContext.branch.name)
    }
  },
  deleteOnGitHub: () => syncDeleteRemoteBranch(ctx, branchContext),
})

/** A change to who may open a branch; see `authorization/branch-sharing.ts` for each rule. */
export type UpdateBranchAccessBody = z.infer<typeof updateBranchAccessBodySchema>

/**
 * Applies a change to the branch's access list (api/branch-access.ts). Answers with the branch as
 * the caller now sees it, whether or not anything had to change.
 * @internal Exported for tests.
 */
export const updateBranchAccessHandler = async (
  ctx: ApiContext,
  req: ApiRequest,
  params: z.infer<typeof branchParamSchema>,
  body: UpdateBranchAccessBody,
): Promise<BranchListItemResponse> => {
  const branchContext = await ctx.getBranchContext(params.branch)
  if (!branchContext) {
    return { ok: false, status: 404, error: 'Branch not found' }
  }
  const outcome = await changeBranchAccess(ctx, req.user, branchContext, body)
  if (!outcome.ok) {
    return {
      ok: false,
      status: outcome.refused.status,
      error: outcome.refused.error,
      code: outcome.refused.code,
      ...(outcome.refused.ids && { ids: outcome.refused.ids }),
    }
  }
  return {
    ok: true,
    status: 200,
    data: { branch: toBranchListItem(ctx.services.config, outcome.branch, req.user) },
  }
}

/**
 * List all branches visible to current user
 */
const listBranches = defineEndpoint({
  namespace: 'branches',
  name: 'list',
  method: 'GET',
  path: '/branches',
  responseType: 'BranchListResponse',
  response: {} as BranchListResponse,
  defaultMockData: { branches: [], users: [] },
  handler: listBranchesHandler,
})

const createBranch = defineEndpoint({
  namespace: 'branches',
  name: 'create',
  clientTimeout: 'long',
  method: 'POST',
  path: '/branches',
  body: createBranchBodySchema,
  bodyType: 'CreateBranchBody',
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
  handler: createBranchHandler,
})

const deleteBranch = defineEndpoint({
  namespace: 'branches',
  name: 'delete',
  method: 'DELETE',
  path: '/:branch',
  params: branchParamSchema,
  responseType: 'BranchDeleteResponse',
  response: {} as BranchDeleteResponse,
  defaultMockData: { deleted: true },
  handler: deleteBranchHandler,
})

/**
 * No 'writableBranch' guard: this rewrites branch.json's ACL, not branch
 * content, so a submitted branch's ACL stays editable during review. The base
 * branch is refused (api/branch-access.ts), because a base-branch ACL entry feeds
 * canPerformWorkflowAction's `allowed_by_acl` grant and would confer Withdraw
 * rights there.
 */
const updateBranchAccess = defineEndpoint({
  namespace: 'branches',
  name: 'updateAccess',
  method: 'PATCH',
  path: '/:branch/access',
  params: branchParamSchema,
  body: updateBranchAccessBodySchema,
  bodyType: 'UpdateBranchAccessBody',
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
  handler: updateBranchAccessHandler,
})

export const BRANCH_ROUTES = {
  list: listBranches,
  create: createBranch,
  delete: deleteBranch,
  updateAccess: updateBranchAccess,
} as const
