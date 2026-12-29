/**
 * [SYNC-H1] Tests for the rebase loop publishing what it rewrites.
 *
 * `rebaseActiveBranches()` rewrites the history of an `editing` branch that
 * has fallen behind base. When that branch had already been submitted, its
 * pre-rebase history is in `remote.git` (and on GitHub), and nothing used to
 * reconcile the two: the editor's next submit pushed a history that no longer
 * contained `remote.git`'s tip and was rejected non-fast-forward -- surfaced
 * as a 409 that blamed a foreign deployment and advised renaming the branch,
 * which would orphan the branch's open PR.
 *
 * The loop now force-publishes the rewrite into `remote.git` under a lease
 * keyed to the exact commit it replaced, records that commit
 * (`historyRewrittenFrom`) so the GitHub hop can use the same lease, and
 * queues that hop.
 *
 * The arming guard is the important part, and the reviewer-fixup test below
 * is what pins it: branch clones never fetch their own branch, while
 * `reconcileTrackedBranches` fast-forwards `remote.git` to GitHub's tip, so
 * `remote.git` can legitimately hold commits this clone has never seen. A
 * lease keyed to "whatever remote.git holds" would be satisfied there and
 * would silently delete someone else's pushed work.
 *
 * Unlike cms-worker-rebase.test.ts (whose fixture remote is a non-bare repo),
 * this harness puts a real bare repo at `<workspace>/remote.git`, so the
 * publish paths are live.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit, type SimpleGit } from 'simple-git'

import { BranchMetadataFileManager } from '../branch-metadata'
import { listTasks } from '../task-queue/cms-task-queue'
import { pathWithGitFailingOnce, openBareRepo, initTestRepo, mockConsole } from '../test-utils'
import type { BranchPolicyDescription } from './branch-policy'
import { CmsWorker } from './cms-worker'

const BASE_BRANCH = 'main'

interface PublishSetup {
  workspacePath: string
  remoteGitPath: string
  contentBranchesPath: string
  branchPath: string
  branchGit: SimpleGit
  /** Add a commit to the base branch in remote.git (leaves the branch behind). */
  advanceBase: (files: Record<string, string>, message?: string) => Promise<void>
  /** Commit into the branch clone. */
  commitToBranch: (files: Record<string, string>, message?: string) => Promise<void>
  /** Push the branch clone's current branch into remote.git (what submit does). */
  submit: () => Promise<void>
  /**
   * Land a commit on the branch directly in remote.git, from outside this
   * clone -- what a reviewer pushing to the PR branch looks like locally
   * after reconcileTrackedBranches fast-forwards it in.
   */
  foreignPushToBranch: (files: Record<string, string>, message?: string) => Promise<void>
  /** A ref's SHA inside the bare remote.git. */
  remoteSha: (ref: string) => Promise<string | null>
  /** Subject lines of a ref's history inside remote.git. */
  remoteLog: (ref: string) => Promise<string>
}

async function createPublishSetup(tmpDir: string, branchName: string): Promise<PublishSetup> {
  const workspacePath = tmpDir
  const remoteGitPath = path.join(workspacePath, 'remote.git')
  const contentBranchesPath = path.join(workspacePath, 'content-branches')
  const branchPath = path.join(contentBranchesPath, branchName)

  await simpleGit().raw(['init', '--bare', '--initial-branch', BASE_BRANCH, remoteGitPath])

  // Seed the base branch through a scratch working repo (a bare repo has no
  // worktree to commit in).
  const seedPath = path.join(workspacePath, 'seed')
  await fs.mkdir(seedPath, { recursive: true })
  const seedGit = await initTestRepo(seedPath)
  await seedGit.raw(['branch', '-M', BASE_BRANCH])
  await fs.writeFile(path.join(seedPath, 'base.txt'), 'base\n')
  await seedGit.add(['.'])
  await seedGit.commit('initial commit')
  await seedGit.addRemote('origin', remoteGitPath)
  await seedGit.raw(['push', 'origin', `${BASE_BRANCH}:${BASE_BRANCH}`])

  // Clone exactly as production does (GitManager.provision).
  await fs.mkdir(contentBranchesPath, { recursive: true })
  await simpleGit().clone(remoteGitPath, branchPath, ['--branch', BASE_BRANCH, '--single-branch'])

  const branchGit = simpleGit({ baseDir: branchPath, unsafe: { allowUnsafeEditor: true } })
  await branchGit.addConfig('user.name', 'Test Bot')
  await branchGit.addConfig('user.email', 'test@canopycms.test')
  const excludeFile = path.join(branchPath, '.git', 'info', 'exclude')
  await fs.mkdir(path.dirname(excludeFile), { recursive: true })
  await fs.appendFile(excludeFile, '\n.canopy-meta/\n')
  await branchGit.checkoutBranch(branchName, `origin/${BASE_BRANCH}`)

  const advanceBase = async (files: Record<string, string>, message = 'base commit') => {
    await seedGit.checkout(BASE_BRANCH)
    for (const [name, content] of Object.entries(files)) {
      const full = path.join(seedPath, name)
      await fs.mkdir(path.dirname(full), { recursive: true })
      await fs.writeFile(full, content)
    }
    await seedGit.add(['.'])
    await seedGit.commit(message)
    await seedGit.raw(['push', 'origin', `${BASE_BRANCH}:${BASE_BRANCH}`])
  }

  const commitToBranch = async (files: Record<string, string>, message = 'branch commit') => {
    for (const [name, content] of Object.entries(files)) {
      const full = path.join(branchPath, name)
      await fs.mkdir(path.dirname(full), { recursive: true })
      await fs.writeFile(full, content)
    }
    await branchGit.add(['.'])
    await branchGit.commit(message)
  }

  const submit = async () => {
    await branchGit.raw(['push', 'origin', `${branchName}:${branchName}`])
  }

  const foreignPushToBranch = async (files: Record<string, string>, message = 'reviewer fixup') => {
    const otherPath = path.join(workspacePath, `outsider-${Date.now()}`)
    await simpleGit().clone(remoteGitPath, otherPath, ['--branch', branchName, '--single-branch'])
    const otherGit = simpleGit({ baseDir: otherPath })
    await otherGit.addConfig('user.name', 'Reviewer')
    await otherGit.addConfig('user.email', 'reviewer@canopycms.test')
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(otherPath, name), content)
    }
    await otherGit.add(['.'])
    await otherGit.commit(message)
    await otherGit.raw(['push', 'origin', `${branchName}:${branchName}`])
  }

  const remoteSha = async (ref: string): Promise<string | null> => {
    try {
      return (await openBareRepo(remoteGitPath).raw(['rev-parse', '--verify', ref])).trim()
    } catch {
      return null
    }
  }

  const remoteLog = (ref: string) => openBareRepo(remoteGitPath).raw(['log', ref, '--format=%s'])

  return {
    workspacePath,
    remoteGitPath,
    contentBranchesPath,
    branchPath,
    branchGit,
    advanceBase,
    commitToBranch,
    submit,
    foreignPushToBranch,
    remoteSha,
    remoteLog,
  }
}

const makeWorker = (workspacePath: string) =>
  new CmsWorker({
    workspacePath,
    githubOwner: 'test-owner',
    githubRepo: 'test-repo',
    githubToken: 'fake-token',
    baseBranch: BASE_BRANCH,
  })

/** Invoke the private rebaseActiveBranches() method, given the gateway's policy as git sync is. */
const runRebase = (worker: CmsWorker, gatewayPolicy?: BranchPolicyDescription): Promise<void> =>
  (
    worker as unknown as {
      rebaseActiveBranches(policy?: BranchPolicyDescription): Promise<void>
    }
  ).rebaseActiveBranches(gatewayPolicy)

const writeMeta = async (
  branchPath: string,
  contentBranchesPath: string,
  data: Record<string, unknown> = {},
) => {
  const meta = BranchMetadataFileManager.get(branchPath, contentBranchesPath)
  await meta.save({
    branch: {
      name: path.basename(branchPath),
      status: 'editing' as const,
      access: {},
      createdBy: 'test',
      ...data,
    },
  })
}

const readMeta = (branchPath: string) =>
  BranchMetadataFileManager.loadOnly(branchPath).then((f) => f?.branch)

const queuedPushBranches = async (workspacePath: string): Promise<string[]> => {
  const tasks = await listTasks(path.join(workspacePath, '.tasks'), 'pending')
  return tasks.filter((t) => t.action === 'push-branch').map((t) => String(t.payload.branch))
}

describe('CmsWorker.rebaseActiveBranches() publishes rewritten history', () => {
  let tmpDir: string

  beforeEach(async () => {
    mockConsole()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-rebase-publish-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('never force-publishes over a commit this clone has not seen (reviewer pushed to the PR branch)', async () => {
    // THE safety test. remote.git holds the editor's commit PLUS a reviewer's
    // direct push; the clone has only the editor's. A lease keyed to
    // remote.git's current tip would be satisfied and would erase the fixup.
    const setup = await createPublishSetup(tmpDir, 'feature-reviewed')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    const beforeFixup = (await setup.branchGit.revparse(['HEAD'])).trim()

    await setup.foreignPushToBranch({ 'reviewer.md': 'reviewer note\n' }, 'reviewer fixup')
    const withFixup = await setup.remoteSha('refs/heads/feature-reviewed')
    expect(withFixup).not.toBe(beforeFixup)

    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await runRebase(makeWorker(setup.workspacePath))

    // The fixup survives, in remote.git, untouched.
    expect(await setup.remoteSha('refs/heads/feature-reviewed')).toBe(withFixup)
    expect(await setup.remoteLog('refs/heads/feature-reviewed')).toContain('reviewer fixup')

    // Nothing was armed: no marker, no queued push -- and the divergence is
    // recorded where the editor can see it rather than silently swallowed.
    const meta = await readMeta(setup.branchPath)
    expect(meta?.historyRewrittenFrom).toBeUndefined()
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
    expect(meta?.rebaseFailure?.message).toContain('never had')
  })

  it('publishes the rebased history into remote.git so the next submit is no longer rejected', async () => {
    // The direct regression test for the 409: before the fix, the push at the
    // end of this test failed non-fast-forward.
    const setup = await createPublishSetup(tmpDir, 'feature-resubmit')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-resubmit')

    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await runRebase(makeWorker(setup.workspacePath))

    const rebasedTip = (await setup.branchGit.revparse(['HEAD'])).trim()
    expect(rebasedTip).not.toBe(published)
    expect(await setup.remoteSha('refs/heads/feature-resubmit')).toBe(rebasedTip)

    // The commit GitHub still holds is recorded for the GitHub hop's lease,
    // and that hop is queued.
    const meta = await readMeta(setup.branchPath)
    expect(meta?.historyRewrittenFrom).toBe(published)
    expect(meta?.historyRewrittenTo).toBe(rebasedTip)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-resubmit'])

    // What the editor does next: edit and submit again. Before the fix this
    // push was rejected non-fast-forward -- the 409 this finding is about --
    // because remote.git still held the history the rebase had replaced.
    await setup.commitToBranch({ 'entry.md': 'editor v2\n' }, 'editor work 2')
    await setup.submit()
    expect(await setup.remoteLog('refs/heads/feature-resubmit')).toContain('editor work 2')
  })

  it('fetches and publishes against its own remote.git path when the clone records another origin', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-other-mount')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-other-mount')
    // The path the cloning process saw, which this process cannot resolve.
    await setup.branchGit.raw([
      'remote',
      'set-url',
      'origin',
      '/nonexistent/other-mount/remote.git',
    ])

    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await runRebase(makeWorker(setup.workspacePath))

    const rebasedTip = (await setup.branchGit.revparse(['HEAD'])).trim()
    expect(rebasedTip).not.toBe(published)
    expect(await setup.remoteSha('refs/heads/feature-other-mount')).toBe(rebasedTip)
    expect((await readMeta(setup.branchPath))?.rebaseFailure).toBeUndefined()
  })

  it('publishes a rebase whose git was killed after it finished', async () => {
    const s = await createPublishSetup(tmpDir, 'feature')
    await s.commitToBranch({ 'mine.txt': 'mine\n' })
    await s.submit()
    await writeMeta(s.branchPath, s.contentBranchesPath)
    const published = await s.remoteSha('refs/heads/feature')
    await s.advanceBase({ 'theirs.txt': 'theirs\n' })

    vi.stubEnv('PATH', await pathWithGitFailingOnce(tmpDir, ' rebase ', 'killed-after'))
    try {
      await runRebase(makeWorker(s.workspacePath))
    } finally {
      vi.unstubAllEnvs()
    }

    // Not vacuous: the shim marks that it was asked, and died.
    await expect(fs.access(path.join(tmpDir, 'bin', 'spent'))).resolves.toBeUndefined()
    const head = (await s.branchGit.revparse(['HEAD'])).trim()
    expect(head).not.toBe(published)
    expect(await s.remoteSha('refs/heads/feature')).toBe(head)
    expect((await readMeta(s.branchPath))?.historyRewrittenFrom).toBe(published)
    await s.commitToBranch({ 'more.txt': 'more\n' })
    await expect(s.submit()).resolves.toBeUndefined()
  })

  it('publishes nothing from a rebase killed with HEAD detached on the base', async () => {
    const s = await createPublishSetup(tmpDir, 'feature')
    await s.commitToBranch({ 'mine.txt': 'mine\n' })
    await s.submit()
    await writeMeta(s.branchPath, s.contentBranchesPath)
    const published = await s.remoteSha('refs/heads/feature')
    await s.advanceBase({ 'theirs.txt': 'theirs\n' })
    const base = await s.remoteSha(`refs/heads/${BASE_BRANCH}`)

    const instead = `checkout -q --detach ${base}`
    vi.stubEnv('PATH', await pathWithGitFailingOnce(tmpDir, ' rebase ', { instead }))
    try {
      await runRebase(makeWorker(s.workspacePath))
    } finally {
      vi.unstubAllEnvs()
    }

    // The state the test is about: moved, holding base, and no rebase on record.
    expect((await s.branchGit.revparse(['HEAD'])).trim()).toBe(base)
    expect(await s.remoteSha('refs/heads/feature')).toBe(published)
    expect((await readMeta(s.branchPath))?.historyRewrittenFrom).toBeUndefined()
    expect((await readMeta(s.branchPath))?.rebaseFailure).toBeDefined()
  })

  it('reports a rebase killed before it did anything, and leaves the branch where it was', async () => {
    const s = await createPublishSetup(tmpDir, 'feature')
    await s.commitToBranch({ 'mine.txt': 'mine\n' })
    await s.submit()
    await writeMeta(s.branchPath, s.contentBranchesPath)
    const published = await s.remoteSha('refs/heads/feature')
    await s.advanceBase({ 'theirs.txt': 'theirs\n' })

    vi.stubEnv('PATH', await pathWithGitFailingOnce(tmpDir, ' rebase '))
    try {
      await runRebase(makeWorker(s.workspacePath))
    } finally {
      vi.unstubAllEnvs()
    }

    expect((await s.branchGit.revparse(['HEAD'])).trim()).toBe(published)
    expect(await s.remoteSha('refs/heads/feature')).toBe(published)
    expect((await readMeta(s.branchPath))?.historyRewrittenFrom).toBeUndefined()
    expect((await readMeta(s.branchPath))?.rebaseFailure).toBeDefined()
  })

  it('keeps the marker at the originally published commit across a second rebase', async () => {
    // GitHub still holds the FIRST pre-rebase commit until a push lands, so
    // advancing the marker would aim the lease at a commit it never had.
    const setup = await createPublishSetup(tmpDir, 'feature-twice')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const originallyPublished = await setup.remoteSha('refs/heads/feature-twice')

    await setup.advanceBase({ 'base2.txt': 'a\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)
    await runRebase(makeWorker(setup.workspacePath))

    await setup.advanceBase({ 'base3.txt': 'b\n' })
    await runRebase(makeWorker(setup.workspacePath))

    const meta = await readMeta(setup.branchPath)
    const head = (await setup.branchGit.revparse(['HEAD'])).trim()
    expect(meta?.historyRewrittenFrom).toBe(originallyPublished)
    // The tip it publishes follows each rewrite, as remote.git follows the clone.
    expect(meta?.historyRewrittenTo).toBe(head)
    expect(await setup.remoteSha('refs/heads/feature-twice')).toBe(head)
  })

  it('self-heals a publish that never landed, without waiting for another base advance', async () => {
    // The crash window: the marker was written and the worker died before the
    // remote.git push. The branch is NOT behind base, so nothing but the
    // self-heal pass will ever revisit it.
    const setup = await createPublishSetup(tmpDir, 'feature-crashed')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-crashed')

    // Rewrite the clone's history the way a rebase would, leaving remote.git
    // at the pre-rewrite commit.
    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    const rewrittenTip = (await setup.branchGit.revparse(['HEAD'])).trim()
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
      historyRewrittenTo: rewrittenTip,
    })

    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-crashed')).toBe(rewrittenTip)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-crashed'])
  })

  it('self-heals with the rebased tip alone, leaving a commit made since unpublished', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-crashed-saved')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-crashed-saved')
    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    const rewrittenTip = (await setup.branchGit.revparse(['HEAD'])).trim()
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
      historyRewrittenTo: rewrittenTip,
    })
    // Saved work committed after the crash, as "Get latest changes" commits it.
    await setup.commitToBranch({ 'entry.md': 'v2\n' }, 'Save changes before getting the latest')
    const saved = (await setup.branchGit.revparse(['HEAD'])).trim()

    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-crashed-saved')).toBe(rewrittenTip)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-crashed-saved'])
    expect((await setup.branchGit.revparse(['HEAD'])).trim()).toBe(saved)
  })

  it('publishes nothing from a rewrite recorded without its rebased tip', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-no-target')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-no-target')
    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
    })

    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-no-target')).toBe(published)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])

    // Nor does the base come in over it: a rebase would replace what remote.git waits for.
    const head = (await setup.branchGit.revparse(['HEAD'])).trim()
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await runRebase(makeWorker(setup.workspacePath))

    expect((await setup.branchGit.revparse(['HEAD'])).trim()).toBe(head)
    expect(await setup.remoteSha('refs/heads/feature-no-target')).toBe(published)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
    expect((await readMeta(setup.branchPath))?.rebaseFailure?.message).toContain(
      'recorded without the commit to publish',
    )
  })

  it('takes nothing in while its rewrite waits to publish, then publishes only the rewrite', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-blocked')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-blocked')
    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    const rewrittenTip = (await setup.branchGit.revparse(['HEAD'])).trim()
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
      historyRewrittenTo: rewrittenTip,
    })
    await setup.commitToBranch({ 'entry.md': 'v2\n' }, 'Save changes before getting the latest')
    const saved = (await setup.branchGit.revparse(['HEAD'])).trim()
    // A publish that fails for a reason other than a refused lease.
    const lock = path.join(setup.remoteGitPath, 'refs', 'heads', 'feature-blocked.lock')
    await fs.writeFile(lock, '')
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })

    await runRebase(makeWorker(setup.workspacePath))

    expect((await setup.branchGit.revparse(['HEAD'])).trim()).toBe(saved)
    expect(await setup.remoteSha('refs/heads/feature-blocked')).toBe(published)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
    expect((await readMeta(setup.branchPath))?.rebaseFailure?.message).toContain(
      'could not be published',
    )

    // Once it can, the self-heal publishes the rewrite alone, and the base comes in by a merge
    // that holds the saved commit back.
    await fs.rm(lock)
    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-blocked')).toBe(rewrittenTip)
    expect(await setup.remoteLog('refs/heads/feature-blocked')).not.toContain('Save changes')
    const parents = (await setup.branchGit.raw(['rev-list', '--parents', '-n1', 'HEAD']))
      .trim()
      .split(' ')
    expect(parents).toHaveLength(3)
    expect(parents[1]).toBe(saved)
    expect(await fs.readFile(path.join(setup.branchPath, 'base2.txt'), 'utf8')).toBe('moved on\n')
    expect((await readMeta(setup.branchPath))?.rebaseFailure).toBeUndefined()
  })

  it('records a rewrite whose publish fails, and publishes it once it can', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-publish-fails')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-publish-fails')
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)
    const lock = path.join(setup.remoteGitPath, 'refs', 'heads', 'feature-publish-fails.lock')
    await fs.writeFile(lock, '')

    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-publish-fails')).toBe(published)
    expect((await readMeta(setup.branchPath))?.rebaseFailure?.message).toContain(
      'could not be published',
    )

    await fs.rm(lock)
    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-publish-fails')).toBe(
      (await setup.branchGit.revparse(['HEAD'])).trim(),
    )
    expect((await readMeta(setup.branchPath))?.rebaseFailure).toBeUndefined()
  })

  it('publishes nothing to a recorded tip that is not a commit ID', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-bad-target')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-bad-target')
    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
      historyRewrittenTo: 'HEAD',
    })

    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-bad-target')).toBe(published)
    expect((await readMeta(setup.branchPath))?.rebaseFailure?.message).toContain(
      'recorded without the commit to publish',
    )
  })

  it('self-heals a queued push that was lost, without re-pushing remote.git', async () => {
    // The other crash window: remote.git already carries the rewrite, only
    // the GitHub hop is missing.
    const setup = await createPublishSetup(tmpDir, 'feature-lost-task')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-lost-task')

    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    await setup.branchGit.raw(['push', '--force', 'origin', 'feature-lost-task:feature-lost-task'])
    const tip = (await setup.branchGit.revparse(['HEAD'])).trim()
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
    })

    await runRebase(makeWorker(setup.workspacePath))

    expect(await setup.remoteSha('refs/heads/feature-lost-task')).toBe(tip)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-lost-task'])
  })

  it('does not stack duplicate GitHub push tasks across cycles', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-dupes')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-dupes')

    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
      historyRewrittenTo: (await setup.branchGit.revparse(['HEAD'])).trim(),
    })

    await runRebase(makeWorker(setup.workspacePath))
    await runRebase(makeWorker(setup.workspacePath))
    await runRebase(makeWorker(setup.workspacePath))

    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-dupes'])
  })

  it('leaves an unsubmitted branch alone -- nothing was ever published', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-fresh')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await runRebase(makeWorker(setup.workspacePath))

    // Rebased, but nothing published into remote.git and nothing marked:
    // an unsubmitted branch's history is the clone's business alone.
    expect(await setup.remoteSha('refs/heads/feature-fresh')).toBeNull()
    const meta = await readMeta(setup.branchPath)
    expect(meta?.historyRewrittenFrom).toBeUndefined()
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
  })
})

describe('CmsWorker.rebaseActiveBranches() and a branch the GitHub gateway would refuse', () => {
  let tmpDir: string
  let consoleSpy: ReturnType<typeof mockConsole>

  /** A gateway whose namespace holds none of these branches, listing `legacy`. */
  const policy = (legacy: string[] = []): BranchPolicyDescription => ({
    configured: [BASE_BRANCH],
    githubDefault: BASE_BRANCH,
    namespace: 'canopycms/prod/',
    legacy,
    settingsBranch: 'canopycms-settings-prod',
  })

  const skipLines = () =>
    consoleSpy.all().log.filter((line) => line.includes('Not queueing a GitHub push'))

  beforeEach(async () => {
    consoleSpy = mockConsole()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-rebase-refused-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  /** remote.git already carries the rewrite, with the marker set: the self-heal's queue step. */
  const markedAndPublished = async (branchName: string) => {
    const setup = await createPublishSetup(tmpDir, branchName)
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha(`refs/heads/${branchName}`)
    await setup.branchGit.raw(['commit', '--amend', '-m', 'editor work (rewritten)'])
    await setup.branchGit.raw(['push', '--force', 'origin', `${branchName}:${branchName}`])
    await writeMeta(setup.branchPath, setup.contentBranchesPath, {
      historyRewrittenFrom: published,
    })
    return { setup, published }
  }

  it('queues no push from the self-heal, cycle after cycle, logging each skip once', async () => {
    const { setup, published } = await markedAndPublished('feature-unlisted')

    await runRebase(makeWorker(setup.workspacePath), policy())
    expect(skipLines()).toHaveLength(1)
    await runRebase(makeWorker(setup.workspacePath), policy())

    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
    expect(skipLines()).toHaveLength(2)
    expect(consoleSpy.all().warn.some((line) => line.includes('Not queueing'))).toBe(false)
    // The marker stands, so listing the branch later lets the hop through.
    expect((await readMeta(setup.branchPath))?.historyRewrittenFrom).toBe(published)
  })

  it('queues the push once the gateway lists the branch', async () => {
    const { setup } = await markedAndPublished('feature-listed')

    await runRebase(makeWorker(setup.workspacePath), policy(['feature-listed']))

    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-listed'])
    expect(skipLines()).toEqual([])
  })

  it('queues the push when the gateway has not described its policy', async () => {
    const { setup } = await markedAndPublished('feature-no-policy')

    await runRebase(makeWorker(setup.workspacePath))

    expect(await queuedPushBranches(setup.workspacePath)).toEqual(['feature-no-policy'])
  })

  it('publishes a rebase into remote.git and marks it, but queues no push', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-rebased')
    await setup.commitToBranch({ 'entry.md': 'v1\n' }, 'editor work')
    await setup.submit()
    const published = await setup.remoteSha('refs/heads/feature-rebased')
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await runRebase(makeWorker(setup.workspacePath), policy())

    const rebasedTip = (await setup.branchGit.revparse(['HEAD'])).trim()
    expect(await setup.remoteSha('refs/heads/feature-rebased')).toBe(rebasedTip)
    expect((await readMeta(setup.branchPath))?.historyRewrittenFrom).toBe(published)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
    expect(skipLines()).toHaveLength(1)
  })
})

describe('CmsWorker.rebaseActiveBranches() on a branch.json that changes mid-cycle', () => {
  let tmpDir: string

  /** Runs `onRebaseCompleted` once, between the rebase and what the cycle records of it. */
  class RebaseHookWorker extends CmsWorker {
    onRebaseCompleted?: () => Promise<void>

    protected override async afterRebaseCompletedForTesting(): Promise<void> {
      const fn = this.onRebaseCompleted
      this.onRebaseCompleted = undefined
      if (fn) await fn()
    }
  }

  const rebaseWith = async (workspacePath: string, onRebaseCompleted: () => Promise<void>) => {
    const worker = new RebaseHookWorker({
      workspacePath,
      githubOwner: 'test-owner',
      githubRepo: 'test-repo',
      githubToken: 'fake-token',
      baseBranch: BASE_BRANCH,
    })
    worker.onRebaseCompleted = onRebaseCompleted
    await runRebase(worker)
  }

  const branchJson = (branchPath: string) => path.join(branchPath, '.canopy-meta', 'branch.json')
  const exists = (file: string) =>
    fs.stat(file).then(
      () => true,
      () => false,
    )

  beforeEach(async () => {
    mockConsole()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-rebase-publish-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('creates no branch.json for a divergence when it was removed', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-removed')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    await setup.foreignPushToBranch({ 'reviewer.md': 'reviewer note\n' }, 'reviewer fixup')
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await rebaseWith(setup.workspacePath, () => fs.rm(branchJson(setup.branchPath)))

    expect(await exists(branchJson(setup.branchPath))).toBe(false)
  })

  it('creates no branch.json for a history rewrite when it was removed', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-removed')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)

    await rebaseWith(setup.workspacePath, () => fs.rm(branchJson(setup.branchPath)))

    expect(await exists(branchJson(setup.branchPath))).toBe(false)
    // A rewrite with no marker to lease against is never published.
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
  })

  it("records no divergence on another branch's branch.json that took its place", async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-replaced')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    await setup.foreignPushToBranch({ 'reviewer.md': 'reviewer note\n' }, 'reviewer fixup')
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)
    let replaced = ''

    await rebaseWith(setup.workspacePath, async () => {
      await writeMeta(setup.branchPath, setup.contentBranchesPath, { name: 'feature/replaced' })
      replaced = await fs.readFile(branchJson(setup.branchPath), 'utf-8')
    })

    expect(await fs.readFile(branchJson(setup.branchPath), 'utf-8')).toBe(replaced)
  })

  it("records nothing on another branch's branch.json that took its place", async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-replaced')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)
    let replaced = ''

    await rebaseWith(setup.workspacePath, async () => {
      await writeMeta(setup.branchPath, setup.contentBranchesPath, {
        name: 'feature/replaced',
        rebaseFailure: { message: 'earlier', firstAt: 'x', lastAt: 'x' },
      })
      replaced = await fs.readFile(branchJson(setup.branchPath), 'utf-8')
    })

    expect(await fs.readFile(branchJson(setup.branchPath), 'utf-8')).toBe(replaced)
    expect(await queuedPushBranches(setup.workspacePath)).toEqual([])
  })

  it('publishes the tip the rebase made, never a commit landing on it before the publish', async () => {
    const setup = await createPublishSetup(tmpDir, 'feature-late-commit')
    await setup.commitToBranch({ 'entry.md': 'editor v1\n' }, 'editor work')
    await setup.submit()
    await setup.advanceBase({ 'base2.txt': 'moved on\n' })
    await writeMeta(setup.branchPath, setup.contentBranchesPath)
    let rebasedTip = ''

    // What "Get latest changes" commits once a lost lock lets it in.
    await rebaseWith(setup.workspacePath, async () => {
      rebasedTip = (await setup.branchGit.revparse(['HEAD'])).trim()
      await setup.commitToBranch({ 'unsubmitted.md': 'saved\n' }, 'unsubmitted saved work')
    })

    expect(await setup.remoteSha('refs/heads/feature-late-commit')).toBe(rebasedTip)
    expect(await setup.remoteLog('refs/heads/feature-late-commit')).not.toContain('unsubmitted')
    expect((await readMeta(setup.branchPath))?.historyRewrittenTo).toBe(rebasedTip)
  })
})
