import fs from 'node:fs/promises'
import path from 'node:path'

import { openRegularFile } from './contained-file'
import { ContentWriteLockBusyError } from './content-write-lock'
import { isRebaseInProgress, readHeadCommitFromFiles } from './git'

/**
 * The worker's record in a clone's `.git` of an update it is making there, from just before git
 * starts, so that a later run can tell what a killed one was doing. One file for each kind, so
 * neither kind's recovery can act on the other's.
 */
export interface SyncMarker {
  branch: string
  /** The branch's commit before the update. */
  tip: string
  /** The commit a rebase goes onto, or the one a merge moves the clone to. */
  onto: string
}

export const REBASE_MARKER = 'canopy-rebase'
export const MERGE_MARKER = 'canopy-merge'
type MarkerName = typeof REBASE_MARKER | typeof MERGE_MARKER

const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/
export const isCommitId = (value: unknown): value is string =>
  typeof value === 'string' && COMMIT_ID.test(value)

const markerPath = (branchPath: string, name: MarkerName) => path.join(branchPath, '.git', name)

export async function readSyncMarker(
  branchPath: string,
  name: MarkerName,
): Promise<SyncMarker | null> {
  const file = await openRegularFile(markerPath(branchPath, name))
  if (file === undefined) return null
  try {
    const { branch, tip, onto } = JSON.parse(file.bytes.toString('utf-8')) as Partial<SyncMarker>
    if (typeof branch !== 'string' || !isCommitId(tip) || !isCommitId(onto)) return null
    return { branch, tip, onto }
  } catch {
    return null
  }
}

export async function writeSyncMarker(
  branchPath: string,
  name: MarkerName,
  marker: SyncMarker,
): Promise<void> {
  const staged = `${markerPath(branchPath, name)}.new`
  await fs.rm(staged, { force: true })
  const handle = await fs.open(staged, 'wx')
  try {
    await handle.writeFile(JSON.stringify(marker))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(staged, markerPath(branchPath, name))
}

export async function clearSyncMarker(branchPath: string, name: MarkerName): Promise<void> {
  await fs.rm(markerPath(branchPath, name), { force: true })
}

/**
 * Whether the clone's tree may be part one commit and part another: git's own rebase state, or a
 * merge's marker with the branch still where the merge found it, as git moves the ref last. For a
 * caller holding the content-write lock, a killed worker's; without it, perhaps a live one's.
 */
export async function isTreeMidSync(branchPath: string): Promise<boolean> {
  if (await isRebaseInProgress(branchPath)) return true
  const merge = await readSyncMarker(branchPath, MERGE_MARKER)
  if (merge === null) return false
  const head = await readHeadCommitFromFiles(branchPath)
  return head === null || head === merge.tip
}

/** A commit refused over an update cut off in the clone, by a caller holding the content-write lock. */
export class TreeMidSyncError extends ContentWriteLockBusyError {}

/**
 * Inside the content-write lock, before a commit: an update left by a worker that died holds no
 * lock, and the tree is then part one commit and part another. The next sync recovers it
 * (worker/rebase-recovery.ts), or a later one, while a lock file of git's is too new to delete.
 */
export async function refuseMidSync(branchPath: string): Promise<void> {
  if (await isTreeMidSync(branchPath)) throw new TreeMidSyncError()
}
