/**
 * Recovering a clone whose rebase a killed worker left (rebase-recovery.ts), with real git in real
 * clones. Every case drives a whole worker cycle, against a GitHub that is down, or the rebase loop.
 */
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit, type SimpleGit } from 'simple-git'

import { BranchMetadataFileManager } from '../branch-metadata'
import { readContentIndexGeneration } from '../content-index-generation'
import { initTestRepo, mockConsole, useLocalGitHubGateway, type MockConsole } from '../test-utils'
import { scanBranchHealth } from '../branch-health'
import { listRecoveredCopies, type RecoveredCopy } from '../recovered-copies'
import type { BranchStatus } from '../types'
import { withContentWriteLock } from '../utils/content-write-lock'
import { filePathExists } from '../utils/fs'
import { isRebaseInProgress } from '../utils/git'
import { CmsWorker } from './cms-worker'
import {
  LEFTOVER_GIT_LOCK_MS,
  readRebaseMarker,
  recoverWorkingTree,
  sortDifferences,
  writeRebaseMarker,
} from './rebase-recovery'
import { sharedRepoGit } from './shared-repo-git'

/** Told of each git command the worker runs in a clone, before it runs. */
const gitHook = vi.hoisted(() => ({
  before: undefined as ((args: string[]) => void | Promise<void>) | undefined,
}))

vi.mock('./shared-repo-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared-repo-git')>()
  return {
    ...actual,
    sharedRepoGit: (...params: Parameters<typeof actual.sharedRepoGit>) => {
      const made = actual.sharedRepoGit(...params)
      const raw = made.raw.bind(made) as (args: string[]) => Promise<string>
      return Object.assign(made, {
        raw: async (args: string[]) => {
          await gitHook.before?.(args)
          return raw(args)
        },
      })
    },
  }
})

const BRANCH = 'my-feature'
/** Both sides edit it, so a replay stops there. */
const CONTESTED = 'content/contested.json'
/** Only the base edits it. */
const BASE_EDITED = 'content/base-edited.json'
/** Only the branch edits it, in the commit that also edits {@link CONTESTED}. */
const BRANCH_EDITED = 'content/branch-edited.json'
/** Neither side edits it. */
const UNTOUCHED = 'content/untouched.json'
/** Neither side edits it, and its name carries a content ID. */
const ENTRY = 'content/post.old.aB3cD4eF5gH6.json'
/** The base deletes it. */
const BASE_DELETED = 'content/base-deleted.json'
/** The base deletes it, and ignores its name from then on. */
const THEN_IGNORED = 'content/then-ignored.gen'
/** Only the base has these: a file, a link, and a file its .gitignore excludes. */
const BASE_ADDED = 'content/added/base-added.json'
const BASE_LINK = 'content/base-link'
const BASE_IGNORED = 'content/base.gen'
/** The base renames it while the branch edits it. */
const SLUG_OLD = 'content/page.old.bC4dE5fG6hJ7.json'
const SLUG_NEW = 'content/page.new.bC4dE5fG6hJ7.json'
/** The branch adds it before the commit that conflicts, and deletes it after. */
const PASSING = 'content/passing.json'
/** A file the base replaces with a directory. */
const FILE_THEN_DIRECTORY = 'content/section'
/** Only the branch can have it, alone in its folder. */
const ENTRY_IN_FOLDER = 'content/folder/entry.json'
/** A submodule, never populated, that the base removes. */
const SUBMODULE = 'vendor'

let tmpDir: string
let clone: string
let git: SimpleGit
let tip: string
let consoleSpy: MockConsole

const inClone = (file: string) => path.join(clone, file)
const gitFile = (file: string) => path.join(clone, '.git', file)
const text = (value: string) => `{\n  "title": "${value}"\n}\n`
const read = (file: string) => fs.readFile(inClone(file), 'utf8')
const sha = async (rev: string) => (await git.revparse([rev])).trim()
const long = (last: string) =>
  `${Array.from({ length: 9 }, (_, i) => `"${i}"`).join('\n')}\n${last}\n`
const isOld = async (file: string, ageMs = LEFTOVER_GIT_LOCK_MS + 60_000) => {
  const at = new Date(Date.now() - ageMs)
  await fs.utimes(file, at, at)
}
const recordedFailure = async () =>
  (await BranchMetadataFileManager.loadOnly(clone))?.branch.rebaseFailure?.message
const save = (file: string, value: string) =>
  withContentWriteLock(clone, (lease) => lease.writeFile(inClone(file), text(value)))

async function writeAll(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, value] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text(value))
  }
}

beforeEach(async () => {
  consoleSpy = mockConsole()
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-rebase-recovery-'))
  const remote = path.join(tmpDir, 'remote.git')
  const upstream = path.join(tmpDir, 'upstream')
  clone = path.join(tmpDir, 'content-branches', BRANCH)

  await fs.mkdir(upstream)
  const base = await initTestRepo(upstream)
  await base.raw(['branch', '-M', 'main'])
  await writeAll(upstream, {
    [CONTESTED]: 'fork',
    [BASE_EDITED]: 'fork',
    [BRANCH_EDITED]: 'fork',
    [UNTOUCHED]: 'fork',
    [ENTRY]: 'fork',
    [BASE_DELETED]: 'fork',
    [THEN_IGNORED]: 'fork',
    [FILE_THEN_DIRECTORY]: 'fork',
  })
  await fs.writeFile(path.join(upstream, SLUG_OLD), long('fork'))
  await base.add(['.'])
  await base.commit('seed')
  const seed = (await base.revparse(['HEAD'])).trim()
  await base.raw(['update-index', '--add', '--cacheinfo', `160000,${seed},${SUBMODULE}`])
  await base.commit('fork')
  await simpleGit().raw(['clone', '-q', '--bare', upstream, remote])

  await fs.mkdir(path.dirname(clone))
  await simpleGit().clone(remote, clone)
  git = simpleGit({ baseDir: clone, unsafe: { allowUnsafeEditor: true } })
  await git.addConfig('user.name', 'Test Bot')
  await git.addConfig('user.email', 'test@canopycms.test')
  await fs.appendFile(gitFile('info/exclude'), '\n.canopy-meta/\n')
  await git.checkoutLocalBranch(BRANCH)
  await writeAll(clone, { [PASSING]: 'passing' })
  await fs.writeFile(inClone(SLUG_OLD), long('branch'))
  await git.add(['.'])
  await git.commit('branch edits a page')
  await writeAll(clone, { [CONTESTED]: 'branch', [BRANCH_EDITED]: 'branch' })
  await git.commit('branch edits', ['-a'])
  await git.rm([PASSING])
  await git.commit('branch deletes')
  tip = await sha('HEAD')

  await base.raw(['rm', '-q', FILE_THEN_DIRECTORY, BASE_DELETED, THEN_IGNORED])
  await base.raw(['rm', '-q', '--cached', SUBMODULE])
  await fs.rm(path.join(upstream, SUBMODULE), { recursive: true, force: true })
  await writeAll(upstream, {
    [CONTESTED]: 'base',
    [BASE_EDITED]: 'base',
    [BASE_ADDED]: 'base',
    [`${FILE_THEN_DIRECTORY}/inside.json`]: 'base',
  })
  await fs.symlink('untouched.json', path.join(upstream, BASE_LINK))
  await fs.writeFile(path.join(upstream, '.gitignore'), '*.gen\n')
  await fs.writeFile(path.join(upstream, BASE_IGNORED), 'generated\n')
  await base.raw(['mv', SLUG_OLD, SLUG_NEW])
  await base.add(['.'])
  await base.raw(['add', '-f', BASE_IGNORED])
  await base.commit('base edits')
  await base.raw(['push', '-q', remote, 'main'])
  await git.fetch('origin')
  await setStatus('editing')
})

afterEach(async () => {
  gitHook.before = undefined
  vi.restoreAllMocks()
  consoleSpy.restore()
  await fs.rm(tmpDir, { recursive: true, force: true })
})

/** The worker's marker, as it writes one before a rebase of the branch at `tip`. */
const mark = async () =>
  writeRebaseMarker(clone, { branch: BRANCH, tip, onto: await sha('origin/main') })

async function setStatus(status: BranchStatus): Promise<void> {
  await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
    branch: { name: BRANCH, status, access: {}, createdBy: 'test' },
  })
}

/** One cycle of a worker that cannot reach GitHub: it fails at the fetch. */
async function cycleWithGitHubDown(): Promise<void> {
  const worker = new CmsWorker({
    workspacePath: tmpDir,
    githubOwner: 'test-owner',
    githubRepo: 'test-repo',
    githubToken: 'fake-token',
    baseBranch: 'main',
  })
  useLocalGitHubGateway(worker, { remoteUrl: () => path.join(tmpDir, 'no-such-github.git') })
  ;(worker as unknown as { running: boolean }).running = true
  await expect(worker.syncGit()).rejects.toThrow()
}

/** A rebase stopped at the conflict in {@link CONTESTED}, as one killed there is. */
async function stopAtConflict(): Promise<void> {
  await git.rebase(['origin/main']).catch(() => {})
  expect(await isRebaseInProgress(clone)).toBe(true)
  expect(await read(CONTESTED)).toContain('<<<<<<<')
}

/** A rebase stopped between commits with a clean tree. */
async function stopBetweenCommits(): Promise<void> {
  const breakAfterFirst = `perl -pi -e '$_ .= "break\\n" if $. == 1'`
  await git
    .raw([
      '-c',
      `sequence.editor=${breakAfterFirst}`,
      'rebase',
      '-i',
      '-X',
      'theirs',
      'origin/main',
    ])
    .catch(() => {})
  expect(await isRebaseInProgress(clone)).toBe(true)
  expect((await git.status()).isClean()).toBe(true)
}

/** A rebase killed as it cleared up: the branch is at the replays, and `lost` state files are gone. */
async function finishButForClearingUp(lost: string[] = []): Promise<string> {
  await stopBetweenCommits()
  await fs.cp(gitFile('rebase-merge'), path.join(tmpDir, 'state'), {
    recursive: true,
    preserveTimestamps: true,
  })
  await git.raw(['-c', 'core.editor=true', 'rebase', '--continue'])
  await fs.rename(path.join(tmpDir, 'state'), gitFile('rebase-merge'))
  for (const name of lost) await fs.rm(gitFile(`rebase-merge/${name}`))
  const rebased = await sha(BRANCH)
  expect(rebased).not.toBe(tip)
  return rebased
}

/** Kill a real rebase's process group while it checks the base out, so it holds index.lock. */
async function killMidCheckout(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
  const reached = path.join(tmpDir, 'reached')
  await fs.rm(reached, { force: true })
  // git runs a smudge filter under index.lock, once it has written the files that sort before.
  await fs.writeFile(gitFile('info/attributes'), `${CONTESTED} filter=stall\n`)
  const rebase = spawn(
    'git',
    ['-c', `filter.stall.smudge=touch '${reached}'; sleep 60`, 'rebase', 'origin/main'],
    { cwd: clone, stdio: 'ignore', detached: true },
  )
  const exited = new Promise((resolve) => rebase.on('exit', resolve))
  await vi.waitFor(async () => expect(await filePathExists(reached)).toBe(true), 20_000)
  if (rebase.pid === undefined) throw new Error('git did not start')
  process.kill(-rebase.pid, signal)
  await exited
  await fs.rm(gitFile('info/attributes'))
  expect(await isRebaseInProgress(clone)).toBe(true)
  // Git deletes its lock on a signal it can catch.
  expect(await filePathExists(gitFile('index.lock'))).toBe(signal === 'SIGKILL')
}

/** The clone is on its branch at `at`, holding exactly its files, and takes saves. */
async function expectRecovered(at = tip): Promise<void> {
  expect(await filePathExists(gitFile('canopy-recovery'))).toBe(false)
  expect(await isRebaseInProgress(clone)).toBe(false)
  expect((await git.raw(['symbolic-ref', 'HEAD'])).trim()).toBe(`refs/heads/${BRANCH}`)
  expect(await sha('HEAD')).toBe(at)
  expect((await git.status()).files).toEqual([])
  if (at === tip) {
    for (const file of [BASE_LINK, BASE_IGNORED, BASE_ADDED, SLUG_NEW, PASSING]) {
      await expect(fs.lstat(inClone(file)), file).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect((await fs.stat(inClone(SUBMODULE))).isDirectory()).toBe(true)
  }
  expect(await recordedFailure()).toBeUndefined()
  await save(UNTOUCHED, 'saved after')
}

/** The rebase loop alone, as a cycle that reached GitHub runs it, with `tip` there if given. */
async function rebaseLoop(gitHub?: { tip?: string; octokit?: object }) {
  const worker = new CmsWorker({
    workspacePath: tmpDir,
    githubOwner: 'test-owner',
    githubRepo: 'test-repo',
    githubToken: 'fake-token',
    baseBranch: 'main',
  })
  if (gitHub?.octokit) useLocalGitHubGateway(worker, { octokit: gitHub.octokit })
  const internals = worker as unknown as {
    rebaseActiveBranches(
      policy?: undefined,
      gitHub?: object,
    ): Promise<{
      failed: { error: string }[]
      rebased: string[]
      skippedLocked: string[]
    }>
  }
  const tips = new Map(gitHub?.tip === undefined ? [] : [[BRANCH, gitHub.tip]])
  return internals.rebaseActiveBranches(undefined, gitHub && { tips, fetchedAt: Date.now() })
}

const remotePath = () => path.join(tmpDir, 'remote.git')
const publish = () => git.raw(['push', '-q', remotePath(), BRANCH])
const published = async () =>
  (await simpleGit(remotePath()).raw(['rev-parse', `refs/heads/${BRANCH}`])).trim()
const copies = () => listRecoveredCopies(clone, git)
async function onlyCopy(): Promise<RecoveredCopy> {
  const all = await copies()
  expect(all).toHaveLength(1)
  return all[0]
}
const inCopy = (copy: RecoveredCopy, file: string) => git.raw(['show', `${copy.ref}:${file}`])

describe('recovering from an interrupted rebase', () => {
  it('waits out a fresh index.lock, saying why, then recovers from the kill', async () => {
    await killMidCheckout()
    expect(await filePathExists(inClone(BASE_ADDED))).toBe(true)
    await expect(git.rebase(['--abort'])).rejects.toThrow(/index\.lock/)

    await cycleWithGitHubDown()
    expect(await recordedFailure()).toMatch(/\.git\/index\.lock is too new/)
    expect(await filePathExists(gitFile('index.lock'))).toBe(true)
    expect(await filePathExists(inClone(BASE_ADDED))).toBe(true)
    expect(await copies()).toEqual([])

    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    await expectRecovered()
  }, 30_000)

  it.each(['editing', 'submitted', 'approved', 'archived'] as const)(
    'recovers a branch that is %s',
    async (status) => {
      await mark()
      await stopAtConflict()
      await setStatus(status)
      const before = await readContentIndexGeneration(clone)

      await cycleWithGitHubDown()

      await expectRecovered()
      expect(await readContentIndexGeneration(clone)).not.toBe(before)
    },
  )

  it('deletes every lock file a rebase takes', async () => {
    await stopAtConflict()
    const locks = ['index', 'HEAD', 'ORIG_HEAD', 'AUTO_MERGE', 'REBASE_HEAD', 'packed-refs']
    for (const name of [...locks, `refs/heads/${BRANCH}`]) {
      await fs.writeFile(gitFile(`${name}.lock`), '')
      await isOld(gitFile(`${name}.lock`))
    }
    await cycleWithGitHubDown()
    await expectRecovered()
    for (const name of [...locks, `refs/heads/${BRANCH}`]) {
      expect(await filePathExists(gitFile(`${name}.lock`)), name).toBe(false)
    }
  })

  it('leaves nothing of the replay for the next commit to pick up', async () => {
    await stopAtConflict()
    await cycleWithGitHubDown()
    for (const name of ['CHERRY_PICK_HEAD', 'MERGE_MSG', 'rebase-merge']) {
      expect(await filePathExists(gitFile(name)), name).toBe(false)
    }
  })

  it('never moves the branch, wherever it stands', async () => {
    await stopAtConflict()
    // What a version that did not refuse it could do: check the branch out and commit.
    await git.raw(['update-ref', `refs/heads/${BRANCH}`, await sha(`${BRANCH}~1`)])
    const at = await sha(BRANCH)
    await cycleWithGitHubDown()
    expect(await sha(BRANCH)).toBe(at)
    expect(await sha('HEAD')).toBe(at)
    expect((await git.status()).isClean()).toBe(true)
  })

  it.each([[[]], [['head-name']], [['orig-head', 'onto', 'head-name']]])(
    'stays at the rebased commit when git died clearing up, with %j gone',
    async (lost) => {
      await mark()
      const rebased = await finishButForClearingUp(lost)
      await cycleWithGitHubDown()
      await expectRecovered(rebased)
      expect(await copies()).toEqual([])
    },
  )

  it("goes by git's record where a version left no marker, and writes one", async () => {
    await stopAtConflict()
    expect(await readRebaseMarker(clone)).toBeNull()
    await cycleWithGitHubDown()
    await expectRecovered()
    expect(await readRebaseMarker(clone)).toEqual({
      branch: BRANCH,
      tip,
      onto: await sha('origin/main'),
    })
    await rebaseLoop()
    expect(await readRebaseMarker(clone)).toBeNull()
  })

  it('still notices a merge on GitHub while a branch in review cannot be recovered', async () => {
    await stopAtConflict()
    await fs.writeFile(gitFile('index.lock'), '')
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
      branch: { status: 'submitted', pullRequestNumber: 7 },
    })
    const data = { node_id: 'PR', state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' }
    const [head, base] = [BRANCH, 'main'].map((ref) => ({ ref, sha: tip, repo: { id: 1 } }))
    const get = vi.fn().mockResolvedValue({ data: { ...data, head, base } })
    await rebaseLoop({ octokit: { pulls: { get } } })
    expect(await isRebaseInProgress(clone)).toBe(true)
    expect((await BranchMetadataFileManager.loadOnly(clone))?.branch.status).toBe('archived')
  })

  it('changes nothing for a rebase of another branch', async () => {
    await stopAtConflict()
    await fs.writeFile(gitFile('rebase-merge/head-name'), 'refs/heads/other\u001b[2J\n')
    await cycleWithGitHubDown()
    expect(await recordedFailure()).toMatch(/of other\\x1b\[2J, which is not this clone's/)
    expect(await read(CONTESTED)).toContain('<<<<<<<')
  })
})

describe('what was saved before the recovery', () => {
  it('goes to a copy that names it, readable, while a new entry stays', async () => {
    await stopAtConflict()
    await save(UNTOUCHED, 'saved')
    await save(CONTESTED, 'saved over the markers')
    await save(BASE_ADDED, 'saved over the base')
    await save('content/brand-new.json', 'new')
    await fs.rm(inClone(ENTRY))

    await cycleWithGitHubDown()

    const copy = await onlyCopy()
    expect([...copy.changed].sort()).toEqual([BASE_ADDED, CONTESTED, UNTOUCHED].sort())
    expect(copy.deleted).toEqual([ENTRY])
    expect(copy.unclear).toEqual([])
    expect(copy.matched).toBeGreaterThan(0)
    expect(await inCopy(copy, UNTOUCHED)).toBe(text('saved'))
    expect(await inCopy(copy, CONTESTED)).toBe(text('saved over the markers'))
    expect(await inCopy(copy, BASE_ADDED)).toBe(text('saved over the base'))
    expect(await read(UNTOUCHED)).toBe(text('fork'))
    expect(await read(ENTRY)).toBe(text('fork'))
    expect(await filePathExists(inClone(BASE_ADDED))).toBe(false)
    expect((await git.status()).files.map((f) => f.path)).toEqual(['content/brand-new.json'])
  })

  it('is listed by nothing when nobody saved, markers and merged files being git’s', async () => {
    await stopAtConflict()
    await cycleWithGitHubDown()
    const copy = await onlyCopy()
    expect({ ...copy, ref: '', at: '', matched: 0 }).toEqual({
      ref: '',
      at: '',
      changed: [],
      deleted: [],
      unclear: [],
      matched: 0,
    })
  })

  it('lists the deletion of an entry only the base has, which the next sync brings back', async () => {
    await stopAtConflict()
    await fs.rm(inClone(BASE_ADDED))
    await save(BASE_ADDED.replace('.json', '-renamed.json'), 'renamed')
    await cycleWithGitHubDown()
    expect((await onlyCopy()).deleted).toEqual([BASE_ADDED])
    expect((await onlyCopy()).changed).toEqual([])
  })

  it('lists the deletion of an entry only the branch has', async () => {
    await writeAll(clone, { 'content/ours.json': 'ours', 'content/zz.json': 'zz' })
    await git.add(['.'])
    await git.commit('branch adds')
    tip = await sha('HEAD')
    // Every commit but the last is replayed, so git's index has the entry.
    await git
      .raw([
        '-c',
        `sequence.editor=perl -pi -e '$_ .= "break\\n" if eof'`,
        'rebase',
        '-i',
        '-X',
        'theirs',
        'origin/main',
      ])
      .catch(() => {})
    await fs.rm(inClone('content/ours.json'))
    await cycleWithGitHubDown()
    expect((await onlyCopy()).deleted).toEqual(['content/ours.json'])
    expect(await read('content/ours.json')).toBe(text('ours'))
  })

  it('says which deletions it cannot tell from those of git’s first checkout', async () => {
    await killMidCheckout()
    // Git has removed what the base lacks already; the base has this one.
    await fs.rm(inClone(UNTOUCHED))
    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    const copy = await onlyCopy()
    expect(copy.deleted).toContain(UNTOUCHED)
    expect(copy.unclear).toContain(BASE_DELETED)
    expect(await read(UNTOUCHED)).toBe(text('fork'))
    expect(await read(BASE_DELETED)).toBe(text('fork'))
  }, 30_000)

  it('is copied though its size and time are those git last saw', async () => {
    await stopAtConflict()
    // By the file's own time alone, as where a filesystem's change time is too coarse to help.
    await git.raw(['config', 'core.trustctime', 'false'])
    const old = new Date(Date.now() - 60_000)
    await fs.utimes(inClone(UNTOUCHED), old, old)
    await git.raw(['update-index', '--refresh']).catch(() => {})
    await fs.writeFile(inClone(UNTOUCHED), text('KROF'))
    await fs.utimes(inClone(UNTOUCHED), old, old)
    expect(await git.raw(['diff', '--name-only', '--', UNTOUCHED])).toBe('')
    // Not through a cycle, whose config check refuses the setting above.
    await recoverWorkingTree(sharedRepoGit(clone, 'worktree'), clone, async () => true)
    expect((await onlyCopy()).changed).toEqual([UNTOUCHED])
  })

  it('is copied where the base ignores the file', async () => {
    await stopAtConflict()
    await save(THEN_IGNORED, 'saved')
    await cycleWithGitHubDown()
    expect((await onlyCopy()).changed).toEqual([THEN_IGNORED])
    expect(await read(THEN_IGNORED)).toBe(text('fork'))
  })

  it('goes to the copy where the branch has a file for its directory', async () => {
    await stopAtConflict()
    const inside = `${FILE_THEN_DIRECTORY}/new.json`
    await save(inside, 'saved')
    await cycleWithGitHubDown()
    const copy = await onlyCopy()
    expect(copy.changed).toEqual([inside])
    expect(await inCopy(copy, inside)).toBe(text('saved'))
    await expectRecovered()
  })

  it.each([
    ['a directory of them where the branch has a file', FILE_THEN_DIRECTORY, 'deep/x.gen'],
    ['one where the branch has a directory', path.dirname(ENTRY_IN_FOLDER), ''],
  ])('goes to the copy though git ignores it: %s', async (_, place, inside) => {
    await writeAll(clone, { [ENTRY_IN_FOLDER]: 'ours' })
    await git.add(['.'])
    await git.commit('an entry in a folder of its own')
    tip = await sha('HEAD')
    await stopAtConflict()
    await fs.appendFile(gitFile('info/exclude'), `*.gen\n/${place}\n`)
    await fs.rm(inClone(place), { recursive: true, force: true })
    const file = path.posix.join(place, inside)
    await writeAll(clone, { [file]: 'ignored' })

    await cycleWithGitHubDown()

    const copy = await onlyCopy()
    expect(copy.changed).toEqual([file])
    expect(await inCopy(copy, file)).toBe(text('ignored'))
    expect(await sha('HEAD')).toBe(tip)
    expect((await git.status()).files).toEqual([])
  })

  it('keeps a file saved with other line endings, as git stores it', async () => {
    await stopAtConflict()
    await fs.appendFile(gitFile('info/attributes'), '*.json text eol=crlf\n')
    await fs.writeFile(inClone(UNTOUCHED), 'one\r\ntwo\r\n')
    await cycleWithGitHubDown()
    const copy = await onlyCopy()
    expect(copy.changed).toContain(UNTOUCHED)
    expect(await inCopy(copy, UNTOUCHED)).toBe('one\ntwo\n')
  })

  it('leaves canopycms’s own state alone, though the branch has some committed', async () => {
    const [committed, live] = ['.canopy-meta/notes.json', '.canopy-meta/other.json']
    await fs.writeFile(inClone(committed), 'committed')
    await git.raw(['add', '-f', committed])
    await git.commit('an adopter commits its state')
    tip = await sha('HEAD')
    await stopAtConflict()
    await fs.writeFile(inClone(committed), 'live')
    await fs.writeFile(inClone(live), 'live')
    await cycleWithGitHubDown()
    expect(await sha('HEAD')).toBe(tip)
    expect([await read(committed), await read(live)]).toEqual(['live', 'live'])
    const copy = await onlyCopy()
    expect(copy.changed).toEqual([])
    expect(await git.raw(['ls-tree', '-r', '--name-only', copy.ref, '--', '.canopy-meta'])).toBe('')
  })

  it('leaves its state alone where both the base and the branch have it committed', async () => {
    const notes = '.canopy-meta/notes.json'
    const upstream = path.join(tmpDir, 'upstream')
    for (const root of [upstream, clone]) {
      await fs.mkdir(path.join(root, '.canopy-meta'), { recursive: true })
      await fs.writeFile(path.join(root, notes), 'committed')
      await simpleGit(root).raw(['add', '-f', notes])
      await simpleGit(root).commit('an adopter commits its state')
    }
    tip = await sha('HEAD')
    await simpleGit(upstream).raw(['push', '-q', remotePath(), 'main'])
    await git.fetch('origin')
    await stopAtConflict()
    expect(await git.raw(['ls-files', '--', notes])).not.toBe('')
    await fs.writeFile(inClone(notes), 'live')
    await cycleWithGitHubDown()
    expect(await sha('HEAD')).toBe(tip)
    expect(await read(notes)).toBe('live')
    const { ref } = await onlyCopy()
    expect(await git.raw(['ls-tree', '-r', '--name-only', ref, '--', '.canopy-meta'])).toBe('')
  })

  it('does not keep a file of a commit git was cut off replaying', async () => {
    const passing = 'content/passing-later.json'
    await writeAll(clone, { [passing]: 'passing' })
    await git.add(['.'])
    await git.commit('adds it')
    await git.rm([passing])
    await git.commit('removes it')
    tip = await sha('HEAD')
    await stopAtConflict()
    // Git writes a commit's files before its index: neither that nor HEAD knows of this one yet.
    await writeAll(clone, { [passing]: 'passing' })
    await cycleWithGitHubDown()
    expect(await filePathExists(inClone(passing))).toBe(false)
    expect((await onlyCopy()).changed).toEqual([])
    await expectRecovered()
  })

  it('stops, naming it, at a path git cannot read', async () => {
    await stopAtConflict()
    await fs.mkdir(inClone('content/nested'))
    await simpleGit(inClone('content/nested')).init()
    await cycleWithGitHubDown()
    expect(await recordedFailure()).toMatch(/content\/nested/)
    expect(await read(CONTESTED)).toContain('<<<<<<<')
    await fs.rm(inClone('content/nested'), { recursive: true })
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it.each(['.', 'deeper'])('stops, naming it, at a repository in the way, in %s', async (at) => {
    await stopAtConflict()
    await fs.rm(inClone(FILE_THEN_DIRECTORY), { recursive: true })
    await writeAll(clone, { [`${FILE_THEN_DIRECTORY}/${at}/mine.json`]: 'mine' })
    const nested = await initTestRepo(path.join(inClone(FILE_THEN_DIRECTORY), at))
    await nested.add(['.'])
    await nested.commit('theirs')
    await cycleWithGitHubDown()
    expect(await recordedFailure()).toMatch(/content\/section has a git repository in it/)
    expect(await read(`${FILE_THEN_DIRECTORY}/${at}/mine.json`)).toBe(text('mine'))
    await fs.rm(inClone(FILE_THEN_DIRECTORY), { recursive: true })
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it('stops, naming it, at a repository just where the branch has a file', async () => {
    await stopAtConflict()
    await fs.rm(inClone(UNTOUCHED))
    await writeAll(clone, { [`${UNTOUCHED}/mine.json`]: 'mine' })
    const nested = await initTestRepo(inClone(UNTOUCHED))
    await nested.add(['.'])
    await nested.commit('theirs')
    await cycleWithGitHubDown()
    expect(await recordedFailure()).toMatch(/untouched\.json (is a git repository|has a git)/)
    expect(await read(`${UNTOUCHED}/mine.json`)).toBe(text('mine'))
  })

  it('lists the deletion of a base entry after an earlier recovery too, if less surely', async () => {
    const other = BASE_ADDED.replace('base-added', 'base-other')
    const upstream = simpleGit(path.join(tmpDir, 'upstream'))
    await writeAll(path.join(tmpDir, 'upstream'), { [other]: 'base' })
    await upstream.add(['.'])
    await upstream.commit('another')
    await upstream.raw(['push', '-q', remotePath(), 'main'])
    await git.fetch('origin')
    for (const listed of ['deleted', 'unclear'] as const) {
      await stopAtConflict()
      await fs.rm(inClone(BASE_ADDED))
      // Else its tree would be the first one's again.
      await save(UNTOUCHED, listed)
      await cycleWithGitHubDown()
      const newest = (await copies()).at(-1)
      expect(newest?.[listed]).toEqual([BASE_ADDED])
    }
  })

  it('is not made up in a sparse clone whose recovery was cut off after the tree', async () => {
    const root = path.join(tmpDir, 'upstream')
    await writeAll(root, { 'src/new.ts': 'code' })
    await simpleGit(root).raw(['add', '.'])
    await simpleGit(root).commit('code outside the cone')
    await simpleGit(root).raw(['push', '-q', remotePath(), 'main'])
    await git.fetch('origin')
    await git.raw(['sparse-checkout', 'set', 'content'])
    await stopAtConflict()
    gitHook.before = (args) => {
      if (args[0] === 'symbolic-ref') throw new Error('cut off')
    }
    await cycleWithGitHubDown()
    expect(await filePathExists(inClone(BASE_ADDED))).toBe(false)
    gitHook.before = undefined
    await cycleWithGitHubDown()
    expect(await isRebaseInProgress(clone)).toBe(false)
    const listed = (await copies()).flatMap(({ deleted, unclear }) => [...deleted, ...unclear])
    expect(listed).toEqual([])
  })

  it('cannot tell deletions of base entries from those of an abort killed under its lock', async () => {
    await stopAtConflict()
    await fs.rm(inClone(BASE_ADDED))
    await fs.writeFile(gitFile('index.lock'), '')
    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    const copy = await onlyCopy()
    expect([copy.deleted, copy.unclear]).toEqual([[], [BASE_ADDED]])
  })

  it('is not taken for copied on the word of a planted ref', async () => {
    await stopAtConflict()
    await save(UNTOUCHED, 'saved')
    gitHook.before = async (args) => {
      if (args[0] !== 'commit-tree') return
      gitHook.before = undefined
      const found = args[args.length - 1]
      // Next time there are refs of the right name at another tree, one with a list as ours has it,
      // and one that no shell should see.
      const at = new Date().toISOString()
      const list = JSON.stringify({ at, changed: [], deleted: [], unclear: [], matched: 0 })
      const planted = await git.raw(['commit-tree', '-m', `x\n\n${list}`, `${tip}^{tree}`])
      for (const [time, commit] of [
        ['1', planted.trim()],
        ['$(id)', tip],
      ]) {
        await git.raw(['update-ref', `refs/canopy/recovered/${time}-${found}-${tip}`, commit])
      }
      throw new Error('cut off')
    }
    await cycleWithGitHubDown()
    await cycleWithGitHubDown()
    const [, copy] = await copies()
    expect(await inCopy(copy, UNTOUCHED)).toBe(text('saved'))
    expect(JSON.stringify(consoleSpy.all())).not.toContain('$(id)')
  })

  it('is not followed through a link put in its directory’s place', async () => {
    await stopAtConflict()
    const outside = path.join(tmpDir, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'base-added.json'), 'outside')
    await fs.rm(inClone('content/added'), { recursive: true })
    await fs.symlink(outside, inClone('content/added'))
    await cycleWithGitHubDown()
    expect(await fs.readFile(path.join(outside, 'base-added.json'), 'utf8')).toBe('outside')
    expect(await sha('HEAD')).toBe(tip)
    expect(await recordedFailure()).toBeUndefined()
  })
})

describe("git's index", () => {
  it('can be missing', async () => {
    await stopAtConflict()
    await save(UNTOUCHED, 'saved')
    await fs.rm(gitFile('index'))
    await cycleWithGitHubDown()
    expect((await onlyCopy()).changed).toContain(UNTOUCHED)
    await expectRecovered()
  })

  it('stops the recovery when it is unreadable, and the remedy System health shows works', async () => {
    await stopAtConflict()
    await save(UNTOUCHED, 'saved')
    await setStatus('archived')
    await fs.writeFile(gitFile('index'), 'not an index')
    await cycleWithGitHubDown()
    expect(await read(CONTESTED)).toContain('<<<<<<<')
    const [shown] = await scanBranchHealth(path.dirname(clone), { baseBranchName: 'main' })
    // Both are what the panel needs to show the reason, whatever the branch's status.
    expect(shown.rebaseInProgress).toBe(true)
    expect(shown.branch?.rebaseFailure?.message).toMatch(/could not list its index/)

    const [, remedy] = /: (rm '[^']+')\. /.exec(shown.branch?.rebaseFailure?.message ?? '') ?? []
    await promisify(execFile)('sh', ['-c', remedy])
    await cycleWithGitHubDown()
    expect((await onlyCopy()).changed).toContain(UNTOUCHED)
    await expectRecovered()
  })

  it('can be a sparse clone’s, where a new file outside the cone stays', async () => {
    await writeAll(clone, { 'ours/in.json': 'ours', 'far/out.json': 'ours' })
    await git.add(['.'])
    await git.commit('more folders')
    tip = await sha('HEAD')
    await git.raw(['sparse-checkout', 'set', 'content', 'ours'])
    expect(await filePathExists(inClone('far/out.json'))).toBe(false)
    await stopAtConflict()
    await writeAll(clone, { 'elsewhere/new.json': 'outside', 'content/new.json': 'inside' })

    await cycleWithGitHubDown()

    expect(await recordedFailure()).toBeUndefined()
    expect(await sha('HEAD')).toBe(tip)
    expect(await read('elsewhere/new.json')).toBe(text('outside'))
    expect(await read('content/new.json')).toBe(text('inside'))
    // Written where the base lacks it: on disk and clean is as good as left out.
    expect(await read('far/out.json')).toBe(text('ours'))
    expect((await onlyCopy()).deleted).toEqual([])
    expect((await git.status(['-uall'])).files.map((f) => f.path)).toEqual([
      'content/new.json',
      'elsewhere/new.json',
    ])
  })
})

describe('a file on disk outside a sparse clone’s cone', () => {
  it('stays, so that the next commit does not delete it', async () => {
    await writeAll(clone, { 'far/out.json': 'ours' })
    await git.add(['.'])
    await git.commit('another folder')
    tip = await sha('HEAD')
    await git.raw(['sparse-checkout', 'set', 'content'])
    // As a cone change that was cut off leaves it: there, and not marked as left out.
    await writeAll(clone, { 'far/out.json': 'ours' })
    await git.raw(['update-index', '--no-skip-worktree', 'far/out.json'])
    await stopAtConflict()
    await cycleWithGitHubDown()
    expect(await sha('HEAD')).toBe(tip)
    expect(await read('far/out.json')).toBe(text('ours'))
    expect((await git.status()).files).toEqual([])
  })
})

describe('a recovery that is itself cut off', () => {
  it('finishes on a later run, whichever step it reached, and lists every save', async () => {
    let commands = 0
    for (let stopAt = 1; ; stopAt++) {
      await git.raw(['rebase', '--abort']).catch(() => {})
      await git.raw(['checkout', '-q', '-f', BRANCH])
      await git.clean('f', ['-d'])
      for (const { ref } of await copies()) await git.raw(['update-ref', '-d', ref])
      await stopAtConflict()
      await save(UNTOUCHED, 'saved')

      commands = 0
      gitHook.before = () => {
        if (++commands >= stopAt) throw new Error('cut off')
      }
      await cycleWithGitHubDown()
      gitHook.before = undefined
      const finished = commands < stopAt

      await cycleWithGitHubDown()
      const holding = (await copies()).filter((copy) => copy.changed.includes(UNTOUCHED))
      expect((await copies()).flatMap(({ deleted, unclear }) => [...deleted, ...unclear])).toEqual(
        [],
      )
      expect(holding, `cut off at command ${stopAt}`).not.toEqual([])
      expect(await inCopy(holding[0], UNTOUCHED)).toBe(text('saved'))
      expect(await isRebaseInProgress(clone)).toBe(false)
      expect(await sha('HEAD')).toBe(tip)
      expect((await git.status()).isClean(), `cut off at command ${stopAt}`).toBe(true)
      if (finished) break
    }
    expect(commands).toBeGreaterThan(15)
  }, 120_000)

  it('changes no file while it cannot make the copy', async () => {
    await stopAtConflict()
    await save(UNTOUCHED, 'saved')
    gitHook.before = (args) => {
      if (args[0] === 'commit-tree') throw new Error('disk full')
    }
    await cycleWithGitHubDown()
    expect(await read(UNTOUCHED)).toBe(text('saved'))
    expect(await isRebaseInProgress(clone)).toBe(true)
    expect(await recordedFailure()).toMatch(/could not recover .*disk full/)
  })

  it('makes one copy of what does not change between runs', async () => {
    await stopAtConflict()
    await save(UNTOUCHED, 'saved')
    gitHook.before = (args) => {
      if (args[0] === 'read-tree' && args[1] === '-m') throw new Error('cut off')
    }
    await cycleWithGitHubDown()
    await cycleWithGitHubDown()
    await onlyCopy()
    await save(UNTOUCHED, 'saved again')
    gitHook.before = undefined
    await cycleWithGitHubDown()
    const all = await copies()
    expect(await Promise.all(all.map((copy) => inCopy(copy, UNTOUCHED)))).toEqual([
      text('saved'),
      text('saved again'),
    ])
  })

  it('leaves a file saved since the copy, for the next run', async () => {
    await stopAtConflict()
    gitHook.before = async (args) => {
      if (args[0] === 'read-tree' && args[1] === '-m') {
        await fs.writeFile(inClone(CONTESTED), text('saved late'))
      }
    }
    await cycleWithGitHubDown()
    gitHook.before = undefined
    expect(await read(CONTESTED)).toBe(text('saved late'))
    await cycleWithGitHubDown()
    expect((await copies()).flatMap((copy) => copy.changed)).toEqual([CONTESTED])
    await expectRecovered()
  })
})

describe('a rebase that finished before its worker died', () => {
  /** The branch at its replays with only the marker to say so, `remote.git` still at `tip`. */
  async function finished(): Promise<string> {
    await publish()
    await mark()
    const rebased = await finishButForClearingUp()
    await fs.rm(gitFile('rebase-merge'), { recursive: true })
    return rebased
  }

  it('is published, with saves made since left where they are', async () => {
    const rebased = await finished()
    await save(UNTOUCHED, 'saved')
    const before = await readContentIndexGeneration(clone)
    await rebaseLoop()
    expect(await readContentIndexGeneration(clone)).not.toBe(before)
    expect(await published()).toBe(rebased)
    expect(await read(UNTOUCHED)).toBe(text('saved'))
    expect(await copies()).toEqual([])
    expect(await readRebaseMarker(clone)).toBeNull()
    await git.commit('submit', ['-a'])
    await publish()
  })

  it('is published without a commit made on top, which no one has submitted', async () => {
    const rebased = await finished()
    await save(UNTOUCHED, 'saved')
    await git.commit('not submitted', ['-a'])
    await rebaseLoop()
    expect(await published()).toBe(rebased)
    expect(await sha(`${BRANCH}~1`)).toBe(rebased)
    await publish()
  })

  it('does not take back in the commits it replaced, which GitHub still has', async () => {
    const rebased = await finished()
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
      branch: { pushedToGitHubAt: new Date().toISOString(), lastGitHubTip: tip },
    })
    await simpleGit(remotePath()).raw(['update-ref', `refs/remotes/github/${BRANCH}`, tip])
    await rebaseLoop({ tip })
    expect(await sha(BRANCH)).toBe(rebased)
    expect(await published()).toBe(rebased)
  })

  it('is published when an earlier rewrite is still on its way to GitHub', async () => {
    await finished()
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
      branch: { historyRewrittenFrom: '1'.repeat(40), historyRewrittenTo: tip },
    })
    const rebased = await sha(BRANCH)
    await rebaseLoop()
    expect(await published()).toBe(rebased)
  })

  it('is left alone once remote.git has moved on, and the marker goes', async () => {
    await finished()
    const other = await sha('origin/main')
    await git.raw(['push', '-q', '-f', remotePath(), `${other}:refs/heads/${BRANCH}`])
    await rebaseLoop()
    expect(await readRebaseMarker(clone)).toBeNull()
    expect((await BranchMetadataFileManager.loadOnly(clone))?.branch.historyRewrittenFrom).toBe(
      undefined,
    )
  })

  it('takes nothing in while the push fails, then is published', async () => {
    const rebased = await finished()
    const lock = path.join(remotePath(), `refs/heads/${BRANCH}.lock`)
    await fs.writeFile(lock, '')
    const before = await readContentIndexGeneration(clone)
    const { failed } = await rebaseLoop()
    expect(await readContentIndexGeneration(clone)).not.toBe(before)
    expect(failed[0].error).toMatch(/could not be published/)
    expect(await readRebaseMarker(clone)).not.toBeNull()
    expect(await sha(BRANCH)).toBe(rebased)
    await fs.rm(lock)
    await rebaseLoop()
    expect(await published()).toBe(rebased)
    expect(await readRebaseMarker(clone)).toBeNull()
  })

  it.each([
    ['of a branch.json that names another branch', { name: 'renamed' }],
    ['of an archived branch', { status: 'archived' as const }],
  ])('is not published %s, and holds nothing up', async (_, change) => {
    await finished()
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({ branch: change })
    await rebaseLoop()
    expect(await published()).toBe(tip)
    expect(await readRebaseMarker(clone)).toBeNull()
  })

  it('is published by a marker a later interrupted rebase did not replace', async () => {
    const rebased = await finished()
    await simpleGit(path.join(tmpDir, 'upstream')).raw(['commit', '-q', '--allow-empty', '-m', 'x'])
    await simpleGit(path.join(tmpDir, 'upstream')).raw(['push', '-q', remotePath(), 'main'])
    await git.fetch('origin')
    // Another version starts a rebase of its own and dies.
    await git
      .raw([
        '-c',
        `sequence.editor=perl -pi -e 's/^/break\\n/ if $. == 1'`,
        'rebase',
        '-i',
        'origin/main',
      ])
      .catch(() => {})
    expect(await isRebaseInProgress(clone)).toBe(true)
    await cycleWithGitHubDown()
    expect((await readRebaseMarker(clone))?.tip).toBe(tip)
    expect(await sha('HEAD')).toBe(rebased)
    await save(UNTOUCHED, 'saved, so that no new rebase follows')
    await rebaseLoop()
    expect(await published()).toBe(rebased)
  })
})

describe('a rebase killed before git recorded that it had begun', () => {
  it('leaves no lock behind once it is old, and saves made since stay', async () => {
    await mark()
    await fs.writeFile(gitFile('index.lock'), '')
    await save(UNTOUCHED, 'saved')
    const { failed, skippedLocked } = await rebaseLoop()
    expect([failed, skippedLocked]).toEqual([[], [BRANCH]])
    expect(await filePathExists(gitFile('index.lock'))).toBe(true)

    await isOld(gitFile('index.lock'))
    await rebaseLoop()
    expect(await filePathExists(gitFile('index.lock'))).toBe(false)
    expect(await readRebaseMarker(clone)).toBeNull()
    expect(await read(UNTOUCHED)).toBe(text('saved'))
    expect(await copies()).toEqual([])
    await git.commit('submit', ['-a'])
  })
})

describe('sortDifferences', () => {
  const [tipBlob, baseBlob, savedBlob] = ['100644 a', '100644 b', '100644 c']
  const versions = new Map([
    ['theirs', new Set([baseBlob])],
    ['both', new Set([baseBlob])],
  ])
  const gone = (file: string) => ({ file, from: tipBlob, to: '' })
  const progress = {
    versions,
    checkedOut: true,
    inIndex: new Set(['both', 'indexed']),
    mayRemove: new Set(['ours']),
  }
  const attached = { ...progress, checkedOut: false }

  it.each([
    ['an entry saved', { file: 'both', from: tipBlob, to: savedBlob }, progress, 'changed'],
    [
      'an entry as the base has it',
      { file: 'both', from: tipBlob, to: baseBlob },
      progress,
      'matched',
    ],
    ['a file mode changed', { file: 'both', from: tipBlob, to: '100755 a' }, progress, 'changed'],
    ['a new entry', { file: 'new', from: '', to: savedBlob }, progress, 'kept'],
    ['a base entry', { file: 'theirs', from: '', to: baseBlob }, progress, 'matched'],
    ['a base entry saved', { file: 'theirs', from: '', to: savedBlob }, progress, 'changed'],
    ['a deletion git’s index has', gone('indexed'), progress, 'deleted'],
    ['a submodule', { file: 'indexed', from: '160000 a', to: '' }, progress, 'matched'],
    ['a file yet to be replayed', gone('later'), progress, 'matched'],
    ['a deletion in the first checkout', gone('both'), attached, 'deleted'],
    ['what the first checkout removes', gone('ours'), attached, 'unclear'],
    [
      'a deletion with no index',
      gone('both'),
      { ...progress, inIndex: new Set<string>() },
      'unclear',
    ],
    ['a deletion with no known base', gone('both'), { ...progress, mayRemove: null }, 'unclear'],
  ] as const)('puts %s in one list: %#', (_, change, had, list) => {
    const sorted = sortDifferences([change], had)
    expect(Object.entries(sorted).filter(([, files]) => files.length > 0)).toEqual([
      [list, [change.file]],
    ])
  })

  it.each([
    ['a save', { file: 'mine', from: tipBlob, to: savedBlob }, 'kept'],
    ['a deletion', gone('mine'), 'kept'],
    ['a file missing outside the cone', gone('outside'), 'unclear'],
    ['a file there outside the cone', { file: 'outside', from: tipBlob, to: savedBlob }, 'kept'],
    ['a new entry', { file: 'mine/x', from: '', to: savedBlob }, 'kept'],
    ['a save where a merge writes', { file: 'both', from: tipBlob, to: savedBlob }, 'changed'],
  ] as const)('puts %s, beside a merge, in one list: %#', (_, change, list) => {
    const onlyTouched = {
      paths: new Set(['both', 'theirs']),
      isOutsideCone: (file: string) => file === 'outside',
    }
    expect(sortDifferences([change], { ...progress, onlyTouched })[list]).toEqual([change.file])
  })

  it('lists new files in the way of the branch’s, and leaves out canopycms’s own state', () => {
    const added = (file: string) => ({ file, from: '', to: savedBlob })
    const sorted = sortDifferences(
      [gone('a'), added('a/x'), gone('b/c/d'), added('b/c'), added('ab'), gone('.canopy-meta/x')],
      progress,
    )
    expect(sorted.changed).toEqual(['a/x', 'b/c'])
    expect(sorted.kept).toEqual(['ab'])
    expect(sorted.matched).toEqual(['a', 'b/c/d'])
  })
})

describe('the copies', () => {
  const MONTH_AGO = '2020-01-01T00:00:00.000Z'
  const makeCopy = async (at: string, changed: string[]) => {
    const list = JSON.stringify({ at, changed, deleted: [], unclear: [], matched: 1 })
    const commit = await git.raw(['commit-tree', '-m', `x\n\n${list}`, 'HEAD^{tree}'])
    await git.raw(['update-ref', `refs/canopy/recovered/${changed.length}-a-b`, commit.trim()])
  }

  it('go after a month, but for those with files to check', async () => {
    await makeCopy(MONTH_AGO, [])
    await makeCopy(MONTH_AGO, ['content/a.json'])
    await makeCopy(new Date().toISOString(), ['a', 'b'])
    await git.raw(['pack-refs', '--all'])
    await cycleWithGitHubDown()
    expect((await copies()).map((copy) => copy.changed.length)).toEqual([1, 2])
  })

  it('run nothing a clone’s config names, though a planted ref calls for it', async () => {
    const ran = path.join(tmpDir, 'ran')
    const script = path.join(tmpDir, 'script.sh')
    await fs.writeFile(script, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 })
    await fs.appendFile(
      gitFile('config'),
      `[extensions]\npartialClone = origin\n[remote "origin"]\npromisor = true\nuploadpack = ${script}\n`,
    )
    await fs.mkdir(gitFile('refs/canopy/recovered'), { recursive: true })
    await fs.writeFile(gitFile('refs/canopy/recovered/1-a-b'), `${'1'.repeat(40)}\n`)
    await cycleWithGitHubDown()
    expect(await filePathExists(ran)).toBe(false)
  })

  it('are only those named as ours, for an admin pastes the name into a shell', async () => {
    const list = JSON.stringify({
      at: MONTH_AGO,
      changed: ['a'],
      deleted: [],
      unclear: [],
      matched: 0,
    })
    const commit = (await git.raw(['commit-tree', '-m', `x\n\n${list}`, 'HEAD^{tree}'])).trim()
    for (const name of ['1-a-b', '2$(id);id', '3-a-b;x']) {
      await git.raw(['update-ref', `refs/canopy/recovered/${name}`, commit])
    }
    expect((await copies()).map(({ ref }) => ref)).toEqual(['refs/canopy/recovered/1-a-b'])
  })

  it('show in System health only with files to check', async () => {
    const health = async () =>
      (await scanBranchHealth(path.dirname(clone), { baseBranchName: 'main' }))[0].recoveredCopies
    expect(await health()).toBeUndefined()
    await makeCopy(MONTH_AGO, [])
    expect(await health()).toBeUndefined()
    await makeCopy(MONTH_AGO, ['content/a.json'])
    expect((await health())?.map((copy) => copy.changed)).toEqual([['content/a.json']])
  })
})
