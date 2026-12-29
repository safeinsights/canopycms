/**
 * Admin branch-health observability + recovery (PR-A3): a scan listing every
 * directory under the branches root (healthy/corrupt-metadata/orphan), plus
 * two recovery actions -- purge (reversible trash-rename) and repair-metadata
 * (rebuild a corrupt branch.json, keeping the access it still holds). Split out of admin.ts to
 * keep that file under its size budget; ADMIN_ROUTES in admin.ts re-exports
 * these routes so the router and generate-client keep a single import.
 *
 * See docs/concurrency.md's "Who uses what" table for the locking rationale
 * (double-hold on purge, release-then-save ordering on repair).
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { simpleGit } from 'simple-git'

import type { BranchAccessControl, BranchAddBy, BranchMetadata } from '../types'
import { BranchMetadataFileManager, getBranchMetadataFileManager } from '../branch-metadata'
// Same constants the reader uses, rather than a second copy of the two string
// literals.
import {
  BRANCH_META_DIR,
  BRANCH_META_FILE,
  readBranchMetadataFile,
  salvageBranchMetadata,
  type SalvagedAccess,
} from '../branch-metadata-file'
import {
  effectiveAddBy,
  getBranchProtection,
  hasAccessList,
  opensToEveryone,
  opensWithoutList,
  resolveBranchSharing,
} from '../authorization'
import { UNKNOWN_CREATOR_ID } from '../system-users'
import {
  ORPHAN_YOUTH_THRESHOLD_MS,
  scanBranchHealth,
  type BranchHealthEntry,
} from '../branch-health'
import { formatDirStamp } from '../branch-provisioning'
import { gitChildEnv } from '../git-manager'
import { ContentIdIndex } from '../content-id-index'
import { invalidateContentIndexesDurable } from '../content-index-generation'
import { getDefaultBranchBase, sanitizeBranchName } from '../paths'
import { isUnlinkedWithin } from '../utils/contained-file'
import { withOccFileLock } from '../utils/occ-json-write'
import { branchProvisioningLockName, tryAcquireProvisioningLock } from '../utils/provisioning-lock'
import {
  withContentWriteLock,
  ContentWriteLockBusyError,
  DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS,
} from '../utils/content-write-lock'
import { getErrorMessage, isNodeError, isNotFoundError, sanitizeErrorMessage } from '../utils/error'
import type { ApiContext, ApiRequest, ApiResponse } from './types'
import { defineEndpoint } from './route-builder'
import { baseBranchOf } from '../utils/base-branch'

/** [H1] A fresh (< 5 min old) init lock blocks purge -- provisioning may be running. */
const PROVISIONING_LOCK_FRESH_MS = 5 * 60_000

/**
 * Wall-clock budget the opt-in duplicate-ID scan shares across every healthy
 * branch: well inside the CMS Lambda's default 60 s timeout
 * (`DEFAULT_CMS_LAMBDA_TIMEOUT` in canopycms-cdk), leaving the rest of the
 * request its headroom.
 * @internal Exported for tests.
 */
export const DUPLICATE_ID_SCAN_BUDGET_MS = 20_000

export interface BranchHealthData {
  entries: BranchHealthEntry[]
  generatedAt: string
  /**
   * Present only when the request asked for the duplicate-ID scan. `truncated`
   * is true when the budget ran out before every healthy branch was scanned;
   * those branches report `duplicateIdScan.state === 'unknown'`.
   */
  duplicateIdScan?: { budgetMs: number; truncated: boolean }
}

/** Response type for GET /admin/branch-health */
export type BranchHealthResponse = ApiResponse<BranchHealthData>

interface PurgeBranchDirData {
  /** The dot-prefixed name the directory was renamed to, e.g. `.trash-foo-20260101T000000Z`. */
  trashedAs: string
}

/** Response type for POST /admin/branch-dirs/:dirName/purge */
export type PurgeBranchDirResponse = ApiResponse<PurgeBranchDirData>

interface RepairBranchDirData {
  branch: BranchMetadata
  /** The archived corrupt file's name, e.g. `branch.json.corrupt-20260101T000000Z`. */
  archivedAs: string
  /**
   * The fields that bear on access or rights and were not read back, with the values written: a
   * default for an absent one, the most restrictive value for an unreadable one.
   */
  reset: Partial<Pick<BranchMetadata, RightsField>>
  /** The fields that bear on access or rights, read back from the corrupt file unchanged. */
  kept: Partial<Pick<BranchMetadata, RightsField | 'baseBranch'>>
  /**
   * Every other field: those read back unchanged, keys the schema doesn't know among them, and
   * those present but unreadable, left out.
   */
  otherFields: { kept: string[]; dropped: (keyof BranchMetadata)[] }
  /** The protected base branch, which takes no access list. */
  isBase: boolean
  /** Who besides admins may add people to it now (effectiveAddBy); `'admins'` leaves it to them. */
  addBy: BranchAddBy
  /** Repair itself turned the lockdown on, rather than keeping one the file held. */
  lockedByRepair: boolean
  /** Removals may have been lost, so `addBy` is `'admins'`: check who was removed. */
  removalsUnreadable: boolean
  /** The list decides who may open the branch, even when empty. */
  restricted: boolean
  /**
   * Everyone who can sign in may open the branch, bar anyone excluded (opensToEveryone). A
   * lockdown takes precedence: under one this is false.
   */
  openToEveryone: boolean
  /** The repair landed but a step after it failed; says which, and what may lag. */
  warning?: string
}

/** The fields `reset` and `kept` always account for. */
type RightsField =
  | 'status'
  | 'access'
  | 'createdBy'
  | 'unpublishedAtMerge'
  | 'rewrittenOnGitHub'
  | 'archivedAt'
const RIGHTS_FIELDS: readonly RightsField[] = [
  'status',
  'access',
  'createdBy',
  'unpublishedAtMerge',
  'rewrittenOnGitHub',
  'archivedAt',
]

const isRightsField = (key: string): key is RightsField =>
  (RIGHTS_FIELDS as readonly string[]).includes(key)

/** Response type for POST /admin/branch-dirs/:dirName/repair-metadata */
export type RepairBranchDirResponse = ApiResponse<RepairBranchDirData>

interface RepairedContentDuplicate {
  id: string
  /** The path that was kept (the deterministic winner) -- untouched by this repair. */
  keptPath: string
  /** Archived names the quarantined duplicate(s) were renamed to, dot-prefixed so future scans skip them. */
  archivedAs: string[]
}

interface RepairContentDuplicatesData {
  resolved: RepairedContentDuplicate[]
}

/** Response type for POST /admin/branch-dirs/:dirName/dismiss-unpublished */
export type DismissUnpublishedResponse = ApiResponse<{ dismissed: true }>

/** Response type for POST /admin/branch-dirs/:dirName/repair-content-duplicates */
export type RepairContentDuplicatesResponse = ApiResponse<RepairContentDuplicatesData>

// Mirrors deleteTaskHandler's fileName pattern in admin.ts: conservative
// charset plus explicit traversal/dot-prefix refinements (the regex alone
// technically excludes '/' already, but the refinements keep intent explicit
// and self-documenting at the validation layer).
const dirNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/)
  .refine((v) => !v.includes('..'), { message: 'dirName must not contain ..' })
  .refine((v) => !v.startsWith('.'), { message: 'dirName must not be dot-prefixed' })

const branchDirParamsSchema = z.object({ dirName: dirNameSchema })

/**
 * `duplicates=1` opts in to the duplicate-ID scan, a full content-tree readdir
 * per healthy branch. The panel's 30 s poll leaves it off.
 */
const branchHealthParamsSchema = z.object({ duplicates: z.literal('1').optional() })
type BranchHealthParams = z.infer<typeof branchHealthParamsSchema>
type BranchDirParams = z.infer<typeof branchDirParamsSchema>

/**
 * Re-resolve dirName under baseRoot and enforce containment (belt-and-
 * suspenders on top of the zod regex, matching deleteTaskHandler's pattern
 * in admin.ts).
 */
function resolveDirWithinBase(baseRoot: string, dirName: string): string | null {
  const resolvedBase = path.resolve(baseRoot)
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep
  const dirPath = path.resolve(resolvedBase, dirName)
  if (dirPath !== resolvedBase && !dirPath.startsWith(baseWithSep)) return null
  return dirPath
}

/** Control-flow error for repair's precondition checks made INSIDE the lock hold. */
class RepairPreconditionError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'RepairPreconditionError'
    this.status = status
  }
}

const getBranchHealthHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: BranchHealthParams,
): Promise<BranchHealthResponse> => {
  // Same derivation services.ts uses to construct the BranchRegistry --
  // admin handlers must agree with it or the scan silently looks at the
  // wrong directory.
  const baseRoot = getDefaultBranchBase(ctx.services.config.mode)
  const baseBranchName = baseBranchOf(ctx.services.config)
  const contentRootName = ctx.services.config.contentRoot || 'content'

  const scanDuplicates = params.duplicates === '1'

  try {
    const entries = await scanBranchHealth(baseRoot, {
      baseBranchName,
      contentRootName,
      ...(scanDuplicates ? { duplicateIdScan: { budgetMs: DUPLICATE_ID_SCAN_BUDGET_MS } } : {}),
    })
    const truncated = entries.some(
      (e) => e.duplicateIdScan?.state === 'unknown' && e.duplicateIdScan.reason === 'out-of-time',
    )
    return {
      ok: true,
      status: 200,
      data: {
        entries,
        generatedAt: new Date().toISOString(),
        ...(scanDuplicates
          ? { duplicateIdScan: { budgetMs: DUPLICATE_ID_SCAN_BUDGET_MS, truncated } }
          : {}),
      },
    }
  } catch (err) {
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }
}

/**
 * Purge a corrupt-metadata or orphan branch directory by renaming it into a
 * dot-prefixed trash name (reversible -- nothing is deleted here; the worker
 * sweeps trash older than 30 days, see cleanupTrashedBranchDirs in
 * worker/rebase.ts).
 *
 * Safety rails:
 * - [always] the base branch directory can never be purged.
 * - Server re-derives live/corrupt/orphan state itself -- never trusts the
 *   client's view of the world.
 * - [H1] a fresh provisioning init-lock blocks purge; a stale one does not.
 * - an orphan (not corrupt) dir younger than 15 minutes is presumed to be a
 *   clone in progress and is not purgeable yet.
 * - the purge itself runs under a zero-retry provisioning lock, so a
 *   real in-flight provisioner (whose lock is therefore fresh, and would
 *   already have 409'd above) can never race the rename; a same-instant
 *   contender simply 409s.
 * - [M3] ALSO runs under the branch.json lockfile -- the same lock every
 *   metadata save() takes -- closing the window where a concurrent
 *   repair-metadata save() resurrects a ghost branch.json mid-purge.
 */
const purgeBranchDirHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: BranchDirParams,
): Promise<PurgeBranchDirResponse> => {
  const baseRoot = getDefaultBranchBase(ctx.services.config.mode)
  const baseBranchName = baseBranchOf(ctx.services.config)
  const sanitizedBaseBranchName = sanitizeBranchName(baseBranchName)

  if (params.dirName === sanitizedBaseBranchName) {
    return { ok: false, status: 400, error: 'The base branch directory can never be purged' }
  }

  const dirPath = resolveDirWithinBase(baseRoot, params.dirName)
  if (!dirPath) {
    return { ok: false, status: 400, error: 'Invalid directory name' }
  }

  // The directory must exist: withOccFileLock below creates only `.canopy-meta` inside it and
  // fails on a missing one, which would read as lock contention rather than a 404. Must run
  // before anything below treats "no branch.json" as orphan classification.
  const dirExists = await fs
    .stat(dirPath)
    .then(() => true)
    .catch(() => false)
  if (!dirExists) {
    return { ok: false, status: 404, error: 'Directory not found' }
  }

  const branchJsonPath = path.join(dirPath, BRANCH_META_DIR, BRANCH_META_FILE)

  // Re-derive state server-side -- never trust the client's classification.
  let meta: Awaited<ReturnType<typeof BranchMetadataFileManager.loadOnly>> = null
  let hadLoadError = false
  try {
    meta = await BranchMetadataFileManager.loadOnly(dirPath)
  } catch {
    hadLoadError = true
  }
  if (meta) {
    return { ok: false, status: 409, error: 'Directory holds a live branch; use branch delete' }
  }
  // True orphan (no branch.json, no load error) vs. corrupt-metadata
  // (loadOnly threw). Only true orphans are subject to the youth rail below.
  const isTrueOrphan = !hadLoadError

  // [H1] freshness rail: a fresh init lock means provisioning, or the worker's
  // sync of this branch, may genuinely be in progress; a stale one is just
  // crash debris and does not block.
  const lockPath = path.join(baseRoot, branchProvisioningLockName(params.dirName))
  const lockStat = await fs.stat(lockPath).catch(() => null)
  if (lockStat && Date.now() - lockStat.mtimeMs < PROVISIONING_LOCK_FRESH_MS) {
    return {
      ok: false,
      status: 409,
      error: 'Provisioning, or the worker syncing this branch, may be in progress',
    }
  }

  // Youth rail: a brand-new orphan dir may be a clone that just hasn't
  // written branch.json yet. Corrupt-metadata dirs are exempt -- a
  // parseable-then-corrupted file is not a mid-clone signature.
  if (isTrueOrphan) {
    const dirStat = await fs.stat(dirPath).catch(() => null)
    if (dirStat && Date.now() - dirStat.mtimeMs < ORPHAN_YOUTH_THRESHOLD_MS) {
      return {
        ok: false,
        status: 409,
        error: 'Directory too young -- may be a clone in progress',
      }
    }
  }

  // Zero-retry provisioning lock: fails fast (409) on genuine live
  // contention instead of hanging the request for ~5 minutes.
  let releaseProvisioningLock: (() => Promise<void>) | undefined
  try {
    releaseProvisioningLock = await tryAcquireProvisioningLock(
      baseRoot,
      branchProvisioningLockName(params.dirName),
    )
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ELOCKED') {
      return { ok: false, status: 409, error: 'Provisioning lock contention, try again' }
    }
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }

  try {
    const purge = async (): Promise<PurgeBranchDirResponse> => {
      // [M3] Re-verify classification under the locks: a concurrent
      // repair-metadata save() could have resurrected branch.json between
      // our pre-lock check and now.
      let recheckMeta: Awaited<ReturnType<typeof BranchMetadataFileManager.loadOnly>> = null
      try {
        recheckMeta = await BranchMetadataFileManager.loadOnly(dirPath)
      } catch {
        // Still corrupt (or now corrupt) -- fine, proceed with the purge.
      }
      if (recheckMeta) {
        return { ok: false, status: 409, error: 'Directory holds a live branch; use branch delete' }
      }

      // [C1] The timestamp lives in the NAME, not the dir's mtime: rename()
      // preserves the original mtime, so mtime-based retention would delete
      // a months-stale orphan's trash on the very first cleanup pass.
      const trashName = `.trash-${params.dirName}-${formatDirStamp(new Date())}`
      const trashPath = path.join(baseRoot, trashName)
      try {
        await fs.rename(dirPath, trashPath)
      } catch (err: unknown) {
        // Rename failure: the directory stays exactly where it was --
        // nothing evaporates, and the next scan still lists it.
        return { ok: false, status: 500, error: getErrorMessage(err) }
      }

      await ctx.services.registry?.invalidate()

      return { ok: true, status: 200, data: { trashedAs: trashName } }
    }
    // Through a link, the lock would be another place's. No writer takes it through one either.
    if (!(await isUnlinkedWithin(dirPath, branchJsonPath))) return await purge()
    return await withOccFileLock(branchJsonPath, purge)
  } catch (err: unknown) {
    return {
      ok: false,
      status: 409,
      error: `Could not lock branch metadata: ${getErrorMessage(err)}`,
    }
  } finally {
    if (releaseProvisioningLock) {
      await releaseProvisioningLock().catch(() => {})
    }
  }
}

/**
 * Repair a corrupt branch.json by archiving it (forensics preserved as
 * `branch.json.corrupt-{STAMP}`) and rebuilding it via saveIf(). Unlike purge, the base branch IS a
 * valid target -- a corrupt BASE branch.json is exactly the degraded-service scenario this fixes.
 *
 * Lock sequence: withOccFileLock is NOT reentrant and saveIf() takes its own hold, so the archive
 * rename must complete and the lock must be RELEASED before saveIf() runs, or it would deadlock
 * against itself. The provisioning lock stays held across the whole archive+save sequence, same
 * order as purge (provisioning -> branch.json) so the two can never deadlock each other; without
 * that hold, a concurrent purge could trash the directory mid-sequence and have saveIf()
 * resurrect a metadata-only ghost of it.
 *
 * Rebuilt field by field: inside the lock, the corrupt file's text is read and every field is
 * salvaged on its own by the rules salvageBranchMetadata states; nothing that decides who can open,
 * edit or delete the branch widens. `name` comes from the clone, an absent field gets save()'s
 * default but for `status`, which an absent one leaves `submitted`, or `archived` beside an archive
 * or merge time, a `createdBy` that doesn't read or is missing becomes `'unknown'`, and unreadable
 * access becomes {@link fallbackAccess}. Text that isn't JSON salvages nothing, so it comes back
 * `submitted`, by `'unknown'`, open only to admins and reviewers unless it is the base branch.
 * Text that can't be read at all is refused, archiving nothing.
 *
 * The write applies only over no metadata at all, so a write that created the file after the
 * archive is never merged over. A write that throws is checked on disk: if what repair decided
 * landed, repair answers with a warning, and if not it puts the archived file back
 * (restoreArchived). The response's `reset`, `kept` and `otherFields` say which fields came from
 * where.
 */
const repairBranchDirHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: BranchDirParams,
): Promise<RepairBranchDirResponse> => {
  const baseRoot = getDefaultBranchBase(ctx.services.config.mode)

  const dirPath = resolveDirWithinBase(baseRoot, params.dirName)
  if (!dirPath) {
    return { ok: false, status: 400, error: 'Invalid directory name' }
  }

  // Same stat guard as purge: a missing directory is a 404, not a lock failure.
  const dirExists = await fs
    .stat(dirPath)
    .then(() => true)
    .catch(() => false)
  if (!dirExists) {
    return { ok: false, status: 404, error: 'Directory not found' }
  }

  const branchJsonPath = path.join(dirPath, BRANCH_META_DIR, BRANCH_META_FILE)

  // Pre-lock precondition check: fail fast on the common cases without
  // paying for a lock acquisition on a doomed request.
  const precheck = await checkStillCorrupt(dirPath)
  if (precheck !== 'corrupt') {
    return precheck === 'healthy'
      ? { ok: false, status: 409, error: 'Metadata is healthy' }
      : { ok: false, status: 409, error: 'No metadata file -- use purge for orphans' }
  }

  // Archiving and rewriting the file would happen wherever the link leads.
  if (!(await isUnlinkedWithin(dirPath, branchJsonPath))) {
    return {
      ok: false,
      status: 409,
      error:
        "This branch's metadata is a symbolic link, which repair can't fix. Remove the link from the branch on GitHub, then purge this directory. The base branch's can't be purged, so an operator deletes it on the server.",
    }
  }

  const checkedOut = await checkedOutBranch(dirPath, params.dirName)
  if (!checkedOut.ok) return { ok: false, status: 409, error: checkedOut.error }
  const branchName = checkedOut.branch

  // Zero-retry provisioning lock, mirroring purge's: fails fast (409) on
  // genuine live contention instead of hanging the request.
  // Held until the `finally` below, AFTER save() completes.
  let releaseProvisioningLock: (() => Promise<void>) | undefined
  try {
    releaseProvisioningLock = await tryAcquireProvisioningLock(
      baseRoot,
      branchProvisioningLockName(params.dirName),
    )
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ELOCKED') {
      return { ok: false, status: 409, error: 'Provisioning lock contention, try again' }
    }
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }

  try {
    let archived: { archivedAs: string; raw: string }
    try {
      archived = await withOccFileLock(branchJsonPath, async () => {
        // Re-verify still-corrupt under the lock (a concurrent repair could
        // have already fixed this, or the file could have been purged out
        // from under us).
        const recheck = await checkStillCorrupt(dirPath)
        if (recheck === 'healthy') {
          throw new RepairPreconditionError('Metadata is healthy', 409)
        }
        if (recheck === 'missing') {
          throw new RepairPreconditionError('No metadata file -- use purge for orphans', 409)
        }

        // The text is all repair salvages from, so a file it can't read is refused, not archived.
        let raw: string
        try {
          raw = await fs.readFile(branchJsonPath, 'utf8')
        } catch (err: unknown) {
          if (isNotFoundError(err)) {
            throw new RepairPreconditionError('No metadata file -- use purge for orphans', 409)
          }
          throw new RepairPreconditionError(
            `Could not read the corrupt branch.json, so nothing was archived: ${getErrorMessage(err)}`,
            500,
          )
        }
        const archivedName = `${BRANCH_META_FILE}.corrupt-${formatDirStamp(new Date())}`
        await fs.rename(branchJsonPath, path.join(dirPath, BRANCH_META_DIR, archivedName))
        return { archivedAs: archivedName, raw }
      })
    } catch (err: unknown) {
      if (err instanceof RepairPreconditionError) {
        return { ok: false, status: err.status, error: err.message }
      }
      return {
        ok: false,
        status: 409,
        error: `Could not lock branch metadata: ${getErrorMessage(err)}`,
      }
    }

    const salvaged = salvageBranchMetadata(archived.raw)
    const config = ctx.services.config
    const { fields } = salvaged
    const createdBy = fields.createdBy ?? UNKNOWN_CREATOR_ID
    const fallback = salvaged.access.readable
      ? null
      : fallbackAccess(
          salvaged.access,
          { name: branchName, baseBranch: fields.baseBranch, createdBy },
          config,
        )
    const branch: RepairedFields = {
      ...salvaged.unknownFields,
      ...fields,
      name: branchName,
      status: fields.status ?? 'submitted',
      createdBy,
      access: salvaged.access.readable ? salvaged.access.access : (fallback?.access ?? {}),
    }
    const update = {
      branch,
      ...(salvaged.createdAt !== undefined && { createdAt: salvaged.createdAt }),
    }
    const respond = (written: BranchMetadata, warning?: string): RepairBranchDirResponse => ({
      ok: true,
      status: 200,
      data: repairedData(written, salvaged, {
        archivedAs: archived.archivedAs,
        config,
        lockedByRepair: fallback?.lockedByRepair ?? false,
        warning,
      }),
    })

    // Lock released above (we're outside the withOccFileLock callback now) --
    // saveIf() takes its own hold on the same lock internally. Its defaults
    // path fabricates the rest of BranchMetadata and invalidates the
    // registry. Still under the provisioning lock acquired above -- see the
    // lock-ordering note in this handler's docstring.
    const manager = getBranchMetadataFileManager(dirPath, baseRoot)
    let saved: Awaited<ReturnType<typeof manager.saveIf>>
    try {
      saved = await manager.saveIf(update, (existing) => existing === null)
    } catch (err: unknown) {
      // save() refreshes the registry after its write, so a throw may come after the write landed.
      const landed = await readBackRepair(dirPath, update)
      if (landed) {
        return respond(
          landed,
          `The repair was written, but refreshing the branch list failed (${getErrorMessage(err)}), so the list may show the branch late.`,
        )
      }
      const restored = await restoreArchived(dirPath, archived.archivedAs)
      return {
        ok: false,
        status: 500,
        error: `Could not write the repaired metadata: ${getErrorMessage(err)}. ${restored}`,
      }
    }
    if (saved === null) {
      return {
        ok: false,
        status: 409,
        error: `Another write created this branch's metadata during repair, so it holds that write's metadata and its access may be open. The corrupt file is archived as ${archived.archivedAs}. Check who can open it, in "Branches".`,
      }
    }
    return respond(saved.branch)
  } finally {
    if (releaseProvisioningLock) {
      await releaseProvisioningLock().catch(() => {})
    }
  }
}

const LOCAL_BRANCH_PREFIX = 'refs/heads/'

/**
 * The branch checked out in the clone at `dirPath`, which repair records as `branch.name`, or why
 * there is none. Nothing else names the branch: the directory is its key, which a ref's `/`s do
 * not survive, and a guessed name would send later pushes and PRs to the wrong ref. The branch
 * counts only when its key is `dirName`, the directory's own name; a clone on any other branch is
 * not this directory's workspace. Git reads only this clone's `.git`, never a repository above it.
 */
async function checkedOutBranch(
  dirPath: string,
  dirName: string,
): Promise<{ ok: true; branch: string } | { ok: false; error: string }> {
  const cannot = 'Cannot repair this branch: '
  const then = ' Check out its branch in the clone, then repair again, or purge the directory.'
  const gitDir = path.join(dirPath, '.git')
  const hasGitDir = await fs
    .stat(gitDir)
    .then(() => true)
    .catch(() => false)
  if (!hasGitDir) {
    return {
      ok: false,
      error: `${cannot}the directory holds no git clone, so the branch it belongs to is unknown.${then}`,
    }
  }
  let ref: string
  try {
    // `-q` makes a detached HEAD a quiet failure, which simple-git resolves as empty output.
    ref = (
      await simpleGit({ baseDir: dirPath })
        .env(gitChildEnv({ GIT_CEILING_DIRECTORIES: path.dirname(dirPath) }))
        .raw(['--git-dir', gitDir, '--work-tree', dirPath, 'symbolic-ref', '-q', 'HEAD'])
    ).trim()
  } catch (err: unknown) {
    return {
      ok: false,
      error: `${cannot}git could not read the clone's checked-out branch (${sanitizeErrorMessage(getErrorMessage(err))}).${then}`,
    }
  }
  const branch = ref.startsWith(LOCAL_BRANCH_PREFIX) ? ref.slice(LOCAL_BRANCH_PREFIX.length) : ''
  if (!branch) {
    return {
      ok: false,
      error: `${cannot}its clone has no branch checked out (a detached HEAD), so the branch it belongs to is unknown.${then}`,
    }
  }
  if (sanitizeBranchName(branch) !== dirName) {
    return {
      ok: false,
      error: `${cannot}its clone has "${branch}" checked out, which is not the branch this directory holds.${then}`,
    }
  }
  return { ok: true, branch }
}

/** The fields repair writes; save() fills in the rest from defaults. */
type RepairedFields = Partial<Omit<BranchMetadata, 'createdAt' | 'updatedAt'>> &
  Pick<BranchMetadata, 'name' | 'status' | 'createdBy' | 'access'>

/** The success body: which of the written fields came from the corrupt file, and who can open it. */
function repairedData(
  written: BranchMetadata,
  salvaged: ReturnType<typeof salvageBranchMetadata>,
  options: {
    archivedAs: string
    config: ApiContext['services']['config']
    lockedByRepair: boolean
    warning?: string
  },
): RepairBranchDirData {
  const { fields, read, unreadable } = salvaged
  const wasKept = (key: RightsField | 'baseBranch'): boolean =>
    key === 'access'
      ? salvaged.access.readable
      : read[key] !== undefined && isDeepStrictEqual(read[key], written[key])
  const reset: Partial<Pick<BranchMetadata, RightsField>> = {}
  const kept: Partial<Pick<BranchMetadata, RightsField | 'baseBranch'>> = {}
  for (const key of [...RIGHTS_FIELDS, 'baseBranch'] as const) {
    const value = written[key]
    if (value === undefined) continue
    if (wasKept(key)) Object.assign(kept, { [key]: value })
    else if (key !== 'baseBranch') Object.assign(reset, { [key]: value })
  }
  const reported = new Set<keyof BranchMetadata>([...RIGHTS_FIELDS, 'baseBranch', 'name'])
  const isBase = getBranchProtection(options.config, written.name, written.baseBranch).isProtected
  return {
    branch: written,
    archivedAs: options.archivedAs,
    reset,
    kept,
    otherFields: {
      kept: [
        ...(Object.keys(read) as (keyof BranchMetadata)[]).filter((key) => !reported.has(key)),
        ...Object.keys(salvaged.unknownFields),
      ],
      dropped: unreadable.filter(
        (key) => !isRightsField(key) && fields[key as keyof typeof fields] === undefined,
      ),
    },
    restricted: hasAccessList(written.access),
    openToEveryone: opensToEveryone(written, options.config),
    isBase,
    addBy: effectiveAddBy(written, {
      isProtected: isBase,
      whoCanAdd: resolveBranchSharing(options.config).whoCanAdd,
    }),
    lockedByRepair: options.lockedByRepair,
    removalsUnreadable: !salvaged.access.readable && salvaged.access.removalsUnreadable,
    ...(options.warning !== undefined && { warning: options.warning }),
  }
}

/**
 * The access a repaired branch gets when its own fails its schema: an empty list, so only admins
 * and reviewers can open it, with every narrowing field as salvaged.
 *
 * The base branch and dev's active branch ({@link opensWithoutList}) are the exception, being meant
 * to stay open: the protected base takes no list (api/branch-access.ts), and dev's active branch is
 * the one a dev server edits. They get the narrowing fields alone, and a lockdown besides when the
 * damaged access may have restricted them. Text that isn't JSON says nothing either way, so it
 * leaves the base open: in prod its access comes only from hand edits. Dev's active branch counts
 * only while its creator reads as the system user; with one that doesn't, it is an ordinary branch
 * and gets the empty list.
 */
function fallbackAccess(
  damaged: Extract<SalvagedAccess, { readable: false }>,
  branch: Pick<BranchMetadata, 'name' | 'baseBranch' | 'createdBy'>,
  config: ApiContext['services']['config'],
): { access: BranchAccessControl; lockedByRepair: boolean } {
  const { narrowing, mayRestrict, lockdownUnreadable } = damaged
  if (!opensWithoutList(branch, config)) {
    return { access: { restricted: true, ...narrowing }, lockedByRepair: lockdownUnreadable }
  }
  return mayRestrict
    ? {
        access: { ...narrowing, managerOrAdminAllowed: true },
        // Unless the file's own lockdown read as on.
        lockedByRepair: narrowing.managerOrAdminAllowed !== true || lockdownUnreadable,
      }
    : { access: { ...narrowing }, lockedByRepair: lockdownUnreadable }
}

/** The fields repair decides; bookkeeping writes may change any other in between. */
const DECIDED_FIELDS = [
  'name',
  'status',
  'createdBy',
  'access',
  'baseBranch',
  'unpublishedAtMerge',
  'rewrittenOnGitHub',
  'archivedAt',
] as const satisfies readonly (keyof RepairedFields)[]

/**
 * The branch.json on disk when it holds what repair decided, field by field ({@link
 * DECIDED_FIELDS}, and `createdAt` when repair kept one); null when it doesn't, or can't be read.
 */
async function readBackRepair(
  dirPath: string,
  wrote: { branch: RepairedFields; createdAt?: string },
): Promise<BranchMetadata | null> {
  const onDisk = await readBranchMetadataFile(dirPath).catch(() => null)
  if (!onDisk) return null
  const matches =
    DECIDED_FIELDS.every((key) => isDeepStrictEqual(onDisk.branch[key], wrote.branch[key])) &&
    (wrote.createdAt === undefined || onDisk.branch.createdAt === wrote.createdAt)
  return matches ? onDisk.branch : null
}

/**
 * Puts the archived corrupt file back as `branch.json` after a failed write, under the same lock,
 * unless something wrote `branch.json` since; says in a sentence where the file now is.
 */
async function restoreArchived(dirPath: string, archivedAs: string): Promise<string> {
  const metaDir = path.join(dirPath, BRANCH_META_DIR)
  const branchJsonPath = path.join(metaDir, BRANCH_META_FILE)
  try {
    return await withOccFileLock(branchJsonPath, async () => {
      const present = await fs
        .stat(branchJsonPath)
        .then(() => true)
        .catch((err: unknown) => {
          if (isNotFoundError(err)) return false
          throw err
        })
      if (present) {
        return `The corrupt file stays archived as ${archivedAs}: another write created this branch's metadata, so its access may be open. Check who can open it, in "Branches".`
      }
      await fs.rename(path.join(metaDir, archivedAs), branchJsonPath)
      return 'The corrupt file is back as branch.json.'
    })
  } catch (err: unknown) {
    return `The corrupt file could not be put back, and stays archived as ${archivedAs}: ${getErrorMessage(err)}.`
  }
}

/** Classify branch.json's current state for repair's precondition checks. */
async function checkStillCorrupt(dirPath: string): Promise<'corrupt' | 'healthy' | 'missing'> {
  try {
    const meta = await BranchMetadataFileManager.loadOnly(dirPath)
    return meta ? 'healthy' : 'missing'
  } catch (err: unknown) {
    if (isNotFoundError(err)) return 'missing'
    return 'corrupt'
  }
}

/**
 * Repair duplicate content IDs by archiving the quarantined (losing) file(s)
 * out of the content tree -- renamed to a dot-prefixed name so every future
 * ContentIdIndex scan skips them (the same skip rule that already excludes
 * hidden files and `_ids_`, so no new mechanism is needed for the rename to
 * take effect). The kept (winning) file is never touched.
 *
 * Mirrors repair-metadata's shape: server re-derives duplicate state itself
 * (never trusts a client's stale view), archives rather than deletes
 * (nothing evaporates -- an admin can still recover a dropped file by
 * stripping the archive prefix and, if needed, renaming its slug), and 409s
 * if there is nothing to repair.
 *
 * Runs under `withContentWriteLock` (the same cross-host lock
 * ContentStore.write/delete/renameEntry take -- see
 * utils/content-write-lock.ts) rather than the provisioning lock purge/
 * repair-metadata use: this handler mutates CONTENT files, not
 * `.canopy-meta/branch.json` or the directory's existence, so the relevant
 * hazard is a concurrent ContentStore write/rename or the worker's rebase
 * loop touching the same tree mid-repair, not branch provisioning.
 *
 * After the renames land, `invalidateContentIndexesDurable` bumps the
 * on-disk content-index generation marker (so other processes' ContentStores
 * rebuild) and invalidates any ContentStore already registered in THIS
 * process for the same root.
 */
const repairContentDuplicatesHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  req: ApiRequest,
  params: BranchDirParams,
): Promise<RepairContentDuplicatesResponse> => {
  const baseRoot = getDefaultBranchBase(ctx.services.config.mode)

  const dirPath = resolveDirWithinBase(baseRoot, params.dirName)
  if (!dirPath) {
    return { ok: false, status: 400, error: 'Invalid directory name' }
  }

  const dirExists = await fs
    .stat(dirPath)
    .then(() => true)
    .catch(() => false)
  if (!dirExists) {
    return { ok: false, status: 404, error: 'Directory not found' }
  }

  const contentRootName = ctx.services.config.contentRoot || 'content'

  // Declared out here so a rename that throws part-way through can still
  // report what it DID do. A bare 500 left the operator with a branch in a
  // third state -- neither the one the error implied nor the one they
  // started from -- and a retry that would then see different duplicates.
  const resolved: RepairedContentDuplicate[] = []

  try {
    const branch = (await BranchMetadataFileManager.loadOnly(dirPath).catch(() => null))?.branch
    if (branch) {
      await ctx.services.undoInterruptedRebase?.({ branch, branchRoot: dirPath, baseRoot })
    }
    return await withContentWriteLock(
      dirPath,
      async (lease): Promise<RepairContentDuplicatesResponse> => {
        // Re-derive under the lock -- never trust a pre-lock scan; a
        // concurrent repair or write could already have resolved this.
        const idIndex = new ContentIdIndex(dirPath)
        await idIndex.buildFromFilenames(contentRootName)
        const duplicates = idIndex.getDuplicateIds()
        if (duplicates.length === 0) {
          return { ok: false, status: 409, error: 'No duplicate content IDs found' }
        }

        const stamp = formatDirStamp(new Date())
        try {
          for (const dup of duplicates) {
            const archivedAs: string[] = []
            for (const droppedPath of dup.droppedPaths) {
              const droppedAbs = path.join(dirPath, droppedPath)
              const archivedName = `.duplicate-content-id.${stamp}.${path.basename(droppedPath)}`
              // The scan skipped links, but a checkout can replace a directory after it.
              if (!(await isUnlinkedWithin(dirPath, droppedAbs))) {
                throw new Error(`${droppedPath} is a symbolic link, or is reached through one`)
              }
              await lease.assertHeld()
              await fs.rename(droppedAbs, path.join(path.dirname(droppedAbs), archivedName))
              // Repo-relative, not a bare basename: duplicates in several
              // collections all archive to similar-looking names, and
              // without the directory the operator cannot tell which file
              // went where (nor find it again to recover it).
              archivedAs.push(path.posix.join(path.dirname(droppedPath), archivedName))
            }
            resolved.push({ id: dup.id, keptPath: dup.keptPath, archivedAs })
          }
        } finally {
          // Publishes so other processes' ContentStores rebuild, and
          // invalidates any ContentStore already registered on this root in
          // THIS process. In a `finally` so it covers the PARTIAL path too:
          // files have moved, so an index that still lists them is wrong
          // whether or not the loop finished. `duplicates` is non-empty here
          // and the loop pushes once per entry, so the success path always
          // reaches this with `resolved` populated.
          if (resolved.length > 0) await invalidateContentIndexesDurable(dirPath)
        }

        return { ok: true, status: 200, data: { resolved } }
      },
      DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS,
    )
  } catch (err: unknown) {
    if (err instanceof ContentWriteLockBusyError) {
      return { ok: false, status: 409, error: err.message }
    }
    const completed = resolved.flatMap((r) => r.archivedAs)
    return {
      ok: false,
      status: 500,
      error: completed.length
        ? `${getErrorMessage(err)} (partially repaired first - already archived: ${completed.join(', ')})`
        : getErrorMessage(err),
    }
  } finally {
    // Archived files leave the branch at its next submit, a partial repair's included, so the
    // admin is one of its editors. No `writableBranch` guard can say so: this route names a
    // directory, not a branch.
    if (resolved.length > 0) {
      await ctx.services.recordBranchEditor({ branchRoot: dirPath, baseRoot }, req.user)
    }
  }
}

/**
 * Branch directory health scan (healthy/corrupt-metadata/orphan); `duplicates=1`
 * adds the bounded duplicate-ID scan
 */
const getBranchHealth = defineEndpoint({
  namespace: 'admin',
  name: 'branchHealth',
  clientTimeout: 'long',
  method: 'GET',
  path: '/admin/branch-health',
  params: branchHealthParamsSchema,
  responseType: 'BranchHealthResponse',
  response: {} as BranchHealthResponse,
  defaultMockData: { entries: [], generatedAt: '2024-01-01T00:00:00.000Z' },
  guards: ['admin'] as const,
  handler: getBranchHealthHandler,
})

/**
 * Purge a corrupt-metadata or orphan branch directory (reversible trash-rename)
 */
const purgeBranchDir = defineEndpoint({
  namespace: 'admin',
  name: 'purgeBranchDir',
  clientTimeout: 'long',
  method: 'POST',
  path: '/admin/branch-dirs/:dirName/purge',
  params: branchDirParamsSchema,
  responseType: 'PurgeBranchDirResponse',
  response: {} as PurgeBranchDirResponse,
  defaultMockData: { trashedAs: '.trash-example-branch-20240101T000000Z' },
  guards: ['admin'] as const,
  handler: purgeBranchDirHandler,
})

/**
 * Repair a corrupt branch.json by archiving it and rebuilding it, keeping the access and creator
 * it still holds
 */
const repairBranchDir = defineEndpoint({
  namespace: 'admin',
  name: 'repairBranchDir',
  clientTimeout: 'long',
  method: 'POST',
  path: '/admin/branch-dirs/:dirName/repair-metadata',
  params: branchDirParamsSchema,
  responseType: 'RepairBranchDirResponse',
  response: {} as RepairBranchDirResponse,
  defaultMockData: {
    branch: {
      name: 'example-branch',
      status: 'editing',
      access: {},
      createdBy: 'admin',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    },
    archivedAs: 'branch.json.corrupt-20240101T000000Z',
    reset: { status: 'editing' },
    kept: { access: {}, createdBy: 'admin' },
    otherFields: { kept: [], dropped: [] },
    restricted: false,
    openToEveryone: false,
    isBase: false,
    addBy: 'members',
    lockedByRepair: false,
    removalsUnreadable: false,
  },
  guards: ['admin'] as const,
  handler: repairBranchDirHandler,
})

/**
 * Stop listing a branch merged with an unfinished submit. Bookkeeping, so it leaves `updatedAt`.
 * The same stat guard as purge: the update's lock would otherwise create the directory.
 */
const dismissUnpublishedHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: BranchDirParams,
): Promise<DismissUnpublishedResponse> => {
  const baseRoot = getDefaultBranchBase(ctx.services.config.mode)
  const dirPath = resolveDirWithinBase(baseRoot, params.dirName)
  if (!dirPath) {
    return { ok: false, status: 400, error: 'Invalid directory name' }
  }
  const dirExists = await fs
    .stat(dirPath)
    .then(() => true)
    .catch(() => false)
  if (!dirExists) {
    return { ok: false, status: 404, error: 'Directory not found' }
  }
  const saved = await getBranchMetadataFileManager(dirPath, baseRoot).update(
    (current) =>
      current?.branch.unpublishedAtMerge ? { branch: { unpublishedAtMerge: undefined } } : null,
    { keepUpdatedAt: true },
  )
  if (saved === null) {
    return { ok: false, status: 409, error: 'This warning was already dismissed.' }
  }
  return { ok: true, status: 200, data: { dismissed: true } }
}

const dismissUnpublished = defineEndpoint({
  namespace: 'admin',
  name: 'dismissUnpublished',
  method: 'POST',
  path: '/admin/branch-dirs/:dirName/dismiss-unpublished',
  params: branchDirParamsSchema,
  responseType: 'DismissUnpublishedResponse',
  response: {} as DismissUnpublishedResponse,
  defaultMockData: { dismissed: true },
  guards: ['admin'] as const,
  handler: dismissUnpublishedHandler,
})

/**
 * Repair duplicate content IDs in a healthy branch's content tree by
 * archiving the quarantined (losing) file(s) with a dot-prefixed name --
 * see the `ContentIdIndex` class doc and
 * repairContentDuplicatesHandler's doc comment.
 */
const repairContentDuplicates = defineEndpoint({
  namespace: 'admin',
  name: 'repairContentDuplicates',
  clientTimeout: 'long',
  method: 'POST',
  path: '/admin/branch-dirs/:dirName/repair-content-duplicates',
  params: branchDirParamsSchema,
  responseType: 'RepairContentDuplicatesResponse',
  response: {} as RepairContentDuplicatesResponse,
  defaultMockData: {
    resolved: [
      {
        id: 'a1b2c3d4e5f6',
        keptPath: 'content/posts/dune.a1b2c3d4e5f6.json',
        archivedAs: ['.duplicate-content-id.20240101T000000Z.post.dune-old.a1b2c3d4e5f6.json'],
      },
    ],
  },
  guards: ['admin'] as const,
  handler: repairContentDuplicatesHandler,
})

/**
 * Exported routes, merged into ADMIN_ROUTES in admin.ts for a single
 * router/generate-client import.
 */
export const ADMIN_BRANCH_HEALTH_ROUTES = {
  branchHealth: getBranchHealth,
  purgeBranchDir,
  repairBranchDir,
  repairContentDuplicates,
  dismissUnpublished,
} as const
