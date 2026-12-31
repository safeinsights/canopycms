import fs from 'node:fs/promises'
import path from 'node:path'
import type { SimpleGit } from 'simple-git'

import { sanitizeBranchName } from '../paths/branch-name'
import {
  RECOVERED_REFS,
  holdsWork,
  listRecoveredCopies,
  recoveredCopyMessage,
} from '../recovered-copies'
import { isUnlinkedWithin, openRegularFile } from '../utils/contained-file'
import { isNotFoundError } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { CANOPY_META_DIR, isCanopyInternalPath, isRebaseInProgress } from '../utils/git'
import {
  MERGE_MARKER,
  REBASE_MARKER,
  clearSyncMarker,
  isCommitId,
  readSyncMarker,
  writeSyncMarker,
  type SyncMarker,
} from '../utils/sync-marker'
import { contains } from './branch-merge'
import { workerLogWarn } from './log'
import {
  isInside,
  sortAfterMerge,
  sortAfterRebase,
  type MergeProgress,
  type SortedDifferences,
  type TreeChange,
} from './recovery-sorting'
import { SHARED_REPO_STATUS_ARGS, assertSharedRepoConfig, sharedRepoGit } from './shared-repo-git'
import { currentCone } from './sparse-cone'

/**
 * Recovery of a branch clone whose rebase or merge was cut off by its worker's death, at any instant.
 *
 * **It never moves the branch.** Git moves the ref only once every commit is replayed, so wherever
 * it stands is right. The working tree is made to match it, once what is on disk is committed under
 * {@link RECOVERED_REFS}: all but canopycms's own state, and ignored files unless in the way. Who
 * wrote a file is not guessed at: the copy lists what matches no version git had, for a person.
 *
 * `git rebase --abort` cannot do this: it fails on a lock file or a partial state directory, which
 * most kills leave, moves the branch back over later commits, and discards saves unseen.
 *
 * A merge moves the clone with `git merge --ff-only`, which writes files, then its index, then the
 * ref. **It writes only paths that differ between the two commits**, none of which held a save when
 * it began (github-commits.ts `moveClone`), but for removing what lies outside a sparse clone's
 * cone. So anything else is a person's, saved before or since, and stays where it is.
 *
 * Which files are put back, kept or listed: recovery-sorting.ts, a function for each kind of update.
 */

/** How old a lock file of git's must be for no running git to own it. @internal For tests. */
export const LEFTOVER_GIT_LOCK_MS = 10 * 60_000
/** Git holds a lock that a running git may own; the wait for it to age is no failure. */
export class FreshGitLockError extends Error {}

/** How long a copy with nothing for a person to look at is kept. */
const COPY_RETENTION_MS = 30 * 24 * 60 * 60_000

const STATE_DIRECTORIES = ['rebase-merge', 'rebase-apply']
/** What a rebase locks under `.git`, besides its branch's own ref. */
const LOCKED_BY_REBASE = [
  'index',
  'HEAD',
  'ORIG_HEAD',
  'AUTO_MERGE',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'MERGE_MSG',
  'packed-refs',
]
/** Paths given to one git command, or named on one log line. */
const PATHS_PER_COMMAND = 200

/**
 * The rebase's marker stays until its rewrite is recorded. A version that ignores it can leave it
 * stale, so nothing but {@link findRewrite} depends on it alone.
 */
export type RebaseMarker = SyncMarker
export const readRebaseMarker = (branchPath: string) => readSyncMarker(branchPath, REBASE_MARKER)
export const writeRebaseMarker = (branchPath: string, marker: RebaseMarker) =>
  writeSyncMarker(branchPath, REBASE_MARKER, marker)
export const clearRebaseMarker = (branchPath: string) => clearSyncMarker(branchPath, REBASE_MARKER)

/** The ref a clone's HEAD names, or null for a detached or unreadable one. Runs no git. */
export async function readCloneRef(branchPath: string): Promise<string | null> {
  try {
    const head = (await fs.readFile(path.join(branchPath, '.git', 'HEAD'), 'utf-8')).trim()
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null
  } catch {
    return null
  }
}

/** Whether an update was cut off in the clone, its tree or a merge's marker still to put right. */
export async function isTreeUnfinished(branchPath: string): Promise<boolean> {
  if ((await readSyncMarker(branchPath, MERGE_MARKER)) !== null) return true
  return isRebaseUnfinished(branchPath)
}

/** Whether a rebase was cut off in the clone with its working tree still to put right. */
async function isRebaseUnfinished(branchPath: string): Promise<boolean> {
  if (await isRebaseInProgress(branchPath)) return true
  return (await readRebaseMarker(branchPath)) !== null && (await readCloneRef(branchPath)) === null
}

/**
 * The commit a finished rebase made of the marker's `tip`, if the branch still holds it. From the
 * branch's own log, whose entries each name the commit they moved from.
 */
export async function findRewrite(
  git: SimpleGit,
  branchPath: string,
  { branch, tip }: RebaseMarker,
): Promise<string | null> {
  const log = await openRegularFile(path.join(branchPath, '.git', 'logs', 'refs', 'heads', branch))
  const lines = log?.bytes.toString('utf-8').split('\n') ?? []
  for (const line of lines.reverse()) {
    const [, from, to] = /^(\S+) (\S+) [^\t]*\trebase \(finish\)/.exec(line) ?? []
    if (from !== tip || !isCommitId(to) || to === tip) continue
    if (await contains(git, `refs/heads/${branch}`, to)) return to
  }
  return null
}

/**
 * Recover the clone from whatever cut-off update it holds. A merge that had moved the ref is
 * finished: only its marker and git's old locks go, and the sync records and publishes it as it does any other. So
 * does a marker the branch has left behind, under a version that ignores it. Conditions as for
 * {@link recoverWorkingTree}.
 */
export async function recoverUpdate(
  git: SimpleGit,
  branchPath: string,
  locksHeld: () => Promise<boolean>,
): Promise<void> {
  if (await isRebaseUnfinished(branchPath)) await recoverWorkingTree(git, branchPath, locksHeld)
  const marker = await readSyncMarker(branchPath, MERGE_MARKER)
  if (marker === null) return
  const { branch, onto } = marker
  if ((await readCloneRef(branchPath)) !== branch) {
    throw new Error(`the merge is of ${escapeForLog(branch)}, which the clone does not have out`)
  }
  const ref = `refs/heads/${branch}`
  const tip = await objectAt(git, `${ref}^{commit}`)
  if (tip === null) throw new Error(`git cannot read ${ref}`)
  if (tip === marker.tip) {
    const writes = await diffTrees(git, tip, onto)
    await putTreeBack(git, branchPath, { kind: 'merge', branch, ref, tip, writes }, locksHeld)
  } else if (await contains(git, ref, onto)) {
    const gitDir = path.join(branchPath, '.git')
    const gitLocks = await findLeftoverLocks(gitDir, ref)
    await assertHeld(locksHeld)
    await deleteLocks(gitDir, gitLocks)
  }
  await assertHeld(locksHeld)
  await clearSyncMarker(branchPath, MERGE_MARKER)
}

/**
 * Throw for a clone with changes and an old index lock that no marker explains, as a version that
 * writes none leaves a killed merge. What was being taken in is not known, so a person has to say.
 * While the lock is there git refuses every commit.
 */
export async function assertNoUnexplainedLock(branchPath: string): Promise<void> {
  // A rebase that left it deletes it (rebase.ts `finishRewrite`).
  if ((await readRebaseMarker(branchPath)) !== null) return
  const lock = await fs.lstat(path.join(branchPath, '.git', 'index.lock')).catch(() => null)
  if (lock === null || Date.now() - lock.mtimeMs < LEFTOVER_GIT_LOCK_MS) return
  await assertSharedRepoConfig(branchPath, 'worktree')
  const status = await sharedRepoGit(branchPath, 'worktree').status([...SHARED_REPO_STATUS_ARGS])
  if (status.files.every(({ path: file }) => isCanopyInternalPath(file))) return
  throw new Error(
    `git was cut off in this clone, perhaps with commits half taken in. Do NOT delete .git/index.lock: ` +
      `the next submit could commit them as an editor's work. The AWS deployment guide says how to ` +
      `recover the branch, below "Files to check"`,
  )
}

async function assertHeld(locksHeld: () => Promise<boolean>): Promise<void> {
  if (!(await locksHeld())) throw new Error('a lock it held was lost; the next sync tries again')
}

/**
 * Put the clone in `branchPath` back on its branch, its working tree as the branch has it but for
 * new files, which stay. See the comment at the top of this file.
 *
 * It can be killed at any step and run again: no file is changed before the copy exists, and git's
 * state directory goes last. Throws, with that still there, when it cannot finish. The caller holds
 * both of the branch's locks, has checked the clone's config, and invalidates its content caches
 * however this ends.
 * @internal Exported for tests.
 */
export async function recoverWorkingTree(
  git: SimpleGit,
  branchPath: string,
  locksHeld: () => Promise<boolean>,
): Promise<void> {
  await putTreeBack(git, branchPath, await identifyRebase(git, branchPath), locksHeld)
}

async function putTreeBack(
  git: SimpleGit,
  branchPath: string,
  update: InterruptedUpdate,
  locksHeld: () => Promise<boolean>,
): Promise<void> {
  const gitDir = path.join(branchPath, '.git')
  const assertMayChange = () => assertHeld(locksHeld)
  const gitLocks = await findLeftoverLocks(gitDir, update.ref)
  if (update.kind === 'rebase' && (await readRebaseMarker(branchPath)) === null) {
    const { branch, old, onto } = update
    if (old && onto) {
      await assertMayChange()
      await writeRebaseMarker(branchPath, { branch, tip: old, onto })
    }
  }

  // A killed run can leave it behind.
  const scratch = path.join(gitDir, 'canopy-recovery')
  await assertMayChange()
  await fs.rm(scratch, { recursive: true, force: true })
  await fs.mkdir(scratch)
  const indexed = (name: string) => {
    const file = path.join(scratch, name)
    return { file, git: sharedRepoGit(branchPath, 'worktree', {}, { GIT_INDEX_FILE: file }) }
  }
  const disk = indexed('disk')
  try {
    const plan = await planRecovery(git, branchPath, update, disk, {
      wanted: indexed('wanted').git,
      indexLocked: gitLocks.includes('index.lock'),
    })
    if (plan.changes) {
      await copyFound(git, branchPath, update, plan, path.join(scratch, 'message'))
      logPutBack(update.branch, plan.sorted)
    }

    await assertMayChange()
    await deleteLocks(gitDir, gitLocks)
    await assertMayChange()
    // From exactly what is on disk to what belongs there; git refuses if a file changed since. Told
    // to go by a sparse clone's cone, it would remove what is on disk outside, which git's own index
    // may still expect: the next commit would delete it.
    await disk.git.raw(['read-tree', '-m', '-u', '--no-sparse-checkout', plan.from, plan.to])
    await assertMayChange()
    await git.raw(['symbolic-ref', 'HEAD', update.ref])
    await assertMayChange()
    // Git's own index, and the replay's leftovers (CHERRY_PICK_HEAD, MERGE_MSG), which the next
    // commit would take for its own.
    await git.raw(['reset', '-q'])
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
  await assertMayChange()
  if (await isRebaseInProgress(branchPath)) {
    await git.raw(['rebase', '--quit'])
    if (await isRebaseInProgress(branchPath)) throw new Error('git left its rebase state in place')
  }
  workerLogWarn(`  ${update.branch}: recovered from an interrupted sync, at ${update.tip}`)
}

/**
 * Delete the lock files a rebase of the marker's branch left where nothing else is unfinished, as
 * one killed before git recorded that it had begun. Throws as {@link findLeftoverLocks} does.
 */
export async function clearLeftoverLocks(branchPath: string, marker: RebaseMarker): Promise<void> {
  const gitDir = path.join(branchPath, '.git')
  await deleteLocks(gitDir, await findLeftoverLocks(gitDir, `refs/heads/${marker.branch}`))
}

/** Remove the clone's copies that hold nothing for a person and are past their retention. */
export async function expireRecoveredCopies(git: SimpleGit, branchPath: string): Promise<void> {
  for (const copy of await listRecoveredCopies(branchPath, git)) {
    if (holdsWork(copy) || !(Date.parse(copy.at) < Date.now() - COPY_RETENTION_MS)) continue
    await git.raw(['update-ref', '-d', '--end-of-options', copy.ref])
  }
}

interface OnBranch {
  branch: string
  ref: string
  /** Where the branch stands, which recovery keeps. */
  tip: string
}

interface InterruptedRebase extends OnBranch {
  kind: 'rebase'
  /** The branch's commit before the rebase, and the one it goes onto, where known. */
  old: string | null
  onto: string | null
}

interface InterruptedMerge extends OnBranch {
  kind: 'merge'
  /** What it writes: each path that differs between the branch and where it was going. */
  writes: readonly TreeChange[]
}

type InterruptedUpdate = InterruptedRebase | InterruptedMerge

async function identifyRebase(git: SimpleGit, branchPath: string): Promise<InterruptedRebase> {
  const marker = await readRebaseMarker(branchPath)
  const state = await readStateFile(branchPath, 'head-name')
  const branch =
    /^refs\/heads\/(.+)$/.exec(state)?.[1] ?? marker?.branch ?? (await readCloneRef(branchPath))
  if (branch === null || sanitizeBranchName(branch) !== path.basename(branchPath)) {
    throw new Error(
      `the rebase is of ${escapeForLog(branch ?? 'no branch')}, which is not this clone's`,
    )
  }
  const ref = `refs/heads/${branch}`
  const tip = await objectAt(git, `${ref}^{commit}`)
  if (tip === null) throw new Error(`the clone has no ${ref} to return to`)
  // Git's record first: a marker can be of an earlier rebase.
  const known = async (name: string, marked: string | undefined) => {
    const recorded = await readStateFile(branchPath, name)
    const commit = isCommitId(recorded) ? recorded : marked
    if (commit !== undefined && (await objectAt(git, `${commit}^{commit}`)) === null) {
      throw new Error(`git cannot read ${commit}, which the rebase records as ${name}`)
    }
    return commit ?? null
  }
  const old = await known('orig-head', marker?.tip)
  return { kind: 'rebase', branch, ref, tip, old, onto: await known('onto', marker?.onto) }
}

interface RecoveryPlan {
  /** The tree of everything on disk. */
  found: string
  /**
   * The move to make, from what is on disk to the branch's tree. Both leave out what stays as it
   * is, so git takes it for untracked and leaves it alone.
   */
  from: string
  to: string
  /** Whether there is anything to move or to list. */
  changes: boolean
  sorted: SortedDifferences
}

/** Git's own index as it left it. */
interface GitsIndex {
  /** Each `mode blob stage`, tab, path. */
  entries: readonly string[]
  /** The paths left out of a sparse clone, so never on disk. */
  leftOut: ReadonlySet<string>
}

async function readGitsIndex(git: SimpleGit): Promise<GitsIndex> {
  const entries = (await git.raw(['ls-files', '-s', '-z'])).split('\0').filter(Boolean)
  // `S`, a space, path.
  const tagged = (await git.raw(['ls-files', '-t', '-z'])).split('\0')
  return {
    entries,
    leftOut: new Set(tagged.filter((l) => l.startsWith('S ')).map((l) => l.slice(2))),
  }
}

const pathOf = (entry: string) => entry.slice(entry.indexOf('\t') + 1)

/**
 * Compare what is on disk with the branch, through two indexes of its own: git's stays as it is, the
 * record of what git had done. In steps: stage the disk, sort how it differs from the branch, add
 * the files git had brought that are gone, and leave what is kept out of the move.
 */
async function planRecovery(
  git: SimpleGit,
  branchPath: string,
  update: InterruptedUpdate,
  disk: { file: string; git: SimpleGit },
  { wanted, indexLocked }: { wanted: SimpleGit; indexLocked: boolean },
): Promise<RecoveryPlan> {
  const { tip } = update
  const index = await readGitsIndex(git)
  const versions = await gitsVersions(git, update, index)
  const found = await stageDisk(git, branchPath, disk, tip, versions, index.entries.length > 0)
  const differing = await diffTrees(git, tip, found)
  const earlier = await listRecoveredCopies(branchPath, git)
  const ranBefore = earlier.some(({ ref }) => ref.endsWith(`-${tip}`))

  const sorted =
    update.kind === 'merge'
      ? sortAfterMerge(differing, await mergeProgress(git, update, index, ranBefore))
      : sortAfterRebase(differing, {
          versions,
          detached: (await readCloneRef(branchPath)) === null,
          inIndex: new Set(index.entries.map(pathOf)),
          ontoLacks: await pathsOntoLacks(git, update),
        })

  const brought = await broughtByGit(git, update, index)
  const onDisk = new Set((await disk.git.raw(['ls-files', '-z'])).split('\0'))
  const gone = brought.filter((file) => !onDisk.has(file))
  // An earlier run that got past its tree step left none. One cut off in it, or a git killed under
  // its index's lock, as in an abort, can have removed some.
  if (!ranBefore || gone.length < brought.length) {
    ;(indexLocked || ranBefore ? sorted.unclear : sorted.deleted).push(...gone)
  }
  assertNoneIsRepository(differing, sorted.changed)

  await wanted.raw(['read-tree', tip])
  await removeCanopyState(wanted)
  for (const some of chunked(sorted.kept)) {
    for (const either of [disk.git, wanted]) {
      await either.raw(['update-index', '--force-remove', '--', ...some])
    }
  }
  const from = (await disk.git.raw(['write-tree'])).trim()
  const to = (await wanted.raw(['write-tree'])).trim()
  return { found, from, to, changes: from !== to || gone.length > 0, sorted }
}

/** What git had done of a merge. `ranBefore`: an earlier recovery can have removed files too. */
async function mergeProgress(
  git: SimpleGit,
  { writes }: InterruptedMerge,
  { entries }: GitsIndex,
  ranBefore: boolean,
): Promise<MergeProgress> {
  const indexed = new Set(entries)
  const isWritten = ({ file, from, to }: TreeChange) =>
    to === '' ? !indexed.has(`${from} 0\t${file}`) : indexed.has(`${to} 0\t${file}`)
  const cone = await currentCone(git)
  return {
    target: new Map(writes.map(({ file, to }) => [file, to])),
    filesDone: !ranBefore && entries.length > 0 && writes.every(isWritten),
    inIndex: new Set(entries.map(pathOf)),
    isOutsideCone: (file) => cone !== null && !isInCone(file, cone),
  }
}

/** The branch's paths that the base of a rebase has none for. Null: the base is not known. */
async function pathsOntoLacks(
  git: SimpleGit,
  { tip, onto }: InterruptedRebase,
): Promise<ReadonlySet<string> | null> {
  if (onto === null) return null
  const changes = await diffTrees(git, tip, onto)
  return new Set(changes.filter(({ to }) => to === '').map(({ file }) => file))
}

/**
 * The new files git had put on disk, of the base's or the replay's. The next sync brings a missing
 * one back, over its deletion.
 */
async function broughtByGit(
  git: SimpleGit,
  update: InterruptedUpdate,
  { entries, leftOut }: GitsIndex,
): Promise<string[]> {
  const listed = await git.raw(['ls-tree', '-r', '-z', '--name-only', update.tip])
  const inTip = new Set(listed.split('\0'))
  const written = update.kind === 'merge' && new Set(update.writes.map(({ file }) => file))
  return entries
    .filter((entry) => /^100\d+ \w+ 0\t|^120000 \w+ 0\t/.test(entry))
    .map(pathOf)
    .filter((f) => !inTip.has(f) && !leftOut.has(f) && !isCanopyInternalPath(f))
    .filter((f) => !written || written.has(f))
}

/** The copy holds only the commit a nested repository is at, none of its files. */
function assertNoneIsRepository(differing: readonly TreeChange[], paths: readonly string[]): void {
  const changed = new Set(paths)
  const nested = differing.find(({ file, to }) => to.startsWith('160000 ') && changed.has(file))
  if (nested !== undefined) {
    throw new Error(`${escapeForLog(nested.file)} is a git repository of its own; move it away`)
  }
}

/**
 * Every version git had of a path, as mode and blob, apart from the branch's own: in the base, in
 * each commit being replayed, in what the replay has made so far, and in its index. For a merge, what
 * it writes.
 */
async function gitsVersions(
  git: SimpleGit,
  update: InterruptedUpdate,
  { entries }: GitsIndex,
): Promise<Map<string, Set<string>>> {
  const versions = new Map<string, Set<string>>()
  const add = (file: string, version: string) => {
    if (version === '') return
    const known = versions.get(file)
    if (known) known.add(version)
    else versions.set(file, new Set([version]))
  }
  if (update.kind === 'merge') {
    for (const { file, to } of update.writes) add(file, to)
    return versions
  }
  const { tip, old, onto } = update
  for (const rev of [onto, old, 'HEAD', 'AUTO_MERGE']) {
    const tree = rev === null ? null : await objectAt(git, `${rev}^{tree}`)
    if (tree === null) continue
    for (const { file, to } of await diffTrees(git, tip, tree)) add(file, to)
  }
  if (onto !== null && old !== null) {
    const args = ['log', '-m', '--raw', '-z', '--no-renames', '--no-abbrev', '--format=']
    const log = await git.raw([...args, '--end-of-options', `${onto}..${old}`, '--'])
    for (const { file, from, to } of parseRawDiff(log)) {
      add(file, from)
      add(file, to)
    }
  }
  // Each `mode blob stage`, tab, path.
  for (const entry of entries) {
    const [info, file] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)]
    add(file, info.slice(0, info.lastIndexOf(' ')))
  }
  return versions
}

/** Everything on disk but canopycms's own state, as a tree. Throws if git cannot read a path. */
async function stageDisk(
  git: SimpleGit,
  branchPath: string,
  disk: { file: string; git: SimpleGit },
  tip: string,
  versions: ReadonlyMap<string, unknown>,
  indexUsable: boolean,
): Promise<string> {
  if (indexUsable) {
    await fs.copyFile(path.join(branchPath, '.git', 'index'), disk.file)
    // Git trusts a file's recorded time and size only where they are older than its index, so with
    // this date it reads every file. A date of zero would switch that check off.
    await fs.utimes(disk.file, 1, 1)
  } else {
    await disk.git.raw(['read-tree', tip])
  }
  // --sparse: without it git refuses a file outside a sparse clone's cone.
  const add = ['--literal-pathspecs', 'add', '--sparse']
  await disk.git.raw([...add, '-A'])
  await removeCanopyState(disk.git)

  // `add -A` leaves out ignored files, which a commit can hold all the same, and which the tree step
  // overwrites unasked: so whatever stands where a file belongs is staged too, be it a directory
  // there or a file in place of a directory above it.
  const staged = (await disk.git.raw(['write-tree'])).trim()
  const there = new Set((await disk.git.raw(['ls-files', '-z'])).split('\0'))
  const lacking = (await diffTrees(git, tip, staged)).filter(({ to }) => to === '')
  const candidates = new Set([...lacking.map(({ file }) => file), ...versions.keys()])
  const ignored = new Set<string>()
  for (const file of candidates) {
    if (there.has(file) || isCanopyInternalPath(file)) continue
    const standing = await whatStandsAt(branchPath, file)
    if (standing === file) await assertNoRepositoryIn(branchPath, file)
    if (standing !== null && !there.has(standing)) ignored.add(standing)
  }
  for (const some of chunked([...ignored])) await disk.git.raw([...add, '-f', '--', ...some])
  return (await disk.git.raw(['write-tree'])).trim()
}

const removeCanopyState = (git: SimpleGit) =>
  git.raw([
    'rm',
    '-r',
    '-f',
    '-q',
    '--cached',
    '--sparse',
    '--ignore-unmatch',
    '--',
    CANOPY_META_DIR,
  ])

/** `file` if anything is there, else the file or link above it that no directory can be beside. */
async function whatStandsAt(branchPath: string, file: string): Promise<string | null> {
  const parts = file.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join('/')
    const stats = await fs.lstat(path.join(branchPath, at)).catch((err: unknown) => {
      if (isNotFoundError(err)) return null
      throw err
    })
    if (stats === null) return null
    if (i === parts.length || !stats.isDirectory()) return at
  }
  return null
}

/** Refuse to replace a directory that is or holds a git repository: no copy would have its history. */
async function assertNoRepositoryIn(branchPath: string, place: string): Promise<void> {
  const target = path.join(branchPath, place)
  if (!(await fs.lstat(target)).isDirectory()) return
  const inside = await fs.readdir(target, { recursive: true })
  if (inside.some((name) => path.basename(name) === '.git')) {
    throw new Error(
      `${place} has a git repository in it, where the branch has a file; move it away`,
    )
  }
}

/** Commit what was found, with its list, unless this very tree was copied for this very tip. */
async function copyFound(
  git: SimpleGit,
  branchPath: string,
  { branch, tip }: InterruptedUpdate,
  { found, sorted }: RecoveryPlan,
  messageFile: string,
): Promise<void> {
  let ref: string | undefined
  for (const copy of await listRecoveredCopies(branchPath, git)) {
    if (!copy.ref.endsWith(`-${found}-${tip}`)) continue
    if ((await objectAt(git, `${copy.ref}^{tree}`)) === found) ref = copy.ref
  }
  if (ref === undefined) {
    const at = new Date().toISOString()
    const { changed, deleted, unclear, matched } = sorted
    const text = recoveredCopyMessage({ at, changed, deleted, unclear, matched: matched.length })
    await fs.writeFile(messageFile, text)
    const head = await objectAt(git, 'HEAD^{commit}')
    const parents = [...new Set([tip, ...(head === null ? [] : [head])])].flatMap((p) => ['-p', p])
    const commit = await git.raw(['commit-tree', ...parents, '-F', messageFile, found])
    ref = `${RECOVERED_REFS}${at.replace(/\D/g, '')}-${found}-${tip}`
    await git.raw(['update-ref', ref, commit.trim()])
  }
  workerLogWarn(`  ${branch}: the files as the interrupted sync left them are in ${ref}`)
}

function logPutBack(branch: string, sorted: SortedDifferences): void {
  const log = (what: string, paths: readonly string[]) => {
    for (const some of chunked(paths)) {
      const names = some.map(escapeForLog).join(', ')
      workerLogWarn(`  ${branch}: ${some.length} file(s) ${what}: ${names}`)
    }
  }
  log('put back, though they matched no version git had', sorted.changed)
  log('put back, deleted since the sync stopped', sorted.deleted)
  log('put back, deleted by git or by a person', sorted.unclear)
  log('put back, as git had left them', sorted.matched)
}

/**
 * The lock files a killed git left, relative to `.git`. Throws while one is younger than
 * {@link LEFTOVER_GIT_LOCK_MS}: a running git may own it.
 */
async function findLeftoverLocks(gitDir: string, ref: string): Promise<string[]> {
  const leftover: string[] = []
  for (const name of [...LOCKED_BY_REBASE, ref].map((locked) => `${locked}.lock`)) {
    const file = path.join(gitDir, name)
    if (!(await isUnlinkedWithin(gitDir, file))) {
      throw new Error(`.git/${escapeForLog(name)} is a symbolic link, or is reached through one`)
    }
    const stats = await fs.lstat(file).catch((err: unknown) => {
      if (isNotFoundError(err)) return null
      throw err
    })
    if (stats === null) continue
    if (Date.now() - stats.mtimeMs < LEFTOVER_GIT_LOCK_MS) {
      throw new FreshGitLockError(
        `git's lock file .git/${escapeForLog(name)} is too new to be sure no running git owns it. The sync ` +
          `deletes it once it is ${LEFTOVER_GIT_LOCK_MS / 60_000} minutes old, then goes on`,
      )
    }
    leftover.push(name)
  }
  return leftover
}

async function deleteLocks(gitDir: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    workerLogWarn(
      `  ${path.basename(path.dirname(gitDir))}: deleting .git/${name}, left by a killed git`,
    )
    await fs.rm(path.join(gitDir, name), { force: true })
  }
}

/** A file of git's rebase state, trimmed; empty when it is missing or was cut off. */
async function readStateFile(branchPath: string, name: string): Promise<string> {
  for (const dir of STATE_DIRECTORIES) {
    const file = await openRegularFile(path.join(branchPath, '.git', dir, name))
    if (file) return file.bytes.toString('utf-8').trim()
  }
  return ''
}

/** The object `rev` names, or null. */
async function objectAt(git: SimpleGit, rev: string): Promise<string | null> {
  const args = ['rev-parse', '--verify', '--quiet', '--end-of-options', rev]
  return (await git.raw(args).catch(() => '')).trim() || null
}

const diffTrees = async (git: SimpleGit, from: string, to: string): Promise<TreeChange[]> =>
  parseRawDiff(
    await git.raw(['diff-tree', '-r', '-z', '--no-renames', '--end-of-options', from, to]),
  )

/** Git's raw diff records: `:oldmode newmode oldblob newblob status` NUL path NUL. */
function parseRawDiff(out: string): TreeChange[] {
  const fields = out.split('\0')
  const changes: TreeChange[] = []
  for (let i = 0; i + 1 < fields.length; i++) {
    const [, mode, newMode, blob, newBlob, status] =
      /^\s*:(\d+) (\d+) (\w+) (\w+) (\w)\d*$/.exec(fields[i]) ?? []
    if (status === undefined) continue
    changes.push({
      file: fields[++i],
      from: status === 'A' ? '' : `${mode} ${blob}`,
      to: status === 'D' ? '' : `${newMode} ${newBlob}`,
    })
  }
  return changes
}

/** Whether a sparse clone's cone has `file`: under one of its directories, or beside one above it. */
function isInCone(file: string, cone: readonly string[]): boolean {
  const directory = path.posix.dirname(file)
  return (
    directory === '.' ||
    cone.some((c) => isInside(file, c) || c === directory || isInside(c, directory))
  )
}

function* chunked<T>(items: readonly T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += PATHS_PER_COMMAND) {
    yield items.slice(i, i + PATHS_PER_COMMAND)
  }
}
