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

import { executeGuards } from '../api/guards'
import { BranchMetadataFileManager } from '../branch-metadata'
import { createTestServices } from '../config-test'
import { readContentIndexGeneration } from '../content-index-generation'
import { initTestRepo, mockConsole, useLocalGitHubGateway, type MockConsole } from '../test-utils'
import type { BranchContext, BranchStatus } from '../types'
import {
  tryAcquireContentWriteLock,
  UnfinishedRebaseError,
  withContentWriteLock,
} from '../utils/content-write-lock'
import { filePathExists } from '../utils/fs'
import { readRebaseState } from '../utils/git'
import { branchProvisioningLockName, tryAcquireProvisioningLock } from '../utils/provisioning-lock'
import { CmsWorker } from './cms-worker'
import { LEFTOVER_GIT_LOCK_MS, undoUnfinishedRebase } from './rebase-recovery'
import { sharedRepoGit } from './shared-repo-git'

const BRANCH = 'my-feature'
/** Both sides edit it, so a replay stops there. */
const CONTESTED = 'content/contested.json'
/** Only the base edits it. */
const BASE_EDITED = 'content/base-edited.json'
/** Only the branch edits it, in the commit that also edits {@link CONTESTED}. */
const BRANCH_EDITED = 'content/branch-edited.json'
/** Neither side edits it. */
const UNTOUCHED = 'content/untouched.json'
/** Only the base has it. */
const BASE_ADDED = 'content/added/base-added.json'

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
  })
  await base.add(['.'])
  await base.commit('fork')
  await simpleGit().raw(['clone', '-q', '--bare', upstream, remote])

  await fs.mkdir(path.dirname(clone))
  await simpleGit().clone(remote, clone)
  git = simpleGit({ baseDir: clone, unsafe: { allowUnsafeEditor: true } })
  await git.addConfig('user.name', 'Test Bot')
  await git.addConfig('user.email', 'test@canopycms.test')
  await fs.appendFile(gitFile('info/exclude'), '\n.canopy-meta/\n')
  await git.checkoutLocalBranch(BRANCH)
  await writeAll(clone, { [CONTESTED]: 'branch', [BRANCH_EDITED]: 'branch' })
  await git.commit('branch edits', ['-a'])
  tip = await sha('HEAD')

  await writeAll(upstream, { [CONTESTED]: 'base', [BASE_EDITED]: 'base', [BASE_ADDED]: 'base' })
  await base.add(['.'])
  await base.commit('base edits')
  await base.raw(['push', '-q', remote, 'main'])
  await git.fetch('origin')
  await setStatus('editing')
})

afterEach(async () => {
  vi.restoreAllMocks()
  consoleSpy.restore()
  await fs.rm(tmpDir, { recursive: true, force: true })
})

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
}

/** A rebase whose conflicting commit replays, stopped between commits with a clean tree. */
async function stopBetweenCommits(): Promise<void> {
  await git
    .raw(['-c', 'core.editor=true', 'rebase', '-X', 'theirs', '--exec', 'false', 'origin/main'])
    .catch(() => {})
  expect(await readRebaseState(clone)).toBe(true)
  expect((await git.status()).isClean()).toBe(true)
}

/** Kill a real rebase's process group while it checks the base out, so it holds index.lock. */
async function killMidCheckout(): Promise<void> {
  const reached = path.join(tmpDir, 'reached')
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
  process.kill(-rebase.pid, 'SIGKILL')
  await exited
  await fs.rm(gitFile('info/attributes'))
  expect(await readRebaseState(clone)).toBe(true)
  expect(await filePathExists(gitFile('index.lock'))).toBe(true)
}

/** The clone is on its branch at `at`, holding exactly its files, and takes saves. */
async function expectRecovered(at = tip): Promise<void> {
  expect(await readRebaseState(clone)).toBe(false)
  expect((await git.raw(['symbolic-ref', 'HEAD'])).trim()).toBe(`refs/heads/${BRANCH}`)
  expect(await sha('HEAD')).toBe(at)
  expect((await git.status()).files).toEqual([])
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
      await stopBetweenCommits()
      await fs.cp(gitFile('rebase-merge'), path.join(tmpDir, 'state'), { recursive: true })
      await git.raw(['-c', 'core.editor=true', 'rebase', '--continue'])
      const rebased = await sha(BRANCH)
      expect(rebased).not.toBe(tip)
      if (headOn !== 'the branch') await git.raw(['checkout', '-q', '--detach'])
      await fs.rename(path.join(tmpDir, 'state'), gitFile('rebase-merge'))

      await cycleWithGitHubDown()

      await expectRecovered()
    },
  )

  it('keeps a submit made after the rebase had moved the branch', async () => {
    await stopBetweenCommits()
    await fs.cp(gitFile('rebase-merge'), path.join(tmpDir, 'state'), { recursive: true })
    await git.raw(['-c', 'core.editor=true', 'rebase', '--continue'])
    await fs.rename(path.join(tmpDir, 'state'), gitFile('rebase-merge'))
    await writeAll(clone, { [UNTOUCHED]: 'submitted' })
    await git.commit('submit', ['-a'])
    const submitted = await sha('HEAD')

    await cycleWithGitHubDown()

    await expectRecovered(submitted)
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
    expect(consoleSpy).toHaveWarned(/kept 4 file\(s\) saved/)
  })

  it('does not take a file cut off mid-write for a save', async () => {
    await stopAtConflict()
    await fs.writeFile(inClone(BASE_EDITED), text('base').slice(0, 5))
    await fs.truncate(inClone(BRANCH_EDITED))
    await cycleWithGitHubDown()
    await expectRecovered()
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
    expect((await git.raw(['ls-files', '-t', UNTOUCHED])).trim()).toBe(`S ${UNTOUCHED}`)
    expect(await filePathExists(inClone(UNTOUCHED))).toBe(false)
  })

  it.each([
    ['before it starts', 0],
    ['once it has read the tree', 1],
  ])('stops when a lock is lost %s, leaving the rest to a later run', async (_, checks) => {
    await stopAtConflict()
    let left = checks
    const undo = (locksHeld: () => Promise<boolean>) =>
      undoUnfinishedRebase(sharedRepoGit(clone, 'worktree'), clone, { locksHeld })
    await expect(undo(async () => left-- > 0)).rejects.toThrow(/lock it held was lost/)
    expect(await readRebaseState(clone)).toBe(true)
    expect(await read(CONTESTED)).toContain('<<<<<<<')

    await undo(async () => true)
    await expectRecovered()
  })

  it("leaves git's old lock files to a run that holds the branch locks", async () => {
    await stopAtConflict()
    await fs.writeFile(gitFile('index.lock'), '')
    await isOld(gitFile('index.lock'))
    await expect(
      undoUnfinishedRebase(sharedRepoGit(clone, 'worktree'), clone, {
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
    const guardWrite = async (
      mode: 'dev' | 'prod',
      guard: 'writableBranch' | 'submittableBranch',
    ) => {
      const branch = (await BranchMetadataFileManager.loadOnly(clone))?.branch
      if (!branch) throw new Error('the fixture has no branch.json')
      const context: BranchContext = { branch, branchRoot: clone, baseRoot: path.dirname(clone) }
      const services = await createTestServices({
        schema: { collections: [] },
        mode,
        defaultBaseBranch: 'main',
      })
      const result = await executeGuards(
        [guard],
        { services, getBranchContext: async () => context },
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: BRANCH },
      )
      expect(result.ok).toBe(true)
    }

    it.each(['writableBranch', 'submittableBranch'] as const)(
      'recovers in dev, which runs no sync cycle, before a handler behind %s runs',
      async (guard) => {
        await stopAtConflict()
        await guardWrite('dev', guard)
        await expectRecovered()
      },
    )

    it('leaves it to the worker in prod', async () => {
      await stopAtConflict()
      await guardWrite('prod', 'writableBranch')
      expect(await readRebaseState(clone)).toBe(true)
    })

    it('leaves a rebase another process is running alone', async () => {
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
