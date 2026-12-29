/**
 * The content-write lock between two real processes: a writer that cannot refresh the lock, and
 * another that finds it stale. The marker's age is set rather than waited for, so nothing sleeps.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { tryAcquireContentWriteLock, withContentWriteLock } from './content-write-lock'

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..')
const CHILD = path.join(__dirname, '..', '__integration__', 'fixtures', 'lock-child.ts')

let branchRoot: string
let target: string
let resume: string
let marker: string
let child: ChildProcess | undefined

beforeEach(async () => {
  branchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-cwl-two-'))
  await fs.mkdir(path.join(branchRoot, 'content'))
  target = path.join(branchRoot, 'content', 'entry.md')
  resume = path.join(branchRoot, 'resume')
  marker = path.join(branchRoot, '.canopy-meta', 'content-write.lock')
})

afterEach(async () => {
  child?.kill('SIGKILL')
  child = undefined
  await fs.rm(branchRoot, { recursive: true, force: true })
})

/** Starts the other writer. `next()` resolves with each line it prints. */
function startWriter(): { next: () => Promise<string>; exited: Promise<void> } {
  const proc = spawn(process.execPath, ['--import', 'tsx', CHILD, branchRoot, target, resume], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  child = proc
  const lines: string[] = []
  const waiting: ((line: string) => void)[] = []
  proc.stdout.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const take = waiting.shift()
      if (take) take(line)
      else lines.push(line)
    }
  })
  return {
    next: () =>
      new Promise((resolve) => {
        const line = lines.shift()
        if (line === undefined) waiting.push(resolve)
        else resolve(line)
      }),
    exited: new Promise((resolve) => proc.on('exit', () => resolve())),
  }
}

const ageMarker = async (ms: number) => {
  const then = new Date(Date.now() - ms)
  await fs.utimes(marker, then, then)
}

describe('the content-write lock between processes', () => {
  it('keeps a second writer out while the first is fresh', async () => {
    const writer = startWriter()
    expect(await writer.next()).toBe('held')
    await expect(tryAcquireContentWriteLock(branchRoot)).rejects.toMatchObject({ code: 'ELOCKED' })
    await fs.writeFile(resume, '')
    expect(await writer.next()).toBe('saved')
    expect(await fs.readFile(target, 'utf8')).toBe('first\n')
  })

  it('refuses the write of a holder that was taken over, and leaves the next holder its lock', async () => {
    const writer = startWriter()
    expect(await writer.next()).toBe('held')
    await ageMarker(31_000)

    await withContentWriteLock(branchRoot, async (lease) => {
      await lease.writeFile(target, 'second\n')
      await fs.writeFile(resume, '')
      expect(await writer.next()).toBe('refused not-run')
      await writer.exited
      // The first holder has released: the lock must still be this one's.
      await expect(fs.stat(marker)).resolves.toBeDefined()
      expect(await lease.isHeld()).toBe(true)
    })
    expect(await fs.readFile(target, 'utf8')).toBe('second\n')
  })

  it('recovers the lock of a holder that crashed', async () => {
    const writer = startWriter()
    expect(await writer.next()).toBe('held')
    child?.kill('SIGKILL')
    await writer.exited
    await expect(tryAcquireContentWriteLock(branchRoot)).rejects.toMatchObject({ code: 'ELOCKED' })

    await ageMarker(31_000)
    await withContentWriteLock(branchRoot, (lease) => lease.writeFile(target, 'second\n'))
    expect(await fs.readFile(target, 'utf8')).toBe('second\n')
    // Nothing of either hold is left behind.
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readdir(path.join(branchRoot, '.canopy-meta', 'content-write.leases'))).toEqual(
      [],
    )
  })
})
