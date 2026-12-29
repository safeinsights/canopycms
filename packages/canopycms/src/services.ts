/**
 * `CanopyServices` — the long-lived, per-deployment service container, built
 * once by `createCanopyServices` and threaded through `ApiContext.services` to
 * every API handler. Holds config, the schema registry and cache, the ACL
 * checkers, the git-manager factory, the branch registry, the GitHub service,
 * and four branch-workflow operations. Not `context.ts`, which is the
 * per-REQUEST facade built on top of this.
 *
 * SCOPE WARNING: a service locator every api module reaches, so adding a field
 * is free and therefore constant, and no handler's signature reveals what it
 * touches. Give a new capability its own narrow interface instead.
 *
 * `createTestCanopyServices` is test-only despite living in a production
 * module; it reaches the published surface through a wildcard re-export.
 *
 * Module map: ./AGENTS.md.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CanopyConfig } from './config'
import type { EntrySchemaRegistry } from './schema/types'
import { getConfigDefaults } from './config'
import type { BranchContext, BranchMetadata, BranchPaths, CanopyUserId } from './types'
import type { CanopyUser } from './user'
import {
  createCheckBranchAccess,
  createCheckContentAccess,
  createContentAccessChecker,
  loadPathPermissions,
  type ContentAccessChecker,
} from './authorization'
import { GitManager, GitRemoteRefMissingError } from './git-manager'
import { BranchRegistry } from './branch-registry'
import { SettingsWorkspaceManager } from './settings-workspace'
import { getDefaultBranchBase, sanitizeBranchName } from './paths'
import { createGitHubService, type GitHubService } from './github-service'
import { operatingStrategy } from './operating-mode'
import { BranchSchemaCache } from './branch-schema-cache'
import { enqueueTask } from './task-queue/cms-task-queue'
import { getTaskQueueDir } from './task-queue/task-queue-config'
import { baseBranchOf } from './utils/base-branch'
import type { BaseUpdateRun } from './base-update'
import { shortNameOf } from './branch-param'
import { detectHeadBranch, isCanopyInternalPath, isRebaseInProgress } from './utils/git'
import { readsFromCheckout } from './build-mode'
import { timeRequestPhase } from './utils/request-timing'
import {
  appendTrailers,
  buildEditorTrailers,
  describeEditors,
  type EditorLookup,
  type SubmissionEditor,
  MAX_LISTED_ENTRIES,
} from './submission-attribution'
import { getBranchMetadataFileManager, recordBranchEditor } from './branch-metadata'
import { readBranchMetadataFile } from './branch-metadata-file'
import { getErrorMessage, redactCredentials } from './utils/error'
import {
  personsRebase,
  withContentWriteLock,
  type ContentWriteLease,
} from './utils/content-write-lock'
import { assertNoOpenConflicts } from './merge-conflicts'
import { ContentStore } from './content-store'
import { entryLogicalPathOfFile } from './content-id-index'
import { stampNewEntries, type StampedEntry } from './stamp-on-publish'
import { PEOPLE_DIR, PeopleStore } from './people-store'

/**
 * A per-instance active-branch detector with its own 5s TTL cache, in priority
 * order: an explicitly configured value; `defaultBaseBranch ?? 'main'` with no
 * git for static deployments and builds; git HEAD in dev; and
 * `defaultBaseBranch` in prod, `undefined` while that is still unresolved.
 */
function createActiveBranchDetector() {
  let cache: { value: string; expiresAt: number } | null = null

  return async (config: CanopyConfig): Promise<string | undefined> => {
    if (config.defaultActiveBranch) return config.defaultActiveBranch
    // Static deployments and builds read content from the checkout — never shell out to git
    if (readsFromCheckout(config)) return config.defaultBaseBranch ?? 'main'
    if (config.mode === 'dev') {
      const now = Date.now()
      if (cache && now < cache.expiresAt) {
        return cache.value
      }
      // Detect from cwd, never sourceRoot: git walks up to find .git, and
      // sourceRoot locates content, not the repo root. On a detached HEAD or
      // outside a repo, detectHeadBranch falls back instead of throwing.
      const branch = await detectHeadBranch(process.cwd(), config.defaultBaseBranch ?? 'main')
      cache = { value: branch, expiresAt: now + 5000 }
      return branch
    }
    return config.defaultBaseBranch
  }
}

/**
 * Bootstrap admin IDs from the environment. These users are treated as Admins
 * whatever their group membership.
 */
export const getBootstrapAdminIds = (): Set<string> => {
  const envVar = process.env.CANOPY_BOOTSTRAP_ADMIN_IDS
  if (!envVar) return new Set()
  return new Set(
    envVar
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  )
}

/**
 * Submit found nothing to send: the branch's saved content, committed or not, matches its base
 * as of the fork point. Raised before anything is pushed and after undoing any commit the
 * submit made, so the branch's commits and saved edits are as they were.
 */
export class NothingToSubmitError extends Error {
  constructor(branch: string, base: string) {
    super(
      `Nothing to submit yet: "${branch}" has no saved changes compared with "${base}". ` +
        'Save your edits, then submit.',
    )
    this.name = 'NothingToSubmitError'
  }
}

type RecordedEditors = Pick<BranchMetadata, 'editors' | 'uncommittedEditors'>

/** The branch's recorded editor ids, or undefined, with a warning, when branch.json cannot be read. */
async function readRecordedEditors(context: BranchContext): Promise<RecordedEditors | undefined> {
  try {
    return (await readBranchMetadataFile(context.branchRoot))?.branch
  } catch (err) {
    console.warn(
      `CanopyCMS: Could not read the recorded editors of ${context.branch.name}:`,
      getErrorMessage(err),
    )
    return undefined
  }
}

/** One lookup per user per submit, however often the submit asks. */
function memoizeLookup(lookup: EditorLookup | undefined): EditorLookup | undefined {
  if (!lookup) return undefined
  const seen = new Map<string, ReturnType<EditorLookup>>()
  return (userId) => {
    let found = seen.get(userId)
    if (!found) {
      found = lookup(userId)
      seen.set(userId, found)
    }
    return found
  }
}

export interface SubmitBranchResult {
  /** Repo-relative paths the branch changes, excluding canopycms runtime metadata. */
  changedPaths: string[]
  /** Every recorded editor of the branch, for the PR body. */
  editors: SubmissionEditor[]
  /** The entry logical path of each changed path that is an entry, for its editor link. */
  entryPaths: Map<string, string>
  /** The entries this submit stamped (stamp-on-publish.ts), for the editor's open forms. */
  stamped: StampedEntry[]
}

export interface CanopyServices {
  config: CanopyConfig
  /**
   * Re-detect the active branch from git HEAD (dev mode only, cached 5s).
   * Silently updates config if the branch changed — non-editor content serving follows it, as
   * does which branch gets dev's active-branch access grant (authorization/branch.ts); the editor
   * is pinned to its own branch via URL params.
   */
  refreshActiveBranch: () => Promise<void>
  /**
   * Resolve a prod base branch that was still pending at creation because the worker had not yet
   * created the remote it is read from; a no-op once resolved. Rejects with RemoteNotReadyError
   * (a 503) until the remote exists. The HTTP handler (http/handler.ts) and
   * createCanopyContext's getContext (context.ts) await it before reading
   * `config.defaultBaseBranch`.
   */
  resolvePendingBaseBranch: () => Promise<void>
  /** Entry schema registry mapping entry schema names to field definitions */
  entrySchemaRegistry: EntrySchemaRegistry
  /** Per-branch schema cache */
  branchSchemaCache: import('./branch-schema-cache').BranchSchemaCache
  checkBranchAccess: (
    context: BranchContext,
    user: CanopyUser,
  ) => ReturnType<ReturnType<typeof createCheckBranchAccess>>
  checkContentAccess: ReturnType<typeof createCheckContentAccess>
  /**
   * A batch content-access checker: loads permissions once, returns a
   * synchronous per-path check. Use it whenever one request checks many paths,
   * so permissions are not re-loaded per path.
   */
  createContentAccessChecker: (
    context: BranchContext,
    branchRoot: string,
    user: CanopyUser,
  ) => Promise<ContentAccessChecker>
  createGitManagerFor: (
    repoPath: string,
    opts?: { baseBranch?: string; remote?: string; skipIndexMarker?: boolean },
  ) => GitManager
  registry?: BranchRegistry
  githubService?: GitHubService
  /** Bootstrap admin user IDs that are always treated as Admins */
  bootstrapAdminIds: Set<string>
  /**
   * Commit files to git with automatic author handling. Holds the branch's
   * content-write lock; rejects with `ContentWriteLockBusyError` when busy.
   */
  commitFiles: (options: {
    context: BranchContext
    files: string | string[]
    message: string
  }) => Promise<void>
  /**
   * Commit the branch's saved but uncommitted work in its clone, pushing nothing: only a later
   * submit publishes it, whatever the worker merges on top (worker/publish-decision.ts). Its
   * trailers name the editors who saved since the last commit.
   * Holds the branch's content-write lock; rejects with `ContentWriteLockBusyError` when busy.
   * Resolves whether there was anything to commit.
   */
  commitSavedWork: (options: {
    context: BranchContext
    message: string
    /** Names the editors; without it they are credited by id. */
    lookupEditor?: EditorLookup
  }) => Promise<boolean>
  /**
   * Submit branch: fill new entries' empty `stampOnPublish` fields
   * (stamp-on-publish.ts), commit all changes (with the submitter's trailers)
   * and push to remote. Resolves with every path the branch changes against its base,
   * and with `stamped`, the entries this submit stamped.
   * Holds the branch's content-write lock; rejects with
   * `ContentWriteLockBusyError` when busy, with `OpenMergeConflictsError` before committing while
   * a merge's conflicts are open (merge-conflicts.ts), and with `NothingToSubmitError`
   * before pushing when the branch changes nothing.
   */
  submitBranch: (options: {
    context: BranchContext
    submitter?: SubmissionEditor
    /** Names the recorded editors; without it they are credited by id. */
    lookupEditor?: EditorLookup
    message?: string
  }) => Promise<SubmitBranchResult>
  /**
   * Bring the base into the branch now and answer its request for the latest changes, where the
   * mode's strategy runs that in the request (operating-mode `baseUpdateRunsInRequest`); rejects
   * in any other mode, where only the worker may. Resolves `busy` when a lock held the merge back,
   * the request then answered `failed`, and `other-remote`, running nothing, for a clone of another
   * remote than the workspace's `remote.git`.
   */
  runBaseUpdateNow: (context: BranchContext) => Promise<BaseUpdateRun>
  /**
   * Undo a rebase that a killed process left in the branch, where no worker loop will: every write
   * is refused until then. Does nothing in a mode whose worker does it, nor while another process
   * holds the branch. Resolves whether it undid one. Rejects with `UnfinishedRebaseError` for a
   * rebase a person runs in the clone. Absent only from services a test builds by hand.
   */
  undoInterruptedRebase?: (context: BranchContext) => Promise<boolean>
  /** Commit to the settings branch (for permissions/groups) and push it; never opens a PR */
  commitToSettingsBranch: (options: {
    branchRoot: string
    files: string | string[]
    message: string
  }) => Promise<{
    committed: boolean
    pushed: boolean
    error?: string
    syncStatus?: 'pending-sync' | 'synced' | 'sync-failed'
  }>
  /** Get the root path for settings storage (ensures workspace exists) */
  getSettingsBranchRoot: () => Promise<string>
  /** Records `user` as an editor of the branch for its next submit (branch-metadata.ts). */
  recordBranchEditor: (context: BranchPaths, user: CanopyUser) => Promise<void>
  /**
   * Who has opened the editor, and whom each person shared branches with (people-store.ts), under
   * the workspace root. Absent only from services a test builds by hand.
   */
  peopleStore?: PeopleStore
}

export interface CreateCanopyServicesOptions {
  /** Entry schema names → field definitions, for resolving .collection.json references. */
  entrySchemaRegistry?: EntrySchemaRegistry
  /**
   * Test-only: bypasses the default BranchSchemaCache creation.
   * @internal
   */
  branchSchemaCache?: BranchSchemaCache
  /**
   * Test-only: bypasses the real git workspace setup for settings.
   * @internal
   */
  getSettingsBranchRoot?: () => Promise<string>
}

/**
 * Build the reusable helpers from a validated CanopyConfig — once at startup,
 * then injected into request handlers and loaders. Schema is not loaded here;
 * BranchSchemaCache loads it per branch.
 */
export const createCanopyServices = async (
  config: CanopyConfig,
  options: CreateCanopyServicesOptions = {},
): Promise<CanopyServices> => {
  return _createCanopyServicesInternal(config, options)
}

/** {@link createCanopyServices} for tests, with branch identity pinned. */
export const createTestCanopyServices = async (
  config: CanopyConfig,
  options: CreateCanopyServicesOptions = {},
): Promise<CanopyServices> => {
  // Pin both branch identity fields rather than auto-detect from git HEAD,
  // which varies with the developer's working branch.
  const testConfig = {
    ...config,
    defaultBaseBranch: config.defaultBaseBranch ?? 'main',
    defaultActiveBranch: config.defaultActiveBranch ?? config.defaultBaseBranch ?? 'main',
  }
  return _createCanopyServicesInternal(testConfig, options)
}

/**
 * A remote URL's local path as git reads it: a `file://` URL, a drive path, or a path relative to
 * `cwd` with its links resolved; undefined for a scheme or git's scp form (a colon before any
 * slash), which name another host.
 */
const localPathOf = async (url: string, cwd: string): Promise<string | undefined> => {
  if (url.startsWith('file://')) {
    try {
      return fileURLToPath(url)
    } catch {
      return undefined
    }
  }
  if (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(url)) return path.resolve(url)
  const colon = url.indexOf(':')
  const slash = url.search(/[\\/]/)
  if (colon >= 0 && (slash < 0 || colon < slash)) return undefined
  return path.resolve(await fs.realpath(cwd).catch(() => cwd), url)
}

/** Whether two paths name one directory, symlinks resolved where they exist. */
const samePath = async (a: string, b: string): Promise<boolean> => {
  const real = (p: string) => fs.realpath(p).catch(() => path.resolve(p))
  return (await real(a)) === (await real(b))
}

/** Shared implementation; call createCanopyServices or createTestCanopyServices. */
async function _createCanopyServicesInternal(
  config: CanopyConfig,
  options: CreateCanopyServicesOptions,
): Promise<CanopyServices> {
  // Mode-specific requirements, e.g. prod's git bot credentials for GitHub.
  const strategy = operatingStrategy(config.mode)
  strategy.validateConfig(config)

  // Resolve branch identity once and bake both into config, so downstream code
  // reads one consistent value (see ARCHITECTURE.md "Branch Identity"): the
  // active branch is the workspace to serve from, the base branch the fork
  // point for new editing branches.
  const detectActiveBranch = createActiveBranchDetector()
  const explicitActiveBranch = config.defaultActiveBranch
  const explicitBaseBranch = config.defaultBaseBranch
  // Unset, the base branch follows the rule workspace provisioning uses
  // (GitManager.resolveWorkspaceBaseBranch): dev detects git HEAD, prod reads
  // the remote's HEAD and fails loudly when it cannot. Prod stays pending
  // (undefined) only while the worker has not created the remote yet; see
  // resolvePendingBaseBranch.
  const defaultBaseBranch =
    explicitBaseBranch ??
    (readsFromCheckout(config)
      ? 'main'
      : config.mode === 'dev'
        ? await detectActiveBranch({ ...config, defaultActiveBranch: undefined })
        : await GitManager.detectBaseBranch(config, 'pending'))
  const defaultActiveBranch = await detectActiveBranch({ ...config, defaultBaseBranch })
  config = { ...config, defaultActiveBranch, defaultBaseBranch }

  const bootstrapAdminIds = getBootstrapAdminIds()

  const branchSchemaCache = options.branchSchemaCache ?? new BranchSchemaCache(config.mode)

  // Reads services.config per call: the protected base branch may resolve after creation.
  const checkBranchAccess: CanopyServices['checkBranchAccess'] = (context, user) =>
    createCheckBranchAccess(config.defaultBranchAccess ?? 'deny', services.config)(context, user)
  // Content access loads permissions dynamically from the settings branch (orphan git branch)
  const ensureSettingsBranchRoot =
    options.getSettingsBranchRoot ??
    (async (): Promise<string> => {
      const strategy = operatingStrategy(config.mode)

      const settingsRoot = strategy.getSettingsRoot()
      const branchName = strategy.getSettingsBranchName(config)

      const manager = new SettingsWorkspaceManager(services.config)
      await manager.ensureGitWorkspace({
        settingsRoot,
        branchName,
        mode: config.mode,
        remoteUrl: config.defaultRemoteUrl,
      })

      return settingsRoot
    })
  const getSettingsBranchRoot = () => timeRequestPhase('settingsRoot', ensureSettingsBranchRoot)

  const contentAccessDeps = {
    checkBranchAccess,
    loadPathPermissions: (repoRoot: string, mode: CanopyConfig['mode']) =>
      timeRequestPhase('permissions', () => loadPathPermissions(repoRoot, mode)),
    defaultPathAccess: config.defaultPathAccess ?? 'deny',
    mode: config.mode,
    getSettingsBranchRoot,
  }
  const checkContentAccess = createCheckContentAccess(contentAccessDeps)
  const createContentAccessCheckerBound = (
    context: BranchContext,
    branchRoot: string,
    user: CanopyUser,
  ): Promise<ContentAccessChecker> =>
    createContentAccessChecker(contentAccessDeps, context, branchRoot, user)
  const configDefaults = getConfigDefaults()
  const createGitManagerFor = (
    repoPath: string,
    opts?: { baseBranch?: string; remote?: string; skipIndexMarker?: boolean },
  ) =>
    new GitManager({
      repoPath,
      baseBranch: opts?.baseBranch ?? baseBranchOf(services.config),
      remote: opts?.remote ?? config.defaultRemoteName ?? configDefaults.remoteName,
      skipIndexMarker: opts?.skipIndexMarker,
    })

  const commitFiles = async (options: {
    context: BranchContext
    files: string | string[]
    message: string
  }): Promise<void> => {
    // Prefer the fork point recorded at branch creation over the (possibly
    // re-detected) config value, so operations stay pinned to the branch's base.
    const git = createGitManagerFor(options.context.branchRoot, {
      baseBranch: options.context.branch.baseBranch,
    })
    await git.ensureAuthor({
      name: config.gitBotAuthorName,
      email: config.gitBotAuthorEmail,
    })
    // [SYNC-C1] Unlocked, a commit made while a rebase is stopped on a conflict
    // lands on its detached head with the rebase's half-resolved index, and the
    // rebase's `--abort` discards it.
    await withContentWriteLock(options.context.branchRoot, async (lease) => {
      await lease.assertHeld()
      await git.add(options.files)
      await lease.assertHeld()
      await git.commit(options.message)
    })
  }

  /**
   * Commit every saved change but canopycms's own state, if there is one, with trailers naming
   * `credited` and then the editors who saved since the last commit. Runs inside the caller's
   * content-write lock. Resolves whether it committed.
   */
  const commitSavedChanges = async (
    git: GitManager,
    lease: ContentWriteLease,
    status: Awaited<ReturnType<GitManager['status']>>,
    commit: {
      message: string
      credited?: SubmissionEditor
      uncommitted: readonly CanopyUserId[]
      named: ReadonlyMap<string, SubmissionEditor>
    },
  ): Promise<boolean> => {
    if (!status.files.some((f) => !isCanopyInternalPath(f.path))) return false
    await lease.assertHeld()
    await git.addAllExceptCanopyState()
    const committers = commit.uncommitted.map((userId) => commit.named.get(userId) ?? { userId })
    const trailers = buildEditorTrailers(
      commit.credited ? [commit.credited, ...committers] : committers,
      {
        editedBy: config.gitEditedByTrailers ?? true,
        coAuthoredBy: config.gitCoAuthoredByTrailers ?? false,
      },
    )
    await lease.assertHeld()
    await git.commit(appendTrailers(commit.message, trailers))
    return true
  }

  /** Clear the editors a commit named; a failure leaves them for the next commit to name again. */
  const markCommitted = async (context: BranchContext, uncommitted: CanopyUserId[]) => {
    if (uncommitted.length === 0) return
    try {
      await getBranchMetadataFileManager(context.branchRoot, context.baseRoot).markEditorsCommitted(
        uncommitted,
      )
    } catch (err) {
      console.warn(
        `CanopyCMS: Could not clear the committed editors of ${context.branch.name}:`,
        getErrorMessage(err),
      )
    }
  }

  /** The editors recorded on the branch, each with the name `lookupEditor` gives. */
  const namedEditors = async (
    context: BranchContext,
    lookupEditor: EditorLookup | undefined,
  ): Promise<Map<string, SubmissionEditor>> =>
    new Map(
      (
        await describeEditors(
          (await readRecordedEditors(context))?.editors ?? [],
          memoizeLookup(lookupEditor),
        )
      ).map((e) => [e.userId, e]),
    )

  const commitSavedWork = async (options: {
    context: BranchContext
    message: string
    lookupEditor?: EditorLookup
  }): Promise<boolean> => {
    const git = createGitManagerFor(options.context.branchRoot, {
      baseBranch: options.context.branch.baseBranch,
    })
    await git.ensureAuthor({ name: config.gitBotAuthorName, email: config.gitBotAuthorEmail })
    // Names are looked up before taking the lock, so a slow auth provider never holds it.
    const named = await namedEditors(options.context, options.lookupEditor)
    // [SYNC-C1] Locked for the same reason as submitBranch: a commit landing while a rebase is
    // stopped on a conflict is discarded by its abort.
    const committed = await withContentWriteLock(options.context.branchRoot, async (lease) => {
      // A submit since the caller's read: a branch in review takes no commit until it is withdrawn.
      const branchStatus = (await readBranchMetadataFile(options.context.branchRoot))?.branch.status
      if (branchStatus !== undefined && branchStatus !== 'editing') return false
      await lease.assertHeld()
      await git.checkoutBranch(options.context.branch.name)
      const status = await git.status()
      const uncommitted = (await readRecordedEditors(options.context))?.uncommittedEditors ?? []
      const done = await commitSavedChanges(git, lease, status, {
        message: options.message,
        uncommitted,
        named,
      })
      // Inside the lock, as submitBranch does: a save after it would record its editor as still
      // uncommitted, and this would then clear them with the save left out of the commit.
      if (done) await markCommitted(options.context, uncommitted)
      return done
    })
    return committed
  }

  /** Runs inside submitBranch's content-write lock; a stamp that fails never blocks the submit. */
  const stampNewEntriesOrWarn = async (
    context: BranchContext,
    git: GitManager,
  ): Promise<StampedEntry[]> => {
    const contentRoot = services.config.contentRoot || 'content'
    try {
      const { flatSchema } = await services.branchSchemaCache.getSchema(
        context.branchRoot,
        services.entrySchemaRegistry,
        contentRoot,
      )
      return await stampNewEntries({
        git,
        store: new ContentStore(context.branchRoot, flatSchema, { contentRootName: contentRoot }),
        branchRoot: context.branchRoot,
        flatSchema,
        contentRoot,
        stampedAt: new Date().toISOString(),
        warn: (message) => console.warn(redactCredentials(message)),
      })
    } catch (err) {
      console.warn(
        `CanopyCMS: Could not finish stamping the new entries on ${context.branch.name}; ` +
          'submitting with only the stamps already written:',
        redactCredentials(getErrorMessage(err)),
      )
      return []
    }
  }

  /** The entries among `paths` that still exist, for their editor links. */
  const existingEntryPaths = async (
    context: BranchContext,
    paths: readonly string[],
  ): Promise<Map<string, string>> => {
    const contentRoot = services.config.contentRoot || 'content'
    const entryPaths = new Map<string, string>()
    // Only the paths the PR body lists can carry a link.
    await Promise.all(
      [...new Set(paths)].slice(0, MAX_LISTED_ENTRIES).map(async (relativePath) => {
        const entryPath = entryLogicalPathOfFile(relativePath, contentRoot)
        if (!entryPath) return
        // A deleted entry's link would open the editor on some other entry.
        const stat = await fs.lstat(path.join(context.branchRoot, relativePath)).catch(() => null)
        if (stat?.isFile()) entryPaths.set(relativePath, entryPath)
      }),
    )
    return entryPaths
  }

  const submitBranch = async (options: {
    context: BranchContext
    submitter?: SubmissionEditor
    lookupEditor?: EditorLookup
    message?: string
  }): Promise<SubmitBranchResult> => {
    // Defense-in-depth: refuse to push the base branch to itself even if the
    // 'submittableBranch' guard was somehow bypassed. Prefer the recorded fork
    // point (context.branch.baseBranch) over the config value, which dev's
    // refreshActiveBranch() can move.
    const effectiveBase = options.context.branch.baseBranch ?? baseBranchOf(services.config)
    if (sanitizeBranchName(options.context.branch.name) === sanitizeBranchName(effectiveBase)) {
      throw new Error(
        `Refusing to commit and push the base branch "${options.context.branch.name}" — submitting requires a separate editing branch`,
      )
    }

    const git = createGitManagerFor(options.context.branchRoot, {
      baseBranch: options.context.branch.baseBranch,
    })
    await git.ensureAuthor({
      name: config.gitBotAuthorName,
      email: config.gitBotAuthorEmail,
    })
    // [SYNC-C1] Commits the whole working tree, so it holds the branch's
    // content-write lock from checkout through push. Unlocked, its checkout
    // succeeds while the worker's rebase is stopped on a conflict, the commit
    // lands on the branch, and the rebase's `--abort` resets the branch past it
    // after this reported success. The push stays inside so no rebase rewrites
    // the commit between commit and push.
    const lookupEditor = memoizeLookup(options.lookupEditor)
    const readRecorded = () => readRecordedEditors(options.context)
    // Names are looked up before taking the lock, so a slow auth provider never holds it.
    const named = new Map(
      (await describeEditors((await readRecorded())?.editors ?? [], lookupEditor)).map((e) => [
        e.userId,
        e,
      ]),
    )
    let recorded: RecordedEditors = {}
    let stamped: StampedEntry[] = []
    const submitted = await withContentWriteLock(options.context.branchRoot, async (lease) => {
      // In the lock, as the worker records a merge's conflicts in it before the merge lands.
      await assertNoOpenConflicts(options.context.branchRoot)
      await lease.assertHeld()
      await git.checkoutBranch(options.context.branch.name)
      // Before the status read, so the stamp joins this commit even when an earlier attempt
      // already committed the entry and only its push failed.
      stamped = await stampNewEntriesOrWarn(options.context, git)
      const status = await git.status()
      // A save records its editor only after releasing this lock, so a save that lands just
      // before this submit can be committed here while its editor is named by the next commit.
      recorded = (await readRecorded()) ?? {}
      const uncommitted = recorded.uncommittedEditors ?? []
      // Commit and push answer two DIFFERENT questions. Committing cleans the
      // working tree, so one combined "tree is dirty" gate makes a retry after a
      // failed push a silent no-op: nothing left to commit, the block is skipped,
      // and success is reported though the commit never reached the remote. Push
      // whenever there is something new to send — we just committed, or the local
      // branch already had unpushed commits from an earlier attempt.
      // canopycms's own state under .canopy-meta/ is never content, so it neither
      // makes a commit worth creating nor gets staged into one.
      const preCommitSha = await git.headSha()
      const committed = await commitSavedChanges(git, lease, status, {
        message: options.message ?? `Submit ${options.context.branch.name}`,
        credited: options.submitter,
        uncommitted,
        named,
      })
      // The diff runs after the commit so it covers saved-but-uncommitted edits too, and
      // before the push so a branch with nothing to submit never reaches the remote. A diff
      // that cannot be computed lets the submit through: the list only feeds the PR body, and
      // GitHub's own refusal of an empty branch is handled on both paths (api/github-sync.ts,
      // worker/task-runner.ts).
      let changedPaths: string[] | undefined
      try {
        changedPaths = (await git.listChangedPathsSinceBase()).filter(
          (p) => !isCanopyInternalPath(p),
        )
      } catch (err) {
        console.warn(
          `CanopyCMS: Could not list the changes on ${options.context.branch.name} against its base; ` +
            "the PR body lists only this submit's changes:",
          redactCredentials(getErrorMessage(err)),
        )
      }
      if (changedPaths?.length === 0) {
        if (committed) {
          await lease.assertHeld()
          await git.resetKeepingChanges(preCommitSha)
        }
        throw new NothingToSubmitError(
          shortNameOf(config, options.context.branch.name),
          effectiveBase,
        )
      }
      if (committed) await markCommitted(options.context, uncommitted)
      if (committed || (await git.hasUnpushedCommits(options.context.branch.name))) {
        await lease.assertHeld()
        await git.push(options.context.branch.name)
      }
      return changedPaths ?? status.files.map((f) => f.path).filter((p) => !isCanopyInternalPath(p))
    })

    // Re-read after the lock, so the PR body also names an editor recorded after the read above:
    // one whose save this commit carries, or one whose save will reach the PR with a later push.
    const editorIds = (await readRecorded())?.editors ?? recorded.editors ?? []
    return {
      changedPaths: submitted,
      editors: await describeEditors(editorIds, lookupEditor),
      entryPaths: await existingEntryPaths(options.context, submitted),
      stamped,
    }
  }

  // Must be initialized before closures that reference it (commitToSettingsBranch)
  let githubService: GitHubService | undefined
  if (operatingStrategy(config.mode).supportsPullRequests()) {
    const remoteUrl = config.defaultRemoteUrl
    if (remoteUrl) {
      try {
        const service = createGitHubService(config, remoteUrl)
        if (service) {
          githubService = service
        }
      } catch (err) {
        console.warn('CanopyCMS: Failed to initialize GitHub service:', err)
        // Continue without GitHub integration
      }
    }
  }

  const commitToSettingsBranch = async (options: {
    branchRoot: string
    files: string | string[]
    message: string
  }): Promise<{
    committed: boolean
    pushed: boolean
    error?: string
    syncStatus?: 'pending-sync' | 'synced' | 'sync-failed'
  }> => {
    const mode = config.mode

    if (!operatingStrategy(mode).shouldCommit()) {
      return { committed: false, pushed: false }
    }

    const settingsBranch = operatingStrategy(config.mode).getSettingsBranchName(config)
    // Settings workspace: no ContentStore roots here, skip the index marker
    const git = createGitManagerFor(options.branchRoot, { skipIndexMarker: true })

    try {
      // Pull the remote SETTINGS branch, never the base branch: settings
      // branches are orphans and must never merge from main.
      // BranchWorkspaceManager has already put us on the settings branch.
      try {
        await git.pullCurrentBranch()
      } catch (err) {
        // Only ONE outcome here is benign: the settings branch has never been
        // pushed, so the remote has no ref to pull. Anything else — a
        // GitConflictError, a merge that cannot proceed, a broken workspace —
        // must surface (the outer catch turns it into an error result).
        if (!(err instanceof GitRemoteRefMissingError)) throw err
        console.info(
          'CanopyCMS: settings branch has no remote ref yet, nothing to pull ' +
            '(normal for the first settings commit)',
        )
      }

      await git.ensureAuthor({
        name: config.gitBotAuthorName,
        email: config.gitBotAuthorEmail,
      })
      await git.add(options.files)
      await git.commit(options.message)

      // Push to local remote (remote.git on EFS in prod, origin in other modes)
      try {
        await git.push()
      } catch (error) {
        return {
          committed: true,
          pushed: false,
          error: error instanceof Error ? error.message : 'Push failed',
        }
      }

      // The settings branch is an orphan: it shares no history with the base
      // branch, so GitHub rejects a PR for it. The change took effect when it
      // was committed and pushed above (permissions and groups are read live
      // from the settings workspace); the only GitHub step is mirroring the
      // branch, so there is never a PR.
      if (!operatingStrategy(mode).supportsPullRequests()) {
        return { committed: true, pushed: true }
      }
      // With a githubService the push above already reached GitHub: both it and
      // the workspace remote come from `defaultRemoteUrl`. Without one (prod
      // Lambda has no internet) the worker pushes it.
      if (githubService) {
        return { committed: true, pushed: true, syncStatus: 'synced' }
      }
      try {
        await enqueueTask(getTaskQueueDir(config), {
          action: 'push-branch',
          payload: { branch: settingsBranch },
        })
        return { committed: true, pushed: true, syncStatus: 'pending-sync' }
      } catch (err) {
        console.warn('Failed to enqueue settings push task:', err)
        return { committed: true, pushed: true, syncStatus: 'sync-failed' }
      }
    } catch (error) {
      return {
        committed: false,
        pushed: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  /** A worker for one run in this request, or null for a clone of another remote than its own. */
  const localWorkerFor = async (context: BranchContext) => {
    // baseRoot is the workspace's content-branches directory, where the worker looks.
    const workspacePath = path.dirname(context.baseRoot)
    const origin = await createGitManagerFor(context.branchRoot).getRemoteUrl()
    const originPath = origin && (await localPathOf(origin, context.branchRoot))
    if (!originPath || !(await samePath(originPath, path.join(workspacePath, 'remote.git')))) {
      return null
    }
    // Loaded only when a run is asked for: a server that never runs one never loads the worker.
    const { createLocalWorker } = await import('./worker/cms-worker')
    return createLocalWorker({
      workspacePath,
      baseBranch: context.branch.baseBranch ?? baseBranchOf(services.config),
      contentRoot: services.config.contentRoot || 'content',
      settingsBranch: operatingStrategy(services.config.mode).getSettingsBranchName(
        services.config,
      ),
    })
  }

  const runBaseUpdateNow = async (context: BranchContext): Promise<BaseUpdateRun> => {
    const mode = services.config.mode
    if (!operatingStrategy(mode).baseUpdateRunsInRequest()) {
      throw new Error(
        `CanopyCMS: in ${mode} mode the worker answers requests for the latest changes, never a request.`,
      )
    }
    const worker = await localWorkerFor(context)
    return worker ? worker.syncBranchNow(context.branch.name) : 'other-remote'
  }

  const undoInterruptedRebase = async (context: BranchContext): Promise<boolean> => {
    if (!operatingStrategy(services.config.mode).baseUpdateRunsInRequest()) return false
    if (!(await isRebaseInProgress(context.branchRoot))) return false
    // This never rebases a clone of another remote, so such a rebase is a person's too.
    const worker = await localWorkerFor(context)
    if (worker === null) throw personsRebase(context.branchRoot)
    return worker.recoverBranchNow(context.branch.name)
  }

  const operatingMode = config.mode
  const modeStrategy = operatingStrategy(operatingMode)

  const registry = modeStrategy.supportsBranching()
    ? new BranchRegistry(getDefaultBranchBase(operatingMode))
    : undefined

  const services: CanopyServices = {
    config,
    entrySchemaRegistry: options.entrySchemaRegistry ?? {},
    branchSchemaCache,
    checkBranchAccess,
    checkContentAccess,
    createContentAccessChecker: createContentAccessCheckerBound,
    createGitManagerFor,
    registry,
    githubService,
    bootstrapAdminIds,
    commitFiles,
    commitSavedWork,
    submitBranch,
    runBaseUpdateNow,
    undoInterruptedRebase,
    commitToSettingsBranch,
    getSettingsBranchRoot,
    recordBranchEditor,
    peopleStore: new PeopleStore(path.join(strategy.getWorkspaceRoot(), PEOPLE_DIR)),
    refreshActiveBranch: async () => {
      if (services.config.mode !== 'dev') return
      // Static deployments and builds serve from the checkout — no git HEAD to track
      if (readsFromCheckout(services.config)) return
      // An explicitly configured value is never overridden by HEAD detection;
      // only what the adopter left unset is re-detected.
      if (explicitActiveBranch && explicitBaseBranch) return
      // The switch is silent, so the dev site tracks the current branch the way
      // code hot-reloads; the editor is pinned to its own branch via URL params,
      // so only non-editor content serving is affected. The base branch follows
      // HEAD too when unset, so a workspace provisioned mid-session forks from
      // the developer's current branch.
      const fresh = await detectActiveBranch({
        ...services.config,
        defaultActiveBranch: undefined,
      })
      const next = { ...services.config }
      let changed = false
      if (!explicitActiveBranch && fresh !== next.defaultActiveBranch) {
        next.defaultActiveBranch = fresh
        changed = true
      }
      if (!explicitBaseBranch && fresh !== next.defaultBaseBranch) {
        next.defaultBaseBranch = fresh
        changed = true
      }
      if (changed) {
        // The closures above captured the original `config` local. Only branch
        // identity changes here: git operations on existing branches use the
        // fork point in branch metadata, and anything needing the fresh values
        // reads services.config.
        services.config = next
      }
    },
    resolvePendingBaseBranch: async () => {
      if (services.config.defaultBaseBranch) return
      // In-process and write-once in effect: concurrent requests each read the
      // same remote HEAD and assign the same value, and nothing is written to
      // disk, so no lock is needed. Later changes to that HEAD are not followed
      // (configure defaultBaseBranch to move the base branch).
      const detected = await GitManager.detectBaseBranch(services.config, 'throw')
      services.config = {
        ...services.config,
        defaultBaseBranch: detected,
        defaultActiveBranch: services.config.defaultActiveBranch ?? detected,
      }
    },
  }

  return services
}
