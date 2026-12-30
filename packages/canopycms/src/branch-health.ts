import fs from 'node:fs/promises'
import path from 'node:path'
import type { Dirent } from 'node:fs'

import type { BranchMetadata } from './types'
import { BranchMetadataFileManager, BranchMetadataCorruptError } from './branch-metadata'
import { ContentIdIndex, type DuplicateContentId } from './content-id-index'
import { sanitizeBranchName } from './paths/branch-name'
import { getErrorMessage, isNodeError, isNotFoundError } from './utils/error'
import { holdsWork, listRecoveredCopies, type RecoveredCopy } from './recovered-copies'
import { isRebaseInProgress } from './utils/git'
import { createGitIn } from './utils/git-client'
import { canopyLogWarn } from './utils/logger'
import { branchProvisioningLockName } from './utils/provisioning-lock'

/**
 * Admin-facing health classification of every directory under a branches root,
 * including the ones {@link BranchRegistry} quarantines out of normal listings.
 * Without it two stuck states have no in-product recovery, and prod admins have
 * no filesystem access to see them: a branch dir whose `.canopy-meta/branch.json`
 * is corrupt (the registry drops it silently) and an orphan dir with no
 * `branch.json` at all (a clone or delete killed in place, until the worker
 * quarantines it — see branch-provisioning.ts).
 *
 * `scanBranchHealth` mirrors the registry's own directory-listing rules (skip
 * non-directories and dot-prefixed names) so the two never disagree about what
 * counts as missing.
 */
type BranchHealthKind = 'healthy' | 'corrupt-metadata' | 'orphan'

/**
 * An orphan younger than this may still be a clone in progress: admin purge refuses it and the
 * worker does not quarantine it. Corrupt-metadata dirs are exempt.
 */
export const ORPHAN_YOUTH_THRESHOLD_MS = 15 * 60_000

/**
 * One healthy branch's duplicate-content-ID scan (see content-id-index.ts).
 * `unknown` means the scan did not finish — it failed, or the request's time
 * budget ran out first — and must never be read as `none`.
 */
export type DuplicateIdScan =
  | { state: 'none' }
  | { state: 'found'; duplicates: DuplicateContentId[] }
  | { state: 'unknown'; reason: 'failed' | 'out-of-time' }

export interface BranchHealthEntry {
  dirName: string
  kind: BranchHealthKind
  /** True when this directory is the sanitized base-branch directory. */
  isBaseBranch?: boolean
  /** healthy only */
  branch?: BranchMetadata
  /**
   * healthy only, and only when the caller asked for the duplicate-ID scan: see
   * {@link DuplicateIdScan}. The branch stays usable while IDs are duplicated —
   * only the quarantined IDs degrade, dropping out of ID-based lookups and
   * refusing saves (`DuplicateContentIdError`) rather than mutating an
   * ambiguous target.
   */
  duplicateIdScan?: DuplicateIdScan
  /**
   * healthy only, true only: this clone has an interrupted rebase on disk
   * (`.git/rebase-merge` / `.git/rebase-apply`).
   *
   * Advisory on `healthy` rather than its own `BranchHealthKind`, like
   * `duplicateIdScan`: the metadata is intact and the state is usually
   * transient, since the worker's next sync cycle recovers the clone whatever
   * the branch's status (worker/rebase-recovery.ts).
   *
   * A value that persists needs an operator: the recovery keeps failing, and
   * the branch's `rebaseFailure` says why.
   */
  rebaseInProgress?: boolean
  /**
   * healthy only, and only when there are any: the copies kept of this clone's
   * files from before a recovery, with files in them for a person to check
   * (recovered-copies.ts).
   */
  recoveredCopies?: RecoveredCopy[]
  /** corrupt-metadata only: message describing why the file failed to load. */
  parseError?: string
  /** corrupt-metadata only: branch.json's mtime, ISO. Omitted if branch.json itself couldn't be stat'd. */
  metaMtime?: string
  /** orphan only: whether a `.git` directory is present (partial clone vs. fully-provisioned). */
  hasGitDir?: boolean
  /** orphan only: the directory's own mtime, ISO. */
  dirMtime?: string
  /** orphan only: age of the directory's mtime in ms, clamped to >= 0. */
  ageMs?: number
  /**
   * [H1] Present iff the dir's provisioning init-lock marker is on disk, for orphan
   * and corrupt-metadata entries only. Presence alone means nothing: a crashed
   * provisioner's lock lingers forever, since proper-lockfile reaps a stale
   * lock only on a later acquisition and a health scan never acquires.
   * Freshness (`ageMs`) is what admin actions gate on.
   */
  provisioningLock?: { mtime: string; ageMs: number }
}

/**
 * The provisioning lock marker's path for a branch directory.
 *
 * `acquireProvisioningLock` passes the name as `lockfilePath`, overriding
 * proper-lockfile's default `${target}.lock`, so the marker (a mkdir-based
 * directory) sits at exactly this path — no extra `.lock` suffix.
 */
function provisioningLockPath(baseRoot: string, dirName: string): string {
  return path.join(baseRoot, branchProvisioningLockName(dirName))
}

/** Stat the provisioning lock marker, if present. Never throws. */
async function readProvisioningLock(
  baseRoot: string,
  dirName: string,
): Promise<{ mtime: string; ageMs: number } | undefined> {
  try {
    const stat = await fs.stat(provisioningLockPath(baseRoot, dirName))
    return { mtime: stat.mtime.toISOString(), ageMs: Math.max(0, Date.now() - stat.mtimeMs) }
  } catch {
    // Missing or unreadable: "no signal" is the safe default, rather than
    // failing the whole scan.
    return undefined
  }
}

/** Stat branch.json's mtime for a corrupt-metadata entry. Never throws. */
async function readMetaMtime(branchRoot: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(path.join(branchRoot, '.canopy-meta', 'branch.json'))
    return stat.mtime.toISOString()
  } catch {
    return undefined
  }
}

/**
 * The duplicate-ID scan's shared budget. `spent` is set when the deadline is
 * observed to pass, by either clock: a Node timer can fire a millisecond before
 * `Date.now()` reaches the deadline, so once a scan has timed out no later
 * branch may start on the sliver `Date.now()` still reports.
 */
type DuplicateScanBudget = { deadline: number; spent: boolean }

/**
 * Scan a healthy branch's content tree for duplicate embedded IDs, giving up
 * when `budget` runs out. Never throws: one branch's unreadable content tree
 * must not take down the whole health scan. Costs a full recursive readdir, so
 * it runs only on request and under a budget. A readdir cannot be cancelled: a
 * scan that misses the deadline keeps running unobserved until it settles.
 */
async function scanDuplicateContentIds(
  branchRoot: string,
  contentRootName: string,
  budget: DuplicateScanBudget,
): Promise<DuplicateIdScan> {
  const remainingMs = budget.deadline - Date.now()
  if (budget.spent || remainingMs <= 0) {
    budget.spent = true
    return { state: 'unknown', reason: 'out-of-time' }
  }

  const scan = (async (): Promise<DuplicateIdScan> => {
    try {
      const idIndex = new ContentIdIndex(branchRoot)
      await idIndex.buildFromFilenames(contentRootName)
      const duplicates = idIndex.getDuplicateIds()
      return duplicates.length ? { state: 'found', duplicates } : { state: 'none' }
    } catch {
      return { state: 'unknown', reason: 'failed' }
    }
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const outOfTime = new Promise<DuplicateIdScan>((resolve) => {
    timer = setTimeout(() => {
      budget.spent = true
      resolve({ state: 'unknown', reason: 'out-of-time' })
    }, remainingMs)
  })
  try {
    return await Promise.race([scan, outOfTime])
  } finally {
    clearTimeout(timer)
  }
}

/** The clone's copies with files to check. Never throws: a clone git cannot read has none to show. */
async function readCopiesToCheck(branchRoot: string): Promise<RecoveredCopy[]> {
  try {
    const copies = await listRecoveredCopies(branchRoot, createGitIn(path.join(branchRoot, '.git')))
    return copies.filter((copy) => holdsWork(copy) || copy.unclear.length > 0)
  } catch (err: unknown) {
    canopyLogWarn(
      `CanopyCMS: could not read the recovered copies in ${branchRoot}: ${getErrorMessage(err)}`,
    )
    return []
  }
}

/**
 * Classify every directory under `baseRoot` as healthy, corrupt-metadata, or
 * orphan. Never throws for a single bad directory — one dir's unreadable
 * metadata must not take down the whole scan, as in the registry's quarantine.
 * A missing `baseRoot` returns `[]`, so the admin endpoint can call this
 * without a pre-existence check.
 *
 * `duplicateIdScan` opts in to the per-branch duplicate-ID scan, which shares
 * one `budgetMs` across every healthy branch, scanned in turn; a branch
 * reached after the budget is spent reports `unknown`/`out-of-time`.
 */
export async function scanBranchHealth(
  baseRoot: string,
  opts: {
    baseBranchName: string
    contentRootName?: string
    duplicateIdScan?: { budgetMs: number }
  },
): Promise<BranchHealthEntry[]> {
  const duplicateScanBudget: DuplicateScanBudget | undefined = opts.duplicateIdScan
    ? { deadline: Date.now() + opts.duplicateIdScan.budgetMs, spent: false }
    : undefined
  const resolvedRoot = path.resolve(baseRoot)
  const sanitizedBaseBranchName = sanitizeBranchName(opts.baseBranchName)
  const contentRootName = opts.contentRootName ?? 'content'

  let dirEntries: Dirent[]
  try {
    dirEntries = await fs.readdir(resolvedRoot, { withFileTypes: true })
  } catch (err: unknown) {
    if (isNotFoundError(err)) return []
    throw err
  }

  const entries: BranchHealthEntry[] = []

  for (const dirEntry of dirEntries) {
    // Same skip rules as BranchRegistry.scanBranchDirectories: non-dirs and
    // dot-prefixed names (`.canopy-meta`-style, and our own `.trash-*`/
    // `.*.init.lock` markers) are never branch directories.
    if (!dirEntry.isDirectory() || dirEntry.name.startsWith('.')) continue

    const dirName = dirEntry.name
    const branchRoot = path.join(resolvedRoot, dirName)
    const isBaseBranch = dirName === sanitizedBaseBranchName

    let meta: Awaited<ReturnType<typeof BranchMetadataFileManager.loadOnly>> = null
    let loadErr: unknown = null
    try {
      meta = await BranchMetadataFileManager.loadOnly(branchRoot)
    } catch (err: unknown) {
      loadErr = err
    }

    if (loadErr) {
      // Every loadOnly failure lands here — BranchMetadataCorruptError for bad
      // JSON or a failed schema check, EACCES/EISDIR and the rest for
      // everything else — since all of them need admin attention and none may
      // throw out of the scan.
      //
      // [REDACT] parseError reaches the browser through the admin branch-health
      // endpoint, so it must never carry the absolute workspace path.
      // BranchMetadataCorruptError's `parseCause` is the path-free cause
      // for exactly this, while its `message` embeds branchRoot and is
      // for server logs only. Node errors embed the path in `message` too, so
      // only their `code` is safe to surface.
      const parseError =
        loadErr instanceof BranchMetadataCorruptError
          ? loadErr.parseCause
          : isNodeError(loadErr)
            ? (loadErr.code ?? 'read error')
            : getErrorMessage(loadErr)
      const [metaMtime, provisioningLock] = await Promise.all([
        readMetaMtime(branchRoot),
        readProvisioningLock(resolvedRoot, dirName),
      ])
      entries.push({
        dirName,
        kind: 'corrupt-metadata',
        ...(isBaseBranch ? { isBaseBranch } : {}),
        parseError,
        ...(metaMtime ? { metaMtime } : {}),
        ...(provisioningLock ? { provisioningLock } : {}),
      })
      continue
    }

    if (meta) {
      const [duplicateIdScan, rebaseInProgress, recoveredCopies] = await Promise.all([
        duplicateScanBudget === undefined
          ? undefined
          : scanDuplicateContentIds(branchRoot, contentRootName, duplicateScanBudget),
        isRebaseInProgress(branchRoot),
        readCopiesToCheck(branchRoot),
      ])
      entries.push({
        dirName,
        kind: 'healthy',
        ...(isBaseBranch ? { isBaseBranch } : {}),
        branch: meta.branch,
        ...(duplicateIdScan ? { duplicateIdScan } : {}),
        ...(rebaseInProgress ? { rebaseInProgress } : {}),
        ...(recoveredCopies.length > 0 ? { recoveredCopies } : {}),
      })
      continue
    }

    // meta === null, no loadErr: no branch.json at all -- orphan.
    const [gitDirStat, dirStat, provisioningLock] = await Promise.all([
      fs.stat(path.join(branchRoot, '.git')).catch(() => null),
      fs.stat(branchRoot).catch(() => null),
      readProvisioningLock(resolvedRoot, dirName),
    ])
    entries.push({
      dirName,
      kind: 'orphan',
      ...(isBaseBranch ? { isBaseBranch } : {}),
      hasGitDir: gitDirStat !== null,
      ...(dirStat
        ? {
            dirMtime: dirStat.mtime.toISOString(),
            ageMs: Math.max(0, Date.now() - dirStat.mtimeMs),
          }
        : {}),
      ...(provisioningLock ? { provisioningLock } : {}),
    })
  }

  return entries
}
