import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  ContentWriteLockBusyError,
  tryAcquireContentWriteLock,
  UnfinishedRebaseError,
  withContentWriteLock,
} from './content-write-lock'
import { mockConsole } from '../test-utils/console-spy'

/**
 * Captures the `onCompromised` callback so a test can lose the lock mid-hold
 * without waiting out proper-lockfile's refresh heartbeat. Delegates to the
 * real implementation otherwise.
 */
const compromiseHook = vi.hoisted(() => ({ fire: undefined as ((err: Error) => void) | undefined }))

vi.mock('./provisioning-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./provisioning-lock')>()
  return {
    ...actual,
    tryAcquireProvisioningLock: (
      ...args: Parameters<typeof actual.tryAcquireProvisioningLock>
    ): ReturnType<typeof actual.tryAcquireProvisioningLock> => {
      compromiseHook.fire = args[2]
      return actual.tryAcquireProvisioningLock(...args)
    },
  }
})

describe('withContentWriteLock outcomes', () => {
  let branchRoot: string

  beforeEach(async () => {
    branchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-cwl-'))
  })

  afterEach(async () => {
    compromiseHook.fire = undefined
    await fs.rm(branchRoot, { recursive: true, force: true })
  })

  it('never recreates a branch root that no longer exists', async () => {
    const goneRoot = path.join(branchRoot, 'deleted-branch')
    const work = vi.fn()

    await expect(withContentWriteLock(goneRoot, work, 50)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(work).not.toHaveBeenCalled()
    await expect(fs.stat(goneRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it("reports 'not-run' when the wait expires, without running the work", async () => {
    const release = await tryAcquireContentWriteLock(branchRoot)
    const work = vi.fn().mockResolvedValue('done')
    try {
      const err = await withContentWriteLock(branchRoot, work, 50).then(
        () => null,
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(ContentWriteLockBusyError)
      expect((err as ContentWriteLockBusyError).outcome).toBe('not-run')
      expect(work).not.toHaveBeenCalled()
    } finally {
      await release()
    }
  })

  it("reports 'unknown' when the lock is lost while the work runs", async () => {
    const consoleSpy = mockConsole()
    const err = await withContentWriteLock(branchRoot, async () => {
      compromiseHook.fire?.(new Error('lock taken over'))
      return 'done'
    }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ContentWriteLockBusyError)
    expect((err as ContentWriteLockBusyError).outcome).toBe('unknown')
    expect(consoleSpy).toHaveWarned(/compromised/)
    consoleSpy.restore()
  })

  /** What an acquirer taking the lock over does to the holder's lease. */
  const revokeLease = async () => {
    const leases = path.join(branchRoot, '.canopy-meta', 'content-write.leases')
    for (const name of await fs.readdir(leases)) {
      await fs.rm(path.join(leases, name), { recursive: true })
    }
  }

  it('writes nothing when the lock is taken over between staging the text and publishing it', async () => {
    const target = path.join(branchRoot, 'entry.md')
    const write = fs.writeFile
    const spy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(...args)
      await revokeLease()
    })
    await expect(
      withContentWriteLock(branchRoot, (lease) => lease.writeFile(target, 'text')),
    ).rejects.toMatchObject({ outcome: 'not-run' })
    spy.mockRestore()
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it("reports 'unknown' for a takeover after a first change, and refuses the second", async () => {
    const [one, two] = [path.join(branchRoot, 'one'), path.join(branchRoot, 'two')]
    await expect(
      withContentWriteLock(branchRoot, async (lease) => {
        await lease.writeFile(one, 'text')
        await revokeLease()
        await lease.writeFile(two, 'text')
      }),
    ).rejects.toMatchObject({ outcome: 'unknown' })
    expect(await fs.readFile(one, 'utf8')).toBe('text')
    await expect(fs.stat(two)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('never reports success for work whose lock was taken over, though it wrote nothing since', async () => {
    await expect(withContentWriteLock(branchRoot, revokeLease)).rejects.toMatchObject({
      outcome: 'unknown',
    })
  })

  it('leaves no staged file behind when a write fails for another reason', async () => {
    const dir = path.join(branchRoot, 'a-directory')
    await fs.mkdir(path.join(dir, 'x'), { recursive: true })
    await withContentWriteLock(branchRoot, async (lease) => {
      await expect(lease.writeFile(dir, 'text')).rejects.not.toBeInstanceOf(
        ContentWriteLockBusyError,
      )
      expect(await lease.isHeld()).toBe(true)
    })
    expect(await fs.readdir(path.join(branchRoot, '.canopy-meta', 'content-write.leases'))).toEqual(
      [],
    )
  })

  it('does not evict the next holder when it was taken over before it made its lease', async () => {
    const consoleSpy = mockConsole()
    const marker = path.join(branchRoot, '.canopy-meta', 'content-write.lock')
    const mkdir = fs.mkdir
    let next: Awaited<ReturnType<typeof tryAcquireContentWriteLock>> | undefined
    const leases = path.join(branchRoot, '.canopy-meta', 'content-write.leases')
    const spy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      if (args[0] === leases && !next) {
        // Held up here while its marker goes stale and another process takes the lock.
        spy.mockRestore()
        const old = new Date(Date.now() - 31_000)
        await fs.utimes(marker, old, old)
        next = await tryAcquireContentWriteLock(branchRoot)
      }
      return mkdir(...args)
    })
    await expect(tryAcquireContentWriteLock(branchRoot)).rejects.toMatchObject({ code: 'ELOCKED' })
    expect(await next?.isHeld()).toBe(true)
    await expect(fs.stat(marker)).resolves.toBeDefined()
    consoleSpy.restore()
  })

  it('reports a marker missing at release as a lost lock', async () => {
    const consoleSpy = mockConsole()
    await expect(
      withContentWriteLock(branchRoot, () =>
        fs.rmdir(path.join(branchRoot, '.canopy-meta', 'content-write.lock')),
      ),
    ).rejects.toMatchObject({ outcome: 'unknown' })
    consoleSpy.restore()
  })

  it('refuses work while a rebase is in progress, and lets go of the lock', async () => {
    const state = path.join(branchRoot, '.git', 'rebase-merge')
    await fs.mkdir(state, { recursive: true })
    const work = vi.fn()
    const err = await withContentWriteLock(branchRoot, work).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(UnfinishedRebaseError)
    expect(err).toMatchObject({ outcome: 'not-run' })
    // It lasts until the worker's next cycle, so "in a moment" would be untrue.
    expect((err as Error).message).toContain('This can take a few minutes')
    expect(work).not.toHaveBeenCalled()
    await fs.rmdir(state)
    await withContentWriteLock(branchRoot, async () => {})
  })

  it('refuses work while it cannot tell whether a rebase is in progress', async () => {
    const consoleSpy = mockConsole()
    const dotGit = path.join(branchRoot, '.git')
    await fs.mkdir(dotGit)
    const open = fs.open
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (args[0] !== path.join(dotGit, 'rebase-merge')) return open(...args)
      throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
    })
    const work = vi.fn()
    try {
      const err = await withContentWriteLock(branchRoot, work).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ContentWriteLockBusyError)
      expect(work).not.toHaveBeenCalled()
      expect(consoleSpy).toHaveWarned(/could not tell whether .* is mid-rebase/)
    } finally {
      spy.mockRestore()
      consoleSpy.restore()
    }
  })
})
