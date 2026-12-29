/**
 * What `ContentStore.write` does under the branch's content-write lock: no serialising, and no
 * write once the lock is another's.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { flattenSchema } from './config'
import { defineCanopyTestConfig } from './config-test'
import { BranchSyncingError, ContentConflictError, ContentStore } from './content-store'
import { unsafeAsLogicalPath, unsafeAsSlug } from './paths/test-utils'
import { filePathExists } from './utils/fs'

/** Runs as each serialisation ends, given how many have run. */
const hooks = vi.hoisted(() => ({
  serialized: undefined as ((count: number) => void) | undefined,
  count: 0,
}))
vi.mock('./utils/content-serialize', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils/content-serialize')>()
  return {
    ...actual,
    serializeEntry: (...args: Parameters<typeof actual.serializeEntry>) => {
      const text = actual.serializeEntry(...args)
      hooks.count++
      hooks.serialized?.(hooks.count)
      return text
    },
  }
})

const schema = {
  collections: [
    {
      name: 'posts',
      path: 'posts',
      entries: [{ name: 'post', format: 'yaml' as const, schema: [] }],
    },
  ],
} as const
const posts = unsafeAsLogicalPath('content/posts')
const hello = unsafeAsSlug('hello')
const yaml = (title: string, expectedVersion?: number) => ({
  format: 'yaml' as const,
  data: { title },
  expectedVersion,
})

let root: string
let store: ContentStore
let marker: string
let file: string
let version: number

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-write-hold-'))
  marker = path.join(root, '.canopy-meta', 'content-write.lock')
  store = new ContentStore(
    root,
    flattenSchema(schema, defineCanopyTestConfig({ schema }).contentRoot),
  )
  const written = await store.write(posts, hello, yaml('v1'))
  file = written.absolutePath
  version = written.version ?? NaN
  hooks.count = 0
})

afterEach(async () => {
  hooks.serialized = undefined
  await fs.rm(root, { recursive: true, force: true })
})

describe('ContentStore.write', () => {
  it('serialises before it takes the lock', async () => {
    const { existsSync } = await import('node:fs')
    const held: boolean[] = []
    hooks.serialized = () => held.push(existsSync(marker))
    await store.write(posts, hello, yaml('v2', version))
    await store.write(posts, unsafeAsSlug('new'), yaml('n', undefined))
    expect(held).toEqual([false, false])
  })

  it('serialises again, still outside the lock, when the file changed in between', async () => {
    const { existsSync, writeFileSync } = await import('node:fs')
    const held: boolean[] = []
    hooks.serialized = (count) => {
      held.push(existsSync(marker))
      if (count === 1) writeFileSync(file, '# kept from the other writer\ntitle: other\n')
    }
    await store.write(posts, hello, yaml('v2'))
    expect(await fs.readFile(file, 'utf8')).toBe('# kept from the other writer\ntitle: v2\n')
    expect(held).toEqual([false, false])
  })

  // Only commits are refused then: the worker may need an operator before it can clear one.
  it('saves while an unfinished rebase is on disk', async () => {
    await fs.mkdir(path.join(root, '.git', 'rebase-merge'), { recursive: true })
    await store.write(posts, hello, yaml('v2', version))
    expect(await fs.readFile(file, 'utf8')).toBe('title: v2\n')
  })

  it('refuses a versioned write whose file changed in between', async () => {
    const { utimesSync, writeFileSync } = await import('node:fs')
    hooks.serialized = () => {
      writeFileSync(file, 'title: other\n')
      utimesSync(file, new Date(), new Date(version + 5000))
    }
    await expect(store.write(posts, hello, yaml('v2', version))).rejects.toBeInstanceOf(
      ContentConflictError,
    )
    expect(await fs.readFile(file, 'utf8')).toBe('title: other\n')
  })

  it('does not serialise for a version the file no longer has', async () => {
    await expect(store.write(posts, hello, yaml('v2', version - 1))).rejects.toBeInstanceOf(
      ContentConflictError,
    )
    expect(hooks.count).toBe(0)
  })

  it('gives up as a conflict on a file that changes every time', async () => {
    const { writeFileSync } = await import('node:fs')
    hooks.serialized = (count) => writeFileSync(file, `title: other${count}\n`)
    await expect(store.write(posts, hello, yaml('v2'))).rejects.toBeInstanceOf(ContentConflictError)
    expect(await fs.readFile(file, 'utf8')).toMatch(/^title: other\d+\n$/)
  })

  it.each([
    ['write', () => store.write(posts, hello, yaml('v2', version))],
    ['delete', () => store.delete(posts, hello)],
    ['renameEntry', () => store.renameEntry(posts, hello, unsafeAsSlug('renamed'))],
  ])('%s changes nothing once another process has the lock', async (_name, mutate) => {
    // The last step before each of the three changes the tree is reading its directory; a
    // takeover revokes every lease, which is done here in its place.
    const leases = path.join(root, '.canopy-meta', 'content-write.leases')
    const readdir = vi.spyOn(fs, 'readdir')
    const real = readdir.getMockImplementation() ?? fs.readdir
    readdir.mockRestore()
    const dir = path.dirname(file)
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (...args: unknown[]) => {
      if (args[0] === dir && (await filePathExists(marker))) {
        for (const lease of await (real as typeof fs.readdir)(leases)) {
          await fs.rm(path.join(leases, lease), { recursive: true })
        }
      }
      return (real as (...a: unknown[]) => Promise<unknown>)(...args)
    }) as typeof fs.readdir)
    let err: unknown
    try {
      await mutate()
    } catch (e: unknown) {
      err = e
    } finally {
      spy.mockRestore()
    }
    expect(err).toBeInstanceOf(BranchSyncingError)
    expect((err as BranchSyncingError).outcome).toBe('not-run')
    expect(await fs.readdir(dir)).toEqual([path.basename(file)])
    expect(await fs.readFile(file, 'utf8')).toBe('title: v1\n')
  })
})
