import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { SimpleGit } from 'simple-git'

import { sanitizeBranchName } from '../paths/branch-name'
import { isUnlinkedWithin, openRegularFile } from '../utils/contained-file'
import { personsRebase } from '../utils/content-write-lock'
import { isNodeError } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { readRebaseState, REBASE_MARKER, stageAllExceptCanopyState } from '../utils/git'
import { workerLogWarn } from './log'
import { sharedRepoGit } from './shared-repo-git'

/**
 * Undoing a rebase that never finished, whatever killed it. `git rebase --abort` cannot: it fails
 * on a lock file a killed git left and on a half-written state directory, moves the branch back
 * over a commit made since, and resets the tree over whatever was saved meanwhile.
 *
 * Nothing is lost. Whatever is on disk, `.canopy-meta` and ignored files aside, is first committed
 * under {@link RECOVERED_REFS}: `git show <ref>:<path>` in the clone reads a file back. Of what
 * differs from the branch then, these stay as uncommitted changes, whatever their content:
 * - a file changed after git's last write. The tree was clean when the rebase began, so an older
 *   one is git's;
 * - the deletion of a file git still had in its index. A git killed while it wrote the tree leaves
 *   an index that cannot say, so then only of a file the rebase had no change to, in a directory
 *   changed since.
 * The rest goes back to the branch's version. Only git killed at work leaves doubt about its last
 * write: a save within {@link GIT_PAUSE_MS} of it goes back too.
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

/** Each recovery's copy of the tree it found, newest last by name. No fetch or push takes them. */
const RECOVERED_REFS = 'refs/canopy/recovered/'
/** How many a clone keeps. */
const RECOVERED_REFS_KEPT = 10

/**
 * The longest gap between two writes of one working git. A save cannot follow a killed worker
 * sooner than this: its content-write lock, refreshed every 15 s, goes stale at 30 s.
 */
const GIT_PAUSE_MS = 10_000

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
const STATE_DIRECTORIES = ['rebase-merge', 'rebase-apply']
/** Paths given to one git command, or named on one log line. */
const PATHS_PER_COMMAND = 200

/**
 * This worker's record of a rebase, in `.git` from before git starts until the rewrite is recorded
 * ({@link readRebaseState} counts it as a rebase): which rebase is ours, and where it began.
 */
interface RebaseMarker {
  branch: string
  /** The branch's commit before the rebase. */
  tip: string
  /** What an undo found, before it changed the evidence; a later run goes by it. */
  undo?: Evidence
}

interface Evidence {
  /** Git's last write, in ms. */
  gitDoneAt: number
  /** Git was killed while it held the index, so its index does not describe the tree. */
  midWrite: boolean
  /** The paths the undo changes, so a file it was killed at writing is not taken for a save. */
  paths: string[]
}

export interface UndoRebaseOptions {
  /** The clone's branch, which a rebase with no marker must be of. */
  branch?: string
  /** Undo only a rebase of ours. Any other is a person's: throws {@link personsRebase}. */
  onlyOurs?: boolean
  /** The tip of a rewrite branch.json already records, which is therefore finished. */
  recordedRewrite?: string
  /** Whether the caller still holds both of the branch's locks. */
  locksHeld: () => Promise<boolean>
  /** Go on after losing a lock, for a caller that started the rebase; git's locks then stay. */
  evenIfLost?: boolean
}

const markerPath = (branchPath: string) => path.join(branchPath, '.git', REBASE_MARKER)

export async function writeRebaseMarker(branchPath: string, marker: RebaseMarker): Promise<void> {
  const staged = `${markerPath(branchPath)}.new`
  await fs.rm(staged, { force: true })
  const handle = await fs.open(staged, 'wx')
  try {
    await handle.writeFile(JSON.stringify(marker))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(staged, markerPath(branchPath))
}

export async function clearRebaseMarker(branchPath: string): Promise<void> {
  await fs.rm(markerPath(branchPath), { force: true })
}

/** Drop the marker of a rebase that git's own abort undid, or that git never began. */
export async function clearMarkerIfAborted(git: SimpleGit, branchPath: string): Promise<void> {
  const gitDir = path.join(branchPath, '.git')
  const marker = await readMarker(gitDir)
  if (marker === null || (await hasStateDirectory(gitDir))) return
  const stands = (await commitAt(git, `refs/heads/${marker.branch}`)) === marker.tip
  if (stands && (await readCloneRef(branchPath)) === marker.branch) {
    await clearRebaseMarker(branchPath)
  }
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
 * Put `branchPath` back on its branch as it was before the rebase in progress there, keeping what
 * the module comment says and every commit on the branch: it returns to its pre-rebase tip only if
 * the rebase itself moved it last. Resolves the paths it could not put back, where a kept save has
 * a file for a directory or the reverse.
 *
 * Can be killed at any step: what keeps writers out goes last. Throws, with that still there, when
 * it cannot finish. The caller holds both of the branch's locks, has checked the clone's config,
 * and invalidates its content caches however this ends.
 */
export async function undoUnfinishedRebase(
  git: SimpleGit,
  branchPath: string,
  options: UndoRebaseOptions,
): Promise<string[]> {
  const gitDir = path.join(branchPath, '.git')
  // Before every step that changes anything. A caller that goes on without the locks may have
  // stalled while another run finished, and writers may have been at the tree since.
  const assertMayChange = async () => {
    if (!(await readRebaseState(branchPath))) throw new Error('another run undid it first')
    if (!options.evenIfLost && !(await options.locksHeld())) {
      throw new Error('a lock it held was lost; the next sync tries again')
    }
  }
  const { branch, marker, began } = await identifyRebase(branchPath, options)
  const ref = `refs/heads/${branch}`
  const tip = await commitAt(git, ref)
  if (tip === null) throw new Error(`the clone has no ${ref} to return to`)
  const old = began === null ? null : await commitAt(git, began)
  const head = await commitAt(git, 'HEAD')
  const finishedAt = await rebaseFinishedAt(git, ref, tip)
  const target = old !== null && finishedAt !== null && tip !== options.recordedRewrite ? old : tip
  const gitLocks = await findLeftoverLocks(gitDir, ref)

  // Everything on disk, as a tree, through an index of our own: git's stays as evidence.
  await assertMayChange()
  const scratch = (name: string) => {
    const file = path.join(gitDir, `canopy-recovery-${name}`)
    return { file, git: sharedRepoGit(branchPath, 'worktree', {}, { GIT_INDEX_FILE: file }) }
  }
  const [disk, wanted] = [scratch('disk'), scratch('wanted')]
  const removeScratch = async () => {
    for (const { file } of [disk, wanted]) {
      for (const each of [file, `${file}.lock`]) await fs.rm(each, { force: true })
    }
  }
  await removeScratch()
  await fs.copyFile(path.join(gitDir, 'index'), disk.file).catch(async (err: unknown) => {
    if (!isNodeError(err) || err.code !== 'ENOENT') throw err
    await disk.git.raw(['read-tree', target])
  })
  await stageAllExceptCanopyState(disk.git)
  // What the rebase brings in, against the target; its files may be ones `add -A` ignores.
  const rebased: TreeChange[] = []
  for (const commit of [await readStateFile(gitDir, 'onto'), 'HEAD']) {
    const tree = commit && (await commitAt(git, commit))
    if (tree) rebased.push(...(await diffTrees(git, target, tree)))
  }
  const added: string[] = []
  for (const change of rebased) {
    if (change.status === 'A' && (await changedAt(path.join(branchPath, change.file))) !== null) {
      added.push(change.file)
    }
  }
  for (const files of chunked(added)) {
    await disk.git.raw(['--literal-pathspecs', 'add', '-f', '--sparse', '--', ...files])
  }
  const found = (await disk.git.raw(['write-tree'])).trim()

  // Sort what differs from the target by who changed it last.
  const differing: (TreeChange & { at: number | null })[] = []
  for (const changes of chunked(await diffTrees(git, target, found))) {
    const dated = changes.map(async (change) => ({
      ...change,
      at: change.status === 'D' ? null : await changedAt(path.join(branchPath, change.file)),
    }))
    differing.push(...(await Promise.all(dated)))
  }
  const evidence =
    marker?.undo ??
    (await readEvidence(gitDir, {
      finishedAt,
      gitLocks,
      written: differing.map(({ at }) => at ?? Infinity),
    }))
  const inIndex = new Set((await git.raw(['ls-files', '-z'])).split('\0'))
  const touched = new Set(rebased.map(({ file }) => file))
  const ours = new Set(evidence.paths)
  const kept: TreeChange[] = []
  for (const { at, ...change } of differing) {
    const { file } = change
    const isPersons =
      at !== null
        ? at > evidence.gitDoneAt && !ours.has(file)
        : change.status === 'D' &&
          inIndex.has(file) &&
          !ours.has(file) &&
          (!evidence.midWrite ||
            (!touched.has(file) &&
              (await directoryChangedAt(branchPath, file)) > evidence.gitDoneAt + GIT_PAUSE_MS))
    if (isPersons) kept.push(change)
  }

  await wanted.git.raw(['read-tree', target])
  const saved = kept.filter(({ status }) => status !== 'D')
  const deleted = kept.filter(({ status }) => status === 'D').map(({ file }) => file)
  for (const files of chunked(deleted)) {
    await wanted.git.raw(['update-index', '--force-remove', '--', ...files])
  }
  // `--replace` drops what a save cannot be beside: a file where its directory is, or the reverse.
  for (const files of chunked(saved)) {
    const entries = files.flatMap(({ mode, blob, file }) => [
      '--cacheinfo',
      `${mode},${blob},${file}`,
    ])
    await wanted.git.raw(['update-index', '--add', '--replace', ...entries])
  }
  const result = (await wanted.git.raw(['write-tree'])).trim()
  const clashes = (await diffTrees(git, target, result))
    .filter(({ status, file }) => status === 'D' && !deleted.includes(file))
    .map(({ file }) => file)
  const undone = await diffTrees(git, found, result)

  const copy =
    differing.length === 0
      ? null
      : await copyTree(git, found, [tip, ...(head === null ? [] : [head])])
  await assertMayChange()
  await writeRebaseMarker(branchPath, {
    branch,
    tip: old ?? tip,
    undo: { ...evidence, paths: [...ours, ...undone.map(({ file }) => file)] },
  })
  const log = (what: string, files: readonly string[]) => {
    for (const some of chunked(files)) {
      const names = some.map(escapeForLog).join(', ')
      workerLogWarn(`  ${branch}: ${some.length} file(s) ${what}: ${names}`)
    }
  }
  const withStatus = (statuses: string) =>
    undone.filter(({ status }) => statuses.includes(status)).map(({ file }) => file)
  if (copy !== null) {
    workerLogWarn(`  ${branch}: "git show ${copy}:<path>" reads any file as the undo found it`)
  }
  log(
    'kept, changed since the rebase stopped',
    saved.map(({ file }) => file),
  )
  log('kept deleted, deleted since the rebase stopped', deleted)
  log('put back', withStatus('MT'))
  log('put back, missing', withStatus('A'))
  log('removed, added by the rebase', withStatus('D'))
  log('not put back, in the way of a kept one', clashes)

  await deleteLocks(gitDir, gitLocks, options.locksHeld)
  if (undone.length > 0) {
    // From exactly what is on disk to what belongs there; git refuses if a file changed since.
    await assertMayChange()
    await disk.git.raw(['read-tree', '-m', '-u', found, result])
  }

  await assertMayChange()
  if (target !== tip) await git.raw(['update-ref', ref, target, tip])
  await assertMayChange()
  await git.raw(['symbolic-ref', 'HEAD', ref])
  // Git's own index, and the replay's leftovers (CHERRY_PICK_HEAD, MERGE_MSG), which the next
  // commit would take for its own.
  await assertMayChange()
  await git.raw(['reset', '-q'])
  await assertMayChange()
  if (await hasStateDirectory(gitDir)) {
    // Not `--abort`: it needs a whole one. `--quit` stashes an autostash, if there is one.
    await git.raw(['rebase', '--quit'])
    if (await hasStateDirectory(gitDir)) throw new Error('git left its rebase state in place')
  }
  await removeScratch()
  await clearRebaseMarker(branchPath)

  workerLogWarn(`  ${branch}: undid an unfinished rebase; the branch is at ${target}`)
  return clashes
}

/** Whose rebase is in progress, of which branch, and the commit it began from, if known. */
async function identifyRebase(
  branchPath: string,
  options: UndoRebaseOptions,
): Promise<{ branch: string; marker: RebaseMarker | null; began: string | null }> {
  const gitDir = path.join(branchPath, '.git')
  const onBranch = await readCloneRef(branchPath)
  const headName = /^refs\/heads\/(.+)$/.exec(await readStateFile(gitDir, 'head-name'))?.[1]
  const origHead = (await readStateFile(gitDir, 'orig-head')) || null
  const marker = await readMarker(gitDir)
  if (
    marker !== null &&
    (onBranch ?? marker.branch) === marker.branch &&
    (origHead ?? marker.tip) === marker.tip
  ) {
    return { branch: marker.branch, marker, began: marker.tip }
  }
  if (options.onlyOurs && (await hasStateDirectory(gitDir))) {
    throw personsRebase(branchPath)
  }
  // One an older version started, or a person.
  const branch = headName || onBranch || options.branch
  const isClones = (name: string) =>
    options.branch !== undefined && sanitizeBranchName(name) === sanitizeBranchName(options.branch)
  if (!branch || !isClones(branch) || (onBranch !== null && onBranch !== branch)) {
    throw new Error(
      `the rebase is of ${branch || 'no branch'} and HEAD is on ${onBranch ?? 'no branch'}, ` +
        `but the clone is ${options.branch}'s`,
    )
  }
  return { branch, marker: null, began: origHead }
}

async function readMarker(gitDir: string): Promise<RebaseMarker | null> {
  const file = await openRegularFile(path.join(gitDir, REBASE_MARKER))
  try {
    const { branch, tip, undo } = JSON.parse(file?.bytes.toString('utf-8') ?? '') as RebaseMarker
    return typeof branch === 'string' && typeof tip === 'string' ? { branch, tip, undo } : null
  } catch {
    return null
  }
}

/** A file of the rebase's state, trimmed; empty when it is missing or was cut off. */
async function readStateFile(gitDir: string, name: string): Promise<string> {
  for (const dir of STATE_DIRECTORIES) {
    const file = await openRegularFile(path.join(gitDir, dir, name))
    if (file) return file.bytes.toString('utf-8').trim()
  }
  return ''
}

async function stateFiles(gitDir: string): Promise<string[]> {
  const files: string[] = []
  for (const dir of STATE_DIRECTORIES) {
    const names = await fs.readdir(path.join(gitDir, dir)).catch((err: unknown) => {
      if (isNodeError(err) && err.code === 'ENOENT') return []
      throw err
    })
    files.push(...names.map((name) => path.join(dir, name)))
  }
  return files
}

async function hasStateDirectory(gitDir: string): Promise<boolean> {
  for (const dir of STATE_DIRECTORIES) {
    if ((await changedAt(path.join(gitDir, dir))) !== null) return true
  }
  return false
}

/** The commit `rev` names, or null. */
async function commitAt(git: SimpleGit, rev: string): Promise<string | null> {
  const sha = await git
    .raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])
    .catch(() => '')
  return sha.trim() || null
}

/** When a rebase's finish moved `ref` to `tip`, in ms, or null when something else did last. */
async function rebaseFinishedAt(git: SimpleGit, ref: string, tip: string): Promise<number | null> {
  const last = await git
    .raw(['log', '-g', '-1', '--date=unix', '--format=%H %gd %gs', '--end-of-options', ref, '--'])
    .catch(() => '')
  const entry = /^(\S+) \S*@\{(\d+)\} rebase/.exec(last)
  // The log keeps whole seconds.
  return entry !== null && entry[1] === tip ? Number(entry[2]) * 1000 + 999 : null
}

interface TreeChange {
  /** `A`dded, `D`eleted, `M`odified, or its `T`ype changed. */
  status: string
  file: string
  /** On the second side. */
  mode: string
  blob: string
}

async function diffTrees(git: SimpleGit, from: string, to: string): Promise<TreeChange[]> {
  // `:oldmode newmode oldsha newsha status` NUL path NUL.
  const fields = (
    await git.raw(['diff-tree', '-r', '-z', '--no-renames', '--end-of-options', from, to])
  ).split('\0')
  const changes: TreeChange[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , blob, status] = fields[i].split(' ')
    changes.push({ status, file: fields[i + 1], mode, blob })
  }
  return changes
}

/**
 * When git last wrote. Its state files say so exactly after it stopped at a conflict, as it writes
 * those last. Killed at work it went on past them, so then the time runs on through each later
 * write that follows the last within {@link GIT_PAUSE_MS}: of the files it may have `written`, its
 * lock files, and those a later process may have touched instead, the index among them, which any
 * `git status` can refresh.
 */
async function readEvidence(
  gitDir: string,
  seen: { finishedAt: number | null; gitLocks: string[]; written: readonly number[] },
): Promise<Evidence> {
  const timesOf = async (names: readonly string[]) => {
    const times: number[] = []
    for (const name of names) {
      const stats = await statUnlinked(path.join(gitDir, name))
      if (stats !== null) times.push(stats.mtimeMs)
    }
    return times
  }
  const [stopped = -Infinity] = await timesOf(['rebase-merge/stopped-sha'])
  const [picked = Infinity] = await timesOf(['rebase-merge/done'])
  let gitDoneAt = Math.max(
    seen.finishedAt ?? -Infinity,
    ...(await timesOf([REBASE_MARKER, ...(await stateFiles(gitDir))])),
  )
  if (seen.gitLocks.length > 0 || stopped < picked) {
    const later = [...seen.written, ...(await timesOf([...REBASE_LOCKED_FILES, ...seen.gitLocks]))]
    for (const time of later.sort((a, b) => a - b)) {
      if (time > gitDoneAt + GIT_PAUSE_MS) break
      gitDoneAt = Math.max(gitDoneAt, time)
    }
  }
  return { gitDoneAt, midWrite: seen.gitLocks.includes('index.lock'), paths: [] }
}

/** `lstat`, or null when nothing is there; of a file or directory by opening, which on NFS asks the server. */
async function statUnlinked(file: string) {
  try {
    const handle = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      return await handle.stat()
    } finally {
      await handle.close()
    }
  } catch (err: unknown) {
    if (!isNodeError(err)) throw err
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null
    if (err.code === 'ELOOP') return fs.lstat(file)
    throw err
  }
}

/** When a path last changed, or null when nothing is there. A rename or link moves only its ctime. */
async function changedAt(file: string): Promise<number | null> {
  const stats = await statUnlinked(file)
  return stats && Math.max(stats.mtimeMs, stats.ctimeMs)
}

/** When the nearest directory above `file` still there last gained or lost an entry. */
async function directoryChangedAt(branchPath: string, file: string): Promise<number> {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    const stats = await statUnlinked(path.join(branchPath, dir))
    if (stats !== null) return stats.mtimeMs
    if (dir === '.') return -Infinity
  }
}

/** Commit `tree` under a ref of its own, unless a copy of it is there, and drop the oldest copies. */
async function copyTree(git: SimpleGit, tree: string, parents: string[]): Promise<string> {
  const refs = (await git.raw(['for-each-ref', '--format=%(refname)', RECOVERED_REFS]))
    .split('\n')
    .filter(Boolean)
    .sort()
  // A failed undo copies each cycle, and must not push out what the first one found.
  const same = refs.find((ref) => ref.endsWith(`-${tree}`))
  if (same !== undefined) return same
  const args = parents.flatMap((parent) => ['-p', parent])
  const message = 'The working tree an undone rebase was found with'
  const commit = (await git.raw(['commit-tree', ...args, '-m', message, tree])).trim()
  const ref = `${RECOVERED_REFS}${new Date().toISOString().replace(/\D/g, '')}-${tree}`
  await git.raw(['update-ref', ref, commit])
  for (const old of refs.slice(0, 1 - RECOVERED_REFS_KEPT)) {
    // A lock file the killed git left can refuse it; the next copy tries again.
    await git.raw(['update-ref', '-d', old]).catch(() => {})
  }
  return ref
}

/**
 * The lock files the killed git left, relative to `.git`. Throws while one is younger than
 * {@link LEFTOVER_GIT_LOCK_MS}: it may be a running git's, and the next cycle looks again.
 */
async function findLeftoverLocks(gitDir: string, ref: string): Promise<string[]> {
  const leftover: string[] = []
  for (const name of [...REBASE_LOCKED_FILES, ref].map((locked) => `${locked}.lock`)) {
    const file = path.join(gitDir, name)
    if (!(await isUnlinkedWithin(gitDir, file))) {
      throw new Error(`.git/${name} is a symbolic link, or is reached through one`)
    }
    const stats = await statUnlinked(file)
    if (stats === null) continue
    if (Date.now() - stats.mtimeMs < LEFTOVER_GIT_LOCK_MS) {
      throw new Error(
        `git's lock file .git/${name} is too new to be sure no running git owns it. The sync ` +
          `deletes it once it is ${LEFTOVER_GIT_LOCK_MS / 60_000} minutes old, then goes on`,
      )
    }
    leftover.push(name)
  }
  return leftover
}

async function deleteLocks(
  gitDir: string,
  names: readonly string[],
  locksHeld: () => Promise<boolean>,
): Promise<void> {
  if (names.length === 0) return
  if (!(await locksHeld())) {
    throw new Error("a lock it held was lost, so git's own lock files stay for the next sync")
  }
  for (const name of names) {
    workerLogWarn(`  Deleting .git/${name} in ${path.dirname(gitDir)}, left by a killed git`)
    await fs.rm(path.join(gitDir, name), { force: true })
  }
}

function* chunked<T>(items: readonly T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += PATHS_PER_COMMAND) {
    yield items.slice(i, i + PATHS_PER_COMMAND)
  }
}
