import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { SimpleGit } from 'simple-git'

import { sanitizeBranchName } from '../paths/branch-name'
import { isUnlinkedWithin, openRegularFile } from '../utils/contained-file'
import { personsRebase } from '../utils/content-write-lock'
import { isNodeError } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { CANOPY_META_DIR, isCanopyInternalPath, readRebaseState, REBASE_MARKER } from '../utils/git'
import { workerLogWarn } from './log'
import { SHARED_REPO_STATUS_ARGS, sharedRepoGit } from './shared-repo-git'

/**
 * Undoing a rebase that never finished, whatever killed it. `git rebase --abort` cannot: it fails
 * on a lock file a killed git left and on a half-written state directory, moves the branch back
 * over a commit made since, and resets the tree over whatever was saved meanwhile.
 *
 * Nothing is lost. What is on disk is first committed under {@link RECOVERED_REFS}, but for
 * `.canopy-meta` and ignored files no commit here has, which are left as they are:
 * `git show <ref>:<path>` in the clone reads a file back. A path that cannot be read is logged and
 * left alone. Of what differs from the branch then, these stay as uncommitted changes:
 * - a file changed after git's last write, unless it holds what git had there just then. The
 *   tree was clean when the rebase began, so an older one is git's;
 * - a file at a path git's index has none for, and the deletion of one it has, if git stopped at a
 *   conflict. Stopped any other way its index cannot say, so then a deletion stays only of a file
 *   the rebase had no change to, in a directory changed since.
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
 *
 * It can be stale. A version that ignores it can end the rebase and run others while it stays, so
 * it is believed only as far as git's own record agrees.
 */
export interface RebaseMarker {
  branch: string
  /** The branch's commit before the rebase. */
  tip: string
  /** The commit it is rebased onto. */
  onto: string
  /** What an undo found, before it changed the evidence; a later run goes by it. */
  undo?: Evidence
}

interface Evidence {
  /** Git's last write, in ms. */
  gitDoneAt: number
  /** Git did not stop of itself, at a conflict, so its index need not describe the tree. */
  midWrite: boolean
  /** What the undo goes on to change, so what a killed one left is told from a save since. */
  changes: PlannedChange[]
}

interface PlannedChange {
  file: string
  /** Mode and blob, or empty for no file. */
  from: string
  to: string
}

export interface UndoRebaseOptions {
  /** The clone's branch, which a rebase with no marker must be of. */
  branch?: string
  /**
   * For a clone people work in (dev): undo only a rebase of ours, throwing {@link personsRebase} for
   * any other, and never one that finished, which a person may have finished by hand.
   */
  onlyOurs?: boolean
  /** The tip of a rewrite branch.json already records, which is therefore finished. */
  recordedRewrite?: string
  /** Whether the caller still holds both of the branch's locks. */
  locksHeld: () => Promise<boolean>
  /** Go on after losing a lock, for a caller that started the rebase; git's locks then stay. */
  evenIfLost?: boolean
}

/** What an undo came to. */
export interface UndoneRebase {
  /** The paths it could not put back, where what it kept is in the way. */
  unrestored: string[]
  /** The rewrite it let stand though no one recorded it, for `onlyOurs`. */
  finished: { from: string; to: string } | null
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

/**
 * Whether the branch still stands at `rebased` with this run's `marker`, untouched by an undo: for a
 * run that lost its locks after git finished.
 */
export async function isStillOurs(
  git: SimpleGit,
  branchPath: string,
  marker: RebaseMarker,
  rebased: string,
): Promise<boolean> {
  const found = await readMarker(path.join(branchPath, '.git'))
  return (
    found !== null &&
    found.undo === undefined &&
    found.branch === marker.branch &&
    found.tip === marker.tip &&
    found.onto === marker.onto &&
    (await commitAt(git, `refs/heads/${marker.branch}`)) === rebased
  )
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
 * the last thing to move it was a rebase finishing, from that tip.
 *
 * Can be killed at any step: what keeps writers out goes last. Throws, with that still there, when
 * it cannot finish. The caller holds both of the branch's locks, has checked the clone's config,
 * and invalidates its content caches however this ends.
 */
export async function undoUnfinishedRebase(
  git: SimpleGit,
  branchPath: string,
  options: UndoRebaseOptions,
): Promise<UndoneRebase> {
  const gitDir = path.join(branchPath, '.git')
  // Before every step that changes anything. A caller that goes on without the locks may have
  // stalled while another run finished, and writers may have been at the tree since.
  const assertMayChange = async () => {
    if (!(await readRebaseState(branchPath))) throw new Error('another run undid it first')
    if (!options.evenIfLost && !(await options.locksHeld())) {
      throw new Error('a lock it held was lost; the next sync tries again')
    }
  }
  const hasState = await hasStateDirectory(gitDir)
  const onBranch = await readCloneRef(branchPath)
  const { branch, marker, began } = await identifyRebase(branchPath, options, onBranch, hasState)
  if (!hasState && onBranch !== null && onBranch !== branch) {
    // Only a marker, and the clone has moved on from what it marks.
    await assertMayChange()
    await clearRebaseMarker(branchPath)
    return { unrestored: [], finished: null }
  }
  const ref = `refs/heads/${branch}`
  const tip = await commitAt(git, ref)
  if (tip === null) throw new Error(`the clone has no ${ref} to return to`)
  const old = began === null ? null : await commitAt(git, began)
  const finish = await lastFinish(git, ref, tip)
  const isFinished = old !== null && finish?.from === old && tip !== options.recordedRewrite
  const target = isFinished && !options.onlyOurs ? old : tip
  const gitLocks = await findLeftoverLocks(gitDir, ref)

  // With git's state gone and no finish to take back, the tree is the branch's: git never began, a
  // killed undo was past it, or the marker is stale.
  const unrestored =
    hasState || target !== tip
      ? await restoreTree(git, branchPath, assertMayChange, {
          marker: { branch, tip: old ?? tip, onto: marker?.onto ?? '', undo: marker?.undo },
          target,
          tip,
          finishedAt: finish?.at ?? null,
          gitLocks,
        })
      : []

  await deleteLocks(gitDir, gitLocks, options.locksHeld)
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
    const stash = await readStateFile(gitDir, 'autostash')
    if (stash) workerLogWarn(`  ${branch}: its autostash ${stash} goes to "git stash list"`)
    // Not `--abort`: it needs a whole one.
    await git.raw(['rebase', '--quit'])
    if (await hasStateDirectory(gitDir)) throw new Error('git left its rebase state in place')
  }
  await clearRebaseMarker(branchPath)
  workerLogWarn(`  ${branch}: undid an unfinished rebase; the branch is at ${target}`)
  return { unrestored, finished: isFinished && target === tip ? { from: old, to: tip } : null }
}

/**
 * Take the working tree to `target`'s, but for what the module comment says to keep, through two
 * indexes of its own: git's stays as evidence. Resolves the paths of `target` it left out.
 */
async function restoreTree(
  git: SimpleGit,
  branchPath: string,
  assertMayChange: () => Promise<void>,
  rebase: {
    marker: RebaseMarker
    target: string
    tip: string
    finishedAt: number | null
    gitLocks: string[]
  },
): Promise<string[]> {
  const gitDir = path.join(branchPath, '.git')
  const { target, marker } = rebase
  const { branch } = marker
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
  await assertMayChange()
  await removeScratch()
  const index = await statUnlinked(path.join(gitDir, 'index'))
  if (index === null) {
    await disk.git.raw(['read-tree', target])
  } else {
    await fs.copyFile(path.join(gitDir, 'index'), disk.file)
    // A file rewritten in the second its entry was, at the same size, looks unchanged. Git looks
    // inside those, by the index's own time, which the copy must keep.
    const second = Math.floor(index.mtimeMs / 1000)
    await fs.utimes(disk.file, second, second)
  }

  const onto = (await readStateFile(gitDir, 'onto')) || marker.onto
  // What the rebase brings in, against the target.
  const rebased: TreeChange[] = []
  for (const commit of [onto, 'HEAD']) {
    const tree = commit && (await commitAt(git, commit))
    if (tree) rebased.push(...(await diffTrees(git, target, tree)))
  }
  const { found, unread } = await stageDisk(git, disk.git, branchPath, target, rebased)

  const isAt = (file: string, other: string) => file === other || file.startsWith(`${other}/`)
  const isUnread = (file: string) => unread.some((other) => isAt(file, other) || isAt(other, file))
  const differing: (TreeChange & { at: number | null })[] = []
  const readable = (await diffTrees(git, target, found)).filter(({ file }) => !isUnread(file))
  for (const changes of chunked(readable)) {
    const dated = changes.map(async (change) => ({
      ...change,
      at: change.status === 'D' ? null : await changedAt(path.join(branchPath, change.file)),
    }))
    differing.push(...(await Promise.all(dated)))
  }
  // Of an earlier undo of this same state; git wrote none of it since.
  const [plannedAt = -Infinity] = await mtimesOf(gitDir, [REBASE_MARKER])
  const plan = (await newestState(gitDir)) <= plannedAt ? marker.undo : undefined
  const evidence =
    plan ??
    (await readEvidence(gitDir, {
      ...rebase,
      written: differing.map(({ at }) => at ?? Infinity),
    }))
  const planned = new Map(plan?.changes.map((change) => [change.file, change]))
  // Each `mode blob stage`, tab, path.
  const indexed = (await git.raw(['ls-files', '-s', '-z'])).split('\0').filter(Boolean)
  const inIndex = new Set(indexed.map((entry) => entry.slice(entry.indexOf('\t') + 1)))
  const touched = new Set(rebased.map(({ file }) => file))
  // What git may have on disk at a path: stopped at a conflict, its index's version and, in
  // AUTO_MERGE, that of the files in conflict; at work, the base's and the replay's too. An index
  // written since may hold what a person staged.
  const merged = evidence.midWrite ? null : await treeAt(git, 'AUTO_MERGE')
  const versions = evidence.midWrite ? rebased : merged ? await diffTrees(git, target, merged) : []
  const gits = new Set(versions.map(({ to, file }) => `${to} ${file}`))
  if (index !== null && index.mtimeMs <= evidence.gitDoneAt) {
    for (const entry of indexed) gits.add(entry.replace(/ \d\t/, ' '))
  }

  const isPersons = async (change: TreeChange, at: number | null): Promise<boolean> => {
    const { file, to } = change
    const ours = planned.get(file)
    if (at !== null) {
      if (ours) return to !== ours.from && !(await isCutOff(git, branchPath, file, ours.to))
      if (!evidence.midWrite && !inIndex.has(file) && !touched.has(file)) return true
      return at > evidence.gitDoneAt && !gits.has(`${to} ${file}`)
    }
    if (change.status !== 'D' || ours || !inIndex.has(file)) return false
    if (!evidence.midWrite) return true
    const changed = await directoryChangedAt(branchPath, file)
    return !touched.has(file) && changed > evidence.gitDoneAt + GIT_PAUSE_MS
  }
  const kept: TreeChange[] = []
  for (const { at, ...change } of differing) if (await isPersons(change, at)) kept.push(change)

  await wanted.git.raw(['read-tree', target])
  const removeWanted = async (files: string[]) => {
    for (const some of chunked(files)) {
      await wanted.git.raw(['update-index', '--force-remove', '--', ...some])
    }
  }
  const saved = kept.filter(({ status }) => status !== 'D')
  const deleted = kept.filter(({ status }) => status === 'D').map(({ file }) => file)
  await removeWanted(deleted)
  // `--replace` drops what a save cannot be beside: a file where its directory is, or the reverse.
  for (const some of chunked(saved)) {
    const entries = some.flatMap(({ to, file }) => [
      '--cacheinfo',
      `${to.replace(' ', ',')},${file}`,
    ])
    await wanted.git.raw(['update-index', '--add', '--replace', ...entries])
  }
  if (unread.length > 0) {
    const files = (await wanted.git.raw(['ls-files', '-z'])).split('\0').filter(Boolean)
    await removeWanted(files.filter(isUnread))
  }
  const result = (await wanted.git.raw(['write-tree'])).trim()
  const unrestored = (await diffTrees(git, target, result))
    .filter(({ status, file }) => status === 'D' && !deleted.includes(file))
    .map(({ file }) => file)
  const undone = await diffTrees(git, found, result)

  const head = await commitAt(git, 'HEAD')
  const parents = [rebase.tip, ...(head === null ? [] : [head])]
  const copy = differing.length === 0 ? null : await copyTree(git, found, parents)
  await assertMayChange()
  const changes = undone.map(({ file, from, to }) => ({ file, from, to }))
  await writeRebaseMarker(branchPath, { ...marker, onto, undo: { ...evidence, changes } })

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
  const savedPaths = saved.map(({ file }) => file)
  log('kept, changed since the rebase stopped', savedPaths)
  log('kept deleted, deleted since the rebase stopped', deleted)
  log('put back', withStatus('MT'))
  log('put back, missing', withStatus('A'))
  log('removed, added by the rebase', withStatus('D'))
  log('left as found and not copied, as git cannot read them', unread)
  log('not put back, for what was kept or left there', unrestored)

  if (undone.length > 0) {
    // From exactly what is on disk to what belongs there; git refuses if a file changed since.
    await assertMayChange()
    await disk.git.raw(['read-tree', '-m', '-u', found, result])
  }
  await removeScratch()
  return unrestored
}

/**
 * Stage everything on disk in `disk`'s index, and what `add -A` leaves out as ignored although a
 * commit has it: the base's own files, and the target's, a save among them. Resolves the tree, and
 * the paths git cannot read, which are not in it.
 */
async function stageDisk(
  git: SimpleGit,
  disk: SimpleGit,
  branchPath: string,
  target: string,
  rebased: readonly TreeChange[],
): Promise<{ found: string; unread: string[] }> {
  const unread: string[] = []
  const add = (args: string[]) =>
    disk.raw(['--literal-pathspecs', 'add', '--sparse', '--ignore-errors', ...args]).then(
      () => true,
      () => false,
    )
  if (!(await add(['-A']))) {
    const status = ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']
    for (const entry of (await disk.raw([...status, ...SHARED_REPO_STATUS_ARGS])).split('\0')) {
      // The second column: what differs from the index still, after all was added to it.
      if (entry && entry[1] !== ' ') unread.push(entry.slice(3).replace(/\/$/, ''))
    }
    for (const some of chunked(unread)) {
      await disk.raw(['update-index', '--force-remove', '--', ...some])
    }
  }
  await disk.raw(['reset', '-q', '--', CANOPY_META_DIR])

  const staged = (await disk.raw(['write-tree'])).trim()
  const missing = (await diffTrees(git, target, staged)).filter(({ status }) => status === 'D')
  const present: string[] = []
  for (const { file } of [...rebased.filter(({ status }) => status === 'A'), ...missing]) {
    const stats = await statUnlinked(path.join(branchPath, file)).catch(() => 'unread' as const)
    if (stats === null || unread.includes(file)) continue
    if (stats === 'unread' || !stats.isDirectory()) present.push(file)
  }
  for (const some of chunked(present)) {
    if (await add(['-f', '--', ...some])) continue
    const inDisk = new Set((await disk.raw(['ls-files', '-z'])).split('\0'))
    unread.push(...some.filter((file) => !inDisk.has(file)))
  }
  return {
    found: (await disk.raw(['write-tree'])).trim(),
    unread: unread.filter((file) => !isCanopyInternalPath(file)),
  }
}

/** Whether `file` holds only the first part of the blob `entry` names, as a killed git leaves it. */
async function isCutOff(
  git: SimpleGit,
  branchPath: string,
  file: string,
  entry: string,
): Promise<boolean> {
  const bytes = (await openRegularFile(path.join(branchPath, file)))?.bytes
  if (entry === '' || bytes === undefined) return false
  const blob = entry.split(' ')[1]
  const whole: unknown = await git.binaryCatFile(['--filters', `--path=${file}`, blob])
  return Buffer.isBuffer(whole) && whole.subarray(0, bytes.length).equals(bytes)
}

/** Whose rebase is in progress, of which branch, and the commit it began from, if known. */
async function identifyRebase(
  branchPath: string,
  options: UndoRebaseOptions,
  onBranch: string | null,
  hasState: boolean,
): Promise<{ branch: string; marker: RebaseMarker | null; began: string | null }> {
  const gitDir = path.join(branchPath, '.git')
  const headName = /^refs\/heads\/(.+)$/.exec(await readStateFile(gitDir, 'head-name'))?.[1]
  const origHead = (await readStateFile(gitDir, 'orig-head')) || null
  const onto = await readStateFile(gitDir, 'onto')
  const marker = await readMarker(gitDir)
  if (!hasState && marker !== null) return { branch: marker.branch, marker, began: marker.tip }
  if (
    marker !== null &&
    (onBranch ?? marker.branch) === marker.branch &&
    (origHead ?? marker.tip) === marker.tip &&
    (onto || marker.onto) === marker.onto
  ) {
    return { branch: marker.branch, marker, began: marker.tip }
  }
  if (options.onlyOurs && hasState) {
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
    const marker = JSON.parse(file?.bytes.toString('utf-8') ?? '') as RebaseMarker
    const isWhole = [marker.branch, marker.tip, marker.onto].every((v) => typeof v === 'string')
    return isWhole ? marker : null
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

async function treeAt(git: SimpleGit, rev: string): Promise<string | null> {
  const sha = await git.raw(['rev-parse', '--verify', '--quiet', `${rev}^{tree}`]).catch(() => '')
  return sha.trim() || null
}

/** A rebase's finish, if that is what last moved `ref`, to `tip`: when, in ms, and from where. */
async function lastFinish(
  git: SimpleGit,
  ref: string,
  tip: string,
): Promise<{ at: number; from: string | null } | null> {
  const log = await git
    .raw(['log', '-g', '-2', '--date=unix', '--format=%H %gd %gs', '--end-of-options', ref, '--'])
    .catch(() => '')
  const [last, before] = log.split('\n')
  const entry = /^(\S+) \S*@\{(\d+)\} rebase/.exec(last)
  if (entry === null || entry[1] !== tip) return null
  // The log keeps whole seconds.
  return { at: Number(entry[2]) * 1000 + 999, from: before?.split(' ')[0] || null }
}

interface TreeChange {
  /** `A`dded, `D`eleted, `M`odified, or its `T`ype changed. */
  status: string
  file: string
  /** Mode and blob on each side, or empty for no file. */
  from: string
  to: string
}

async function diffTrees(git: SimpleGit, from: string, to: string): Promise<TreeChange[]> {
  // `:oldmode newmode oldsha newsha status` NUL path NUL.
  const fields = (
    await git.raw(['diff-tree', '-r', '-z', '--no-renames', '--end-of-options', from, to])
  ).split('\0')
  const changes: TreeChange[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [mode, newMode, blob, newBlob, status] = fields[i].slice(1).split(' ')
    changes.push({
      status,
      file: fields[i + 1],
      from: status === 'A' ? '' : `${mode} ${blob}`,
      to: status === 'D' ? '' : `${newMode} ${newBlob}`,
    })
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
  const timesOf = (names: readonly string[]) => mtimesOf(gitDir, names)
  const [stopped = -Infinity] = await timesOf(['rebase-merge/stopped-sha'])
  const [picked = Infinity] = await timesOf(['rebase-merge/done'])
  let gitDoneAt = Math.max(
    seen.finishedAt ?? -Infinity,
    await newestState(gitDir),
    ...(await timesOf([REBASE_MARKER])),
  )
  const midWrite = seen.gitLocks.length > 0 || stopped < picked
  if (midWrite) {
    const others = await timesOf([...REBASE_LOCKED_FILES, ...seen.gitLocks])
    gitDoneAt = lastOfRun(gitDoneAt, [...seen.written, ...others])
  }
  return { gitDoneAt, midWrite, changes: [] }
}

/** The last of the writes that follow `start`, each within {@link GIT_PAUSE_MS} of the one before. */
function lastOfRun(start: number, times: readonly number[]): number {
  let last = start
  for (const time of [...times].sort((a, b) => a - b)) {
    if (time > last + GIT_PAUSE_MS) break
    last = Math.max(last, time)
  }
  return last
}

async function mtimesOf(gitDir: string, names: readonly string[]): Promise<number[]> {
  const times: number[] = []
  for (const name of names) {
    const stats = await statUnlinked(path.join(gitDir, name))
    if (stats !== null) times.push(stats.mtimeMs)
  }
  return times
}

/** When git last wrote a file of the rebase's state. */
const newestState = async (gitDir: string): Promise<number> =>
  Math.max(-Infinity, ...(await mtimesOf(gitDir, await stateFiles(gitDir))))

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
