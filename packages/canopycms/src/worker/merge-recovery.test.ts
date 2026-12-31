/**
 * Recovering a clone whose merge of the base, or of GitHub's commits, was cut off
 * (rebase-recovery.ts), with real git in real clones. A cut-off merge is laid out as git leaves one
 * at each of its steps.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit, type SimpleGit } from 'simple-git'

import { BranchMetadataFileManager } from '../branch-metadata'
import { scanBranchHealth } from '../branch-health'
import { SCHEMA_GENERATION_RESOURCE } from '../branch-schema-cache'
import { listRecoveredCopies, type RecoveredCopy } from '../recovered-copies'
import { readResourceGeneration } from '../resource-generation'
import { initTestRepo, mockConsole, useLocalGitHubGateway, type MockConsole } from '../test-utils'
import { filePathExists } from '../utils/fs'
import { MERGE_MARKER, isTreeMidSync, readSyncMarker, writeSyncMarker } from '../utils/sync-marker'
import { CmsWorker } from './cms-worker'
import { LEFTOVER_GIT_LOCK_MS, writeRebaseMarker } from './rebase-recovery'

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
/** Both sides edit it, so the base comes in by a merge. */
const CONTESTED = 'content/contested.json'
/** The base edits these. */
const EDITED = 'content/edited.json'
const EDITED_LATE = 'content/edited-late.json'
/** The base deletes it. */
const REMOVED = 'content/removed.json'
/** Only the base has it. */
const ADDED = 'content/sub/added.json'
/** A file the base replaces with a directory. */
const SWAPPED = 'content/section'
/** The base touches neither. */
const OURS = 'content/ours.json'
const OURS_TOO = 'content/ours-too.json'
/** Outside a cone on `content`, untouched by the base. */
const OUTSIDE = 'code/tool.txt'
const NEW = 'content/new.json'

let tmpDir: string
let clone: string
let git: SimpleGit
let tip: string
/** What the clone was being moved to: the branch and the base, merged. */
let target: string
let consoleSpy: MockConsole

const inClone = (file: string) => path.join(clone, file)
const gitFile = (file: string) => path.join(clone, '.git', file)
const remotePath = () => path.join(tmpDir, 'remote.git')
const text = (value: string) => `{\n  "title": "${value}"\n}\n`
const read = (file: string) => fs.readFile(inClone(file), 'utf8')
const sha = async (rev: string) => (await git.revparse([rev])).trim()
const write = async (root: string, files: Record<string, string>) => {
  for (const [file, value] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text(value))
  }
}
const save = (file: string, value: string) => write(clone, { [file]: value })
const age = async (file: string) => {
  const at = new Date(Date.now() - LEFTOVER_GIT_LOCK_MS - 60_000)
  await fs.utimes(file, at, at)
}
const leaveLock = async (name = 'index.lock') => {
  await fs.writeFile(gitFile(name), '')
  await age(gitFile(name))
}
const mark = () => writeSyncMarker(clone, MERGE_MARKER, { branch: BRANCH, tip, onto: target })
const marker = () => readSyncMarker(clone, MERGE_MARKER)
const recordedFailure = async () =>
  (await BranchMetadataFileManager.loadOnly(clone))?.branch.rebaseFailure?.message
const copies = () => listRecoveredCopies(clone, git)
async function onlyCopy(): Promise<RecoveredCopy> {
  const all = await copies()
  expect(all).toHaveLength(1)
  return all[0]
}
const inCopy = (copy: RecoveredCopy, file: string) => git.raw(['show', `${copy.ref}:${file}`])
/** What differs from the branch, as `git status --porcelain` names it. */
const changes = async () =>
  (await git.raw(['status', '--porcelain', '-uall'])).split('\n').filter(Boolean).sort()

beforeEach(async () => {
  consoleSpy = mockConsole()
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-merge-recovery-'))
  const upstream = path.join(tmpDir, 'upstream')
  clone = path.join(tmpDir, 'content-branches', BRANCH)
  await fs.mkdir(upstream)
  const base = await initTestRepo(upstream)
  await base.raw(['branch', '-M', 'main'])
  const atFork = [CONTESTED, EDITED, EDITED_LATE, REMOVED, SWAPPED, OURS, OURS_TOO, OUTSIDE]
  await write(upstream, Object.fromEntries(atFork.map((file) => [file, 'fork'])))
  await base.add(['.'])
  await base.commit('fork')
  await simpleGit().raw(['clone', '-q', '--bare', upstream, remotePath()])

  await fs.mkdir(path.dirname(clone))
  await simpleGit().clone(remotePath(), clone)
  git = simpleGit(clone)
  await git.addConfig('user.name', 'Test Bot')
  await git.addConfig('user.email', 'test@canopycms.test')
  await fs.appendFile(gitFile('info/exclude'), '\n.canopy-meta/\n')
  await git.checkoutLocalBranch(BRANCH)
  await save(CONTESTED, 'branch')
  await git.commit('branch edits', ['-a'])
  tip = await sha('HEAD')

  await base.raw(['rm', '-q', REMOVED, SWAPPED])
  await write(upstream, {
    [CONTESTED]: 'base',
    [EDITED]: 'base',
    [EDITED_LATE]: 'base',
    [ADDED]: 'base',
    [`${SWAPPED}/inside.json`]: 'base',
  })
  await base.add(['.'])
  await base.commit('base edits')
  await base.raw(['push', '-q', remotePath(), 'main'])
  await git.fetch('origin')
  const merged = await git.raw(['merge-tree', '--write-tree', '-X', 'ours', tip, 'origin/main'])
  const parents = ['-p', tip, '-p', 'origin/main']
  target = (await git.raw(['commit-tree', ...parents, '-m', 'merge', merged.trim()])).trim()
  await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
    branch: { name: BRANCH, status: 'editing', access: {}, createdBy: 'test' },
  })
})

afterEach(async () => {
  gitHook.before = undefined
  vi.restoreAllMocks()
  consoleSpy.restore()
  await fs.rm(tmpDir, { recursive: true, force: true })
})

const newWorker = () =>
  new CmsWorker({
    workspacePath: tmpDir,
    githubOwner: 'test-owner',
    githubRepo: 'test-repo',
    githubToken: 'fake-token',
    baseBranch: 'main',
  })

/** One cycle of a worker that cannot reach GitHub: it recovers, then fails at the fetch. */
async function recoverOnly(): Promise<void> {
  const worker = newWorker()
  useLocalGitHubGateway(worker, { remoteUrl: () => path.join(tmpDir, 'no-such-github.git') })
  ;(worker as unknown as { running: boolean }).running = true
  await expect(worker.syncGit()).rejects.toThrow()
}

/** The per-branch part of a cycle, with the branch at `gitHubTip` on GitHub if given. */
async function syncBranch(gitHubTip?: string) {
  const internals = newWorker() as unknown as {
    rebaseActiveBranches(
      policy?: undefined,
      gitHub?: object,
    ): Promise<{ failed: { error: string }[]; rebased: string[] }>
  }
  const tips = new Map([[BRANCH, gitHubTip]])
  return internals.rebaseActiveBranches(
    undefined,
    gitHubTip === undefined ? undefined : { tips, fetchedAt: Date.now() },
  )
}

const putOnDisk = async (rev: string, file: string) => {
  await fs.mkdir(path.dirname(inClone(file)), { recursive: true })
  await fs.writeFile(inClone(file), await git.raw(['show', `${rev}:${file}`]))
}

/** The clone as a fast-forward to {@link target} leaves it, killed at a step. */
const STEPS = {
  'before any file': () => leaveLock(),
  'after its deletions': async () => {
    await fs.rm(inClone(REMOVED))
    await fs.rm(inClone(SWAPPED))
    await leaveLock()
  },
  'part-way through its files': async () => {
    await STEPS['after its deletions']()
    for (const file of [EDITED, ADDED, `${SWAPPED}/inside.json`]) await putOnDisk(target, file)
    await fs.rm(inClone(EDITED_LATE))
  },
  'after every file': async () => {
    await STEPS['part-way through its files']()
    await putOnDisk(target, EDITED_LATE)
  },
  'after its index': async () => {
    await git.raw(['read-tree', '-m', '-u', 'HEAD', target])
  },
}
const steps = Object.keys(STEPS) as (keyof typeof STEPS)[]

describe('a merge cut off before it moved the branch', () => {
  it.each(steps)('killed %s: undone, with every save where it was', async (step) => {
    await save(OURS, 'saved before')
    await fs.rm(inClone(OURS_TOO))
    await save(NEW, 'new before')
    await git.add([NEW])
    await mark()
    await STEPS[step]()
    await save('content/new-since.json', 'new since')
    expect(await isTreeMidSync(clone)).toBe(true)

    await recoverOnly()

    expect(await sha(BRANCH)).toBe(tip)
    expect(await changes()).toEqual([
      ` D ${OURS_TOO}`,
      ` M ${OURS}`,
      '?? content/new-since.json',
      `?? ${NEW}`,
    ])
    expect(await read(OURS)).toBe(text('saved before'))
    expect(await read(NEW)).toBe(text('new before'))
    expect(await marker()).toBeNull()
    expect(await filePathExists(gitFile('index.lock'))).toBe(false)
    expect(await recordedFailure()).toBeUndefined()
    for (const copy of await copies()) expect([copy.changed, copy.deleted]).toEqual([[], []])
  })

  it.each(steps)('killed %s: a save since where it writes is copied and listed', async (step) => {
    await mark()
    await STEPS[step]()
    await save(EDITED, 'saved since')
    await recoverOnly()
    const copy = await onlyCopy()
    expect(copy.changed).toEqual([EDITED])
    expect(await inCopy(copy, EDITED)).toBe(text('saved since'))
    expect(await read(EDITED)).toBe(text('fork'))
    expect(await changes()).toEqual([])
  })

  it('lists a deletion as a person’s once git wrote its index', async () => {
    await mark()
    await STEPS['after its index']()
    await fs.rm(inClone(EDITED))
    await fs.rm(inClone(ADDED))
    await recoverOnly()
    const { deleted, unclear } = await onlyCopy()
    expect([deleted.sort(), unclear]).toEqual([[EDITED, ADDED].sort(), []])
  })

  it('lists a deletion as unclear before that', async () => {
    await mark()
    await STEPS['after every file']()
    await fs.rm(inClone(EDITED))
    await recoverOnly()
    const { deleted, unclear } = await onlyCopy()
    expect([deleted, unclear.sort()]).toEqual([[], [EDITED, REMOVED, SWAPPED].sort()])
  })

  it('lists as unclear what an earlier recovery, cut off, can have removed', async () => {
    await mark()
    await STEPS['after its index']()
    await save(EDITED, 'saved since')
    gitHook.before = async (args) => {
      if (args[0] !== 'read-tree' || args[1] !== '-m') return
      await fs.rm(inClone(EDITED_LATE))
      throw new Error('cut off')
    }
    await recoverOnly()
    gitHook.before = undefined
    await recoverOnly()
    expect((await copies()).map(({ deleted, unclear }) => [deleted, unclear.sort()])).toEqual([
      [[], []],
      [[], [EDITED_LATE, REMOVED, SWAPPED].sort()],
    ])
    expect(await changes()).toEqual([])
  })

  it('puts back a file git ignores where the merge writes it, and lists a save over it', async () => {
    await fs.appendFile(gitFile('info/exclude'), '\n/content/sub/\n')
    await mark()
    await STEPS['after every file']()
    await save(ADDED, 'saved since')
    await recoverOnly()
    const copy = await onlyCopy()
    expect(copy.changed).toEqual([ADDED])
    expect(await inCopy(copy, ADDED)).toBe(text('saved since'))
    expect(await filePathExists(inClone(ADDED))).toBe(false)
  })

  it('does not list a new entry of a person’s own that they deleted again', async () => {
    await save(NEW, 'new before')
    await git.add([NEW])
    await mark()
    await STEPS['after its index']()
    await fs.rm(inClone(NEW))
    await recoverOnly()
    const { deleted, unclear } = await onlyCopy()
    expect([deleted, unclear]).toEqual([[], []])
    expect(await changes()).toEqual([])
  })

  it('lists a new entry standing where the branch needs a file back', async () => {
    await mark()
    await STEPS['after every file']()
    await save(`${SWAPPED}/mine.json`, 'new since')
    await recoverOnly()
    expect((await onlyCopy()).changed).toContain(`${SWAPPED}/mine.json`)
    expect(await read(SWAPPED)).toBe(text('fork'))
    expect(await changes()).toEqual([])
  })

  it('finishes on a later run, whichever command of the recovery was cut off', async () => {
    let commands = 0
    for (let stopAt = 1; ; stopAt++) {
      await git.raw(['reset', '-q', '--hard', tip])
      await git.clean('f', ['-d'])
      for (const { ref } of await copies()) await git.raw(['update-ref', '-d', ref])
      await save(OURS, 'saved before')
      await mark()
      await STEPS['part-way through its files']()
      await save(EDITED, 'saved since')
      commands = 0
      gitHook.before = () => {
        if (++commands >= stopAt) throw new Error('cut off')
      }
      await recoverOnly()
      gitHook.before = undefined
      const finished = commands < stopAt
      await recoverOnly()
      const label = `cut off at command ${stopAt}`
      const holding = (await copies()).filter((copy) => copy.changed.includes(EDITED))
      expect(holding, label).not.toEqual([])
      expect(await inCopy(holding[0], EDITED)).toBe(text('saved since'))
      expect((await copies()).flatMap(({ deleted }) => deleted)).toEqual([])
      expect(await changes(), label).toEqual([` M ${OURS}`])
      expect(await read(OURS)).toBe(text('saved before'))
      expect(await marker(), label).toBeNull()
      if (finished) break
    }
    expect(commands).toBeGreaterThan(10)
  }, 240_000)

  it('waits out a fresh lock, touching nothing, and shows it', async () => {
    await mark()
    await STEPS['part-way through its files']()
    await fs.writeFile(gitFile('index.lock'), '')
    await fs.utimes(gitFile('index.lock'), new Date(), new Date())
    const before = await changes()
    await recoverOnly()
    expect(await changes()).toEqual(before)
    expect(await marker()).not.toBeNull()
    expect(await recordedFailure()).toMatch(/interrupted sync: .*index\.lock is too new/)
    const [entry] = await scanBranchHealth(path.dirname(clone), { baseBranchName: 'main' })
    expect(entry).toMatchObject({ rebaseInProgress: true })
    await age(gitFile('index.lock'))
    await recoverOnly()
    expect(await changes()).toEqual([])
    expect(await recordedFailure()).toBeUndefined()
  })

  it('puts back what git removed outside a sparse cone, and keeps deletions inside', async () => {
    await git.raw(['sparse-checkout', 'set', '--cone', 'content'])
    // As a save submitted outside the cone leaves it: on disk, with no skip-worktree bit.
    await save(OUTSIDE, 'fork')
    await git.raw(['update-index', '--no-skip-worktree', OUTSIDE])
    await mark()
    await STEPS['part-way through its files']()
    await fs.rm(inClone(OUTSIDE))
    await fs.rm(inClone(OURS))
    await recoverOnly()
    expect((await onlyCopy()).unclear).toContain(OUTSIDE)
    await git.raw(['add', '-A', '--sparse'])
    expect(await git.raw(['diff', '--cached', '--name-status', 'HEAD'])).toBe(`D\t${OURS}\n`)
  })
})

describe('a merge that had moved the branch', () => {
  it('is kept, with saves, and its old locks and marker go', async () => {
    await mark()
    await git.raw(['merge', '-q', '--ff-only', target])
    await leaveLock('HEAD.lock')
    await save(EDITED, 'saved since')
    expect(await isTreeMidSync(clone)).toBe(false)
    await recoverOnly()
    expect(await sha(BRANCH)).toBe(target)
    expect(await changes()).toEqual([` M ${EDITED}`])
    expect(await marker()).toBeNull()
    expect(await copies()).toEqual([])
    await git.commit('submit', ['-a'])
  })

  it('waits for a lock a request may hold, recording no failure', async () => {
    await mark()
    await git.raw(['merge', '-q', '--ff-only', target])
    await fs.writeFile(gitFile('index.lock'), '')
    await recoverOnly()
    expect(await marker()).not.toBeNull()
    expect(await recordedFailure()).toBeUndefined()
  })
})

it('drops a marker the branch has left behind, changing nothing', async () => {
  await mark()
  await save(OURS, 'committed')
  await git.commit('by a version that knows no marker', ['-a'])
  await save(EDITED, 'saved')
  await recoverOnly()
  expect(await read(EDITED)).toBe(text('saved'))
  expect(await marker()).toBeNull()
  expect(await copies()).toEqual([])
})

describe('the sync’s own merge', () => {
  /** Run `act` in place of the worker's first merge, or just before it if `act` does not throw. */
  const atMerge = (act: () => void | Promise<void>) => {
    gitHook.before = async (args) => {
      if (args[0] !== 'merge') return
      gitHook.before = undefined
      await act()
    }
  }

  it('is marked while it runs, the caches told first, and leaves no marker', async () => {
    const schema = async () => {
      const read = await readResourceGeneration(clone, SCHEMA_GENERATION_RESOURCE)
      return read.ok ? read.token : 'unreadable'
    }
    const before = await schema()
    let seen: unknown
    let during: string | null = null
    atMerge(async () => {
      seen = await marker()
      during = await schema()
    })
    expect((await syncBranch()).rebased).toEqual([BRANCH])
    expect(seen).toEqual({ branch: BRANCH, tip, onto: await sha(BRANCH) })
    expect(during).not.toBe(before)
    expect(await marker()).toBeNull()
  })

  it.each([true, false])('is made again after a recovery; published before: %s', async (pub) => {
    if (pub) await git.raw(['push', '-q', remotePath(), BRANCH])
    // The lock is fresh, so the worker cannot recover it itself, as a dead one cannot.
    atMerge(async () => {
      target = (await marker())?.onto ?? ''
      await STEPS['part-way through its files']()
      await fs.utimes(gitFile('index.lock'), new Date(), new Date())
      throw new Error('killed')
    })
    await syncBranch()
    expect(await isTreeMidSync(clone)).toBe(true)
    await age(gitFile('index.lock'))

    expect((await syncBranch()).failed).toEqual([])
    expect(await changes()).toEqual([])
    expect(await read(EDITED)).toBe(text('base'))
    expect(await sha(`${BRANCH}^1`)).toBe(tip)
    expect(await sha(`${BRANCH}^2`)).toBe(await sha('origin/main'))
    if (pub) {
      expect(await sha(BRANCH)).toBe(target)
      expect((await simpleGit(remotePath()).revparse([BRANCH])).trim()).toBe(target)
    }
    await syncBranch()
    expect(await recordedFailure()).toBeUndefined()
  })

  it('that fails part-way without dying is undone at once', async () => {
    atMerge(async () => {
      await STEPS['part-way through its files']()
      await fs.rm(gitFile('index.lock'))
      throw new Error('unable to write file')
    })
    expect((await syncBranch()).failed[0].error).toMatch(/unable to write/)
    expect(await changes()).toEqual([])
    expect(await marker()).toBeNull()
  })

  it('refused by git over a lock leaves no marker, as it wrote no file', async () => {
    atMerge(() => fs.writeFile(gitFile('index.lock'), ''))
    expect((await syncBranch()).failed[0].error).toMatch(/index\.lock/)
    expect(await marker()).toBeNull()
  })

  it.each(['with', 'without'])('leaves a merge begun by hand, %s MERGE_HEAD', async (kind) => {
    await git.raw(['push', '-q', remotePath(), `${target}:refs/heads/${BRANCH}`])
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
      branch: { pullRequestNumber: 1 },
    })
    await git.raw(['checkout', '-q', '-b', 'other', tip])
    await save(OURS, 'theirs')
    await git.commit('theirs', ['-a'])
    await git.raw(['checkout', '-q', BRANCH])
    await save(OURS, 'ours')
    await git.commit('ours', ['-a'])
    await git.raw(['merge', 'other']).catch(() => {})
    // Back where the incoming commits are a fast-forward, the conflict still open.
    await git.raw(['update-ref', `refs/heads/${BRANCH}`, tip])
    if (kind === 'without') await fs.rm(gitFile('MERGE_HEAD'))
    const before = await changes()
    expect(before).toEqual([`UU ${OURS}`])

    let started = false
    atMerge(() => {
      started = true
    })
    // Not a wait for a submit, which over a clean tree would end nothing.
    const { failed } = await syncBranch(target)
    expect(failed.map(({ error }) => /begun by hand/.test(error))).toEqual(
      kind === 'with' ? [true] : [],
    )

    // Not even tried: a kill before git refused would leave a marker beside the other merge.
    if (kind === 'with') expect(started).toBe(false)
    expect(await changes()).toEqual(before)
    expect(await filePathExists(gitFile('MERGE_HEAD'))).toBe(kind === 'with')
    expect(await marker()).toBeNull()
  })

  it('says so for a cherry-pick left open, touching nothing', async () => {
    await fs.writeFile(gitFile('CHERRY_PICK_HEAD'), `${tip}\n`)
    expect((await syncBranch()).failed[0].error).toMatch(/CHERRY_PICK_HEAD exists/)
    expect(await filePathExists(gitFile('CHERRY_PICK_HEAD'))).toBe(true)
    expect(await marker()).toBeNull()
  })

  it('refused over a lock a dead git left deletes it, and is made the next time', async () => {
    await leaveLock()
    await syncBranch()
    expect(await filePathExists(gitFile('index.lock'))).toBe(false)
    expect(await marker()).toBeNull()
    expect((await syncBranch()).rebased).toEqual([BRANCH])
  })

  it.each([
    ['a change', () => save(EDITED, 'saved')],
    ['a deletion', () => fs.rm(inClone(REMOVED))],
    ['a new file where it makes a folder', () => save('content/sub', 'saved')],
  ])('never starts over %s', async (_, act) => {
    await git.raw(['push', '-q', remotePath(), `${target}:refs/heads/${BRANCH}`])
    await BranchMetadataFileManager.get(clone, path.dirname(clone)).save({
      branch: { pullRequestNumber: 1 },
    })
    await act()
    const before = await changes()
    let started = false
    atMerge(() => {
      started = true
    })
    expect((await syncBranch(target)).failed).toEqual([])
    expect(started).toBe(false)
    expect(await changes()).toEqual(before)
    expect(await marker()).toBeNull()
    // With the save gone, the same commits come in, so it was all that stopped them.
    await git.raw(['reset', '-q', '--hard'])
    await git.clean('f', ['-d'])
    await syncBranch(target)
    expect(await sha(BRANCH)).toBe(target)
  })
})

it.each(['inhalt-ü', 'c"q', 'tab\there'])(
  'knows the cone of a sparse clone of %j, a name git quotes',
  async (folder) => {
    const file = `${folder}/sub/x.json`
    await save(file, 'committed')
    await git.add(['.'])
    await git.commit('another content root')
    tip = await sha('HEAD')
    await save(EDITED, 'github')
    await git.commit('on GitHub', ['-a'])
    target = await sha('HEAD')
    await git.raw(['reset', '-q', '--hard', tip])
    await git.raw(['sparse-checkout', 'set', '--cone', '--', 'content', folder])
    await save(OUTSIDE, 'fork')
    await git.raw(['update-index', '--no-skip-worktree', OUTSIDE])
    await mark()
    await fs.rm(inClone(file))
    await fs.rm(inClone(OUTSIDE))
    await recoverOnly()
    expect((await onlyCopy()).unclear).toEqual([OUTSIDE])
    expect(await filePathExists(inClone(file))).toBe(false)
    expect(await marker()).toBeNull()
  },
)

describe('with no marker, as an older version leaves it', () => {
  it('git commits nothing, System health says why, and a marker by hand recovers it', async () => {
    await STEPS['part-way through its files']()
    const before = await changes()
    await expect(git.raw(['add', '-A'])).rejects.toThrow(/index\.lock/)
    await syncBranch()
    expect(await recordedFailure()).toMatch(/Do NOT delete \.git\/index\.lock/)
    expect(await changes()).toEqual(before)

    // As the deployment guide has a person write it.
    const line = `{"branch":"${BRANCH}","tip":"${tip}","onto":"${target}"}\n`
    await fs.writeFile(gitFile('canopy-merge'), line)
    await recoverOnly()
    expect(await changes()).toEqual([])
    expect(await recordedFailure()).toBeUndefined()
  })

  it('a stale rebase marker does not delete the lock over it', async () => {
    const other = await sha('origin/main')
    await writeRebaseMarker(clone, { branch: BRANCH, tip: other, onto: other })
    await STEPS['part-way through its files']()
    await syncBranch()
    expect(await filePathExists(gitFile('index.lock'))).toBe(true)
    expect(await recordedFailure()).toMatch(/Do NOT delete/)
  })

  it('the worker’s own status takes no lock, so a kill in one leaves none', async () => {
    await save(OURS, 'saved')
    // Times git would want to store.
    await fs.utimes(inClone(EDITED), new Date(0), new Date(0))
    const before = await fs.readFile(gitFile('index'))
    await syncBranch()
    expect((await fs.readFile(gitFile('index'))).equals(before)).toBe(true)
    // A git without the setting does store them, so the check above can fail.
    await git.raw(['status'])
    expect((await fs.readFile(gitFile('index'))).equals(before)).toBe(false)
  })

  it('says nothing of an old lock over a clean tree', async () => {
    await leaveLock()
    await syncBranch()
    expect((await recordedFailure()) ?? '').not.toMatch(/Do NOT delete/)
  })
})
