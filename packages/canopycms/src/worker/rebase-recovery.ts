import fs from 'node:fs/promises'
import path from 'node:path'
import type { SimpleGit } from 'simple-git'

import { sanitizeBranchName } from '../paths/branch-name'
import {
  RECOVERED_REFS,
  holdsWork,
  listRecoveredCopies,
  recoveredCopyMessage,
  type RecoveredFiles,
} from '../recovered-copies'
import { isUnlinkedWithin, openRegularFile } from '../utils/contained-file'
import { isNodeError, isNotFoundError } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { CANOPY_META_DIR, isCanopyInternalPath, isRebaseInProgress } from '../utils/git'
import { contains } from './github-commits'
import { workerLogWarn } from './log'
import { sharedRepoGit } from './shared-repo-git'

/**
 * Recovery of a branch clone whose rebase was cut off by its worker's death, at any instant.
 *
 * **It never moves the branch.** Git moves the ref as a rebase's last act, so wherever it stands is
 * right: at the old tip, at the rebased one, or ahead of either where someone committed. The working
 * tree is made to match it, after everything on disk is committed under {@link RECOVERED_REFS}. Who
 * wrote a file is not guessed at: the copy lists what matches no version git had, for a person.
 *
 * `git rebase --abort` cannot do this: it fails on a lock file or a partial state directory, which
 * most kills leave, moves the branch back over later commits, and discards saves unseen.
 */

/** How old a lock file of git's must be before no running git can own it. */
export const LEFTOVER_GIT_LOCK_MS = 10 * 60_000
/** How long a copy with nothing for a person to look at is kept. */
const COPY_RETENTION_MS = 30 * 24 * 60 * 60_000

const MARKER = 'canopy-rebase'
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
const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/

/**
 * This worker's record of a rebase, in `.git` from just before git starts until its rewrite is
 * recorded. A version that ignores it can leave it stale, so nothing but {@link findRewrite}
 * depends on it alone.
 */
export interface RebaseMarker {
  branch: string
  /** The branch's commit before the rebase. */
  tip: string
  /** The commit it goes onto. */
  onto: string
}

const markerPath = (branchPath: string) => path.join(branchPath, '.git', MARKER)

export async function readRebaseMarker(branchPath: string): Promise<RebaseMarker | null> {
  const file = await openRegularFile(markerPath(branchPath))
  if (file === undefined) return null
  try {
    const { branch, tip, onto } = JSON.parse(file.bytes.toString('utf-8')) as Partial<RebaseMarker>
    if (typeof branch !== 'string' || !isCommitId(tip) || !isCommitId(onto)) return null
    return { branch, tip, onto }
  } catch {
    return null
  }
}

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

/** The ref a clone's HEAD names, or null for a detached or unreadable one. Runs no git. */
export async function readCloneRef(branchPath: string): Promise<string | null> {
  try {
    const head = (await fs.readFile(path.join(branchPath, '.git', 'HEAD'), 'utf-8')).trim()
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null
  } catch {
    return null
  }
}

/** Whether a rebase was cut off in the clone with its working tree still to put right. */
export async function isTreeUnfinished(branchPath: string): Promise<boolean> {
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
 * Put the clone in `branchPath` back on its branch, its working tree as the branch has it but for
 * new files, which stay. See the comment at the top of this file.
 *
 * It can be killed at any step and run again: nothing is changed before the copy exists, and git's
 * state directory goes last. Throws, with that still there, when it cannot finish. The caller holds
 * both of the branch's locks, has checked the clone's config, and invalidates its content caches
 * however this ends.
 */
export async function recoverWorkingTree(
  git: SimpleGit,
  branchPath: string,
  locksHeld: () => Promise<boolean>,
): Promise<void> {
  const gitDir = path.join(branchPath, '.git')
  const assertMayChange = async () => {
    if (!(await locksHeld())) throw new Error('a lock it held was lost; the next sync tries again')
  }
  const rebase = await identifyRebase(git, branchPath)
  const gitLocks = await findLeftoverLocks(gitDir, rebase.ref)
  if ((await readRebaseMarker(branchPath)) === null && rebase.old && rebase.onto) {
    await assertMayChange()
    const { branch, old, onto } = rebase
    await writeRebaseMarker(branchPath, { branch, tip: old, onto })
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
    const plan = await planRecovery(git, branchPath, rebase, disk, indexed('wanted').git)
    if (plan.changes) {
      await copyFound(git, rebase, plan, path.join(scratch, 'message'))
      logPlan(rebase.branch, plan.files, plan.matched)
    }

    await assertMayChange()
    await deleteLocks(gitDir, gitLocks)
    await assertMayChange()
    // From exactly what is on disk to what belongs there; git refuses if a file changed since. Told
    // to go by a sparse clone's cone, it would remove what is on disk outside, which git's own index
    // may still expect: the next commit would delete it.
    await disk.git.raw(['read-tree', '-m', '-u', '--no-sparse-checkout', plan.from, plan.to])
    await assertMayChange()
    await git.raw(['symbolic-ref', 'HEAD', rebase.ref])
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
  workerLogWarn(`  ${rebase.branch}: recovered from an interrupted rebase, at ${rebase.tip}`)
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

interface InterruptedRebase {
  branch: string
  ref: string
  /** Where the branch stands, which recovery keeps. */
  tip: string
  /** The branch's commit before the rebase, and the one it goes onto, where known. */
  old: string | null
  onto: string | null
}

async function identifyRebase(git: SimpleGit, branchPath: string): Promise<InterruptedRebase> {
  const marker = await readRebaseMarker(branchPath)
  const state = await readStateFile(branchPath, 'head-name')
  const branch =
    /^refs\/heads\/(.+)$/.exec(state)?.[1] ?? marker?.branch ?? (await readCloneRef(branchPath))
  if (branch === null || sanitizeBranchName(branch) !== path.basename(branchPath)) {
    throw new Error(`the rebase is of ${branch ?? 'no branch'}, which is not this clone's`)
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
  return { branch, ref, tip, old, onto: await known('onto', marker?.onto) }
}

interface RecoveryPlan {
  /** The tree of everything on disk. */
  found: string
  /**
   * The move to make, from what is on disk to the branch's tree. Both leave out the new files that
   * stay, so git takes them for untracked and leaves them alone.
   */
  from: string
  to: string
  /** Whether that move changes anything. */
  changes: boolean
  files: Omit<RecoveredFiles, 'at' | 'matched'>
  matched: string[]
}

/**
 * Compare what is on disk with the branch, through two indexes of its own: git's stays as it is, the
 * record of what git had done.
 */
async function planRecovery(
  git: SimpleGit,
  branchPath: string,
  rebase: InterruptedRebase,
  disk: { file: string; git: SimpleGit },
  wanted: SimpleGit,
): Promise<RecoveryPlan> {
  const { tip } = rebase
  const indexed = (await git.raw(['ls-files', '-s', '-z'])).split('\0').filter(Boolean)
  const versions = await gitsVersions(git, rebase, indexed)
  const found = await stageDisk(git, branchPath, disk, tip, versions, indexed.length > 0)

  const differing = (await diffTrees(git, tip, found)).filter(
    ({ file }) => !isCanopyInternalPath(file),
  )
  const missing = differing.filter(({ to }) => to === '')
  const inIndex = new Set(indexed.map((entry) => entry.slice(entry.indexOf('\t') + 1)))
  const detached = (await readCloneRef(branchPath)) === null
  const ontoLacks = new Set(
    (rebase.onto === null ? [] : await diffTrees(git, tip, rebase.onto))
      .filter(({ to }) => to === '')
      .map(({ file }) => file),
  )
  // An earlier run of this recovery can have put back a file git had yet to replay.
  const earlier = await listRecoveredCopies(branchPath, git)
  const ranBefore = earlier.some(({ ref }) => ref.endsWith(`-${tip}`))

  const files: RecoveryPlan['files'] = { changed: [], deleted: [], unclear: [] }
  const matched: string[] = []
  const kept: string[] = []
  for (const { file, from, to } of differing) {
    const had = versions.get(file)
    if (to === '') {
      if (indexed.length === 0 || rebase.onto === null) files.unclear.push(file)
      // Git moves HEAD off the branch once its first checkout is done and its index written.
      else if (!detached) (ontoLacks.has(file) ? files.unclear : files.deleted).push(file)
      else if (inIndex.has(file)) files.deleted.push(file)
      else (ranBefore ? files.unclear : matched).push(file)
    } else if (had === undefined && from === '') {
      const inTheWay = missing.some((m) => isInside(m.file, file) || isInside(file, m.file))
      if (inTheWay) files.changed.push(file)
      else kept.push(file)
    } else if (had?.has(to)) matched.push(file)
    else files.changed.push(file)
  }

  await wanted.raw(['read-tree', tip])
  await removeCanopyState(wanted)
  for (const some of chunked(kept)) {
    await disk.git.raw(['update-index', '--force-remove', '--', ...some])
  }
  const from = (await disk.git.raw(['write-tree'])).trim()
  const to = (await wanted.raw(['write-tree'])).trim()
  return { found, from, to, changes: from !== to, files, matched }
}

/**
 * Every version git had of a path, as mode and blob, apart from the branch's own: in the base, in
 * each commit being replayed, in what the replay has made so far, and in its index.
 */
async function gitsVersions(
  git: SimpleGit,
  { tip, old, onto }: InterruptedRebase,
  indexed: readonly string[],
): Promise<Map<string, Set<string>>> {
  const versions = new Map<string, Set<string>>()
  const add = (file: string, version: string) => {
    if (version === '') return
    const known = versions.get(file)
    if (known) known.add(version)
    else versions.set(file, new Set([version]))
  }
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
  for (const entry of indexed) {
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

  // `add -A` leaves out an ignored file, which a commit can hold all the same.
  const staged = (await disk.git.raw(['write-tree'])).trim()
  const there = new Set((await disk.git.raw(['ls-files', '-z'])).split('\0'))
  const lacking = (await diffTrees(git, tip, staged)).filter(({ to }) => to === '')
  const candidates = new Set([...lacking.map(({ file }) => file), ...versions.keys()])
  const ignored: string[] = []
  for (const file of candidates) {
    if (there.has(file) || isCanopyInternalPath(file)) continue
    if (await isFileAt(branchPath, file)) ignored.push(file)
  }
  for (const some of chunked(ignored)) await disk.git.raw([...add, '-f', '--', ...some])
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

/** Whether a file or link is at `file`, itself and not through a link. */
async function isFileAt(branchPath: string, file: string): Promise<boolean> {
  try {
    const target = path.join(branchPath, file)
    if ((await fs.lstat(target)).isDirectory()) return false
    return await isUnlinkedWithin(branchPath, path.dirname(target))
  } catch (err: unknown) {
    if (isNotFoundError(err) || (isNodeError(err) && err.code === 'ENOTDIR')) return false
    throw err
  }
}

/** Commit what was found, with its list, unless this very tree was copied for this very tip. */
async function copyFound(
  git: SimpleGit,
  { branch, tip }: InterruptedRebase,
  { found, files, matched }: RecoveryPlan,
  messageFile: string,
): Promise<void> {
  const refs = (await git.raw(['for-each-ref', '--format=%(refname)', RECOVERED_REFS])).split('\n')
  let ref = refs.find((each) => each.endsWith(`-${found}-${tip}`))
  if (ref === undefined) {
    const at = new Date().toISOString()
    const text = recoveredCopyMessage({ at, ...files, matched: matched.length })
    await fs.writeFile(messageFile, text)
    const head = await objectAt(git, 'HEAD^{commit}')
    const parents = [...new Set([tip, ...(head === null ? [] : [head])])].flatMap((p) => ['-p', p])
    const commit = await git.raw(['commit-tree', ...parents, '-F', messageFile, found])
    ref = `${RECOVERED_REFS}${at.replace(/\D/g, '')}-${found}-${tip}`
    await git.raw(['update-ref', ref, commit.trim()])
  }
  workerLogWarn(`  ${branch}: every file as the interrupted rebase left it is in ${ref}`)
}

function logPlan(branch: string, files: RecoveryPlan['files'], matched: readonly string[]): void {
  const log = (what: string, paths: readonly string[]) => {
    for (const some of chunked(paths)) {
      const names = some.map(escapeForLog).join(', ')
      workerLogWarn(`  ${branch}: ${some.length} file(s) ${what}: ${names}`)
    }
  }
  log('put back, though they matched no version git had', files.changed)
  log('put back, deleted since the rebase stopped', files.deleted)
  log('put back, deleted by git or by a person', files.unclear)
  log('put back, as git had left them', matched)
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
      throw new Error(`.git/${name} is a symbolic link, or is reached through one`)
    }
    const stats = await fs.lstat(file).catch((err: unknown) => {
      if (isNotFoundError(err)) return null
      throw err
    })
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

const isCommitId = (value: unknown): value is string =>
  typeof value === 'string' && COMMIT_ID.test(value)

/** The object `rev` names, or null. */
async function objectAt(git: SimpleGit, rev: string): Promise<string | null> {
  const args = ['rev-parse', '--verify', '--quiet', '--end-of-options', rev]
  return (await git.raw(args).catch(() => '')).trim() || null
}

interface TreeChange {
  file: string
  /** Mode and blob on each side, or empty for no file. */
  from: string
  to: string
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

const isInside = (file: string, directory: string) => file.startsWith(`${directory}/`)

function* chunked<T>(items: readonly T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += PATHS_PER_COMMAND) {
    yield items.slice(i, i + PATHS_PER_COMMAND)
  }
}
