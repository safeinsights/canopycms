import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { SimpleGit } from 'simple-git'

import { isUnlinkedWithin, openRegularFile } from '../utils/contained-file'
import { isNodeError } from '../utils/error'
import { isCanopyInternalPath, readRebaseState } from '../utils/git'
import { listPaths } from './canopy-state'
import { workerLogWarn } from './log'
import { SHARED_REPO_STATUS_ARGS } from './shared-repo-git'

/**
 * Undoing a rebase that never finished, whatever killed it. `git rebase --abort` cannot: it fails
 * on a lock file a killed git left and on a half-written state directory, it moves the branch back
 * over a commit made since, and it resets the tree over a save an older version accepted
 * meanwhile. {@link undoUnfinishedRebase} loses none of those, and can itself be killed at any
 * step: the rebase's state directory, which keeps every writer out, goes last.
 */

/**
 * How old one of git's own lock files must be before recovery deletes it. Such a lock names no
 * owner, so age is the evidence that none is alive. Recovery holds both branch locks, so an owner
 * could only be a process that lost its lock or never took one, and it is well past the longest
 * any of those lives or goes unnoticed: a CMS request (120 s, the most the CDK construct allows),
 * a stopping worker (120 s to its SIGKILL) and a stale lock's takeover (90 s).
 * @internal Exported for tests.
 */
export const LEFTOVER_GIT_LOCK_MS = 10 * 60_000

/** What a rebase locks under `.git`, besides its branch's own ref. */
const REBASE_LOCKED_FILES = [
  'index',
  'HEAD',
  'ORIG_HEAD',
  'AUTO_MERGE',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'MERGE_MSG',
  'packed-refs',
]

/** Paths given to one git command. */
const PATHS_PER_COMMAND = 200

export interface UndoRebaseOptions {
  /** The branch to return to when neither HEAD nor the rebase's state names one. */
  fallbackBranch?: string
  /** Whether the caller still holds both of the branch's locks. */
  locksHeld: () => Promise<boolean>
  /** Go on after losing a lock, for a caller that started the rebase; git's locks then stay. */
  evenIfLost?: boolean
}

/** The ref a clone's HEAD names, or null for a detached or unreadable one. */
export async function readCloneRef(branchPath: string): Promise<string | null> {
  try {
    const head = (await fs.readFile(path.join(branchPath, '.git', 'HEAD'), 'utf-8')).trim()
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null
  } catch {
    return null
  }
}

/**
 * Put `branchPath` back on its branch as it was before the rebase in progress there, keeping:
 *
 * - every commit on the branch. It returns to its pre-rebase tip only if the rebase itself moved
 *   it; past a commit made since, only the rebase's state is cleared;
 * - every saved file. Files git wrote are put back; any other content is a save, and stays as an
 *   uncommitted change.
 *
 * Throws, with the state directory still there, when it cannot finish. The caller holds both of
 * the branch's locks, has checked the clone's config, and invalidates its content caches however
 * this ends.
 */
export async function undoUnfinishedRebase(
  git: SimpleGit,
  branchPath: string,
  options: UndoRebaseOptions,
): Promise<void> {
  const gitDir = path.join(branchPath, '.git')
  const assertLocks = async () => {
    if (!options.evenIfLost && !(await options.locksHeld())) {
      throw new Error('a lock it held was lost; the next sync tries again')
    }
  }
  const onBranch = await readCloneRef(branchPath)
  const state = await readStateFiles(gitDir)
  const branch = onBranch ?? state.branch ?? options.fallbackBranch
  if (branch === undefined) throw new Error('nothing says which branch the clone was on')
  const ref = `refs/heads/${branch}`
  const tip = await commitAt(git, ref)
  if (tip === null) throw new Error(`the clone has no ${ref} to return to`)
  const before = state.origHead === null ? null : await commitAt(git, state.origHead)
  const onto = state.onto === null ? null : await commitAt(git, state.onto)
  const head = await commitAt(git, 'HEAD')

  await clearLeftoverLocks(gitDir, ref, options.locksHeld)

  // Killed between finishing and clearing up, the rebase has moved the branch to its replays.
  const target =
    before !== null && before !== tip && (await lastMovedByRebase(git, ref, tip)) ? before : tip

  // The index alone first, so the tree's own content is still there to compare with it.
  await assertLocks()
  await git.raw(['read-tree', '--reset', target])
  const changes = await classifyChanges(git, branchPath, {
    trees: [target, tip, before, onto, head],
    // Replaying a commit writes files no tree here holds, but only while HEAD is detached.
    replaying: onBranch === null,
  })
  await assertLocks()
  for (const paths of chunked(changes.added)) {
    await git.raw(['--literal-pathspecs', 'clean', '-f', '-q', '--', ...paths])
  }
  for (const paths of chunked(changes.written)) {
    await git.raw(['checkout-index', '-f', '-u', '-q', '--', ...paths])
  }
  if (changes.saved.length > 0) {
    workerLogWarn(
      `  ${branch}: kept ${changes.saved.length} file(s) saved while its rebase was unfinished, ` +
        `as uncommitted changes: ${listPaths(changes.saved)}`,
    )
  }

  // HEAD last of what the steps above read, so a run killed before this one repeats them.
  await assertLocks()
  if (target !== tip) await git.raw(['update-ref', ref, target, tip])
  if (onBranch === null) await git.raw(['symbolic-ref', 'HEAD', ref])
  // Moves nothing now: it clears the replay's leftovers (CHERRY_PICK_HEAD, MERGE_MSG), which the
  // next commit would take for its own.
  await git.raw(['reset', '-q'])
  // Not `--abort`: it needs a whole state directory. `--quit` stashes an autostash, if there is one.
  await git.raw(['rebase', '--quit'])
  if (await readRebaseState(branchPath)) throw new Error('git left its rebase state in place')
  workerLogWarn(
    `  ${branch}: undid an unfinished rebase; the branch is at ${target}` +
      (head !== null && head !== target ? ` (HEAD was at ${head})` : ''),
  )
}

/** What the rebase recorded about itself; null or absent for what is missing or half-written. */
async function readStateFiles(
  gitDir: string,
): Promise<{ branch?: string; origHead: string | null; onto: string | null }> {
  const read = async (name: string): Promise<string> => {
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const file = await openRegularFile(path.join(gitDir, dir, name))
      if (file) return file.bytes.toString('utf-8').trim()
    }
    return ''
  }
  const sha = async (name: string) => {
    const value = await read(name)
    return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) ? value : null
  }
  const headName = await read('head-name')
  return {
    ...(headName.startsWith('refs/heads/') && { branch: headName.slice('refs/heads/'.length) }),
    origHead: await sha('orig-head'),
    onto: await sha('onto'),
  }
}

/** The commit `rev` names, or null. */
async function commitAt(git: SimpleGit, rev: string): Promise<string | null> {
  const sha = await git
    .raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])
    .catch(() => '')
  return sha.trim() || null
}

/** Whether the last thing to move `ref`, to `tip`, was a rebase finishing. */
async function lastMovedByRebase(git: SimpleGit, ref: string, tip: string): Promise<boolean> {
  const last = await git
    .raw(['log', '-g', '-1', '--format=%H %gs', '--end-of-options', ref, '--'])
    .catch(() => '')
  return last.startsWith(`${tip} rebase`)
}

/**
 * Delete the lock files the killed git left, once every one there is {@link LEFTOVER_GIT_LOCK_MS}
 * old; a younger one may be a running git's, so it throws and the next cycle looks again. Read by
 * opening, which on NFS takes the age from the server.
 */
async function clearLeftoverLocks(
  gitDir: string,
  ref: string,
  locksHeld: () => Promise<boolean>,
): Promise<void> {
  const leftover: string[] = []
  for (const name of [...REBASE_LOCKED_FILES, ref]) {
    const file = path.join(gitDir, `${name}.lock`)
    if (!(await isUnlinkedWithin(gitDir, file))) {
      throw new Error(`.git/${name}.lock is a symbolic link, or is reached through one`)
    }
    const age = await fileAge(file)
    if (age === null) continue
    if (age < LEFTOVER_GIT_LOCK_MS) {
      throw new Error(
        `git's lock file .git/${name}.lock is too new to be sure no running git owns it. The sync ` +
          `deletes it once it is ${LEFTOVER_GIT_LOCK_MS / 60_000} minutes old, then goes on`,
      )
    }
    leftover.push(name)
  }
  if (leftover.length === 0) return
  if (!(await locksHeld())) {
    throw new Error("a lock it held was lost, so git's own lock files stay for the next sync")
  }
  for (const name of leftover) {
    workerLogWarn(`  Deleting .git/${name}.lock in ${path.dirname(gitDir)}, left by a killed git`)
    await fs.rm(path.join(gitDir, `${name}.lock`), { force: true })
  }
}

async function fileAge(file: string): Promise<number | null> {
  let handle: fs.FileHandle
  try {
    handle = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return null
    throw err
  }
  try {
    return Date.now() - (await handle.stat()).mtimeMs
  } finally {
    await handle.close()
  }
}

interface TreeChanges {
  /** Differ from the index by content git wrote, or are missing. */
  written: string[]
  /** New files git added for the base. */
  added: string[]
  /** Hold content git did not write. */
  saved: string[]
}

/**
 * Sort what differs between the working tree and the index by who wrote it. Content one of `trees`
 * holds at that path is git's, as is a cut-off start of it, which a host that died mid-write
 * leaves. While `replaying`, so is content git has an object for: a merge stores its result before
 * it writes the file, and a save stores none.
 */
async function classifyChanges(
  git: SimpleGit,
  branchPath: string,
  from: { trees: readonly (string | null)[]; replaying: boolean },
): Promise<TreeChanges> {
  const changes: TreeChanges = { written: [], added: [], saved: [] }
  const present: { file: string; untracked: boolean }[] = []
  const status = await git.raw([
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
    '--no-renames',
    ...SHARED_REPO_STATUS_ARGS,
  ])
  for (const entry of status.split('\0')) {
    const [inTree, file] = [entry[1], entry.slice(3)]
    if (!file || inTree === ' ' || isCanopyInternalPath(file)) continue
    if (inTree === 'D') changes.written.push(file)
    else present.push({ file, untracked: inTree === '?' })
  }
  if (present.length === 0) return changes

  const known = new Map<string, Set<string>>()
  for (const tree of new Set(from.trees)) {
    if (tree === null) continue
    for (const line of (await git.raw(['ls-tree', '-r', '-z', tree])).split('\0')) {
      const tab = line.indexOf('\t')
      if (tab === -1) continue
      const file = line.slice(tab + 1)
      const blob = line.slice(0, tab).split(' ')[2]
      known.set(file, (known.get(file) ?? new Set()).add(blob))
    }
  }

  for (const chunk of chunked(present)) {
    const regular = await Promise.all(
      chunk.map(async ({ file }) => (await fs.lstat(path.join(branchPath, file))).isFile()),
    )
    const hashed = chunk.filter((_, i) => regular[i])
    const blobs =
      hashed.length === 0
        ? []
        : (await git.raw(['hash-object', '--', ...hashed.map(({ file }) => file)])).split('\n')
    const blobOf = new Map(hashed.map(({ file }, i) => [file, blobs[i]]))
    for (const { file, untracked } of chunk) {
      const blob = blobOf.get(file)
      const versions = known.get(file) ?? new Set<string>()
      const isGits =
        // Canopy saves regular files only.
        (blob === undefined && !untracked) ||
        (blob !== undefined &&
          (versions.has(blob) ||
            (await isCutOff(git, path.join(branchPath, file), versions)) ||
            (from.replaying && !untracked && (await hasObject(git, blob)))))
      if (!isGits) changes.saved.push(file)
      else if (untracked) changes.added.push(file)
      else changes.written.push(file)
    }
  }
  return changes
}

async function hasObject(git: SimpleGit, blob: string): Promise<boolean> {
  return git.raw(['cat-file', '-t', blob]).then(
    (type) => type.trim() === 'blob',
    () => false,
  )
}

/** Whether `file` holds only the first part of one of `versions`. */
async function isCutOff(
  git: SimpleGit,
  file: string,
  versions: ReadonlySet<string>,
): Promise<boolean> {
  const bytes = (await openRegularFile(file))?.bytes
  if (bytes === undefined) return false
  for (const blob of versions) {
    const whole: unknown = await git.binaryCatFile(['blob', blob])
    if (Buffer.isBuffer(whole) && whole.subarray(0, bytes.length).equals(bytes)) return true
  }
  return false
}

function* chunked<T>(items: readonly T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += PATHS_PER_COMMAND) {
    yield items.slice(i, i + PATHS_PER_COMMAND)
  }
}
