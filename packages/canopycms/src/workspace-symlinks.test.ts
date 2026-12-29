import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { simpleGit } from 'simple-git'

import { stageBranchWorkspace } from './branch-provisioning'
import { BranchProvisioningBusyError } from './branch-provisioning'
import { BranchMetadataCorruptError, BranchMetadataFileManager } from './branch-metadata'
import { ContentIdIndex } from './content-id-index'
import { ContentStore, ContentStoreError, EntryGoneError } from './content-store'
import { defineCanopyTestConfig } from './config-test'
import { CommentStore } from './comment-store'
import { createCanopyContext } from './context'
import { createEntrySchemaRegistry } from './entry-schema-registry'
import { RemoteNotReadyError } from './git-manager'
import { MergeConflictStore } from './merge-conflicts'
import type { ContentId, LogicalPath, PhysicalPath, Slug } from './paths'
import { BaseBranchUnresolvedError } from './utils/base-branch'
import { withContentWriteLock } from './utils/content-write-lock'
import { bumpResourceGeneration, readResourceGeneration } from './resource-generation'
import { ProvisionLog } from './utils/provision-log'
import { SchemaUnavailableError } from './schema/schema-unavailable-error'
import { SchemaOps } from './schema/schema-store'
import { createTestCanopyServices, type CanopyServices } from './services'

/**
 * A branch whose committed tree holds symbolic links, as git writes them into a workspace. Every
 * link here points at something that exists, so "not found" means refused.
 */
const ID = 'RRMDbToFJNTf' as ContentId
const LINKED_ID = 'aB3cD4eF5gH6' as ContentId
const POSTS = 'content/posts' as LogicalPath
const SECRET = 'TOPSECRET'

const registry = createEntrySchemaRegistry({
  post: [
    { name: 'title', type: 'string' },
    { name: 'publishedOn', type: 'string' },
    { name: 'related', type: 'reference', entryTypes: ['post'] },
  ],
})
const postEntries = [{ name: 'post', format: 'json', schema: 'post', default: true }]

describe('symbolic links in a branch workspace', () => {
  let tmp: string
  let root: string
  let posts: string
  let outside: string
  let services: CanopyServices

  const branchRootOf = (name: string) => path.join(tmp, 'content-branches', name)
  const writeJson = async (file: string, data: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(data))
  }
  const addBranch = async (name: string, access: object = {}) => {
    const at = '2026-01-01T00:00:00.000Z'
    const branch = { name, status: 'editing', access, createdBy: 'x', createdAt: at, updatedAt: at }
    const dir = branchRootOf(name)
    await writeJson(path.join(dir, '.canopy-meta/branch.json'), { schemaVersion: 1, branch })
    await writeJson(path.join(dir, 'content/.collection.json'), { entries: [] })
    await writeJson(path.join(dir, 'content/posts/.collection.json'), {
      name: 'posts',
      entries: postEntries,
    })
    await writeJson(path.join(dir, `content/posts/post.hello.${ID}.json`), { title: `on ${name}` })
    await writeJson(path.join(dir, 'content/pages/.collection.json'), {
      name: 'pages',
      entries: postEntries,
    })
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-links-'))
    vi.stubEnv('CANOPYCMS_WORKSPACE_ROOT', tmp)
    vi.stubEnv('CANOPY_BOOTSTRAP_ADMIN_IDS', 'admin')
    root = branchRootOf('main')
    posts = path.join(root, 'content/posts')
    outside = path.join(tmp, 'outside')
    await fs.mkdir(path.join(tmp, 'settings'))
    await addBranch('main')
    await writeJson(path.join(outside, 'secret.json'), { title: SECRET })
    services = await createTestCanopyServices(
      defineCanopyTestConfig({
        mode: 'prod',
        defaultBaseBranch: 'main',
        defaultBranchAccess: 'allow',
        defaultPathAccess: 'allow',
        schema: {},
      }),
      {
        entrySchemaRegistry: registry,
        getSettingsBranchRoot: async () => path.join(tmp, 'settings'),
      },
    )
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(tmp, { recursive: true, force: true })
  })

  const context = () =>
    createCanopyContext({
      services,
      extractUser: async () => ({
        type: 'authenticated',
        userId: 'editor',
        name: 'E',
        email: 'e@example.com',
        groups: [],
      }),
    }).getContext()
  const store = async (at = root) => {
    const { flatSchema } = await services.branchSchemaCache.getSchema(at, registry, 'content')
    return new ContentStore(at, flatSchema)
  }
  /** Everything a file tree holds, so a test can say nothing outside the branch changed. */
  const snapshot = async (dir: string): Promise<Record<string, string>> => {
    const found: Record<string, string> = {}
    for (const e of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
      const file = path.join(e.parentPath, e.name)
      found[path.relative(dir, file)] = e.isFile() ? await fs.readFile(file, 'utf8') : 'dir'
    }
    return found
  }

  describe('a linked entry file', () => {
    const link = (target: string) =>
      fs.symlink(target, path.join(posts, `post.linked.${LINKED_ID}.json`))

    const expectAbsent = async () => {
      const ctx = await context()
      await expect(ctx.read({ entryPath: POSTS, slug: 'linked' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      expect(await ctx.readByUrlPath('/posts/linked')).toBeNull()
      expect((await ctx.listEntries()).map((e) => e.slug)).toEqual(['hello'])
      expect(JSON.stringify(await ctx.buildContentTree())).not.toContain('linked')
      expect(await (await store()).readById(LINKED_ID)).toBeNull()
      expect(await (await store()).documentExists(POSTS, 'linked' as Slug)).toBe(false)
    }

    it('reads as not found when it leads outside the workspace', async () => {
      await link(path.join(outside, 'secret.json'))
      await expectAbsent()
    })

    it("reads as not found when it leads to the workspace's own state", async () => {
      await link('../../.canopy-meta/branch.json')
      await expectAbsent()
    })

    it('reads as not found when it leads to an entry the reader may not read', async () => {
      await writeJson(path.join(outside, 'x'), {})
      await link(`post.hello.${ID}.json`)
      const real = services.createContentAccessChecker
      vi.spyOn(services, 'createContentAccessChecker').mockImplementation(async (...args) => {
        const check = await real(...args)
        return (target, level) => {
          const result = check(target, level)
          return target === `${POSTS}/hello` ? { ...result, allowed: false } : result
        }
      })
      const ctx = await context()
      expect(await ctx.readByUrlPath('/posts/hello')).toBeNull()
      expect(await ctx.readByUrlPath('/posts/linked')).toBeNull()
      expect(await ctx.listEntries()).toEqual([])
    })

    it('resolves as a missing reference', async () => {
      await link(path.join(outside, 'secret.json'))
      await writeJson(path.join(posts, `post.hello.${ID}.json`), { title: 'x', related: LINKED_ID })
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const read = await (await context()).readByUrlPath('/posts/hello')
      expect(JSON.stringify(read?.data)).not.toContain(SECRET)
      expect(read?.data).toMatchObject({ related: { unavailable: true } })
    })

    it('is not written, renamed, deleted or stamped through', async () => {
      await link(path.join(outside, 'secret.json'))
      const before = await snapshot(outside)
      const s = await store()
      const slug = 'linked' as Slug
      const { mtimeMs } = await fs.stat(path.join(outside, 'secret.json'))

      await expect(
        s.write(POSTS, slug, { format: 'json', data: { title: 'x' }, expectedVersion: mtimeMs }),
      ).rejects.toBeInstanceOf(EntryGoneError)
      await expect(s.renameEntry(POSTS, slug, 'moved' as Slug)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      await expect(s.delete(POSTS, slug)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(s.delete(POSTS, slug, { expectId: LINKED_ID })).rejects.toBeInstanceOf(
        EntryGoneError,
      )
      await expect(s.replaceRaw(POSTS, slug, { id: LINKED_ID, raw: '{}' })).rejects.toBeInstanceOf(
        EntryGoneError,
      )
      await withContentWriteLock(root, () =>
        expect(
          s.fillEmptyFieldWhileHoldingWriteLock(
            `content/posts/post.linked.${LINKED_ID}.json` as PhysicalPath,
            'json',
            'publishedOn',
            'now',
          ),
        ).rejects.toBeInstanceOf(EntryGoneError),
      )
      // A create at the slug makes an entry of its own.
      await s.write(POSTS, slug, { format: 'json', data: { title: 'new' }, expectedVersion: null })
      expect((await s.read(POSTS, slug)).data).toMatchObject({ title: 'new' })
      expect(await snapshot(outside)).toEqual(before)
    })

    it('is refused when it is swapped in after the entry was found', async () => {
      const file = path.join(posts, `post.hello.${ID}.json`)
      const open = fs.open
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        if (args[0] === file) {
          await fs.rm(file, { force: true })
          await fs.symlink(path.join(outside, 'secret.json'), file)
        }
        return open(...args)
      })
      const ctx = await context()
      expect(await ctx.readByUrlPath('/posts/hello')).toBeNull()
      expect(JSON.stringify(await ctx.listEntries())).not.toContain(SECRET)
    })
  })

  describe.each(['posts', `posts.${LINKED_ID}`])('a linked collection directory, %s', (name) => {
    beforeEach(async () => {
      await fs.rename(posts, path.join(outside, 'posts'))
      await fs.symlink(path.join(outside, 'posts'), path.join(root, 'content', name))
    })

    it('has no entries to read', async () => {
      const ctx = await context()
      const { flatSchema } = await services.branchSchemaCache.getSchema(
        path.join(tmp, 'content-branches/main'),
        registry,
        'content',
      )
      expect(flatSchema.map((item) => item.logicalPath)).not.toContain(POSTS)
      expect(await ctx.readByUrlPath('/posts/hello')).toBeNull()
      expect(await ctx.listEntries()).toEqual([])
    })

    it('takes no writes, even from a store whose schema still names it', async () => {
      await addBranch('other')
      const s = new ContentStore(
        root,
        (await services.branchSchemaCache.getSchema(branchRootOf('other'), registry, 'content'))
          .flatSchema,
      )
      const before = await snapshot(outside)
      const input = { format: 'json' as const, data: { title: 'x' } }
      // By name, the store would follow it, so refuses; an id in the name hides it altogether.
      const byName = name === 'posts'
      const refused = { code: byName ? 'NOT_FOUND' : 'ENOENT' }
      await expect(s.read(POSTS, 'hello' as Slug)).rejects.toMatchObject(refused)
      await expect(s.delete(POSTS, 'hello' as Slug)).rejects.toMatchObject(refused)
      await expect(s.renameEntry(POSTS, 'hello' as Slug, 'moved' as Slug)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      for (const run of [
        () => s.restore(POSTS, 'back' as Slug, { id: ID, entryTypeName: 'post', raw: '{}' }),
        () => s.write(POSTS, 'new' as Slug, input),
      ]) {
        if (byName) await expect(run()).rejects.toMatchObject(refused)
        else await run()
      }
      expect(await snapshot(outside)).toEqual(before)
    })
  })

  it('refuses a collection directory swapped for a link while an entry is read', async () => {
    await fs.cp(posts, path.join(outside, 'posts'), { recursive: true })
    await writeJson(path.join(outside, `posts/post.hello.${ID}.json`), { title: SECRET })
    const ctx = await context()
    await services.branchSchemaCache.getSchema(root, registry, 'content')
    const open = fs.open
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(`post.hello.${ID}.json`) && !(await isLink(posts))) {
        await fs.rename(posts, `${posts}-moved`)
        await fs.symlink(path.join(outside, 'posts'), posts)
      }
      return open(...args)
    })
    expect(await ctx.readByUrlPath('/posts/hello')).toBeNull()
    await fs.rm(posts)
    await fs.rename(`${posts}-moved`, posts)
    expect(JSON.stringify(await ctx.listEntries())).not.toContain(SECRET)
  })

  describe('a linked content root', () => {
    beforeEach(async () => {
      await fs.rename(path.join(root, 'content'), path.join(outside, 'content'))
      await fs.symlink(path.join(outside, 'content'), path.join(root, 'content'))
    })

    it('leaves the branch with no content', async () => {
      const ctx = await context()
      await expect(ctx.read({ entryPath: POSTS, slug: 'hello' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      expect(await ctx.readByUrlPath('/posts/hello')).toBeNull()
      expect(await ctx.listEntries()).toEqual([])
      expect(await ctx.buildContentTree()).toEqual([])
    })

    it('takes no schema change', async () => {
      const before = await snapshot(outside)
      const ops = new SchemaOps(path.join(root, 'content'), registry, services, root)
      await expect(
        ops.createCollection({ name: 'news', entries: [{ ...postEntries[0], format: 'json' }] }),
      ).rejects.toThrow(/symbolic link/)
      await expect(ops.updateOrder('content' as LogicalPath, [ID])).rejects.toThrow(/symbolic link/)
      expect(await snapshot(outside)).toEqual(before)
    })
  })

  it('reads a linked .collection.json as none', async () => {
    await writeJson(path.join(outside, 'meta.json'), { name: 'posts', entries: postEntries })
    await fs.rm(path.join(posts, '.collection.json'))
    await fs.symlink(path.join(outside, 'meta.json'), path.join(posts, '.collection.json'))
    const ops = new SchemaOps(path.join(root, 'content'), registry, services, root)
    expect(await ops.readCollectionMeta(POSTS)).toBeNull()
    await expect(ops.updateOrder(POSTS, [ID])).rejects.toThrow()
    expect(await fs.readFile(path.join(outside, 'meta.json'), 'utf8')).not.toContain(ID)
  })

  it('takes a multi-segment content root as linked when a directory above it is', async () => {
    await fs.mkdir(path.join(outside, 'cms'))
    await fs.rename(path.join(root, 'content'), path.join(outside, 'cms/content'))
    await fs.symlink(path.join(outside, 'cms'), path.join(root, 'cms'))
    const cache = services.branchSchemaCache
    for (const load of [
      () => cache.getSchema(root, registry, 'cms/content'),
      () => cache.resolveAndPersist(root, registry, 'cms/content'),
    ]) {
      await expect(load()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    vi.stubEnv('CANOPY_BUILD_MODE', 'true')
    for (const load of [
      () => cache.getSchema(root, registry, 'cms/content'),
      () => cache.resolveAndPersist(root, registry, 'cms/content'),
    ]) {
      await expect(load()).rejects.toThrow(/The content root cms\/content is a symbolic link/)
    }
  })

  it('reads a linked root .collection.json as none', async () => {
    await writeJson(path.join(outside, 'meta.json'), { label: SECRET, entries: postEntries })
    await fs.rm(path.join(root, 'content/.collection.json'))
    await fs.symlink(path.join(outside, 'meta.json'), path.join(root, 'content/.collection.json'))
    const ops = new SchemaOps(path.join(root, 'content'), registry, services, root)
    expect(await ops.readRootCollectionMeta()).toBeNull()
    const { schema } = await services.branchSchemaCache.getSchema(root, registry, 'content')
    expect(JSON.stringify(schema)).not.toContain(SECRET)
  })

  it('reads no cached schema once the content root is a link', async () => {
    const cache = services.branchSchemaCache
    await cache.getSchema(root, registry, 'content')
    await fs.rename(path.join(root, 'content'), path.join(outside, 'content'))
    await fs.symlink(path.join(outside, 'content'), path.join(root, 'content'))
    await expect(cache.getSchema(root, registry, 'content')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('takes no lock through a link, whether the state directory or the lock is one', async () => {
    const meta = path.join(root, '.canopy-meta')
    const elsewhere = path.join(outside, 'state')
    await fs.mkdir(path.join(elsewhere, 'content-write.lock'), { recursive: true })
    const before = await snapshot(outside)
    await fs.symlink(
      path.join(elsewhere, 'content-write.lock'),
      path.join(meta, 'content-write.lock'),
    )
    await expect(withContentWriteLock(root, async () => {})).rejects.toThrow(
      /^\.canopy-meta\/content-write\.lock is a symbolic link/,
    )
    await fs.rm(meta, { recursive: true })
    await fs.symlink(elsewhere, meta)
    await expect(withContentWriteLock(root, async () => {})).rejects.toThrow(/symbolic link/)
    const ops = new SchemaOps(path.join(root, 'content'), registry, services, root)
    await expect(ops.updateOrder('content' as LogicalPath, [ID])).rejects.toThrow(
      /where its content or metadata belongs/,
    )
    expect(await snapshot(outside)).toEqual(before)
  })

  it('reads a linked generation marker as never bumped', async () => {
    await fs.writeFile(path.join(outside, 'token'), SECRET)
    const marker = path.join(root, '.canopy-meta/x.generation')
    await fs.symlink(path.join(outside, 'token'), marker)
    expect(await readResourceGeneration(root, 'x')).toEqual({ ok: true, token: null })
    const token = await bumpResourceGeneration(root, 'x')
    expect(await readResourceGeneration(root, 'x')).toEqual({ ok: true, token })
    expect(await fs.readFile(path.join(outside, 'token'), 'utf8')).toBe(SECRET)
  })

  it('reads linked comments and conflict records as none', async () => {
    const thread = { id: 't', comments: [{ text: SECRET }] }
    await writeJson(path.join(outside, 'comments.json'), { version: 1, threads: { t: thread } })
    await writeJson(path.join(outside, 'merge-conflicts.json'), { schema: 1, entries: {} })
    for (const name of ['comments.json', 'merge-conflicts.json']) {
      await fs.symlink(path.join(outside, name), path.join(root, '.canopy-meta', name))
    }
    expect(await new CommentStore(root).listThreadsStrict()).toEqual([])
    expect((await new CommentStore(root).load()).threads).toEqual({})
    expect(await new MergeConflictStore(root).read()).toBeNull()
  })

  describe('linked branch metadata', () => {
    beforeEach(() => addBranch('feature', { allowedUsers: ['someone-else'] }))
    const relink = async (what: string, target: string) => {
      const at = path.join(branchRootOf('feature'), what)
      await fs.rm(at, { recursive: true })
      await fs.symlink(target, at)
    }

    it.each([
      ['.canopy-meta', '../main/.canopy-meta'],
      ['.canopy-meta/branch.json', '../../main/.canopy-meta/branch.json'],
    ])("takes no other branch's state for its own through %s", async (what, target) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      await relink(what, target)
      const feature = branchRootOf('feature')
      await expect(BranchMetadataFileManager.loadOnly(feature)).rejects.toBeInstanceOf(
        BranchMetadataCorruptError,
      )
      const before = await snapshot(branchRootOf('main'))
      await expect(
        BranchMetadataFileManager.get(feature, path.dirname(feature)).save({
          branch: { title: 'changed' },
        }),
      ).rejects.toBeInstanceOf(BranchMetadataCorruptError)
      expect(await snapshot(branchRootOf('main'))).toEqual(before)

      const ctx = await context()
      expect(await ctx.readByUrlPath('/posts/hello', { branch: 'feature' })).toBeNull()
      expect(await ctx.listEntries({ branch: 'feature' })).toEqual([])
      expect(logged).toHaveBeenCalled()
    })

    it('reads a file where the metadata directory belongs as damage, not as no branch', async () => {
      const feature = branchRootOf('feature')
      await fs.rm(path.join(feature, '.canopy-meta'), { recursive: true })
      expect(await BranchMetadataFileManager.loadOnly(feature)).toBeNull()
      await fs.writeFile(path.join(feature, '.canopy-meta'), '')
      await expect(BranchMetadataFileManager.loadOnly(feature)).rejects.toBeInstanceOf(
        BranchMetadataCorruptError,
      )
    })

    it('stops a workspace being made from a branch that commits one', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const source = path.join(tmp, 'source')
      await fs.mkdir(path.join(source, 'content'), { recursive: true })
      await fs.writeFile(path.join(source, 'content/x'), 'x')
      const state = path.join(tmp, 'state')
      await fs.mkdir(state)
      await fs.symlink(state, path.join(source, '.canopy-meta'))
      const git = simpleGit(source)
      await git.init(['--initial-branch=main'])
      await git.addConfig('user.name', 'T')
      await git.addConfig('user.email', 't@example.com')
      await git.add('-A')
      await git.commit('x')
      const baseRoot = path.join(tmp, 'staging')
      await fs.mkdir(baseRoot)
      const at = '2026-01-01T00:00:00.000Z'

      await expect(
        stageBranchWorkspace({
          baseRoot,
          dirName: 'main',
          branchName: 'main',
          remoteUrl: source,
          baseBranch: 'main',
          clone: { remoteName: 'origin' },
          sparseCone: ['.canopy-meta', 'content'],
          gitExcludePattern: '.canopy-meta/',
          metadata: {
            schemaVersion: 1,
            version: 0,
            branch: {
              name: 'main',
              status: 'editing',
              access: {},
              createdBy: 'x',
              createdAt: at,
              updatedAt: at,
            },
          },
          provisionLog: new ProvisionLog('main'),
        }),
      ).rejects.toBeInstanceOf(BranchMetadataCorruptError)
      expect(await fs.readdir(state)).toEqual([])
      expect(await fs.readdir(baseRoot)).toEqual([])
    })
  })

  describe('what a failed read says', () => {
    const entryFile = () => path.join(posts, `post.hello.${ID}.json`)
    const failure = async (run: () => Promise<unknown>) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      const err = await run().then(
        () => 'resolved',
        (e: Error) => JSON.stringify({ ...e, message: e.message, stack: undefined }),
      )
      const log = logged.mock.calls.flat().join(' ')
      logged.mockRestore()
      return { err, log }
    }

    it.each([
      ['malformed JSON', () => fs.writeFile(entryFile(), `${SECRET} not json`), 'not valid JSON'],
      ['an unreadable file', () => fs.chmod(entryFile(), 0), 'EACCES'],
      [
        "a file in its collection's place",
        async () => {
          await fs.rm(posts, { recursive: true })
          await fs.writeFile(posts, '')
        },
        '',
      ],
    ])('%s names neither a server path nor the content', async (_what, damage, cause) => {
      const ctx = await context()
      await services.branchSchemaCache.getSchema(root, registry, 'content')
      await damage()
      for (const run of [
        () => ctx.read({ entryPath: POSTS, slug: 'hello' }),
        () => ctx.readByUrlPath('/posts/hello'),
        () => ctx.readSibling('/posts/hello', 'x.json'),
      ]) {
        const { err, log } = await failure(run)
        expect(err).not.toContain(tmp)
        expect(err).not.toContain(SECRET)
        if (cause) {
          expect(err).toContain('content/posts/hello could not be read')
          expect(log).toContain(cause)
        }
      }
    })

    it('listings name neither a server path nor the content', async () => {
      const ctx = await context()
      vi.spyOn(services.branchSchemaCache, 'getSchema').mockRejectedValue(
        new Error(`${SECRET} at ${tmp}`),
      )
      for (const run of [() => ctx.listEntries(), () => ctx.buildContentTree()]) {
        const { err, log } = await failure(run)
        expect(err).toContain('Content listing could not be read')
        expect(err).toContain('UNREADABLE')
        expect(err).not.toContain(tmp)
        expect(err).not.toContain(SECRET)
        expect(log).toContain(SECRET)
      }
    })

    it('a build keeps the original error', async () => {
      const ctx = await context()
      const original = new Error(`${SECRET} at ${tmp}`)
      vi.stubEnv('CANOPY_BUILD_MODE', 'true')
      vi.spyOn(services.branchSchemaCache, 'getSchema').mockRejectedValue(original)
      await expect(ctx.listEntries()).rejects.toBe(original)
      await expect(ctx.read({ entryPath: POSTS, slug: 'hello' })).rejects.toBe(original)
    })

    it.each([
      [
        'a remote that is not there',
        (at: string) => new RemoteNotReadyError(at, { message: 'm', at: 'now', current: true }),
        RemoteNotReadyError,
      ],
      [
        'an unknown base branch',
        (at: string) => new BaseBranchUnresolvedError(`git said ${at}.`),
        BaseBranchUnresolvedError,
      ],
      ['any other failure, as UNREADABLE,', (at: string) => new Error(at), ContentStoreError],
    ])('%s reaches the caller without its path', async (_what, make, type) => {
      const refused = async () => {
        throw make(tmp)
      }
      const ctx = await context()
      vi.spyOn(services.branchSchemaCache, 'getSchema').mockImplementation(refused)
      vi.spyOn(services, 'resolvePendingBaseBranch').mockImplementation(refused)
      for (const run of [() => ctx.listEntries(), context]) {
        const { log } = await failure(run)
        expect(log).toContain(tmp)
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
        const err = await run().catch((e: unknown) => e)
        logged.mockRestore()
        expect(err).toBeInstanceOf(type)
        expect(JSON.stringify({ ...(err as Error), m: (err as Error).message })).not.toContain(tmp)
        if (err instanceof RemoteNotReadyError) {
          expect(err.workerStartupFailure).toMatchObject({ current: true })
        }
      }
    })

    it.each([
      ['a workspace still being made', new BranchProvisioningBusyError('main')],
      [
        'an entry type the running code lacks',
        new SchemaUnavailableError('post', {
          reason: 'unknown-schema',
          schemaRef: 'post',
          metaFile: 'content/.collection.json',
        }),
      ],
    ])('%s says so', async (_what, original) => {
      const ctx = await context()
      vi.spyOn(services.branchSchemaCache, 'getSchema').mockRejectedValue(original)
      await expect(ctx.listEntries()).rejects.toBe(original)
    })

    it.each(['extract', 'filter', 'sort'])("keeps what a page's own %s throws", async (name) => {
      await writeJson(path.join(posts, `post.other.${LINKED_ID}.json`), { title: 'other' })
      const notFound = Object.assign(new Error('NEXT_HTTP_ERROR_FALLBACK;404'), { digest: 'd' })
      const options = {
        [name]: () => {
          throw notFound
        },
      }
      const ctx = await context()
      await expect(ctx.listEntries(options)).rejects.toBe(notFound)
      await expect(ctx.buildContentTree(options)).rejects.toBe(notFound)
    })

    it("keeps what a page's own buildPath throws", async () => {
      const notFound = Object.assign(new Error('NEXT_HTTP_ERROR_FALLBACK;404'), { digest: 'd' })
      const ctx = await context()
      const buildPath = () => {
        throw notFound
      }
      await expect(ctx.buildContentTree({ buildPath })).rejects.toBe(notFound)
    })

    it("leaves the framework's own errors from extractUser alone", async () => {
      const dynamic = new Error('dynamic usage')
      await expect(
        createCanopyContext({
          services,
          extractUser: () => Promise.reject(dynamic),
        }).getContext(),
      ).rejects.toBe(dynamic)
    })

    it.each([
      ['damaged', (file: string) => fs.writeFile(file, '{')],
      ['unreadable', (file: string) => fs.chmod(file, 0)],
      [
        'a directory',
        async (file: string) => {
          await fs.rm(file)
          await fs.mkdir(file)
        },
      ],
    ])('a branch whose metadata is %s reads as a missing one', async (_what, damage) => {
      await addBranch('feature', { allowedUsers: ['someone-else'] })
      await damage(path.join(branchRootOf('feature'), '.canopy-meta/branch.json'))
      const ctx = await context()
      const ask = async (branch: string) => [
        (await failure(() => ctx.read({ entryPath: POSTS, slug: 'hello', branch }))).err.replaceAll(
          branch,
          '<branch>',
        ),
        (await failure(() => ctx.readByUrlPath('/posts/hello', { branch }))).err,
        (await failure(() => ctx.listEntries({ branch }))).err,
        (await failure(() => ctx.readSibling('/posts/hello', 'x.json', { branch }))).err,
      ]
      expect(await ask('feature')).toEqual(await ask('never-created'))
    })
  })
})

describe('links the ID index meets', () => {
  let root: string
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-index-')))
    await fs.mkdir(path.join(root, 'branch/content/posts'), { recursive: true })
    await fs.mkdir(path.join(root, 'other/content'), { recursive: true })
    await fs.writeFile(path.join(root, `other/content/post.theirs.${ID}.json`), '{}')
  })
  afterEach(() => fs.rm(root, { recursive: true, force: true }))

  const indexed = async (start: string) => {
    const index = new ContentIdIndex(path.join(root, 'branch'))
    await index.buildFromFilenames(start)
    return index.getAllLocations().map((l) => l.relativePath)
  }

  it('skips a linked file and a linked directory', async () => {
    const content = path.join(root, 'branch/content')
    await fs.writeFile(path.join(content, `posts/post.mine.${ID}.json`), '{}')
    await fs.symlink(
      path.join(root, `other/content/post.theirs.${ID}.json`),
      path.join(content, `posts/post.a.${LINKED_ID}.json`),
    )
    await fs.symlink(path.join(root, 'other/content'), path.join(content, 'a'))
    expect(await indexed('content')).toEqual([`content/posts/post.mine.${ID}.json`])
  })

  it.each([
    ['the content root', 'content', 'content', '../other/content'],
    ['the content root, to the workspaces', 'content', 'content', '..'],
    ['a directory above the content root', 'cms/content', 'cms', '../other'],
  ])('finds nothing where %s is a link', async (_what, start, link, target) => {
    await fs.rm(path.join(root, 'branch/content'), { recursive: true })
    await fs.symlink(target, path.join(root, 'branch', link))
    expect(await indexed(start)).toEqual([])
  })
})

const isLink = async (file: string) => (await fs.lstat(file)).isSymbolicLink()
