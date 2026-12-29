/**
 * Undoing a rebase a killed worker left (rebase-recovery.ts), with real git in real clones. Every
 * case drives a whole worker cycle; those that need no GitHub run it against one that is down.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit, type SimpleGit } from 'simple-git'

import { approveBranch, requestChanges } from '../api/branch-review'
import { executeGuards } from '../api/guards'
import { BranchMetadataFileManager } from '../branch-metadata'
import { createTestServices } from '../config-test'
import { readContentIndexGeneration } from '../content-index-generation'
import { initTestRepo, mockConsole, useLocalGitHubGateway, type MockConsole } from '../test-utils'
import { unsafeAsBranchName } from '../paths/test-utils'
import type { BranchContext, BranchStatus } from '../types'
import type { CanopyUser } from '../user'
import {
  tryAcquireContentWriteLock,
  UnfinishedRebaseError,
  withContentWriteLock,
} from '../utils/content-write-lock'
import { filePathExists } from '../utils/fs'
import { readRebaseState } from '../utils/git'
import { branchProvisioningLockName, tryAcquireProvisioningLock } from '../utils/provisioning-lock'
import { CmsWorker } from './cms-worker'
import {
  LEFTOVER_GIT_LOCK_MS,
  undoUnfinishedRebase,
  writeRebaseMarker,
  type RebaseMarker,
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
const mark = async (undo?: RebaseMarker['undo']) =>
  writeRebaseMarker(clone, { branch: BRANCH, tip, onto: await sha('origin/main'), undo })
const backdate = async (file: string) => {
  const old = new Date(Date.now() - 60_000)
  await fs.utimes(file, old, old)
}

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
  expect(await readRebaseState(clone)).toBe(true)
  expect(await read(CONTESTED)).toContain('<<<<<<<')
  await clockMovesOn()
}

/** Until a file written now is later than all git wrote: a kernel may stamp times by a coarse tick. */
async function clockMovesOn(): Promise<void> {
  const written = (await fs.stat(gitFile('rebase-merge/stopped-sha'))).mtimeMs
  await vi.waitFor(
    async () => {
      await fs.writeFile(path.join(tmpDir, 'tick'), '')
      expect((await fs.stat(path.join(tmpDir, 'tick'))).mtimeMs).toBeGreaterThan(written + 1)
    },
    { interval: 1 },
  )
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
  expect(await readRebaseState(clone)).toBe(true)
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
  expect(await readRebaseState(clone)).toBe(true)
  // Git deletes its lock on a signal it can catch.
  expect(await filePathExists(gitFile('index.lock'))).toBe(signal === 'SIGKILL')
}

/** The clone is on its branch at `at`, holding exactly its files, and takes saves. */
async function expectRecovered(at = tip): Promise<void> {
  expect((await fs.readdir(gitFile('.'))).filter((name) => name.startsWith('canopy-re'))).toEqual(
    [],
  )
  expect(await readRebaseState(clone)).toBe(false)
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

describe('undoing an unfinished rebase', () => {
  it('recovers from a git killed by SIGKILL under index.lock, once the lock is old', async () => {
    await killMidCheckout()
    // What the kill left: base's files on disk, unknown to the index, and an abort that cannot run.
    expect(await filePathExists(inClone(BASE_ADDED))).toBe(true)
    await expect(git.rebase(['--abort'])).rejects.toThrow(/index\.lock/)
    await isOld(gitFile('index.lock'))

    await cycleWithGitHubDown()

    await expectRecovered()
    expect(await filePathExists(inClone(BASE_ADDED))).toBe(false)
  }, 30_000)

  it('leaves a fresh index.lock alone, and records why the branch waits', async () => {
    await stopAtConflict()
    await fs.writeFile(gitFile('index.lock'), '')
    await isOld(gitFile('index.lock'), LEFTOVER_GIT_LOCK_MS - 60_000)

    await cycleWithGitHubDown()

    expect(await filePathExists(gitFile('index.lock'))).toBe(true)
    expect(await readRebaseState(clone)).toBe(true)
    expect(await recordedFailure()).toMatch(/index\.lock is too new.*10 minutes old/)
    await expect(save(UNTOUCHED, 'refused')).rejects.toBeInstanceOf(UnfinishedRebaseError)

    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it('deletes every lock file a rebase takes', async () => {
    await stopAtConflict()
    for (const name of ['HEAD', 'ORIG_HEAD', 'packed-refs', 'CHERRY_PICK_HEAD', 'MERGE_MSG']) {
      await fs.writeFile(gitFile(`${name}.lock`), '')
      await isOld(gitFile(`${name}.lock`))
    }
    await fs.writeFile(gitFile(`refs/heads/${BRANCH}.lock`), '')
    await isOld(gitFile(`refs/heads/${BRANCH}.lock`))

    await cycleWithGitHubDown()

    await expectRecovered()
    expect((await fs.readdir(gitFile('.'))).filter((f) => f.endsWith('.lock'))).toEqual([])
  })

  it.each<BranchStatus>(['editing', 'submitted', 'approved', 'archived'])(
    'recovers a branch that is %s while GitHub cannot be reached',
    async (status) => {
      await stopAtConflict()
      await setStatus(status)
      const before = await readContentIndexGeneration(clone)

      await cycleWithGitHubDown()

      await expectRecovered()
      expect(await readContentIndexGeneration(clone)).not.toEqual(before)
    },
  )

  it.each<BranchStatus>(['submitted', 'approved', 'archived'])(
    'records a recovery that fails on a branch that is %s, and clears it once one works',
    async (status) => {
      await stopAtConflict()
      await setStatus(status)
      await fs.writeFile(gitFile('index.lock'), '')

      await cycleWithGitHubDown()
      expect(await recordedFailure()).toContain('index.lock')

      await isOld(gitFile('index.lock'))
      await cycleWithGitHubDown()
      await expectRecovered()
    },
  )

  it.each([
    ['an empty state directory', ['head-name', 'orig-head', 'onto']],
    ['no head-name', ['head-name']],
    ['no orig-head', ['orig-head']],
  ])('recovers with %s', async (_, missing) => {
    await stopAtConflict()
    for (const name of missing) await fs.rm(gitFile(`rebase-merge/${name}`))
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it('recovers with state files a dying host left empty', async () => {
    await stopAtConflict()
    for (const name of ['head-name', 'orig-head']) {
      await fs.truncate(gitFile(`rebase-merge/${name}`))
    }
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it('keeps a submit made on the branch during the rebase', async () => {
    await stopBetweenCommits()
    // An older API process, which does not look for a rebase, submits.
    await git.checkout(BRANCH)
    await writeAll(clone, { [UNTOUCHED]: 'submitted' })
    await git.commit('submit', ['-a'])
    const submitted = await sha('HEAD')
    await setStatus('submitted')

    await cycleWithGitHubDown()

    await expectRecovered(submitted)
    expect(await sha('HEAD~1')).toBe(tip)
  })

  it.each(['the branch', 'its last replayed commit'])(
    'returns a branch the rebase had already moved, with HEAD on %s',
    async (headOn) => {
      await finishButForClearingUp()
      if (headOn !== 'the branch') await git.raw(['checkout', '-q', '--detach'])
      await cycleWithGitHubDown()
      await expectRecovered()
    },
  )

  it('returns it by its own marker once git has deleted where the rebase began, or all it kept', async () => {
    for (const lost of [['orig-head'], ['head-name', 'orig-head', 'onto']]) {
      await finishButForClearingUp(lost)
      await mark()
      await cycleWithGitHubDown()
      await expectRecovered()
      await git.raw(['checkout', '-q', '--', UNTOUCHED])
    }
    await finishButForClearingUp()
    await fs.rm(gitFile('rebase-merge'), { recursive: true })
    await mark()
    await expect(save(UNTOUCHED, 'refused')).rejects.toBeInstanceOf(UnfinishedRebaseError)
    await cycleWithGitHubDown()
    await expectRecovered()
  }, 30_000)

  it('keeps a rewrite the branch already records', async () => {
    const rebased = await finishButForClearingUp()
    await mark()
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
      branch: { historyRewrittenFrom: tip, historyRewrittenTo: rebased },
    })
    await cycleWithGitHubDown()
    await expectRecovered(rebased)
  })

  describe('with a marker an older version left behind', () => {
    it.each([
      [
        'with',
        { gitDoneAt: 0, midWrite: false, changes: [{ file: BRANCH_EDITED, from: '', to: '' }] },
      ],
      ['without', undefined],
    ])('keeps the commits and saves made since, %s an undo of ours begun', async (_, undo) => {
      // That version finishes our rebase; someone submits; the base moves and it rebases again.
      await git.rebase(['-X', 'theirs', 'origin/main'])
      await writeAll(clone, { [UNTOUCHED]: 'submitted since' })
      await git.commit('submit', ['-a'])
      const moved = await git.raw([
        'commit-tree',
        '-p',
        'origin/main',
        '-m',
        'm',
        'origin/main^{tree}',
      ])
      await git.rebase([moved.trim()])
      const later = await sha('HEAD')
      await mark(undo)
      await backdate(gitFile('canopy-rebase'))
      await fs.writeFile(inClone(BRANCH_EDITED), text('saved since'))

      await cycleWithGitHubDown()

      expect(await readRebaseState(clone)).toBe(false)
      expect([await sha('HEAD'), await sha(BRANCH)]).toEqual([later, later])
      expect(await read(BRANCH_EDITED)).toBe(text('saved since'))
      expect(await read(UNTOUCHED)).toBe(text('submitted since'))
      expect(await recordedFailure()).toBeUndefined()
    })

    it('dates a rebase that version left by itself, not by our undo of an earlier one', async () => {
      await mark({ gitDoneAt: 0, midWrite: false, changes: [] })
      await backdate(gitFile('canopy-rebase'))
      await killMidCheckout()
      await isOld(gitFile('index.lock'))
      await cycleWithGitHubDown()
      await expectRecovered()
    }, 30_000)
  })

  it('keeps a save made after a killed undo, though it had meant to write that file', async () => {
    await stopAtConflict()
    gitHook.before = (args) => {
      if (args[0] === 'read-tree' && args.includes('-u')) throw new Error('killed')
    }
    await cycleWithGitHubDown()
    gitHook.before = undefined
    await writeAll(clone, { [BASE_EDITED]: 'saved' })

    await cycleWithGitHubDown()

    expect(await read(BASE_EDITED)).toBe(text('saved'))
    expect((await git.raw(['status', '--porcelain'])).trim()).toBe(`M ${BASE_EDITED}`)
  })

  it('writes no marker once a lock is lost', async () => {
    // A branch the base does not conflict with, so the worker rebases it.
    await git.raw(['checkout', '-q', '-B', BRANCH, 'HEAD~3'])
    await writeAll(clone, { [UNTOUCHED]: 'branch' })
    await git.commit('one clean file', ['-a'])
    const worker = new CmsWorker({
      workspacePath: tmpDir,
      githubOwner: 'test-owner',
      githubRepo: 'test-repo',
      githubToken: 'fake-token',
      baseBranch: 'main',
    })
    const leases = path.join(clone, '.canopy-meta', 'content-write.leases')
    gitHook.before = async (args) => {
      if (args[0] !== 'diff-tree') return
      for (const name of await fs.readdir(leases)) await fs.rmdir(path.join(leases, name))
    }
    const run = (
      worker as unknown as { rebaseActiveBranches(): Promise<unknown> }
    ).rebaseActiveBranches()
    const wroteMarker = vi.spyOn(fs, 'rename')
    expect(await run).toMatchObject({ skippedLocked: [BRANCH], rebased: [], failed: [] })
    expect(wroteMarker.mock.calls.filter(([, to]) => to === gitFile('canopy-rebase'))).toEqual([])
    expect(await readRebaseState(clone)).toBe(false)
  })

  it('keeps a submit made after the rebase had moved the branch', async () => {
    await finishButForClearingUp()
    await writeAll(clone, { [UNTOUCHED]: 'submitted' })
    await git.commit('submit', ['-a'])
    const submitted = await sha('HEAD')

    await cycleWithGitHubDown()

    await expectRecovered(submitted)
  })

  it('moves no branch but its own, and records that HEAD is on another', async () => {
    await git.raw(['branch', 'other', 'HEAD~1'])
    await git.raw(['rebase', '-X', 'theirs', 'origin/main', 'other'])
    const other = await sha('other')
    await git.checkout(BRANCH)
    await stopBetweenCommits()
    await git.checkout('other')

    await cycleWithGitHubDown()

    expect([await sha('other'), await sha(BRANCH)]).toEqual([other, tip])
    expect(await recordedFailure()).toContain('HEAD is on other')
  })

  it('keeps a branch whose finished rebase is not the one left unfinished', async () => {
    await git.rebase(['-X', 'theirs', 'origin/main'])
    const rebased = await sha('HEAD')
    // A later one, killed before it recorded where it began.
    await fs.mkdir(gitFile('rebase-merge'))
    await fs.writeFile(gitFile('rebase-merge/head-name'), `refs/heads/${BRANCH}\n`)
    const later = new Date(Date.now() + 60_000)
    await fs.utimes(gitFile('rebase-merge'), later, later)
    await cycleWithGitHubDown()
    await expectRecovered(rebased)
  })

  it('keeps every save an older version accepted meanwhile, and only those', async () => {
    await stopAtConflict()
    await writeAll(clone, {
      [UNTOUCHED]: 'saved',
      [BASE_EDITED]: 'saved',
      [CONTESTED]: 'saved',
      'content/new.json': 'saved',
    })

    await cycleWithGitHubDown()

    expect(await sha('HEAD')).toBe(tip)
    expect((await git.status()).files.map((f) => f.path).sort()).toEqual([
      BASE_EDITED,
      CONTESTED,
      'content/new.json',
      UNTOUCHED,
    ])
    for (const file of [UNTOUCHED, BASE_EDITED, CONTESTED, 'content/new.json']) {
      expect(await read(file)).toBe(text('saved'))
    }
    expect(await read(BRANCH_EDITED)).toBe(text('branch'))
    expect(consoleSpy).toHaveWarned(/4 file\(s\) kept, changed since/)
  })

  it('does not take a file cut off mid-write for a save', async () => {
    await killMidCheckout()
    await fs.writeFile(inClone(BASE_EDITED), text('base').slice(0, 5))
    await fs.truncate(inClone(BRANCH_EDITED))
    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    await expectRecovered()
  }, 30_000)

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'recovers from a git stopped by %s, which leaves no lock but an index from before',
    async (signal) => {
      await killMidCheckout(signal)
      await cycleWithGitHubDown()
      await expectRecovered()
    },
    30_000,
  )

  it('does not take what git wrote for saves after a stall, or a change of permissions', async () => {
    await killMidCheckout()
    // As if git had stood still for a minute in its checkout.
    for (const name of await fs.readdir(gitFile('rebase-merge'))) {
      await backdate(gitFile(`rebase-merge/${name}`))
    }
    await backdate(gitFile('HEAD'))
    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    await expectRecovered()
    await git.raw(['checkout', '-q', '--', UNTOUCHED])

    await stopAtConflict()
    // Any change of mode or owner moves a file's ctime.
    for (const file of [CONTESTED, BASE_EDITED, BASE_ADDED, SLUG_NEW, PASSING, BASE_IGNORED]) {
      await fs.chmod(inClone(file), 0o644)
    }
    await cycleWithGitHubDown()
    await expectRecovered()
  }, 30_000)

  it('keeps and copies a save of a file the base deletes and ignores', async () => {
    await stopAtConflict()
    await writeAll(clone, { [THEN_IGNORED]: 'saved' })
    await cycleWithGitHubDown()
    expect((await git.raw(['status', '--porcelain'])).trim()).toBe(`M ${THEN_IGNORED}`)
    expect(await read(THEN_IGNORED)).toBe(text('saved'))
    const copy = await git.raw(['for-each-ref', '--format=%(refname)', 'refs/canopy/recovered/'])
    expect(await git.raw(['show', `${copy.trim()}:${THEN_IGNORED}`])).toBe(text('saved'))
  })

  it('copies a file rewritten at the same size in the same second git last looked at it', async () => {
    await stopAtConflict()
    const secondOf = async () => Math.floor((await fs.stat(inClone(UNTOUCHED))).ctimeMs / 1000)
    await vi.waitFor(
      async () => {
        await writeAll(clone, { [UNTOUCHED]: 'four' })
        await git.add([UNTOUCHED])
        const second = await secondOf()
        await writeAll(clone, { [UNTOUCHED]: 'five' })
        expect(await secondOf()).toBe(second)
      },
      { interval: 50 },
    )
    const second = await secondOf()
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan((second + 2) * 1000), 5_000)
    await cycleWithGitHubDown()
    const copy = await git.raw(['for-each-ref', '--format=%(refname)', 'refs/canopy/recovered/'])
    expect(await git.raw(['show', `${copy.trim()}:${UNTOUCHED}`])).toBe(text('five'))
    expect(await read(UNTOUCHED)).toBe(text('five'))
  })

  it('keeps a new file whatever the clock says, once git stopped at a conflict', async () => {
    await stopAtConflict()
    await writeAll(clone, { 'content/new.json': 'saved' })
    const later = new Date(Date.now() + 60_000)
    await fs.utimes(gitFile('rebase-merge/stopped-sha'), later, later)
    await cycleWithGitHubDown()
    expect(await read('content/new.json')).toBe(text('saved'))
  })

  it.skipIf(process.getuid?.() === 0)('leaves alone, and names, what git cannot read', async () => {
    await stopAtConflict()
    await fs.mkdir(inClone('nested'))
    await simpleGit({ baseDir: inClone('nested') }).init()
    await fs.writeFile(inClone('nested/file'), 'mine')
    await fs.chmod(inClone(BASE_EDITED), 0)

    await cycleWithGitHubDown()

    expect(await readRebaseState(clone)).toBe(false)
    expect(await fs.readFile(inClone('nested/file'), 'utf8')).toBe('mine')
    await fs.chmod(inClone(BASE_EDITED), 0o644)
    expect(await read(BASE_EDITED)).toBe(text('base'))
    expect(await read(CONTESTED)).toBe(text('branch'))
    expect(consoleSpy).toHaveWarned(/2 file\(s\) left as found and not copied/)
    expect(await recordedFailure()).toContain(BASE_EDITED)
  })

  it('drops a marker with nothing to undo when the clone is on another branch', async () => {
    await mark()
    await git.checkoutLocalBranch('other')
    await writeAll(clone, { [UNTOUCHED]: 'edited' })
    await cycleWithGitHubDown()
    expect(await readRebaseState(clone)).toBe(false)
    expect((await git.raw(['symbolic-ref', 'HEAD'])).trim()).toBe('refs/heads/other')
    expect(await read(UNTOUCHED)).toBe(text('edited'))
  })

  it('changes nothing while branch.json cannot be read', async () => {
    const rebased = await finishButForClearingUp()
    await mark()
    await fs.writeFile(inClone('.canopy-meta/branch.json'), '{')
    await cycleWithGitHubDown()
    expect(await readRebaseState(clone)).toBe(true)
    expect(await sha(BRANCH)).toBe(rebased)
  })

  describe("a save whose content is also git's", () => {
    const cutShort = text('fork').slice(0, 8)

    it('is kept when made after the rebase stopped', async () => {
      await stopAtConflict()
      // A paragraph deleted from the end, and a value set back to what an earlier commit held.
      await fs.writeFile(inClone(UNTOUCHED), cutShort)
      await fs.writeFile(inClone(BRANCH_EDITED), text('fork'))

      await cycleWithGitHubDown()

      expect(await sha('HEAD')).toBe(tip)
      expect(await read(UNTOUCHED)).toBe(cutShort)
      expect(await read(BRANCH_EDITED)).toBe(text('fork'))
    })

    it('is kept when made well after git was killed at work', async () => {
      await killMidCheckout()
      await fs.writeFile(inClone(UNTOUCHED), cutShort)
      const later = new Date(Date.now() + 60_000)
      await fs.utimes(inClone(UNTOUCHED), later, later)
      await isOld(gitFile('index.lock'))

      await cycleWithGitHubDown()

      expect(await read(UNTOUCHED)).toBe(cutShort)
      expect((await git.status()).files.map((f) => f.path)).toEqual([UNTOUCHED])
    }, 30_000)
  })

  it('keeps an entry deleted, and one renamed, after the rebase stopped', async () => {
    await stopAtConflict()
    const renamed = 'content/post.new.aB3cD4eF5gH6.json'
    await fs.rm(inClone(UNTOUCHED))
    // As a rename writes it: a link, then an unlink, so the file keeps its old time.
    await fs.link(inClone(ENTRY), inClone(renamed))
    await fs.unlink(inClone(ENTRY))

    await cycleWithGitHubDown()

    expect(await readRebaseState(clone)).toBe(false)
    expect((await git.raw(['status', '--porcelain'])).split('\n').filter(Boolean).sort()).toEqual([
      ` D ${ENTRY}`,
      ` D ${UNTOUCHED}`,
      `?? ${renamed}`,
    ])
    expect(consoleSpy).toHaveWarned(/2 file\(s\) kept deleted/)
  })

  it('restores a file missing when git was killed at work, unless plainly deleted since', async () => {
    await killMidCheckout()
    await fs.rm(inClone(UNTOUCHED))
    await fs.rm(inClone(BRANCH_EDITED), { force: true })
    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    await expectRecovered()
    await git.raw(['checkout', '-q', '--', UNTOUCHED])

    await killMidCheckout()
    await fs.rm(inClone(UNTOUCHED))
    const later = new Date(Date.now() + 60_000)
    await fs.utimes(path.dirname(inClone(UNTOUCHED)), later, later)
    await isOld(gitFile('index.lock'))
    await cycleWithGitHubDown()
    expect((await git.raw(['status', '--porcelain'])).trim()).toBe(`D ${UNTOUCHED}`)
  }, 40_000)

  it('keeps a save where the branch has a file for its directory, and records the clash', async () => {
    await stopAtConflict()
    await writeAll(clone, { [`${FILE_THEN_DIRECTORY}/new.json`]: 'saved' })

    await cycleWithGitHubDown()

    expect(await readRebaseState(clone)).toBe(false)
    expect(await fs.readdir(inClone(FILE_THEN_DIRECTORY))).toEqual(['new.json'])
    expect(await recordedFailure()).toContain(`kept there: ${FILE_THEN_DIRECTORY}`)
  })

  it('copies everything it finds first, and keeps ten such copies', async () => {
    const copies = async () =>
      (await git.raw(['for-each-ref', '--format=%(refname)', 'refs/canopy/recovered/']))
        .split('\n')
        .filter(Boolean)
    for (let i = 0; i < 10; i++) {
      await git.raw(['update-ref', `refs/canopy/recovered/2020010100000${i}-old`, tip])
    }
    await stopAtConflict()
    const markers = await read(CONTESTED)
    await writeAll(clone, { [UNTOUCHED]: 'saved' })

    await cycleWithGitHubDown()

    const kept = await copies()
    expect(kept).toHaveLength(10)
    const copy = kept[9]
    expect(consoleSpy).toHaveWarned(`git show ${copy}:<path>`)
    expect(await git.raw(['show', `${copy}:${CONTESTED}`])).toBe(markers)
    expect(await git.raw(['show', `${copy}:${UNTOUCHED}`])).toBe(text('saved'))
    expect(await git.raw(['show', `${copy}:${BASE_IGNORED}`])).toBe('generated\n')
    expect((await git.branch()).all).not.toContain(copy)
  })

  it('changes nothing when it cannot make the copy', async () => {
    await stopAtConflict()
    const before = await git.raw(['status', '--porcelain'])
    gitHook.before = (args) => {
      if (args[0] === 'commit-tree') throw new Error('No space left on device')
    }
    await cycleWithGitHubDown()
    expect(await recordedFailure()).toContain('No space left on device')
    expect(await git.raw(['status', '--porcelain'])).toBe(before)

    gitHook.before = undefined
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it('finishes what a killed undo began, not taking its half-written file for a save', async () => {
    await stopAtConflict()
    await writeAll(clone, { [UNTOUCHED]: 'saved' })
    gitHook.before = async (args) => {
      if (args[0] !== 'read-tree' || !args.includes('-u')) return
      await fs.writeFile(inClone(CONTESTED), '{')
      await fs.rm(inClone(BASE_EDITED))
      throw new Error('killed')
    }
    await cycleWithGitHubDown()

    gitHook.before = undefined
    await cycleWithGitHubDown()

    expect(await readRebaseState(clone)).toBe(false)
    expect((await git.raw(['status', '--porcelain'])).trim()).toBe(`M ${UNTOUCHED}`)
    expect(await read(UNTOUCHED)).toBe(text('saved'))
  })

  it('leaves nothing of the replay for the next commit to pick up', async () => {
    await stopAtConflict()
    await fs.writeFile(gitFile('CHERRY_PICK_HEAD'), `${tip}\n`)
    await cycleWithGitHubDown()
    expect(await filePathExists(gitFile('CHERRY_PICK_HEAD'))).toBe(false)
    expect(await filePathExists(gitFile('MERGE_MSG'))).toBe(false)
  })

  it('keeps a sparse clone sparse', async () => {
    await git.raw(['sparse-checkout', 'set', '--cone', '--', 'elsewhere'])
    expect(await filePathExists(inClone(UNTOUCHED))).toBe(false)
    await stopAtConflict()

    await cycleWithGitHubDown()

    expect(await readRebaseState(clone)).toBe(false)
    expect((await git.status()).files).toEqual([])
    for (const file of [UNTOUCHED, BASE_DELETED, CONTESTED]) {
      expect((await git.raw(['ls-files', '-t', file])).trim()).toBe(`S ${file}`)
      expect(await filePathExists(inClone(file))).toBe(false)
    }
  })

  it('checks the locks before each step that changes anything', async () => {
    await finishButForClearingUp()
    await git.raw(['checkout', '-q', '--detach'])
    const events: string[] = []
    gitHook.before = ([command, ...args]) => {
      const changes =
        ['update-ref', 'symbolic-ref', 'reset', 'rebase'].includes(command) ||
        (command === 'read-tree' && args.includes('-u'))
      // Those of its own: the copy's ref, and unstaging in its own index.
      if (changes && !args.some((arg) => arg === '--' || arg.startsWith('refs/canopy/'))) {
        events.push(command)
      }
    }

    await undoUnfinishedRebase(sharedRepoGit(clone, 'worktree'), clone, {
      branch: BRANCH,
      locksHeld: async () => {
        events.push('locks')
        return true
      },
    })

    const commands = ['read-tree', 'update-ref', 'symbolic-ref', 'reset', 'rebase']
    expect(events.filter((event) => event !== 'locks')).toEqual(commands)
    for (const command of commands) expect(events[events.indexOf(command) - 1]).toBe('locks')
  })

  it('stops when a lock is lost part-way, leaving the rest to a later run', async () => {
    await stopAtConflict()
    let checks = 3
    await expect(
      undoUnfinishedRebase(sharedRepoGit(clone, 'worktree'), clone, {
        branch: BRANCH,
        locksHeld: async () => checks-- > 0,
      }),
    ).rejects.toThrow(/lock it held was lost/)
    expect(await readRebaseState(clone)).toBe(true)
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  it('stops once another run has undone the rebase, though told to go on without the locks', async () => {
    await stopAtConflict()
    gitHook.before = async (args) => {
      if (args[0] !== 'commit-tree') return
      gitHook.before = undefined
      await cycleWithGitHubDown()
      await save(BASE_EDITED, 'saved')
    }
    await expect(
      undoUnfinishedRebase(sharedRepoGit(clone, 'worktree'), clone, {
        branch: BRANCH,
        locksHeld: async () => false,
        evenIfLost: true,
      }),
    ).rejects.toThrow(/another run undid it/)
    expect(await read(BASE_EDITED)).toBe(text('saved'))
  })

  it("leaves git's old lock files to a run that holds the branch locks", async () => {
    await stopAtConflict()
    await fs.writeFile(gitFile('index.lock'), '')
    await isOld(gitFile('index.lock'))
    await expect(
      undoUnfinishedRebase(sharedRepoGit(clone, 'worktree'), clone, {
        branch: BRANCH,
        locksHeld: async () => false,
        evenIfLost: true,
      }),
    ).rejects.toThrow(/lock it held was lost/)
    expect(await filePathExists(gitFile('index.lock'))).toBe(true)
  })

  it('touches nothing while another holds either of the branch locks', async () => {
    await stopAtConflict()
    const holds = [
      () => tryAcquireContentWriteLock(clone),
      () => tryAcquireProvisioningLock(path.dirname(clone), branchProvisioningLockName(BRANCH)),
    ]
    for (const hold of holds) {
      const release = await hold()
      try {
        await cycleWithGitHubDown()
        expect(await readRebaseState(clone)).toBe(true)
        expect(await read(CONTESTED)).toContain('<<<<<<<')
      } finally {
        await release()
      }
    }
    await cycleWithGitHubDown()
    await expectRecovered()
  })

  describe('from the write that finds it', () => {
    const at = async (mode: 'dev' | 'prod') => {
      const branch = (await BranchMetadataFileManager.loadOnly(clone))?.branch
      if (!branch) throw new Error('the fixture has no branch.json')
      const context: BranchContext = { branch, branchRoot: clone, baseRoot: path.dirname(clone) }
      const services = await createTestServices({
        schema: { collections: [] },
        mode,
        defaultBaseBranch: 'main',
      })
      return { context, ctx: { services, getBranchContext: async () => context } }
    }
    const reviewer: CanopyUser = { type: 'authenticated', userId: 'u1', groups: ['Reviewers'] }
    const guardWrite = async (
      mode: 'dev' | 'prod',
      guard: 'writableBranch' | 'submittableBranch',
    ) => executeGuards([guard], (await at(mode)).ctx, { user: reviewer }, { branch: BRANCH })

    it.each(['writableBranch', 'submittableBranch'] as const)(
      'recovers in dev, which runs no sync cycle, before a handler behind %s runs',
      async (guard) => {
        await mark()
        await stopAtConflict()
        expect((await guardWrite('dev', guard)).ok).toBe(true)
        await expectRecovered()
      },
    )

    it.each(['approve', 'requestChanges'] as const)(
      'recovers in dev before %s',
      async (verdict) => {
        await mark()
        await stopAtConflict()
        await setStatus('submitted')
        const { ctx } = await at('dev')
        const route = verdict === 'approve' ? approveBranch : requestChanges
        const result = await route.handler(
          ctx,
          { user: reviewer },
          { branch: unsafeAsBranchName(BRANCH) },
          { headSha: tip },
        )
        expect(result).toMatchObject({ ok: true })
        await expectRecovered()
      },
    )

    it("leaves a developer's own rebase as it is, and says how to end it", async () => {
      await stopAtConflict()
      await writeAll(clone, { [CONTESTED]: 'resolved by hand' })
      await git.add([CONTESTED])
      const before = await git.raw(['status', '--porcelain'])

      const refusal = await guardWrite('dev', 'writableBranch')

      expect(refusal).toMatchObject({ ok: false, response: { status: 409 } })
      expect(!refusal.ok && refusal.response.error).toContain(
        `A git rebase is in progress in ${clone}, so this branch takes no changes. There, finish it with "git rebase --continue"`,
      )
      const { context, ctx } = await at('dev')
      const run = await ctx.services.runBaseUpdateNow(context)
      expect(run).toBe('answered')
      expect(await git.raw(['status', '--porcelain'])).toBe(before)
      expect(await readRebaseState(clone)).toBe(true)
    })

    it("leaves a developer's rebase onto another commit, though a stale marker names its tip", async () => {
      await writeRebaseMarker(clone, { branch: BRANCH, tip, onto: await sha('origin/main~1') })
      await stopAtConflict()
      expect((await guardWrite('dev', 'writableBranch')).ok).toBe(false)
      expect(await read(CONTESTED)).toContain('<<<<<<<')
    })

    it('leaves a rebase of ours that finished, which a person may have finished', async () => {
      await git.push(['origin', `${tip}:refs/heads/${BRANCH}`])
      const rebased = await finishButForClearingUp()
      await mark()
      expect((await guardWrite('dev', 'writableBranch')).ok).toBe(true)
      await expectRecovered(rebased)
      // So that the next submit is not refused as another history.
      const remote = simpleGit(path.join(tmpDir, 'remote.git'))
      expect((await remote.revparse([BRANCH])).trim()).toBe(rebased)
    })

    it('leaves it to the worker in prod', async () => {
      await stopAtConflict()
      expect((await guardWrite('prod', 'writableBranch')).ok).toBe(true)
      expect(await readRebaseState(clone)).toBe(true)
    })

    it('leaves a rebase another process is running alone', async () => {
      await mark()
      await stopAtConflict()
      const release = await tryAcquireContentWriteLock(clone)
      try {
        await guardWrite('dev', 'writableBranch')
        expect(await readRebaseState(clone)).toBe(true)
      } finally {
        await release()
      }
    })
  })
})
