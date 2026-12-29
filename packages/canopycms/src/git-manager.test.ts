import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit } from 'simple-git'

import { flattenSchema } from './config'
import { ContentStore } from './content-store'
import {
  GitManager,
  GitConflictError,
  GitRemoteRefMissingError,
  RemoteNotReadyError,
  GITHUB_TRACKING_REF_PREFIX,
  REMOTE_GIT_CONFIG,
} from './git-manager'
import { generateId } from './id'
import { initTestRepo, openBareRepo } from './test-utils'

describe('GitManager.ensureLocalSimulatedRemote', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('creates bare remote and pushes baseBranch when remote does not exist', async () => {
    // Setup: create a git repo with a commit on main
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')

    // Act
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    // Assert: remote exists and has main branch
    const remoteStat = await fs.stat(remotePath)
    expect(remoteStat.isDirectory()).toBe(true)

    const remoteGit = openBareRepo(remotePath)
    const branches = await remoteGit.branch()
    expect(branches.all).toContain('main')
  })

  it('writes the bare-remote config on a new remote and on an existing one', async () => {
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')
    const configOf = async (remotePath: string, key: string): Promise<string> =>
      (
        await openBareRepo(remotePath)
          .raw(['config', '--get', key])
          .catch(() => '')
      ).trim()

    const fresh = path.join(tmpDir, 'fresh.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath: fresh,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })
    for (const [key, value] of REMOTE_GIT_CONFIG) expect(await configOf(fresh, key)).toBe(value)

    // A remote created before the config existed already has the branch: it is configured anyway.
    const existing = path.join(tmpDir, 'existing.git')
    await simpleGit().raw(['clone', '-q', '--bare', tmpDir, existing])
    await GitManager.ensureLocalSimulatedRemote({
      remotePath: existing,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })
    for (const [key, value] of REMOTE_GIT_CONFIG) expect(await configOf(existing, key)).toBe(value)
  })

  it('repacks an existing remote that has gathered more than six packs', async () => {
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')
    const remotePath = path.join(tmpDir, 'remote.git')
    const ensure = () =>
      GitManager.ensureLocalSimulatedRemote({ remotePath, sourcePath: tmpDir, baseBranch: 'main' })
    const packs = async () =>
      (await fs.readdir(path.join(remotePath, 'objects', 'pack'))).filter((f) =>
        f.endsWith('.pack'),
      ).length
    await ensure()
    await fs.mkdir(path.join(tmpDir, 'work'))
    const work = await initTestRepo(path.join(tmpDir, 'work'))
    await work.addRemote('origin', remotePath)
    await work.fetch('origin', 'main')
    await work.raw(['checkout', '-q', '-B', 'main', 'origin/main'])
    for (let i = 0; i < 8; i++) {
      await fs.writeFile(path.join(tmpDir, 'work', `f${i}.txt`), String(i), 'utf8')
      await work.add(['.'])
      await work.commit(`c${i}`)
      await work.push('origin', 'main')
    }
    expect(await packs()).toBeGreaterThan(6)

    await ensure()

    expect(await packs()).toBe(1)
    expect((await openBareRepo(remotePath).raw(['rev-list', '--count', 'main'])).trim()).toBe('9')
  })

  it('is idempotent - does not recreate if remote already exists', async () => {
    // Setup
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')

    // Create remote first time
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    // Get initial state
    const initialStat = await fs.stat(remotePath)
    const initialMtime = initialStat.mtimeMs

    // Wait a bit to ensure mtime would change if recreated
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Act: call again
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    // Assert: directory wasn't recreated (mtime unchanged)
    const finalStat = await fs.stat(remotePath)
    expect(finalStat.mtimeMs).toBe(initialMtime)
  })

  it('pushes a missing base branch into an existing remote', async () => {
    // A stale remote.git seeded with main only — then the developer creates a
    // new branch (dev-mode auto-detect makes this the routine case)
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    await git.checkoutLocalBranch('feature/new-work')
    await fs.writeFile(path.join(tmpDir, 'feature.txt'), 'feature', 'utf8')
    await git.add(['.'])
    await git.commit('feature commit')
    const sourceSha = (await git.revparse(['feature/new-work'])).trim()

    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'feature/new-work',
    })

    const remoteGit = openBareRepo(remotePath)
    const remoteSha = (await remoteGit.revparse(['refs/heads/feature/new-work'])).trim()
    expect(remoteSha).toBe(sourceSha)
    // main is still there too
    const branches = await remoteGit.branch()
    expect(branches.all).toContain('main')
  })

  it('never updates a branch that already exists in the remote', async () => {
    // The CMS pushes editor state into this remote — a refresh from the source
    // repo must not clobber it, even when the source branch has moved on
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })
    const remoteGit = openBareRepo(remotePath)
    const seededSha = (await remoteGit.revparse(['refs/heads/main'])).trim()

    // Source main moves ahead
    await fs.writeFile(path.join(tmpDir, 'more.txt'), 'more', 'utf8')
    await git.add(['.'])
    await git.commit('second commit')

    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    const finalSha = (await remoteGit.revparse(['refs/heads/main'])).trim()
    expect(finalSha).toBe(seededSha)
  })

  it('leaves a diverged remote branch untouched (editor state is never clobbered)', async () => {
    // The remote carries editor "Save" commits the source repo doesn't have,
    // and the source branch has diverged — the data-loss scenario
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    // Simulate editor state: commit pushed into the remote from a workspace clone
    const wsPath = path.join(tmpDir, 'workspace')
    await simpleGit().clone(remotePath, wsPath)
    const wsGit = simpleGit({ baseDir: wsPath })
    await wsGit.addConfig('user.name', 'Editor Bot')
    await wsGit.addConfig('user.email', 'editor@test.local')
    await fs.writeFile(path.join(wsPath, 'editor-save.txt'), 'unsynced editor work', 'utf8')
    await wsGit.add(['.'])
    await wsGit.commit('editor save')
    await wsGit.push('origin', 'main')
    const remoteGit = openBareRepo(remotePath)
    const editorSha = (await remoteGit.revparse(['refs/heads/main'])).trim()

    // Source main diverges with a different commit
    await fs.writeFile(path.join(tmpDir, 'source-change.txt'), 'diverged', 'utf8')
    await git.add(['.'])
    await git.commit('diverging source commit')

    // Must resolve without error and without touching the remote branch
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    const finalSha = (await remoteGit.revparse(['refs/heads/main'])).trim()
    expect(finalSha).toBe(editorSha)
  })

  it('pushes a missing base branch into an existing subdirectory-snapshot remote (sourceRoot)', async () => {
    // Refresh path through the subdirectory/snapshot variant
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    const subdir = path.join(tmpDir, 'packages/example')
    await fs.mkdir(subdir, { recursive: true })
    await fs.writeFile(path.join(subdir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
      subdirectory: 'packages/example',
    })

    // New branch postdating the remote, touching the subdirectory
    await git.checkoutLocalBranch('feature/sub-work')
    await fs.writeFile(path.join(subdir, 'feature.txt'), 'feature', 'utf8')
    await git.add(['.'])
    await git.commit('feature commit')

    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'feature/sub-work',
      subdirectory: 'packages/example',
    })

    // Remote has the new branch, flattened to the subdirectory's content
    const clonePath = path.join(tmpDir, 'clone-test')
    await simpleGit().clone(remotePath, clonePath, ['--branch', 'feature/sub-work'])
    const cloneFiles = await fs.readdir(clonePath)
    expect(cloneFiles).toContain('test.txt')
    expect(cloneFiles).toContain('feature.txt')
    expect(cloneFiles).not.toContain('packages')
  })

  it('seeds the remote even when the source repo has a failing pre-push hook', async () => {
    // The seeding push is internal plumbing — adopter hooks (husky etc.)
    // must not block it (--no-verify)
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const hookPath = path.join(tmpDir, '.git', 'hooks', 'pre-push')
    await fs.writeFile(hookPath, '#!/bin/sh\necho "hook ran" >&2\nexit 1\n', { mode: 0o755 })

    const remotePath = path.join(tmpDir, 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    const remoteGit = openBareRepo(remotePath)
    const branches = await remoteGit.raw(['branch', '--list', 'main'])
    expect(branches).toContain('main')
  })

  it('seeds a subdirectory remote from baseBranch even when HEAD is elsewhere', async () => {
    // The seed must snapshot `<baseBranch>:<subdirectory>`, not the checked-out
    // HEAD — an explicitly configured base must win over the working branch.
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    const subdir = path.join(tmpDir, 'packages/example')
    await fs.mkdir(subdir, { recursive: true })
    await fs.writeFile(path.join(subdir, 'base.txt'), 'base', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    // HEAD moves to a feature branch with extra subdirectory content
    await git.checkoutLocalBranch('feature/extra')
    await fs.writeFile(path.join(subdir, 'extra.txt'), 'extra', 'utf8')
    await git.add(['.'])
    await git.commit('feature commit')

    const remotePath = path.join(tmpDir, 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
      subdirectory: 'packages/example',
    })

    const clonePath = path.join(tmpDir, 'clone-base')
    await simpleGit().clone(remotePath, clonePath, ['--branch', 'main'])
    const cloneFiles = await fs.readdir(clonePath)
    expect(cloneFiles).toContain('base.txt')
    expect(cloneFiles).not.toContain('extra.txt')
  })

  it('initializeWorkspace clones a workspace whose base branch postdates the remote', async () => {
    // End-to-end regression for the adopter report: stale .canopy-dev/remote.git
    // + branch auto-detect previously failed with "Remote branch not found"
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, '.canopy-dev', 'remote.git')
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    await git.checkoutLocalBranch('feature/postdates-remote')
    await fs.writeFile(path.join(tmpDir, 'feature.txt'), 'feature', 'utf8')
    await git.add(['.'])
    await git.commit('feature commit')

    // Resolve the simulated remote from the test repo, not the real cwd
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)
    const envBackup = process.env.CANOPYCMS_REMOTE_URL
    delete process.env.CANOPYCMS_REMOTE_URL
    try {
      const workspacePath = path.join(tmpDir, '.canopy-dev', 'content-branches', 'main')
      const manager = await GitManager.initializeWorkspace({
        workspacePath,
        branchName: 'main',
        mode: 'dev',
        baseBranch: 'feature/postdates-remote',
        branchType: 'content',
        gitBotAuthorName: 'Test Bot',
        gitBotAuthorEmail: 'bot@test.local',
      })
      expect(manager).toBeDefined()
      const wsGit = simpleGit({ baseDir: workspacePath })
      const current = (await wsGit.revparse(['--abbrev-ref', 'HEAD'])).trim()
      expect(current).toBe('main')
    } finally {
      cwdSpy.mockRestore()
      if (envBackup !== undefined) process.env.CANOPYCMS_REMOTE_URL = envBackup
    }
  })

  it('waits for a cross-process lock before provisioning the remote', async () => {
    // The in-memory lock only serializes within one process. Build tools (e.g.
    // Next.js static generation) provision from parallel worker *processes*, so
    // provisioning is guarded by an on-disk lock. Here we hold that lock
    // ourselves (standing in for another process) and assert that
    // ensureLocalSimulatedRemote blocks until it's released.
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')
    // Mirrors GitManager's lockfilePath: a `.remote-init.lock` dir alongside the remote.
    const lockPath = path.join(path.dirname(remotePath), '.remote-init.lock')
    await fs.mkdir(lockPath) // simulate another process holding the lock

    const ensurePromise = GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    // While the lock is held, provisioning must not proceed.
    await new Promise((resolve) => setTimeout(resolve, 800))
    await expect(fs.stat(remotePath)).rejects.toMatchObject({ code: 'ENOENT' })

    // Release the lock; provisioning should then complete.
    await fs.rmdir(lockPath)
    await ensurePromise

    expect((await fs.stat(remotePath)).isDirectory()).toBe(true)
    const remoteGit = openBareRepo(remotePath)
    expect((await remoteGit.branch()).all).toContain('main')
  })

  it('throws error if sourcePath is not a git repo', async () => {
    const remotePath = path.join(tmpDir, 'remote.git')

    await expect(
      GitManager.ensureLocalSimulatedRemote({
        remotePath,
        sourcePath: tmpDir,
        baseBranch: 'main',
      }),
    ).rejects.toThrow('not a git repository')
  })

  it('throws error if git repo has no commits', async () => {
    // Setup: init repo but don't commit
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()

    const remotePath = path.join(tmpDir, 'remote.git')

    await expect(
      GitManager.ensureLocalSimulatedRemote({
        remotePath,
        sourcePath: tmpDir,
        baseBranch: 'main',
      }),
    ).rejects.toThrow('repository has no commits')
  })

  it('throws error if baseBranch does not exist locally', async () => {
    // Setup: create repo with commit on main, but ask for develop
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    const remotePath = path.join(tmpDir, 'remote.git')

    await expect(
      GitManager.ensureLocalSimulatedRemote({
        remotePath,
        sourcePath: tmpDir,
        baseBranch: 'develop',
      }),
    ).rejects.toThrow("base branch 'develop' does not exist locally")
  })

  it('pushes actual baseBranch content, not current HEAD', async () => {
    // Setup: create main with one commit, then feature branch with different commit
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'main.txt'), 'main content', 'utf8')
    await git.add(['.'])
    await git.commit('main commit')

    // Create feature branch with different content
    await git.checkoutLocalBranch('feature')
    await fs.writeFile(path.join(tmpDir, 'feature.txt'), 'feature content', 'utf8')
    await git.add(['.'])
    await git.commit('feature commit')

    const remotePath = path.join(tmpDir, 'remote.git')

    // Act: initialize remote while on feature branch, but specify main as baseBranch
    await GitManager.ensureLocalSimulatedRemote({
      remotePath,
      sourcePath: tmpDir,
      baseBranch: 'main',
    })

    // Assert: remote has main, not feature
    const remoteGit = openBareRepo(remotePath)
    const branches = await remoteGit.branch()
    expect(branches.all).toContain('main')
    expect(branches.all).not.toContain('feature')

    // Clone the remote to verify content
    const clonePath = path.join(tmpDir, 'clone')
    await simpleGit().clone(remotePath, clonePath)
    const cloneFiles = await fs.readdir(clonePath)
    expect(cloneFiles).toContain('main.txt')
    expect(cloneFiles).not.toContain('feature.txt')
  })
})

describe('GitManager.bareRemoteHasBranch', () => {
  let tmpDir: string
  let remotePath: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-hasbranch-test-'))
    remotePath = path.join(tmpDir, 'remote.git')
    await simpleGit().raw(['init', '--bare', '--initial-branch=main', remotePath])

    // Seed a commit in a throwaway working repo, then push it into the bare
    // remote under two DIFFERENT ref names/namespaces so each namespace can
    // be tested independently.
    const seedPath = path.join(tmpDir, 'seed')
    await fs.mkdir(seedPath, { recursive: true })
    const seedGit = await initTestRepo(seedPath)
    await seedGit.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(seedPath, 'f.txt'), 'hello', 'utf8')
    await seedGit.add(['.'])
    await seedGit.commit('seed commit')

    // Only a local head: refs/heads/local-only-branch
    await seedGit.raw(['push', remotePath, 'main:refs/heads/local-only-branch'])
    // Only in the GitHub tracking namespace -- models a branch another
    // CanopyCMS deployment (or a direct push to GitHub) created, which
    // reconcileTrackedBranches() (worker/git-sync.ts) hasn't yet turned
    // into a local head.
    await seedGit.raw(['push', remotePath, `main:${GITHUB_TRACKING_REF_PREFIX}tracked-only-branch`])
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('returns true for a branch present in refs/heads/*', async () => {
    await expect(GitManager.bareRemoteHasBranch(remotePath, 'local-only-branch')).resolves.toBe(
      true,
    )
  })

  it('returns true for a branch present ONLY in the GitHub tracking namespace (two-deployments-one-repo case)', async () => {
    await expect(GitManager.bareRemoteHasBranch(remotePath, 'tracked-only-branch')).resolves.toBe(
      true,
    )
  })

  it('returns false for a branch absent from both namespaces', async () => {
    await expect(GitManager.bareRemoteHasBranch(remotePath, 'no-such-branch')).resolves.toBe(false)
  })

  it('does not treat a hierarchical sibling as a collision', async () => {
    // `for-each-ref refs/heads/feature` matches `refs/heads/feature/foo` --
    // patterns match "completely, or from the beginning up to a slash". Since
    // syncGit mirrors EVERY GitHub branch into the tracking namespace, without
    // an exact refname comparison this would report a collision for a branch
    // named literally `feature` in any repo containing `feature/*`,
    // `release/*`, `dependabot/*` and so on -- blocking legitimate names. The
    // superseded `branch --list` implementation matched exactly, so this is a
    // property that had to be restored deliberately.
    const seedPath = path.join(tmpDir, 'seed')
    const seedGit = simpleGit({ baseDir: seedPath })
    await seedGit.raw(['push', remotePath, 'main:refs/heads/feature/foo'])
    await seedGit.raw(['push', remotePath, `main:${GITHUB_TRACKING_REF_PREFIX}release/1.0`])

    await expect(GitManager.bareRemoteHasBranch(remotePath, 'feature')).resolves.toBe(false)
    await expect(GitManager.bareRemoteHasBranch(remotePath, 'release')).resolves.toBe(false)
    // The full names themselves must still be found.
    await expect(GitManager.bareRemoteHasBranch(remotePath, 'feature/foo')).resolves.toBe(true)
    await expect(GitManager.bareRemoteHasBranch(remotePath, 'release/1.0')).resolves.toBe(true)
  })

  it('throws (does not silently report "absent") when the repo path is missing/unreadable', async () => {
    const missingPath = path.join(tmpDir, 'does-not-exist.git')
    await expect(GitManager.bareRemoteHasBranch(missingPath, 'anything')).rejects.toThrow(
      /Cannot inspect remote mirror/,
    )
  })
})

describe('GitManager.resolveRemoteUrl', () => {
  let tmpDir: string
  let originalEnv: string | undefined

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-resolve-test-'))
    originalEnv = process.env.CANOPYCMS_REMOTE_URL
    delete process.env.CANOPYCMS_REMOTE_URL
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
    if (originalEnv !== undefined) {
      process.env.CANOPYCMS_REMOTE_URL = originalEnv
    } else {
      delete process.env.CANOPYCMS_REMOTE_URL
    }
  })

  it('returns explicit remoteUrl when provided (highest priority)', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'dev',
      remoteUrl: 'https://explicit.com/repo.git',
      defaultRemoteUrl: 'https://default.com/repo.git',
      baseBranch: 'main',
    })

    expect(result).toBe('https://explicit.com/repo.git')
  })

  it('returns defaultRemoteUrl when no explicit url', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'dev',
      defaultRemoteUrl: 'https://default.com/repo.git',
      baseBranch: 'main',
    })

    expect(result).toBe('https://default.com/repo.git')
  })

  it('returns env var CANOPYCMS_REMOTE_URL when no config', async () => {
    process.env.CANOPYCMS_REMOTE_URL = 'https://env.com/repo.git'

    const result = await GitManager.resolveRemoteUrl({
      mode: 'dev',
      baseBranch: 'main',
    })

    expect(result).toBe('https://env.com/repo.git')
  })

  it('auto-initializes and returns local remote path for dev mode', async () => {
    // Setup: create git repo in tmpDir with commit
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    // Get the real git root path (handles symlinks on macOS)
    const gitRootResult = await git.raw(['rev-parse', '--show-toplevel'])
    const gitRoot = gitRootResult.trim()

    // Mock process.cwd() to return tmpDir
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)

    try {
      const result = await GitManager.resolveRemoteUrl({
        mode: 'dev',
        baseBranch: 'main',
      })

      expect(result).toBe(path.join(gitRoot, '.canopy-dev/remote.git'))

      // Verify remote was created
      const remoteStat = await fs.stat(path.join(gitRoot, '.canopy-dev/remote.git'))
      expect(remoteStat.isDirectory()).toBe(true)
    } finally {
      cwdSpy.mockRestore()
    }
  })

  it('skips auto-init when explicit remoteUrl provided', async () => {
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)

    try {
      const result = await GitManager.resolveRemoteUrl({
        mode: 'dev',
        remoteUrl: 'https://explicit.com/repo.git',
        baseBranch: 'main',
      })

      expect(result).toBe('https://explicit.com/repo.git')

      // Verify no local remote was created (at the path auto-init would use)
      await expect(fs.stat(path.join(tmpDir, '.canopy-dev/remote.git'))).rejects.toThrow()
    } finally {
      cwdSpy.mockRestore()
    }
  })

  it('uses sourceRoot when provided for dev mode', async () => {
    // Setup: create git repo with subdirectory structure
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])

    // Create subdirectory with content
    const subdir = path.join(tmpDir, 'packages/example')
    await fs.mkdir(subdir, { recursive: true })
    await fs.writeFile(path.join(subdir, 'test.txt'), 'hello', 'utf8')
    await git.add(['.'])
    await git.commit('initial commit')

    // Get the real git root path (handles symlinks on macOS)
    const gitRootResult = await git.raw(['rev-parse', '--show-toplevel'])
    const gitRoot = gitRootResult.trim()

    // Mock process.cwd() to return tmpDir (git root)
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)

    try {
      const result = await GitManager.resolveRemoteUrl({
        mode: 'dev',
        baseBranch: 'main',
        sourceRoot: 'packages/example',
      })

      // Should resolve to the subdirectory (using real git root path)
      expect(result).toBe(path.join(gitRoot, 'packages/example/.canopy-dev/remote.git'))

      // Verify remote was created in the subdirectory
      const actualSubdir = path.join(gitRoot, 'packages/example')
      const remoteStat = await fs.stat(path.join(actualSubdir, '.canopy-dev/remote.git'))
      expect(remoteStat.isDirectory()).toBe(true)

      // Verify remote contains main branch
      const remoteGit = openBareRepo(path.join(actualSubdir, '.canopy-dev/remote.git'))
      const branches = await remoteGit.branch()
      expect(branches.all).toContain('main')

      // Clone and verify only subdirectory content was pushed (via git subtree)
      const clonePath = path.join(tmpDir, 'clone-test')
      await simpleGit().clone(path.join(actualSubdir, '.canopy-dev/remote.git'), clonePath)
      const cloneFiles = await fs.readdir(clonePath)
      expect(cloneFiles).toContain('test.txt')
      // Should NOT contain packages/ dir since we used git subtree split
      expect(cloneFiles).not.toContain('packages')
    } finally {
      cwdSpy.mockRestore()
    }
  })
  it('auto-detects remote.git at workspace root in prod mode', async () => {
    // Setup: create a bare repo at the expected workspace path
    const workspaceRoot = path.join(tmpDir, 'workspace')
    const remoteGitPath = path.join(workspaceRoot, 'remote.git')
    await fs.mkdir(workspaceRoot, { recursive: true })
    const bareGit = simpleGit()
    await bareGit
      .clone(tmpDir, remoteGitPath, ['--bare']) // needs a source, use tmpDir as dummy
      .catch(async () => {
        // If tmpDir isn't a repo, just init a bare repo directly
        await fs.mkdir(remoteGitPath, { recursive: true })
        await simpleGit({ baseDir: remoteGitPath }).init(true)
      })

    // Point CANOPYCMS_WORKSPACE_ROOT to our test workspace
    const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
    process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot

    try {
      // Clear strategy cache so it picks up new env var
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()

      const result = await GitManager.resolveRemoteUrl({
        mode: 'prod',
        baseBranch: 'main',
      })

      expect(result).toBe(remoteGitPath)
    } finally {
      if (origWorkspace !== undefined) {
        process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
      } else {
        delete process.env.CANOPYCMS_WORKSPACE_ROOT
      }
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
    }
  })

  it('returns undefined for prod mode when remote.git does not exist', async () => {
    // Point CANOPYCMS_WORKSPACE_ROOT to a directory without remote.git
    const workspaceRoot = path.join(tmpDir, 'empty-workspace')
    await fs.mkdir(workspaceRoot, { recursive: true })

    const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
    process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot

    try {
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()

      const result = await GitManager.resolveRemoteUrl({
        mode: 'prod',
        baseBranch: 'main',
      })

      expect(result).toBeUndefined()
    } finally {
      if (origWorkspace !== undefined) {
        process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
      } else {
        delete process.env.CANOPYCMS_WORKSPACE_ROOT
      }
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
    }
  })

  // Root reads through any mode bits, so the EACCES case has nothing to prove there.
  it.skipIf(process.getuid?.() === 0)(
    'throws, rather than waiting on the worker, when remote.git cannot be stat-ed',
    async () => {
      const workspaceRoot = path.join(tmpDir, 'unreadable-workspace')
      await fs.mkdir(workspaceRoot, { recursive: true })
      await fs.chmod(workspaceRoot, 0o000)

      const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
      process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
      try {
        const err = await GitManager.resolveRemoteUrl({ mode: 'prod', baseBranch: 'main' }).catch(
          (e: unknown) => e,
        )
        expect(err).toBeInstanceOf(Error)
        expect(err).not.toBeInstanceOf(RemoteNotReadyError)
        expect((err as Error).message).toContain(
          `cannot read the git remote at ${path.join(workspaceRoot, 'remote.git')}`,
        )
      } finally {
        await fs.chmod(workspaceRoot, 0o755)
        if (origWorkspace !== undefined) process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
        else delete process.env.CANOPYCMS_WORKSPACE_ROOT
        clearStrategyCache()
      }
    },
  )

  it('initializeWorkspace throws RemoteNotReadyError in prod mode until the worker creates remote.git', async () => {
    const workspaceRoot = path.join(tmpDir, 'booting-workspace')
    await fs.mkdir(workspaceRoot, { recursive: true })

    const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
    process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot

    try {
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()

      const err = await GitManager.initializeWorkspace({
        workspacePath: path.join(tmpDir, 'clone-target'),
        branchName: 'main',
        mode: 'prod',
        baseBranch: 'main',
        branchType: 'content',
        gitBotAuthorName: 'Bot',
        gitBotAuthorEmail: 'bot@example.com',
      }).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(RemoteNotReadyError)
      expect((err as RemoteNotReadyError).expectedRemotePath).toBe(
        path.join(workspaceRoot, 'remote.git'),
      )
      expect((err as RemoteNotReadyError).message).toContain('CANOPYCMS_REMOTE_URL')
    } finally {
      if (origWorkspace !== undefined) {
        process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
      } else {
        delete process.env.CANOPYCMS_WORKSPACE_ROOT
      }
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
    }
  })

  it('explicit remoteUrl takes priority over auto-detected remote.git in prod mode', async () => {
    // Setup: create remote.git at workspace root
    const workspaceRoot = path.join(tmpDir, 'workspace')
    const remoteGitPath = path.join(workspaceRoot, 'remote.git')
    await fs.mkdir(remoteGitPath, { recursive: true })
    await simpleGit({ baseDir: remoteGitPath }).init(true)

    // A local path distinct from the auto-detected remote.git — this test is
    // about priority ordering, not the network-remote guard (PR-F), so it
    // must stay a LOCAL url to avoid tripping that guard in prod mode.
    const explicitLocalRemote = path.join(tmpDir, 'explicit-local-remote.git')

    const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
    process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot

    try {
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()

      const result = await GitManager.resolveRemoteUrl({
        mode: 'prod',
        remoteUrl: explicitLocalRemote,
        baseBranch: 'main',
      })

      // Explicit URL should win over auto-detected path
      expect(result).toBe(explicitLocalRemote)
    } finally {
      if (origWorkspace !== undefined) {
        process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
      } else {
        delete process.env.CANOPYCMS_WORKSPACE_ROOT
      }
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
    }
  })

  it('env var CANOPYCMS_REMOTE_URL takes priority over auto-detected remote.git', async () => {
    // Setup: create remote.git at workspace root
    const workspaceRoot = path.join(tmpDir, 'workspace')
    const remoteGitPath = path.join(workspaceRoot, 'remote.git')
    await fs.mkdir(remoteGitPath, { recursive: true })
    await simpleGit({ baseDir: remoteGitPath }).init(true)

    // A local path distinct from the auto-detected remote.git — this test is
    // about priority ordering, not the network-remote guard (PR-F), so it
    // must stay a LOCAL url to avoid tripping that guard in prod mode.
    const envLocalRemote = path.join(tmpDir, 'env-local-remote.git')

    const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
    process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot
    process.env.CANOPYCMS_REMOTE_URL = envLocalRemote

    try {
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()

      const result = await GitManager.resolveRemoteUrl({
        mode: 'prod',
        baseBranch: 'main',
      })

      // Env var should win over auto-detected path
      expect(result).toBe(envLocalRemote)
    } finally {
      if (origWorkspace !== undefined) {
        process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
      } else {
        delete process.env.CANOPYCMS_WORKSPACE_ROOT
      }
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
    }
  })
}, 10000)

// PR-F: prod-mode network-remote guard. In the intended prod architecture the
// CMS Lambda has no internet — all git network I/O happens on the EC2 worker
// against the EFS-local bare repo `{workspace}/remote.git`, reached via
// auto-detect. A network URL supplied via any of the three resolvable
// sources (explicit param, config, env var) is almost always a
// misconfiguration in prod (the internet-less Lambda would hang trying to
// reach it directly), so resolveRemoteUrl rejects it unless the adopter opts
// in via `allowNetworkRemoteInProd`.
describe('GitManager.resolveRemoteUrl prod-mode network-remote guard', () => {
  let tmpDir: string
  let originalEnv: string | undefined

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-network-guard-test-'))
    originalEnv = process.env.CANOPYCMS_REMOTE_URL
    delete process.env.CANOPYCMS_REMOTE_URL
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
    if (originalEnv !== undefined) {
      process.env.CANOPYCMS_REMOTE_URL = originalEnv
    } else {
      delete process.env.CANOPYCMS_REMOTE_URL
    }
  })

  it('throws when prod config.defaultRemoteUrl is an https URL, naming the source and escape hatch', async () => {
    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        defaultRemoteUrl: 'https://github.com/acme/site.git',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/defaultRemoteUrl/)
    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        defaultRemoteUrl: 'https://github.com/acme/site.git',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/allowNetworkRemoteInProd/)
  })

  it('throws when the prod env var (CANOPYCMS_REMOTE_URL) is an https URL, naming the env var', async () => {
    process.env.CANOPYCMS_REMOTE_URL = 'https://github.com/acme/site.git'

    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/CANOPYCMS_REMOTE_URL/)
  })

  it('throws when the explicit remoteUrl parameter is a network URL in prod mode', async () => {
    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        remoteUrl: 'https://github.com/acme/site.git',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/network remote/i)
  })

  it('throws for a scp-like remote URL (git@github.com:owner/repo.git) in prod mode', async () => {
    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        remoteUrl: 'git@github.com:owner/repo.git',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/network remote/i)
  })

  it('throws for a git transport-helper URL (ext::sh -c whoami) in prod mode', async () => {
    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        remoteUrl: 'ext::sh -c whoami',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/network remote/i)
  })

  it('throws for a bare scp-like remote URL with no @ (github.com:owner/repo.git) in prod mode', async () => {
    await expect(
      GitManager.resolveRemoteUrl({
        mode: 'prod',
        remoteUrl: 'github.com:owner/repo.git',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/network remote/i)
  })

  it('allows a network URL in prod mode when allowNetworkRemoteInProd is true', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'prod',
      defaultRemoteUrl: 'https://github.com/acme/site.git',
      baseBranch: 'main',
      allowNetworkRemoteInProd: true,
    })

    expect(result).toBe('https://github.com/acme/site.git')
  })

  it('allows a file:// URL in prod mode (local, not network)', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'prod',
      defaultRemoteUrl: 'file:///mnt/efs/workspace/remote.git',
      baseBranch: 'main',
    })

    expect(result).toBe('file:///mnt/efs/workspace/remote.git')
  })

  it('allows an absolute filesystem path in prod mode (local, not network)', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'prod',
      defaultRemoteUrl: '/mnt/efs/workspace/remote.git',
      baseBranch: 'main',
    })

    expect(result).toBe('/mnt/efs/workspace/remote.git')
  })

  it('still auto-detects the local remote.git in prod mode without throwing (no regression)', async () => {
    const workspaceRoot = path.join(tmpDir, 'workspace')
    const remoteGitPath = path.join(workspaceRoot, 'remote.git')
    await fs.mkdir(remoteGitPath, { recursive: true })
    await simpleGit({ baseDir: remoteGitPath }).init(true)

    const origWorkspace = process.env.CANOPYCMS_WORKSPACE_ROOT
    process.env.CANOPYCMS_WORKSPACE_ROOT = workspaceRoot
    try {
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()

      const result = await GitManager.resolveRemoteUrl({
        mode: 'prod',
        baseBranch: 'main',
      })

      expect(result).toBe(remoteGitPath)
    } finally {
      if (origWorkspace !== undefined) {
        process.env.CANOPYCMS_WORKSPACE_ROOT = origWorkspace
      } else {
        delete process.env.CANOPYCMS_WORKSPACE_ROOT
      }
      const { clearStrategyCache } = await import('./operating-mode/client-unsafe-strategy')
      clearStrategyCache()
    }
  })

  it('leaves dev mode unaffected — a network defaultRemoteUrl still resolves (unchanged behavior)', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'dev',
      defaultRemoteUrl: 'https://github.com/acme/site.git',
      baseBranch: 'main',
    })

    expect(result).toBe('https://github.com/acme/site.git')
  })

  it('leaves dev mode unaffected — an scp-like remoteUrl still resolves (unchanged behavior)', async () => {
    const result = await GitManager.resolveRemoteUrl({
      mode: 'dev',
      remoteUrl: 'git@github.com:owner/repo.git',
      baseBranch: 'main',
    })

    expect(result).toBe('git@github.com:owner/repo.git')
  })
})

describe('GitManager.ensureAuthor', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('allows setting author in managed repository', async () => {
    // Setup: create managed repo
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'test.txt'), 'content', 'utf8')
    await git.add(['.'])
    await git.commit('Initial commit')

    // Create GitManager and ensure author
    const manager = new GitManager({ repoPath: tmpDir })
    await expect(
      manager.ensureAuthor({ name: 'Bot User', email: 'bot@example.com' }),
    ).resolves.not.toThrow()

    // Verify author was set
    const config = await git.listConfig()
    expect(config.all['user.name']).toBe('Bot User')
    expect(config.all['user.email']).toBe('bot@example.com')
  })

  it('throws error when trying to set author in non-managed repository', async () => {
    // Setup: create repo WITHOUT canopycms.managed marker
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()
    await git.addConfig('user.name', 'Regular User')
    await git.addConfig('user.email', 'user@example.com')

    // Create GitManager and try to ensure author - should fail
    const manager = new GitManager({ repoPath: tmpDir })
    await expect(
      manager.ensureAuthor({ name: 'Bot User', email: 'bot@example.com' }),
    ).rejects.toThrow(/Cannot set git bot author in non-managed repository/)

    // Verify author was NOT changed
    const config = await git.listConfig()
    expect(config.all['user.name']).toBe('Regular User')
    expect(config.all['user.email']).toBe('user@example.com')
  })

  it('provides helpful error message for non-managed repos', async () => {
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()

    const manager = new GitManager({ repoPath: tmpDir })
    await expect(manager.ensureAuthor({ name: 'Bot', email: 'bot@test.com' })).rejects.toThrow(
      /Bot identity should only be set in CanopyCMS branch clones/,
    )
    await expect(manager.ensureAuthor({ name: 'Bot', email: 'bot@test.com' })).rejects.toThrow(
      /If this is a test workspace, add "git config canopycms.managed true"/,
    )
  })

  it('only updates author if values differ', async () => {
    // Setup: managed repo with existing author
    await initTestRepo(tmpDir)

    const manager = new GitManager({ repoPath: tmpDir })
    // Spy on the manager's internal git instance
    const addConfigSpy = vi.spyOn(manager['git'], 'addConfig')

    // First call: should update (values differ from Test Bot / test@canopycms.test)
    await manager.ensureAuthor({ name: 'New Name', email: 'new@example.com' })
    expect(addConfigSpy).toHaveBeenCalledWith('user.name', 'New Name')
    expect(addConfigSpy).toHaveBeenCalledWith('user.email', 'new@example.com')

    addConfigSpy.mockClear()

    // Second call with same values: should NOT update
    await manager.ensureAuthor({ name: 'New Name', email: 'new@example.com' })
    expect(addConfigSpy).not.toHaveBeenCalled()
  })
})

describe('GitManager.ensureRemote', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('throws error when trying to modify remote in non-managed repository', async () => {
    // Setup: create repo WITHOUT canopycms.managed marker
    const git = simpleGit({ baseDir: tmpDir })
    await git.init()
    await git.addConfig('user.name', 'Test')
    await git.addConfig('user.email', 'test@test.com')

    const manager = new GitManager({ repoPath: tmpDir })
    await expect(manager.ensureRemote('https://example.com/repo.git')).rejects.toThrow(
      /Cannot modify remote in non-managed repository/,
    )

    // Verify no remote was added
    const remotes = await git.getRemotes()
    expect(remotes).toHaveLength(0)
  })

  it('allows modifying remote in managed repository', async () => {
    const git = await initTestRepo(tmpDir)

    const manager = new GitManager({ repoPath: tmpDir })
    await manager.ensureRemote('https://example.com/repo.git')

    const remotes = await git.getRemotes(true)
    const origin = remotes.find((r) => r.name === 'origin')
    expect(origin).toBeDefined()
    expect(origin!.refs.fetch).toBe('https://example.com/repo.git')
  })
})

describe('GitManager traversal protection', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('GIT_CEILING_DIRECTORIES prevents traversal to parent repo', async () => {
    // Setup: create a parent git repo
    const parentGit = simpleGit({ baseDir: tmpDir })
    await parentGit.init()
    await parentGit.addConfig('user.name', 'Parent')
    await parentGit.addConfig('user.email', 'parent@test.com')
    await fs.writeFile(path.join(tmpDir, 'parent.txt'), 'parent', 'utf8')
    await parentGit.add(['.'])
    await parentGit.commit('parent commit')

    // Create a child directory with a corrupt .git (empty directory)
    const childDir = path.join(tmpDir, 'child-workspace')
    await fs.mkdir(path.join(childDir, '.git'), { recursive: true })

    // GitManager should fail, NOT traverse to parent
    const manager = new GitManager({ repoPath: childDir })
    await expect(manager.status()).rejects.toThrow()

    // Verify parent repo was not touched
    const parentRemotes = await parentGit.getRemotes()
    expect(parentRemotes).toHaveLength(0)
  })

  it('initializeWorkspace cleans up corrupt .git and re-clones', async () => {
    // Setup: create a source repo to clone from
    const sourceDir = path.join(tmpDir, 'source')
    await fs.mkdir(sourceDir, { recursive: true })
    const sourceGit = await initTestRepo(sourceDir)
    await sourceGit.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(sourceDir, 'content.txt'), 'hello', 'utf8')
    await sourceGit.add(['.'])
    await sourceGit.commit('initial commit')

    // Create a bare remote from source
    const remotePath = path.join(tmpDir, 'remote.git')
    await simpleGit().raw(['clone', '--bare', sourceDir, remotePath])

    // Create workspace with corrupt .git
    const workspacePath = path.join(tmpDir, 'workspace')
    await fs.mkdir(path.join(workspacePath, '.git'), { recursive: true })

    // initializeWorkspace should recover by re-cloning
    const git = await GitManager.initializeWorkspace({
      workspacePath,
      branchName: 'main',
      mode: 'dev',
      baseBranch: 'main',
      remoteUrl: remotePath,
      branchType: 'content',
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'test@canopycms.test',
    })

    // Verify workspace was properly initialized
    const status = await git.status()
    expect(status.current).toBe('main')

    // Verify content was cloned
    const content = await fs.readFile(path.join(workspacePath, 'content.txt'), 'utf8')
    expect(content).toBe('hello')
  })
})

// SEC-H2: leading-hyphen branch names must not be reinterpreted as git
// options at the git-manager call sites. parseBranchName() is the primary
// defense (see paths/validation.test.ts); these tests exercise GitManager's
// own defense-in-depth (--end-of-options separators) directly, bypassing
// application-level validation on purpose to prove it holds even if a
// caller's validation were ever skipped or bypassed.
describe('GitManager branch name argument safety (SEC-H2)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('checkoutBranch still switches to an existing local branch (no regression)', async () => {
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(tmpDir, 'a.txt'), 'a', 'utf8')
    await git.add(['.'])
    await git.commit('initial')
    await git.checkoutLocalBranch('feature')
    await git.checkout('main')

    const manager = new GitManager({ repoPath: tmpDir, baseBranch: 'main' })
    await manager.checkoutBranch('feature')

    const status = await manager.status()
    expect(status.current).toBe('feature')
  })

  it('checkoutBranch still creates a new branch from the remote base branch (no regression)', async () => {
    const remotePath = path.join(tmpDir, 'remote.git')
    await fs.mkdir(remotePath, { recursive: true })
    const bareGit = openBareRepo(remotePath)
    await bareGit.init(true)
    await bareGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])

    const seedPath = path.join(tmpDir, 'seed')
    await fs.mkdir(seedPath, { recursive: true })
    const seedGit = await initTestRepo(seedPath)
    await seedGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    await fs.writeFile(path.join(seedPath, 'marker.txt'), 'from-main', 'utf8')
    await seedGit.add(['.'])
    await seedGit.commit('initial')
    await seedGit.addRemote('origin', remotePath)
    await seedGit.push('origin', 'main')

    const localPath = path.join(tmpDir, 'local')
    await simpleGit().clone(remotePath, localPath)
    const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })

    await manager.checkoutBranch('feature-new')

    const status = await manager.status()
    expect(status.current).toBe('feature-new')
    const content = await fs.readFile(path.join(localPath, 'marker.txt'), 'utf8')
    expect(content).toBe('from-main')
  })

  it('push() treats a hostile-looking branch name as literal refspec data, not a git option', async () => {
    const remotePath = path.join(tmpDir, 'remote.git')
    await fs.mkdir(remotePath, { recursive: true })
    const bareGit = openBareRepo(remotePath)
    await bareGit.init(true)

    const localPath = path.join(tmpDir, 'local')
    await fs.mkdir(localPath, { recursive: true })
    const git = await initTestRepo(localPath)
    await git.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(localPath, 'a.txt'), 'a', 'utf8')
    await git.add(['.'])
    await git.commit('initial')
    await git.addRemote('origin', remotePath)

    const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })

    // A pre-fix push() would have let git parse "--sentinel-marker" as an
    // (unknown) option -- "error: unknown option `sentinel-marker...'" --
    // instead of a literal refspec. With the --end-of-options guard, git
    // treats it as ref data and reports it as a refspec that doesn't match
    // any local ref, proving the option-injection path is closed.
    await expect(manager.push('--sentinel-marker')).rejects.toThrow(
      /src refspec .* does not match any/i,
    )
  })
})

describe('the base branch as a git argument', () => {
  let tmpDir: string
  let source: string
  let remotePath: string
  let localPath: string
  let git: ReturnType<typeof simpleGit>

  const commit = async (content: string) => {
    await fs.writeFile(path.join(source, 'marker.txt'), content, 'utf8')
    await git.add(['.'])
    await git.commit(content)
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
    source = path.join(tmpDir, 'source')
    remotePath = path.join(tmpDir, 'remote.git')
    localPath = path.join(tmpDir, 'local')
    await fs.mkdir(source)
    git = await initTestRepo(source)
    await git.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    await commit('old')
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  const operations: Array<[string, (manager: GitManager) => Promise<unknown>]> = [
    ['checkoutBranch', (manager) => manager.checkoutBranch('feature')],
    ['pullBase', (manager) => manager.pullBase()],
    ['rebaseOntoBase', (manager) => manager.rebaseOntoBase()],
    ['listBaseFiles', (manager) => manager.listBaseFiles()],
  ]

  /** A clone one commit behind `remotePath`, whose base branch is `base`. */
  const behind = async (base: string) => {
    await simpleGit().raw(['clone', '-q', '--bare', source, remotePath])
    const remote = openBareRepo(remotePath)
    if (base !== 'main') await remote.raw(['update-ref', `refs/heads/${base}`, 'main'])
    await simpleGit().clone(remotePath, localPath)
    const local = await initTestRepo(localPath)
    await commit('new')
    await git.raw(['push', '-q', '--end-of-options', remotePath, `main:refs/heads/${base}`])
    return { local, remote, manager: new GitManager({ repoPath: localPath, baseBranch: base }) }
  }

  // Every one is a name git itself accepts for a ref. checkoutBranch is the one production calls.
  const optionLike = [
    ...operations.map(([name, run]) => ({ name, run, base: '--upload-p=x' })),
    ...['--upload-pack=x', '-c', '--all'].map((base) => ({
      name: 'checkoutBranch',
      run: (manager: GitManager) => manager.checkoutBranch('feature'),
      base,
    })),
  ]

  it.each(optionLike)(
    '$name fetches a base branch named $base as a branch',
    async ({ run, base }) => {
      const { local, manager } = await behind(base)
      await run(manager)
      const fetched = (await local.raw(['show', 'FETCH_HEAD:marker.txt'])).trim()
      expect(fetched).toBe('new')
      expect(await fs.readFile(path.join(localPath, '.git', 'FETCH_HEAD'), 'utf8')).toContain(
        `branch '${base}'`,
      )
    },
  )

  it.each(operations)('%s fetches the branch, not a tag of the same name', async (_name, run) => {
    const { local, remote, manager } = await behind('main')
    await remote.raw(['update-ref', 'refs/tags/main', 'refs/heads/main~1'])
    await run(manager)
    expect((await local.raw(['show', 'FETCH_HEAD:marker.txt'])).trim()).toBe('new')
  })

  it.each([undefined, 'content'])(
    'seeds the simulated remote from the branch, not a tag of the same name (subdirectory %s)',
    async (subdirectory) => {
      await fs.mkdir(path.join(source, 'content'))
      await fs.writeFile(path.join(source, 'content', 'page.txt'), 'old', 'utf8')
      await commit('older')
      await git.raw(['tag', 'main'])
      await fs.writeFile(path.join(source, 'content', 'page.txt'), 'new', 'utf8')
      await commit('newest')

      await GitManager.ensureLocalSimulatedRemote({
        remotePath,
        sourcePath: source,
        baseBranch: 'main',
        subdirectory,
      })

      const page = subdirectory ? 'page.txt' : 'content/page.txt'
      const seeded = await openBareRepo(remotePath).raw(['show', `refs/heads/main:${page}`])
      expect(seeded).toBe('new')
    },
  )
})

describe('GitManager.hasUnpushedCommits', () => {
  let tmpDir: string
  let remotePath: string
  let localPath: string
  let localGit: ReturnType<typeof simpleGit>
  let manager: GitManager

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
    remotePath = path.join(tmpDir, 'remote.git')
    await fs.mkdir(remotePath, { recursive: true })
    const bareGit = openBareRepo(remotePath)
    await bareGit.init(true)
    await bareGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])

    localPath = path.join(tmpDir, 'local')
    await fs.mkdir(localPath, { recursive: true })
    localGit = await initTestRepo(localPath)
    await localGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    await commitFile('a.txt', 'a')
    await localGit.addRemote('origin', remotePath)
    await localGit.push('origin', 'main')
    await localGit.checkoutLocalBranch('feature')
    await commitFile('b.txt', 'b')
    await localGit.push('origin', 'feature')

    manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function commitFile(name: string, content: string): Promise<string> {
    await fs.writeFile(path.join(localPath, name), content, 'utf8')
    await localGit.add([name])
    await localGit.commit(`add ${name}`)
    return (await localGit.revparse(['HEAD'])).trim()
  }

  it('is false for a clean branch whose tip is on the remote', async () => {
    expect(await manager.hasUnpushedCommits('feature')).toBe(false)
  })

  it('is false for a clean, pushed HEAD when no branch is passed', async () => {
    expect(await manager.hasUnpushedCommits()).toBe(false)
  })

  it('is true for a pushed branch with a local commit the remote lacks', async () => {
    await commitFile('c.txt', 'c')
    expect(await manager.hasUnpushedCommits('feature')).toBe(true)
  })

  it('is true for a pushed, ahead HEAD when no branch is passed', async () => {
    await commitFile('c.txt', 'c')
    expect(await manager.hasUnpushedCommits()).toBe(true)
  })

  it('is false when only the remote has moved ahead', async () => {
    await commitFile('c.txt', 'c')
    await localGit.push('origin', 'feature')
    await localGit.raw(['reset', '--hard', 'HEAD~1'])
    expect(await manager.hasUnpushedCommits('feature')).toBe(false)
  })

  it('is true for a branch that has never been pushed', async () => {
    await localGit.checkoutLocalBranch('fresh')
    expect(await manager.hasUnpushedCommits('fresh')).toBe(true)
  })

  it('resolves a branch name starting with "-" as a ref, not a rev-parse option', async () => {
    // `git branch` refuses a leading `-`, but a ref of that name is still
    // legal; unguarded, `git rev-parse --verify -dash` fails with "Needed a
    // single revision".
    const pushedSha = (await localGit.revparse(['HEAD'])).trim()
    await localGit.raw(['update-ref', 'refs/heads/-dash', pushedSha])
    await localGit.raw(['push', 'origin', 'refs/heads/-dash:refs/heads/-dash'])
    expect(await manager.hasUnpushedCommits('-dash')).toBe(false)

    const aheadSha = await commitFile('c.txt', 'c')
    await localGit.raw(['update-ref', 'refs/heads/-dash', aheadSha])
    expect(await manager.hasUnpushedCommits('-dash')).toBe(true)
  })
})

describe('GitManager.listBaseFiles', () => {
  let tmpDir: string
  let localPath: string
  let localGit: ReturnType<typeof simpleGit>

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
    const remotePath = path.join(tmpDir, 'remote.git')
    await fs.mkdir(remotePath, { recursive: true })
    await openBareRepo(remotePath).init(true)
    localPath = path.join(tmpDir, 'local')
    await fs.mkdir(localPath, { recursive: true })
    localGit = await initTestRepo(localPath)
    await localGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    for (const file of ['--', 'top.txt', 'content/a.md', 'content/sub/b.md', 'contentx/c.md']) {
      await fs.mkdir(path.dirname(path.join(localPath, file)), { recursive: true })
      await fs.writeFile(path.join(localPath, file), file, 'utf8')
    }
    await localGit.raw(['add', '--', '.'])
    await localGit.commit('base')
    await localGit.addRemote('origin', remotePath)
    await localGit.push('origin', 'main')
    // A working-tree change the base does not have, so only the fetched tip is read.
    await fs.writeFile(path.join(localPath, 'content', 'local.md'), 'local', 'utf8')
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it("lists the base tip's files under a directory, and nothing beside it", async () => {
    const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })
    expect((await manager.listBaseFiles('content')).sort()).toEqual([
      'content/a.md',
      'content/sub/b.md',
    ])
    expect((await manager.listBaseFiles()).sort()).toEqual(
      ['--', 'content/a.md', 'content/sub/b.md', 'contentx/c.md', 'top.txt'].sort(),
    )
  })

  it('also lists what the fork point held, for a file the base deleted since', async () => {
    await localGit.checkoutLocalBranch('feature')
    await localGit.checkout('main')
    await localGit.raw(['rm', '-q', '--', 'content/a.md'])
    await fs.writeFile(path.join(localPath, 'content', 'added.md'), 'added', 'utf8')
    await localGit.raw(['add', '--', 'content/added.md'])
    await localGit.commit('base moves on')
    await localGit.push('origin', 'main')
    await localGit.checkout('feature')
    const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })

    expect((await manager.listBaseFiles('content')).sort()).toEqual([
      'content/a.md',
      'content/added.md',
      'content/sub/b.md',
    ])
  })

  it('lists only the tip when HEAD shares no history with the base', async () => {
    await localGit.raw(['checkout', '-q', '--orphan', 'unrelated'])
    await localGit.raw(['rm', '-rq', '--cached', '--', '.'])
    await fs.writeFile(path.join(localPath, 'content', 'own.md'), 'own', 'utf8')
    await localGit.raw(['add', '--', 'content/own.md'])
    await localGit.commit('unrelated root')
    const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })

    expect((await manager.listBaseFiles('content')).sort()).toEqual([
      'content/a.md',
      'content/sub/b.md',
    ])
  })
})

describe('GitManager.initializeWorkspace gitExcludePattern', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function makeRemote(): Promise<string> {
    const sourceDir = path.join(tmpDir, 'source')
    await fs.mkdir(sourceDir, { recursive: true })
    const sourceGit = await initTestRepo(sourceDir)
    await sourceGit.raw(['branch', '-M', 'main'])
    await fs.writeFile(path.join(sourceDir, 'content.txt'), 'hello', 'utf8')
    await sourceGit.add(['.'])
    await sourceGit.commit('initial commit')
    const remotePath = path.join(tmpDir, 'remote.git')
    await simpleGit().raw(['clone', '--bare', sourceDir, remotePath])
    return remotePath
  }

  it('writes the pattern to .git/info/exclude on a content branch', async () => {
    const remotePath = await makeRemote()
    const workspacePath = path.join(tmpDir, 'workspace')

    await GitManager.initializeWorkspace({
      workspacePath,
      branchName: 'main',
      mode: 'dev',
      baseBranch: 'main',
      remoteUrl: remotePath,
      branchType: 'content',
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'test@canopycms.test',
      gitExcludePattern: '.canopy-meta/',
    })

    const exclude = await fs.readFile(path.join(workspacePath, '.git', 'info', 'exclude'), 'utf-8')
    expect(exclude.split('\n').map((l) => l.trim())).toContain('.canopy-meta/')
  })

  it('excludes *.lock (but not the content pattern) on an orphan settings branch', async () => {
    const remotePath = await makeRemote()
    const workspacePath = path.join(tmpDir, 'workspace')

    await GitManager.initializeWorkspace({
      workspacePath,
      branchName: 'canopycms-settings-test',
      mode: 'dev',
      baseBranch: 'main',
      remoteUrl: remotePath,
      branchType: 'orphan',
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'test@canopycms.test',
      gitExcludePattern: '.canopy-meta/',
    })

    const excludeContents = await fs.readFile(
      path.join(workspacePath, '.git', 'info', 'exclude'),
      'utf-8',
    )
    const lines = excludeContents.split('\n').map((l) => l.trim())
    // OCC lockfiles (<file>.lock, see authorization/settings-file-store.ts)
    // live inside this git-committed workspace and must never be committable
    expect(lines).toContain('*.lock')
    // The content-branch metadata pattern still doesn't apply to settings
    expect(lines).not.toContain('.canopy-meta/')
  })

  it('is idempotent across repeated initializeWorkspace calls', async () => {
    const remotePath = await makeRemote()
    const workspacePath = path.join(tmpDir, 'workspace')

    const opts = {
      workspacePath,
      branchName: 'main',
      mode: 'dev' as const,
      baseBranch: 'main',
      remoteUrl: remotePath,
      branchType: 'content' as const,
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'test@canopycms.test',
      gitExcludePattern: '.canopy-meta/',
    }
    await GitManager.initializeWorkspace(opts)
    await GitManager.initializeWorkspace(opts)

    const exclude = await fs.readFile(path.join(workspacePath, '.git', 'info', 'exclude'), 'utf-8')
    const matches = exclude.split('\n').filter((l) => l.trim() === '.canopy-meta/')
    expect(matches).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Conflict handling helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal two-repo conflict scenario:
 *   remote (bare) ← shared initial commit
 *   local clone   ← branch commit modifying `file.txt`
 *   second clone  ← diverging commit modifying `file.txt` → pushed to remote
 *
 * After setup, `localPath` has one unpushed commit that conflicts with the
 * remote's tip.  The local repo's `origin` points at the bare remote.
 */
async function setupMergeConflict(tmpDir: string): Promise<{
  localPath: string
  manager: GitManager
  conflictFile: string
}> {
  const remotePath = path.join(tmpDir, 'remote.git')
  const localPath = path.join(tmpDir, 'local')
  const otherPath = path.join(tmpDir, 'other')
  const conflictFile = 'shared.txt'

  // Bare remote — set HEAD before any pushes so clones know the default branch
  await fs.mkdir(remotePath, { recursive: true })
  const bareGit = openBareRepo(remotePath)
  await bareGit.init(true)
  await bareGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])

  // Initial commit from a temp clone
  const seedPath = path.join(tmpDir, 'seed')
  await fs.mkdir(seedPath, { recursive: true })
  const seedGit = await initTestRepo(seedPath)
  // Set unborn branch to 'main' before first commit (portable across git versions)
  await seedGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await fs.writeFile(path.join(seedPath, conflictFile), 'initial', 'utf8')
  await seedGit.add(['.'])
  await seedGit.commit('initial')
  await seedGit.addRemote('origin', remotePath)
  await seedGit.push('origin', 'main')

  // Local clone
  await simpleGit().clone(remotePath, localPath)
  const localRaw = simpleGit({ baseDir: localPath })
  await localRaw.addConfig('user.name', 'Test Bot')
  await localRaw.addConfig('user.email', 'test@canopycms.test')
  await localRaw.addConfig('canopycms.managed', 'true')

  // Local diverging commit (edit shared.txt)
  await fs.writeFile(path.join(localPath, conflictFile), 'local version', 'utf8')
  await localRaw.add(['.'])
  await localRaw.commit('local change')

  // Remote diverging commit via a second clone (edit shared.txt differently)
  await simpleGit().clone(remotePath, otherPath)
  const otherGit = simpleGit({ baseDir: otherPath })
  await otherGit.addConfig('user.name', 'Other Bot')
  await otherGit.addConfig('user.email', 'other@canopycms.test')
  await fs.writeFile(path.join(otherPath, conflictFile), 'remote version', 'utf8')
  await otherGit.add(['.'])
  await otherGit.commit('remote change')
  await otherGit.push('origin', 'main')

  const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })
  return { localPath, manager, conflictFile }
}

/**
 * Build a rebase conflict scenario:
 *   remote/main ← diverging commit modifying `shared.txt`
 *   local/feature ← commit modifying `shared.txt` on a feature branch
 *
 * After setup, `rebaseOntoBase()` will conflict on `shared.txt`.
 */
async function setupRebaseConflict(tmpDir: string): Promise<{
  localPath: string
  manager: GitManager
  conflictFile: string
}> {
  const remotePath = path.join(tmpDir, 'remote.git')
  const localPath = path.join(tmpDir, 'local')
  const otherPath = path.join(tmpDir, 'other')
  const conflictFile = 'shared.txt'

  // Bare remote — set HEAD before any pushes so clones know the default branch
  await fs.mkdir(remotePath, { recursive: true })
  const bareGit = openBareRepo(remotePath)
  await bareGit.init(true)
  await bareGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])

  // Seed remote with initial commit
  const seedPath = path.join(tmpDir, 'seed')
  await fs.mkdir(seedPath, { recursive: true })
  const seedGit = await initTestRepo(seedPath)
  // Set unborn branch to 'main' before first commit (portable across git versions)
  await seedGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await fs.writeFile(path.join(seedPath, conflictFile), 'initial', 'utf8')
  await seedGit.add(['.'])
  await seedGit.commit('initial')
  await seedGit.addRemote('origin', remotePath)
  await seedGit.push('origin', 'main')

  // Local clone — create feature branch, commit conflicting change
  await simpleGit().clone(remotePath, localPath)
  const localRaw = simpleGit({ baseDir: localPath })
  await localRaw.addConfig('user.name', 'Test Bot')
  await localRaw.addConfig('user.email', 'test@canopycms.test')
  await localRaw.addConfig('canopycms.managed', 'true')
  await localRaw.checkoutLocalBranch('feature')
  await fs.writeFile(path.join(localPath, conflictFile), 'feature version', 'utf8')
  await localRaw.add(['.'])
  await localRaw.commit('feature change')

  // Advance remote/main with a conflicting change via second clone
  await simpleGit().clone(remotePath, otherPath)
  const otherGit = simpleGit({ baseDir: otherPath })
  await otherGit.addConfig('user.name', 'Other Bot')
  await otherGit.addConfig('user.email', 'other@canopycms.test')
  await fs.writeFile(path.join(otherPath, conflictFile), 'main version', 'utf8')
  await otherGit.add(['.'])
  await otherGit.commit('main change')
  await otherGit.push('origin', 'main')

  const manager = new GitManager({ repoPath: localPath, baseBranch: 'main' })
  return { localPath, manager, conflictFile }
}

async function hasGitStateFile(repoPath: string, ...names: string[]): Promise<boolean> {
  for (const name of names) {
    try {
      await fs.stat(path.join(repoPath, '.git', name))
      return true
    } catch {
      // not found
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GitManager conflict handling', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-conflict-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  describe('pullBase', () => {
    it('throws GitConflictError when remote/base diverges with local changes', async () => {
      const { manager } = await setupMergeConflict(tmpDir)

      await expect(manager.pullBase()).rejects.toThrow(GitConflictError)
    })

    it('includes conflicting file paths in the error', async () => {
      const { manager, conflictFile } = await setupMergeConflict(tmpDir)

      const err = await manager.pullBase().catch((e) => e)
      expect(err).toBeInstanceOf(GitConflictError)
      expect((err as GitConflictError).conflictedFiles).toContain(conflictFile)
    })

    it('leaves no MERGE_HEAD after conflict (workspace is clean)', async () => {
      const { localPath, manager } = await setupMergeConflict(tmpDir)

      await manager.pullBase().catch(() => {})

      expect(await hasGitStateFile(localPath, 'MERGE_HEAD')).toBe(false)
    })
  })

  describe('pullCurrentBranch', () => {
    it('throws GitConflictError when remote branch diverges with local changes', async () => {
      const { localPath, manager } = await setupMergeConflict(tmpDir)
      // Force-push local commit so remote tracks local's diverged state, then
      // create further local divergence before pushing a conflicting remote commit
      const localRaw = simpleGit({ baseDir: localPath })
      await localRaw.push('origin', 'main', ['--force'])
      // Now add another local commit diverging from remote
      await fs.writeFile(path.join(localPath, 'extra.txt'), 'local extra', 'utf8')
      await localRaw.add(['.'])
      await localRaw.commit('extra local')

      // Push a conflicting commit to remote/main via another clone
      const other2 = path.join(tmpDir, 'other2')
      await simpleGit().clone(path.join(tmpDir, 'remote.git'), other2)
      const other2Git = simpleGit({ baseDir: other2 })
      await other2Git.addConfig('user.name', 'Bot')
      await other2Git.addConfig('user.email', 'bot@test.com')
      await fs.writeFile(path.join(other2, 'extra.txt'), 'remote extra', 'utf8')
      await other2Git.add(['.'])
      await other2Git.commit('extra remote')
      await other2Git.push('origin', 'main')

      await expect(manager.pullCurrentBranch()).rejects.toThrow(GitConflictError)
    })

    it('leaves no MERGE_HEAD after conflict (workspace is clean)', async () => {
      const { localPath, manager } = await setupMergeConflict(tmpDir)
      const localRaw = simpleGit({ baseDir: localPath })
      // Force-push local commit so remote tracks local's diverged state
      await localRaw.push('origin', 'main', ['--force'])
      await fs.writeFile(path.join(localPath, 'extra.txt'), 'local extra', 'utf8')
      await localRaw.add(['.'])
      await localRaw.commit('extra local')

      const other2 = path.join(tmpDir, 'other2')
      await simpleGit().clone(path.join(tmpDir, 'remote.git'), other2)
      const other2Git = simpleGit({ baseDir: other2 })
      await other2Git.addConfig('user.name', 'Bot')
      await other2Git.addConfig('user.email', 'bot@test.com')
      await fs.writeFile(path.join(other2, 'extra.txt'), 'remote extra', 'utf8')
      await other2Git.add(['.'])
      await other2Git.commit('extra remote')
      await other2Git.push('origin', 'main')

      await manager.pullCurrentBranch().catch(() => {})

      expect(await hasGitStateFile(localPath, 'MERGE_HEAD')).toBe(false)
    })
  })

  describe('rebaseOntoBase', () => {
    it('throws GitConflictError when feature branch conflicts with base', async () => {
      const { manager } = await setupRebaseConflict(tmpDir)

      await expect(manager.rebaseOntoBase()).rejects.toThrow(GitConflictError)
    })

    it('includes conflicting file paths in the error', async () => {
      const { manager, conflictFile } = await setupRebaseConflict(tmpDir)

      const err = await manager.rebaseOntoBase().catch((e) => e)
      expect(err).toBeInstanceOf(GitConflictError)
      expect((err as GitConflictError).conflictedFiles).toContain(conflictFile)
    })

    it('leaves no REBASE_MERGE or rebase-merge dir after conflict (workspace is clean)', async () => {
      const { localPath, manager } = await setupRebaseConflict(tmpDir)

      await manager.rebaseOntoBase().catch(() => {})

      expect(await hasGitStateFile(localPath, 'REBASE_MERGE', 'rebase-merge')).toBe(false)
    })
  })

  // -------------------------------------------------------------------------
  // Non-conflict failure: unrelated histories
  // Two repos with no common ancestor. git merge/rebase rejects with
  // "refusing to merge unrelated histories" — status.conflicted is empty,
  // so the original error must be re-thrown, not GitConflictError.
  // -------------------------------------------------------------------------

  /**
   * Local repo has no common ancestor with the remote.
   * After setup, `local/main` and `remote/main` share zero commits.
   */
  async function setupUnrelatedHistories(
    dir: string,
    branch = 'main',
  ): Promise<{ localPath: string; manager: GitManager }> {
    const remotePath = path.join(dir, 'remote.git')
    const localPath = path.join(dir, 'local')

    // Independent bare remote with its own commit history
    await fs.mkdir(remotePath, { recursive: true })
    const bareGit = openBareRepo(remotePath)
    await bareGit.init(true)
    await bareGit.raw(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    const seedPath = path.join(dir, 'seed')
    await fs.mkdir(seedPath)
    const seedGit = await initTestRepo(seedPath)
    await seedGit.raw(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    await fs.writeFile(path.join(seedPath, 'remote.txt'), 'remote', 'utf8')
    await seedGit.add(['.'])
    await seedGit.commit('remote initial')
    await seedGit.addRemote('origin', remotePath)
    await seedGit.push('origin', branch)

    // Completely independent local repo — no clone, no shared commits
    await fs.mkdir(localPath)
    const localGit = await initTestRepo(localPath)
    await localGit.raw(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    await fs.writeFile(path.join(localPath, 'local.txt'), 'local', 'utf8')
    await localGit.add(['.'])
    await localGit.commit('local initial')
    await localGit.addRemote('origin', remotePath)

    const manager = new GitManager({ repoPath: localPath, baseBranch: branch })
    return { localPath, manager }
  }

  describe('non-conflict git failures re-throw the original error', () => {
    it('pullBase re-throws original error when histories are unrelated (not GitConflictError)', async () => {
      const { manager } = await setupUnrelatedHistories(tmpDir)

      const err = await manager.pullBase().catch((e) => e)
      expect(err).not.toBeInstanceOf(GitConflictError)
      expect(err).toBeInstanceOf(Error)
    })

    it('pullCurrentBranch re-throws original error when histories are unrelated', async () => {
      const { manager } = await setupUnrelatedHistories(tmpDir)

      const err = await manager.pullCurrentBranch().catch((e) => e)
      expect(err).not.toBeInstanceOf(GitConflictError)
      expect(err).toBeInstanceOf(Error)
    })

    // Note: rebaseOntoBase uses the same re-throw pattern. Unlike `git merge`,
    // `git rebase` accepts unrelated histories (it just applies local commits on
    // top), so there is no simple real-git trigger for a non-conflict rebase
    // failure that doesn't also involve conflicts.
  })
}, 30_000)

// ---------------------------------------------------------------------------
// pullCurrentBranch in the PRODUCTION clone shape.
//
// The conflict tests above use a full clone whose current branch IS the cloned
// branch, so `<remote>/<current>` happens to exist there. Real settings
// workspaces are `--single-branch` clones of the BASE branch that are then
// checked out onto an orphan settings branch — so no remote-tracking ref for
// the current branch exists, and merging `<remote>/<current>` can only fail.
// That gap is why the bug shipped; these tests close it.
// ---------------------------------------------------------------------------

describe('GitManager.pullCurrentBranch (single-branch clone on an orphan settings branch)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-settings-pull-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  const SETTINGS_BRANCH = 'canopycms-settings-test'

  /**
   * Builds the exact on-disk shape production runs with:
   * a bare remote holding `main`, and a settings workspace created by
   * `initializeWorkspace({ branchType: 'orphan' })` — i.e. a
   * `--single-branch --branch main` clone that is then moved onto an orphan
   * settings branch and pushed.
   */
  async function setupSettingsWorkspace(): Promise<{
    manager: GitManager
    settingsRoot: string
    remotePath: string
  }> {
    const remotePath = path.join(tmpDir, 'remote.git')
    const seedPath = path.join(tmpDir, 'seed')
    const settingsRoot = path.join(tmpDir, 'settings')

    await fs.mkdir(seedPath, { recursive: true })
    const seedGit = await initTestRepo(seedPath)
    await seedGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    await fs.writeFile(path.join(seedPath, 'readme.md'), '# seed', 'utf8')
    await seedGit.add(['.'])
    await seedGit.commit('initial commit')
    await simpleGit().raw(['init', '--bare', remotePath])
    await seedGit.addRemote('origin', remotePath)
    await seedGit.push('origin', 'main')

    const manager = await GitManager.initializeWorkspace({
      workspacePath: settingsRoot,
      branchName: SETTINGS_BRANCH,
      mode: 'dev',
      baseBranch: 'main',
      remoteUrl: remotePath,
      branchType: 'orphan',
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'test@canopycms.test',
    })

    await fs.writeFile(path.join(settingsRoot, 'permissions.json'), '{"acls":[]}', 'utf8')
    await manager.add('permissions.json')
    await manager.commit('seed settings')
    await manager.push()

    return { manager, settingsRoot, remotePath }
  }

  /** Another host commits to the settings branch and pushes it. */
  async function advanceRemoteSettingsBranch(remotePath: string): Promise<void> {
    const otherPath = path.join(tmpDir, 'other')
    await simpleGit().clone(remotePath, otherPath)
    const otherGit = simpleGit({ baseDir: otherPath })
    await otherGit.addConfig('user.name', 'Other Bot')
    await otherGit.addConfig('user.email', 'other@canopycms.test')
    await otherGit.checkout(SETTINGS_BRANCH)
    await fs.writeFile(
      path.join(otherPath, 'groups.json'),
      '{"groups":["from-other-host"]}',
      'utf8',
    )
    await otherGit.add(['groups.json'])
    await otherGit.commit('another host saved groups')
    await otherGit.push('origin', SETTINGS_BRANCH)
  }

  it('has no remote-tracking ref for the settings branch (the constraint being worked around)', async () => {
    const { settingsRoot } = await setupSettingsWorkspace()

    const refs = await simpleGit({ baseDir: settingsRoot }).raw([
      'for-each-ref',
      '--format=%(refname)',
      'refs/remotes',
    ])
    expect(refs).toContain('refs/remotes/origin/main')
    expect(refs).not.toContain(`refs/remotes/origin/${SETTINGS_BRANCH}`)
  })

  it('actually merges the remote settings-branch commit into the workspace', async () => {
    const { manager, settingsRoot, remotePath } = await setupSettingsWorkspace()
    await advanceRemoteSettingsBranch(remotePath)

    await manager.pullCurrentBranch()

    const groups = await fs.readFile(path.join(settingsRoot, 'groups.json'), 'utf8')
    expect(JSON.parse(groups)).toEqual({ groups: ['from-other-host'] })
  })

  it('is a no-op (not an error) when the remote branch has nothing new', async () => {
    const { manager, settingsRoot } = await setupSettingsWorkspace()

    await expect(manager.pullCurrentBranch()).resolves.toBeUndefined()

    const permissions = await fs.readFile(path.join(settingsRoot, 'permissions.json'), 'utf8')
    expect(JSON.parse(permissions)).toEqual({ acls: [] })
  })

  it('rejects when the branch has never been pushed (no ref on the remote yet)', async () => {
    const remotePath = path.join(tmpDir, 'remote.git')
    const seedPath = path.join(tmpDir, 'seed')
    const settingsRoot = path.join(tmpDir, 'settings')

    await fs.mkdir(seedPath, { recursive: true })
    const seedGit = await initTestRepo(seedPath)
    await seedGit.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    await fs.writeFile(path.join(seedPath, 'readme.md'), '# seed', 'utf8')
    await seedGit.add(['.'])
    await seedGit.commit('initial commit')
    await simpleGit().raw(['init', '--bare', remotePath])
    await seedGit.addRemote('origin', remotePath)
    await seedGit.push('origin', 'main')

    // Never pushed — this is the genuine "first commit" case services.ts logs about.
    const manager = await GitManager.initializeWorkspace({
      workspacePath: settingsRoot,
      branchName: SETTINGS_BRANCH,
      mode: 'dev',
      baseBranch: 'main',
      remoteUrl: remotePath,
      branchType: 'orphan',
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'test@canopycms.test',
    })

    await expect(manager.pullCurrentBranch()).rejects.toBeInstanceOf(GitRemoteRefMissingError)
  })

  it('refuses to push from a detached HEAD', async () => {
    const { manager, settingsRoot } = await setupSettingsWorkspace()
    await simpleGit({ baseDir: settingsRoot }).raw(['checkout', '--detach'])

    await expect(manager.push()).rejects.toThrow(/detached HEAD/)
  })

  it('pulls the settings branch, not a tag of the same name', async () => {
    const { manager, settingsRoot, remotePath } = await setupSettingsWorkspace()
    await advanceRemoteSettingsBranch(remotePath)
    await openBareRepo(remotePath).raw(['tag', SETTINGS_BRANCH, 'main'])

    await manager.pullCurrentBranch()

    const groups = await fs.readFile(path.join(settingsRoot, 'groups.json'), 'utf8')
    expect(JSON.parse(groups)).toEqual({ groups: ['from-other-host'] })
  })

  // The counterpart to the never-pushed test above, and the one that carries the weight:
  // an UNREACHABLE remote is not "nothing to pull". Classifying it as
  // GitRemoteRefMissingError made commitToSettingsBranch log it as normal for
  // a first commit and proceed, which is the failure shape the type's own
  // docstring rules out.
  it('rejects with the underlying git error (NOT GitRemoteRefMissingError) when the remote is unreachable', async () => {
    const { manager, remotePath } = await setupSettingsWorkspace()

    // The ref exists as far as this clone knows; the remote itself is gone.
    await fs.rm(remotePath, { recursive: true, force: true })

    await expect(manager.pullCurrentBranch()).rejects.toThrow()
    await expect(manager.pullCurrentBranch()).rejects.not.toBeInstanceOf(GitRemoteRefMissingError)
  })
}, 60_000)

describe('GitManager content-index invalidation', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-idx-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('checkoutBranch invalidates in-process ContentStore indexes for the repo', async () => {
    const schema = {
      collections: [
        {
          name: 'posts',
          path: 'posts',
          entries: [
            {
              name: 'post',
              format: 'md' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
        },
      ],
    } as const

    // Repo with one entry on main...
    const git = await initTestRepo(tmpDir)
    await git.raw(['branch', '-M', 'main'])
    const contentDir = path.join(tmpDir, 'content')
    await fs.mkdir(contentDir, { recursive: true })
    const id = generateId()
    const oldFile = path.join(contentDir, `post.hello.${id}.md`)
    await fs.writeFile(oldFile, '---\ntitle: Hello\n---\nBody', 'utf8')
    await git.add(['.'])
    await git.commit('add hello entry')

    // ...and a feature branch where the same entry lives at a different path (renamed slug)
    await git.checkoutLocalBranch('feature')
    await git.raw(['mv', oldFile, path.join(contentDir, `post.renamed.${id}.md`)])
    await git.commit('rename entry on feature')
    await git.checkout('main')

    // Warm a store's ID index while main is checked out
    const store = new ContentStore(tmpDir, flattenSchema(schema, 'content'))
    expect((await store.idIndex()).findById(id)?.relativePath).toContain('post.hello.')

    // A branch checkout swaps the working tree underneath the store...
    const manager = new GitManager({ repoPath: tmpDir, baseBranch: 'main' })
    await manager.checkoutBranch('feature')

    // ...and the next lookup must resolve the NEW path, not the stale pre-checkout one.
    const location = (await store.idIndex()).findById(id)
    expect(location?.relativePath).toContain('post.renamed.')
    expect(location?.relativePath).not.toContain('post.hello.')
  })
})

describe('GitManager: spawned git receives allowlisted process.env (deploy-proven regression)', () => {
  it('GIT_AUTHOR_*/GIT_COMMITTER_* env reaches the spawned git process', async () => {
    // Deploy-proven (2026-07-24): simple-git's .env(name, value) REPLACES the
    // child environment entirely, so runtime-provided git env vanished from
    // every spawn. GitManager now passes an explicit allowlist through. The
    // commit below has NO repo-level author config - its identity arrives
    // ONLY via GIT_AUTHOR_*/GIT_COMMITTER_* env, so the env-provided author
    // appears iff the allowlist reaches the child git. (GIT_CONFIG_* is
    // deliberately excluded: simple-git hard-blocks env-based config; the
    // safe.directory workaround lives in the image's system gitconfig.)
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-env-'))
    try {
      const git = simpleGit({ baseDir: dir })
      await git.init()
      await fs.writeFile(path.join(dir, 'probe.txt'), 'env probe')
      // Env must be set BEFORE construction: the child env is snapshotted
      // when GitManager wires up simple-git (static env is fine on Lambda).
      process.env.GIT_AUTHOR_NAME = 'Env Probe'
      process.env.GIT_AUTHOR_EMAIL = 'env-probe@canopycms.test'
      process.env.GIT_COMMITTER_NAME = 'Env Probe'
      process.env.GIT_COMMITTER_EMAIL = 'env-probe@canopycms.test'
      const manager = new GitManager({ repoPath: dir })
      try {
        await manager.add('probe.txt')
        await manager.commit('env probe commit')
        const log = await simpleGit({ baseDir: dir }).log({ maxCount: 1 })
        expect(log.latest?.author_name).toBe('Env Probe')
      } finally {
        delete process.env.GIT_AUTHOR_NAME
        delete process.env.GIT_AUTHOR_EMAIL
        delete process.env.GIT_COMMITTER_NAME
        delete process.env.GIT_COMMITTER_EMAIL
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
