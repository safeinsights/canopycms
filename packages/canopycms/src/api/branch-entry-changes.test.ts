/**
 * GET /:branch/changes/...entryPath against a real branch clone, with the real path-ACL layer.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { simpleGit, type SimpleGit } from 'simple-git'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { defineCanopyTestConfig } from '../config-test'
import { flattenSchema, type PathPermission, type RootCollectionConfig } from '../config'
import { createCheckBranchAccess } from '../authorization'
import { createTestContentAccess, unsafeAsPermissionPath } from '../authorization/test-utils'
import { deleteEntry } from './entries'
import { SchemaOps, SchemaStoreBusyError } from '../schema/schema-store'
import { BranchSyncingError, ContentStore } from '../content-store'
import { bumpContentIndexGeneration } from '../content-index-generation'
import { GitManager } from '../git-manager'
import {
  createMockApiContext,
  createMockBranchContext,
  initTestRepo,
  openBareRepo,
} from '../test-utils'
import {
  unsafeAsBranchName,
  unsafeAsContentId,
  unsafeAsLogicalPath,
  unsafeAsSlug,
} from '../paths/test-utils'
import { mockConsole } from '../test-utils/console-spy'
import { matchRoute } from '../http/router'
import { buildCanopyRoutes } from './routes'
import type { ApiContext, ApiRequest } from './types'
import {
  readBranchEntryChange,
  restoreBranchEntry,
  type BranchEntryChangeResponse,
  type RestoreEntryResponse,
} from './branch-entry-changes'

const postFields = [
  { name: 'title', type: 'string' as const, isTitle: true },
  {
    name: 'sections',
    type: 'block' as const,
    templates: [
      { name: 'hero', fields: [{ name: 'heading', type: 'string' as const }] },
      { name: 'text', fields: [{ name: 'copy', type: 'markdown' as const }] },
    ],
  },
]
const noteFields = [
  { name: 'title', type: 'string' as const, isTitle: true },
  { name: 'on', type: 'date' as const },
  { name: 'content', type: 'markdown' as const, isBody: true },
]
const titleOnly = [{ name: 'title', type: 'string' as const, isTitle: true }]
const schema: RootCollectionConfig = {
  entries: [{ name: 'page', format: 'json', schema: titleOnly }],
  collections: [
    { name: 'blog', path: 'blog', entries: [{ name: 'post', format: 'json', schema: postFields }] },
    { name: 'notes', path: 'notes', entries: [{ name: 'note', format: 'md', schema: noteFields }] },
    { name: 'data', path: 'data', entries: [{ name: 'item', format: 'yaml', schema: titleOnly }] },
    {
      name: 'private',
      path: 'private',
      entries: [{ name: 'post', format: 'json', schema: titleOnly }],
    },
  ],
}

const BLOG = 'blog.q52DCVPuH4ga'
const NOTES = 'notes.Hq2Wd3Rt4Yu5'
const DATA = 'data.Lm6Nb7Vc8Xz9'
const PRIVATE = 'private.Kp3Lm4Nq5Rs6'
const ID = {
  hello: 'zY9xW8vU7tS6',
  old: 'pQ2rS3tU4vW5',
  memo: 'Ab2Cd3Ef4Gh5',
  dated: 'Rs2Tu3Vw4Xy5',
  item: 'Jk6Lm7Np8Qr9',
  secret: 'mN8bV7cX6zL5',
  fresh: 'Ff4Gg5Hh6Jj7',
}
const helloPost = {
  title: 'Hello',
  sections: [
    { template: 'hero', value: { heading: 'Welcome' } },
    { template: 'text', value: { copy: 'Some words' } },
  ],
}
const files = {
  hello: `content/${BLOG}/post.hello.${ID.hello}.json`,
  old: `content/${BLOG}/post.old-news.${ID.old}.json`,
  memo: `content/${NOTES}/note.memo.${ID.memo}.md`,
  dated: `content/${NOTES}/note.dated.${ID.dated}.md`,
  item: `content/${DATA}/item.thing.${ID.item}.yaml`,
  secret: `content/${PRIVATE}/post.secret.${ID.secret}.json`,
}
const seedText: Record<keyof typeof files, string> = {
  hello: JSON.stringify(helloPost),
  old: JSON.stringify({ title: 'Old news' }),
  memo: '---\ntitle: Memo\n---\nFirst line\nSecond line\n',
  dated: '---\ntitle: Dated\non: 2024-05-01\n---\nBody\n',
  item: 'title: Thing\n',
  secret: JSON.stringify({ title: 'Secret' }),
}

let tmpDir: string
let branchRoot: string
let clone: SimpleGit

const write = async (file: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(branchRoot, file)), { recursive: true })
  await fs.writeFile(path.join(branchRoot, file), text, 'utf8')
}

beforeEach(async () => {
  tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-entry-change-')))
  const remotePath = path.join(tmpDir, 'remote.git')
  await fs.mkdir(remotePath)
  await openBareRepo(remotePath).init(true)
  const seedPath = path.join(tmpDir, 'seed')
  await fs.mkdir(seedPath)
  const seed = await initTestRepo(seedPath)
  await seed.raw(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  for (const [name, file] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(seedPath, file)), { recursive: true })
    await fs.writeFile(path.join(seedPath, file), seedText[name as keyof typeof files], 'utf8')
  }
  await seed.raw(['add', '--', '.'])
  await seed.commit('base')
  await seed.addRemote('origin', remotePath)
  await seed.push('origin', 'main')
  branchRoot = path.join(tmpDir, 'feature')
  await GitManager.cloneRepo(remotePath, branchRoot, 'main')
  clone = simpleGit({ baseDir: branchRoot })
  await clone.raw(['checkout', '-q', '-b', 'feature', 'origin/main'])
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

const createCtx = (
  options: {
    rules?: PathPermission[]
    git?: (repoPath: string) => GitManager
    /** The schema now, for a branch that changed it. */
    currentSchema?: RootCollectionConfig
    /** The branch's workflow status, for a write a locked branch refuses. */
    status?: 'submitted'
  } = {},
): ApiContext => {
  const config = defineCanopyTestConfig({ defaultBranchAccess: 'allow', schema })
  const checkBranchAccess = createCheckBranchAccess('allow')
  const access = createTestContentAccess({
    checkBranchAccess,
    loadPathPermissions: vi.fn().mockResolvedValue(options.rules ?? []),
    defaultPathAccess: 'allow',
    mode: 'dev',
    getSettingsBranchRoot: () => Promise.resolve(branchRoot),
  })
  const branchContext = createMockBranchContext({
    branchName: 'feature',
    baseRoot: tmpDir,
    branchRoot,
    createdBy: 'creator',
  })
  branchContext.branch.baseBranch = 'main'
  if (options.status) branchContext.branch.status = options.status
  return createMockApiContext({
    services: {
      config,
      checkBranchAccess,
      ...access,
      createGitManagerFor: (repoPath, opts) =>
        options.git?.(repoPath) ??
        new GitManager({ repoPath, baseBranch: opts?.baseBranch ?? 'main', remote: 'origin' }),
    },
    branchContext: {
      ...branchContext,
      flatSchema: flattenSchema(options.currentSchema ?? schema, config.contentRoot),
    },
  })
}

const user: ApiRequest['user'] = { type: 'authenticated', userId: 'u1', groups: [] }

const entryChange = (
  ctx: ApiContext,
  entryPath: string,
  from?: string,
  id?: string,
): Promise<BranchEntryChangeResponse> =>
  readBranchEntryChange.handler(
    ctx,
    { user },
    {
      branch: unsafeAsBranchName('feature'),
      entryPath: unsafeAsLogicalPath(entryPath),
      ...(from && { from: unsafeAsLogicalPath(from) }),
      ...(id && { id: unsafeAsContentId(id) }),
    },
  )

const ok = async (ctx: ApiContext, entryPath: string, from?: string, id?: string) => {
  const res = await entryChange(ctx, entryPath, from, id)
  expect(res).toMatchObject({ ok: true, status: 200 })
  return res.data!
}

const notComparable = { ok: false, status: 404, error: "This entry can't be compared." }
const insidersOnly: PathPermission[] = [
  { path: unsafeAsPermissionPath('content/private/**'), read: { allowedGroups: ['insiders'] } },
]

describe('GET /:branch/changes/...entryPath', () => {
  it('reads a modified entry’s base and saved sides, with the fork point', async () => {
    await write(files.hello, JSON.stringify({ ...helloPost, title: 'Hello again' }))
    const data = await ok(createCtx(), 'content/blog/hello')
    expect(data.mergeBaseSha).toMatch(/^[0-9a-f]{40}$/)
    expect(data.before).toMatchObject({
      format: 'json',
      entryType: 'post',
      data: { title: 'Hello' },
    })
    expect(data.after).toMatchObject({
      format: 'json',
      entryType: 'post',
      data: { title: 'Hello again' },
    })
  })

  it('takes a logical path without the content root, as content reads do', async () => {
    await write(files.hello, JSON.stringify({ ...helloPost, title: 'Hello again' }))
    expect((await ok(createCtx(), 'blog/hello')).before?.data.title).toBe('Hello')
  })

  it('has no base side for an entry new on the branch', async () => {
    await write(`content/${BLOG}/post.fresh.${ID.fresh}.json`, JSON.stringify({ title: 'Fresh' }))
    const data = await ok(createCtx(), 'content/blog/fresh')
    expect(data.before).toBeNull()
    expect(data.after?.data.title).toBe('Fresh')
  })

  it('has no base side for a new entry reusing a deleted one’s slug under another id', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    await write(`content/${BLOG}/post.old-news.${ID.fresh}.json`, JSON.stringify({ title: 'New' }))
    const data = await ok(createCtx(), 'content/blog/old-news')
    expect(data.before).toBeNull()
    expect(data.after?.data.title).toBe('New')
  })

  it('has no saved side for an entry the branch deleted', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    const data = await ok(createCtx(), 'content/blog/old-news')
    expect(data.after).toBeNull()
    expect(data.before).toMatchObject({ entryType: 'post', data: { title: 'Old news' } })
  })

  it('reads a moved entry’s base side from `from`, matched by content id', async () => {
    const moved = `content/${BLOG}/post.hello-again.${ID.hello}.json`
    await fs.rename(path.join(branchRoot, files.hello), path.join(branchRoot, moved))
    const data = await ok(createCtx(), 'content/blog/hello-again', 'content/blog/hello')
    expect(data.before?.data.title).toBe('Hello')
    expect(data.after?.data.title).toBe('Hello')
  })

  it('finds the base side when the collection’s directory was renamed on the branch', async () => {
    await clone.raw(['mv', `content/${BLOG}`, 'content/blog.Zz9Yy8Xx7Ww6'])
    await write(
      `content/blog.Zz9Yy8Xx7Ww6/post.hello.${ID.hello}.json`,
      JSON.stringify({ ...helloPost, title: 'Renamed dir' }),
    )
    const data = await ok(createCtx(), 'content/blog/hello')
    expect(data.before?.data.title).toBe('Hello')
    expect(data.after?.data.title).toBe('Renamed dir')
  })

  it('answers 404 for a moved entry whose `from` the user can’t read', async () => {
    const moved = `content/${BLOG}/post.secret.${ID.secret}.json`
    await fs.rename(path.join(branchRoot, files.secret), path.join(branchRoot, moved))
    const res = await entryChange(
      createCtx({ rules: insidersOnly }),
      'content/blog/secret',
      'content/private/secret',
    )
    expect(res).toEqual(notComparable)
  })

  it('answers 404 for an entry the user can’t read, as for one that isn’t there', async () => {
    await write(files.secret, JSON.stringify({ title: 'Secret edited' }))
    const ctx = createCtx({ rules: insidersOnly })
    expect(await entryChange(ctx, 'content/private/secret')).toEqual(notComparable)
    expect(await entryChange(ctx, 'content/private/missing')).toEqual(notComparable)
    expect(await entryChange(createCtx(), 'content/blog/missing')).toEqual(notComparable)
  })

  describe('judges the path it reads, not the path as sent', () => {
    const helloOnly: PathPermission[] = [
      { path: unsafeAsPermissionPath('content/blog/hello'), read: { allowedGroups: ['insiders'] } },
    ]

    it.each(['content/blog/HELLO', 'content/blog//hello', 'content//blog/hello', 'blog/Hello'])(
      'answers 404 for %s, which reads a restricted entry',
      async (sent) => {
        await write(files.hello, JSON.stringify({ ...helloPost, title: 'Hello again' }))
        expect(await entryChange(createCtx({ rules: helloOnly }), sent)).toEqual(notComparable)
        // Without the rule the same spelling reads that entry.
        expect((await ok(createCtx(), sent)).after?.data.title).toBe('Hello again')
      },
    )

    it('answers 404 for a `from` spelled differently from a restricted base path', async () => {
      const moved = `content/${BLOG}/post.hello-again.${ID.hello}.json`
      await fs.rename(path.join(branchRoot, files.hello), path.join(branchRoot, moved))
      const ctx = createCtx({ rules: helloOnly })
      expect(await entryChange(ctx, 'content/blog/hello-again', 'content/blog/HELLO')).toEqual(
        notComparable,
      )
      expect(await entryChange(ctx, 'content/blog/hello-again', 'content//blog/hello')).toEqual(
        notComparable,
      )
    })
  })

  it('pins both sides to `id`: a deleted entry whose slug was reused reads as deleted', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    await write(`content/${BLOG}/post.old-news.${ID.fresh}.json`, JSON.stringify({ title: 'New' }))
    const deleted = await ok(createCtx(), 'content/blog/old-news', undefined, ID.old)
    expect(deleted.after).toBeNull()
    expect(deleted.before?.data.title).toBe('Old news')
    const recreated = await ok(createCtx(), 'content/blog/old-news', undefined, ID.fresh)
    expect(recreated.before).toBeNull()
    expect(recreated.after?.data.title).toBe('New')
  })

  it('answers 404 for an id neither side holds at the path', async () => {
    await write(files.hello, JSON.stringify({ ...helloPost, title: 'Hello again' }))
    expect(await entryChange(createCtx(), 'content/blog/hello', undefined, ID.fresh)).toEqual(
      notComparable,
    )
  })

  it('keys a base side the schema no longer places with the saved side’s fields', async () => {
    // The blog collection is renamed to "posts" in the schema and on disk; the entry is unchanged.
    const renamed: RootCollectionConfig = {
      ...schema,
      collections: schema.collections?.map((c) =>
        c.name === 'blog' ? { ...c, name: 'posts', path: 'posts' } : c,
      ),
    }
    await clone.raw(['mv', `content/${BLOG}`, 'content/posts.Zz9Yy8Xx7Ww6'])
    const data = await ok(
      createCtx({ currentSchema: renamed }),
      'content/posts/hello',
      'content/blog/hello',
    )
    const keys = (side: Record<string, unknown> | undefined) =>
      (side?.sections as Array<{ _key?: string }>).map((s) => s._key)
    expect(keys(data.before?.data)).toEqual(keys(data.after?.data))
    expect(keys(data.after?.data).every((key) => typeof key === 'string')).toBe(true)
  })

  it('answers 413 when either side is over 1 MB, reading neither', async () => {
    const big = JSON.stringify({ title: 'x'.repeat(1024 * 1024) })
    await write(files.hello, big)
    const res = await entryChange(createCtx(), 'content/blog/hello')
    expect(res).toEqual({
      ok: false,
      status: 413,
      error: 'This entry is too large to compare here.',
    })
    await clone.raw(['commit', '-qam', 'big'])
    await clone.raw(['push', '-q', 'origin', 'HEAD:main'])
    await write(files.hello, JSON.stringify({ title: 'Small again' }))
    expect(await entryChange(createCtx(), 'content/blog/hello')).toMatchObject({ status: 413 })
  })

  it('refuses with 409 when the read finds another file than the one it checked', async () => {
    await write(files.hello, JSON.stringify({ ...helloPost, title: 'Hello again' }))
    const read = ContentStore.prototype.read
    const spy = vi.spyOn(ContentStore.prototype, 'read').mockImplementationOnce(async function (
      this: ContentStore,
      ...args
    ) {
      const doc = await read.apply(this, args)
      return { ...doc, absolutePath: `${doc.absolutePath}.replaced` }
    })
    onTestFinished(() => spy.mockRestore())
    expect(await entryChange(createCtx(), 'content/blog/hello')).toEqual({
      ok: false,
      status: 409,
      error: 'This branch changed while its changes were being read. Try again in a moment.',
    })
  })

  it('answers 422 when a side doesn’t parse', async () => {
    await write(files.hello, '{ not json')
    expect(await entryChange(createCtx(), 'content/blog/hello')).toEqual({
      ok: false,
      status: 422,
      error: "This entry couldn't be read on one side, so it can't be compared.",
    })
  })

  it('keys list items as ContentStore.read does, so an unchanged block matches on both sides', async () => {
    await write(
      files.hello,
      JSON.stringify({ ...helloPost, sections: [...helloPost.sections].reverse() }),
    )
    const data = await ok(createCtx(), 'content/blog/hello')
    const store = new ContentStore(branchRoot, flattenSchema(schema, 'content'))
    const read = await store.read(unsafeAsLogicalPath('content/blog'), unsafeAsSlug('hello'), {
      resolveReferences: false,
    })
    expect(data.after?.data).toEqual(read.data)
    const keys = (side: Record<string, unknown> | undefined) =>
      (side?.sections as Array<{ _key: string }>).map((s) => s._key)
    expect(keys(data.before?.data)).toEqual([...keys(data.after?.data)].reverse())
    expect(keys(data.before?.data).every((key) => /^h[1-9A-HJ-NP-Za-km-z]+$/.test(key))).toBe(true)
  })

  it('reads a bare date under a date field as the day on both sides', async () => {
    await write(files.dated, '---\ntitle: Renamed\non: 2024-05-01\n---\nBody\n')
    const data = await ok(createCtx(), 'content/notes/dated')
    expect(data.before?.data).toEqual({ title: 'Dated', on: '2024-05-01' })
    expect(data.after?.data).toEqual({ title: 'Renamed', on: '2024-05-01' })
  })

  it('splits a markdown entry’s body out of its frontmatter on both sides', async () => {
    await write(files.memo, '---\ntitle: Memo\n---\nFirst line\nSecond line, edited\n')
    const data = await ok(createCtx(), 'content/notes/memo')
    expect(data.before).toEqual({
      format: 'md',
      entryType: 'note',
      data: { title: 'Memo' },
      body: 'First line\nSecond line\n',
      bodyFieldName: 'content',
    })
    expect(data.after).toEqual({
      format: 'md',
      entryType: 'note',
      data: { title: 'Memo' },
      body: 'First line\nSecond line, edited\n',
      bodyFieldName: 'content',
    })
  })

  it('keeps a frontmatter field named like the body field as data, as ContentStore.read does', async () => {
    await write(files.memo, '---\ntitle: Memo\ncontent: In the frontmatter\n---\n')
    const data = await ok(createCtx(), 'content/notes/memo')
    expect(data.before?.body).toBe('First line\nSecond line\n')
    expect(data.after).toMatchObject({ data: { content: 'In the frontmatter' }, body: '' })
  })

  it('reads a YAML entry', async () => {
    await write(files.item, 'title: Thing two\n')
    const data = await ok(createCtx(), 'content/data/thing')
    expect(data.before).toEqual({ format: 'yaml', entryType: 'item', data: { title: 'Thing' } })
    expect(data.after).toEqual({ format: 'yaml', entryType: 'item', data: { title: 'Thing two' } })
  })

  it('is routed apart from the branch’s list of changes', () => {
    const routes = buildCanopyRoutes()
    expect(matchRoute(routes, 'GET', ['feature', 'changes'])?.pattern).toEqual([
      ':branch',
      'changes',
    ])
    expect(
      matchRoute(routes, 'GET', ['feature', 'changes', 'content', 'blog', 'hello']),
    ).toMatchObject({
      pattern: [':branch', 'changes', '...entryPath'],
      params: { branch: 'feature', entryPath: 'content/blog/hello' },
    })
  })
})

describe('GET /:branch/changes/...entryPath: reads that race or fail', () => {
  /** A GitManager that runs `during` once the base tree has been listed. */
  const gitThat = (during: () => Promise<void>) => (repoPath: string) =>
    new (class extends GitManager {
      async listFilesWithSizeAt(rev: string, under: string) {
        const result = await super.listFilesWithSizeAt(rev, under)
        await during()
        return result
      }
    })({ repoPath, baseBranch: 'main', remote: 'origin' })

  it('refuses with 409 mid-rebase, in the server’s words', async () => {
    await fs.mkdir(path.join(branchRoot, '.git', 'rebase-merge'))
    expect(await entryChange(createCtx(), 'content/blog/hello')).toEqual({
      ok: false,
      status: 409,
      error: 'This branch is being synced with main. Try again in a moment.',
    })
  })

  it('refuses with 409 when HEAD moves during the read', async () => {
    await write(files.hello, JSON.stringify({ title: 'Edited' }))
    const ctx = createCtx({
      git: gitThat(() =>
        clone.raw(['commit', '-q', '--allow-empty', '-m', 'submitted']).then(() => {}),
      ),
    })
    expect(await entryChange(ctx, 'content/blog/hello')).toEqual({
      ok: false,
      status: 409,
      error: 'This branch changed while its changes were being read. Try again in a moment.',
    })
  })

  it('answers 503 when git fails, and logs why', async () => {
    const consoleSpy = mockConsole()
    onTestFinished(() => consoleSpy.restore())
    await fs.rm(path.join(tmpDir, 'remote.git'), { recursive: true, force: true })
    expect(await entryChange(createCtx(), 'content/blog/hello')).toEqual({
      ok: false,
      status: 503,
      error: "Couldn't read this branch's changes right now. Try again in a moment.",
    })
    expect(consoleSpy).toHaveWarned(/could not read what feature changes against main/)
  })
})

describe('POST /:branch/restore-entry/...entryPath', () => {
  const restore = (ctx: ApiContext, entryPath: string, id: string): Promise<RestoreEntryResponse> =>
    restoreBranchEntry.handler(
      ctx,
      { user },
      { branch: unsafeAsBranchName('feature'), entryPath: unsafeAsLogicalPath(entryPath) },
      { id: unsafeAsContentId(id) },
    )
  const read = (file: string) => fs.readFile(path.join(branchRoot, file), 'utf8')

  it('puts a deleted entry back as the base has it, same file and content id', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    expect(await restore(createCtx(), 'content/blog/old-news', ID.old)).toEqual({
      ok: true,
      status: 200,
      data: { logicalPath: 'content/blog/old-news', contentId: ID.old },
    })
    expect(await read(files.old)).toBe(seedText.old)
    // Nothing differs from the base but the store's own index marker.
    const changed = (await clone.status()).files.filter((f) => !f.path.startsWith('.canopy-meta/'))
    expect(changed).toEqual([])
    const store = new ContentStore(branchRoot, flattenSchema(schema, 'content'))
    expect(
      await store.getIdForEntry(unsafeAsLogicalPath('content/blog'), unsafeAsSlug('old-news')),
    ).toBe(ID.old)
  })

  it('says a second restore of the same entry finds it back, not another entry', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    expect(await restore(createCtx(), 'content/blog/old-news', ID.old)).toMatchObject({ ok: true })
    expect(await restore(createCtx(), 'content/blog/old-news', ID.old)).toEqual({
      ok: false,
      status: 409,
      error:
        'This entry is already on the branch, so there is nothing to restore. Refresh the page to see where it is.',
    })
  })

  it('puts back a markdown entry byte for byte', async () => {
    await fs.rm(path.join(branchRoot, files.memo))
    expect(await restore(createCtx(), 'content/notes/memo', ID.memo)).toMatchObject({ ok: true })
    expect(await read(files.memo)).toBe(seedText.memo)
  })

  it('refuses with 409 while another entry holds the slug, leaving it alone', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    const taker = `content/${BLOG}/post.old-news.${ID.fresh}.json`
    await write(taker, JSON.stringify({ title: 'New' }))
    expect(await restore(createCtx(), 'content/blog/old-news', ID.old)).toEqual({
      ok: false,
      status: 409,
      error:
        "Another entry now has this entry's URL. Change that entry's URL, then restore this one.",
    })
    expect(await read(taker)).toBe(JSON.stringify({ title: 'New' }))
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('refuses with 409 for an entry still on the branch under another slug, leaving it alone', async () => {
    const moved = `content/${BLOG}/post.hello-again.${ID.hello}.json`
    await fs.rename(path.join(branchRoot, files.hello), path.join(branchRoot, moved))
    expect(await restore(createCtx(), 'content/blog/hello', ID.hello)).toEqual({
      ok: false,
      status: 409,
      error:
        'This entry is already on the branch, so there is nothing to restore. Refresh the page to see where it is.',
    })
    expect(await read(moved)).toBe(seedText.hello)
    await expect(fs.access(path.join(branchRoot, files.hello))).rejects.toThrow()
  })

  it('refuses with 409 for an entry moved to another collection, leaving it alone', async () => {
    const moved = `content/${PRIVATE}/post.hello.${ID.hello}.json`
    await fs.rename(path.join(branchRoot, files.hello), path.join(branchRoot, moved))
    expect(await restore(createCtx(), 'content/blog/hello', ID.hello)).toMatchObject({
      ok: false,
      status: 409,
    })
    expect(await read(moved)).toBe(seedText.hello)
    await expect(fs.access(path.join(branchRoot, files.hello))).rejects.toThrow()
  })

  it('refuses an id its directory holds that a stale index missed', async () => {
    await fs.rm(path.join(branchRoot, files.hello))
    const store = new ContentStore(branchRoot, flattenSchema(schema, 'content'))
    await store.restore(unsafeAsLogicalPath('content/blog'), unsafeAsSlug('nothing'), {
      id: unsafeAsContentId(ID.fresh),
      entryTypeName: 'post',
      raw: '{}',
    })
    // Another host puts the entry back under another slug without telling this store's index.
    const elsewhere = `content/${BLOG}/post.hello-again.${ID.hello}.json`
    await write(elsewhere, seedText.hello)
    await expect(
      store.restore(unsafeAsLogicalPath('content/blog'), unsafeAsSlug('hello'), {
        id: unsafeAsContentId(ID.hello),
        entryTypeName: 'post',
        raw: seedText.hello,
      }),
    ).rejects.toThrow('This entry is already on the branch')
    await expect(fs.access(path.join(branchRoot, files.hello))).rejects.toThrow()
  })

  it('refuses an entry whose type has changed format since, writing nothing', async () => {
    await fs.rm(path.join(branchRoot, files.memo))
    const asJson: RootCollectionConfig = {
      ...schema,
      collections: schema.collections!.map((c) =>
        c.name === 'notes'
          ? { ...c, entries: [{ name: 'note', format: 'json', schema: noteFields }] }
          : c,
      ),
    }
    expect(
      await restore(createCtx({ currentSchema: asJson }), 'content/notes/memo', ID.memo),
    ).toEqual({
      ok: false,
      status: 409,
      error:
        "This entry's type or format has changed since it was deleted, so it can't be restored.",
    })
    await expect(fs.readdir(path.join(branchRoot, `content/${NOTES}`))).resolves.not.toContainEqual(
      expect.stringContaining('memo'),
    )
  })

  it('refuses past its type’s maxItems, as a create does', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    await write(`content/${BLOG}/post.newer.${ID.fresh}.json`, JSON.stringify({ title: 'Newer' }))
    const capped: RootCollectionConfig = {
      ...schema,
      collections: schema.collections!.map((c) =>
        c.name === 'blog'
          ? { ...c, entries: [{ name: 'post', format: 'json', schema: postFields, maxItems: 2 }] }
          : c,
      ),
    }
    expect(
      await restore(createCtx({ currentSchema: capped }), 'content/blog/old-news', ID.old),
    ).toEqual({
      ok: false,
      status: 422,
      error: 'Cannot restore entry: type "post" allows at most 2 entries',
    })
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('refuses when HEAD moves between the read and the write, writing nothing', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    let reads = 0
    const ctx = createCtx({
      git: (repoPath) =>
        new (class extends GitManager {
          async headSha() {
            reads++
            const head = await super.headSha()
            // The steady read's checks see one HEAD; the write's check sees another.
            return reads > 3 ? `${head}-moved` : head
          }
        })({ repoPath, baseBranch: 'main', remote: 'origin' }),
    })
    expect(await restore(ctx, 'content/blog/old-news', ID.old)).toEqual({
      ok: false,
      status: 409,
      error: 'This branch is being synced with main. Try again in a moment.',
      code: 'BRANCH_SYNCING',
    })
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('puts the entry back in its collection’s order beside its base neighbour', async () => {
    const meta = `content/${BLOG}/.collection.json`
    const ordered = (order: string[]) => JSON.stringify({ name: 'blog', path: 'blog', order })
    await write(meta, ordered([ID.old, ID.hello]))
    await clone.raw(['add', '--', '.'])
    await clone.raw(['commit', '-q', '-m', 'ordered'])
    await clone.raw(['push', '-q', 'origin', 'HEAD:main'])
    await clone.raw(['fetch', '-q', 'origin'])
    // The delete took it out of the order, as api/entries.ts does.
    await fs.rm(path.join(branchRoot, files.old))
    await write(meta, ordered([ID.hello]))
    const withOrder: RootCollectionConfig = {
      ...schema,
      collections: schema.collections!.map((c) =>
        c.name === 'blog' ? { ...c, order: [ID.hello] } : c,
      ),
    }
    expect(
      await restore(createCtx({ currentSchema: withOrder }), 'content/blog/old-news', ID.old),
    ).toMatchObject({ ok: true, data: { contentId: ID.old } })
    expect(JSON.parse(await read(meta)).order).toEqual([ID.old, ID.hello])
  })

  describe('beside another editor changing the same collection’s order', () => {
    const POSTS = unsafeAsLogicalPath('content/blog')
    const meta = `content/${BLOG}/.collection.json`
    const other = 'Uv5Wx6Yz7Ab8'
    const added = 'Cd9Ef2Gh3Jk4'
    const order = async () => (JSON.parse(await read(meta)) as { order?: string[] }).order
    const setOrder = (ids: string[] | undefined) =>
      write(meta, JSON.stringify({ name: 'blog', path: 'blog', order: ids }))
    const withOrder = (ids: string[] | undefined): RootCollectionConfig => ({
      ...schema,
      collections: schema.collections!.map((c) => (c.name === 'blog' ? { ...c, order: ids } : c)),
    })
    const reorder = (ids: string[]) =>
      new SchemaOps(path.join(branchRoot, 'content'), {}, undefined, branchRoot).updateOrder(
        POSTS,
        ids,
      )
    /** Lands `theirs` once the store has deleted or restored, before the order is changed. */
    const afterStore = (method: 'delete' | 'restore', theirs: () => Promise<unknown>) => {
      const original = ContentStore.prototype[method] as (...args: unknown[]) => Promise<unknown>
      const spy = vi.spyOn(ContentStore.prototype, method).mockImplementation(async function (
        this: ContentStore,
        ...args: unknown[]
      ) {
        const result = await original.apply(this, args)
        await theirs()
        return result as never
      })
      onTestFinished(() => spy.mockRestore())
      return spy
    }
    const remove = (ctx: ApiContext, entryPath: string) =>
      deleteEntry.handler(
        ctx,
        { user },
        { branch: unsafeAsBranchName('feature'), entryPath: unsafeAsLogicalPath(entryPath) },
      )
    /** `ids` as the base's order, with the entry deleted and out of the branch's. */
    const deletedFrom = async (ids: string[]) => {
      await setOrder(ids)
      await clone.raw(['add', '--', '.'])
      await clone.raw(['commit', '-q', '-m', 'ordered'])
      await clone.raw(['push', '-q', 'origin', 'HEAD:main'])
      await clone.raw(['fetch', '-q', 'origin'])
      await fs.rm(path.join(branchRoot, files.old))
      const left = ids.filter((id) => id !== ID.old)
      await setOrder(left)
      return createCtx({ currentSchema: withOrder(left) })
    }

    it.each([
      ['a reorder', [other, ID.hello, ID.old], [other, ID.hello]],
      ['an entry put in', [ID.old, added, ID.hello, other], [added, ID.hello, other]],
      ['an entry taken out', [ID.old, other], [other]],
      ['this entry taken out already', [other, ID.hello], [other, ID.hello]],
    ])('a delete keeps %s', async (_, theirs, expected) => {
      const loaded = [ID.old, ID.hello, other]
      await setOrder(loaded)
      afterStore('delete', () => reorder(theirs))
      const res = await remove(
        createCtx({ currentSchema: withOrder(loaded) }),
        'content/blog/old-news',
      )
      expect(res).toMatchObject({ ok: true, data: { deleted: true } })
      expect(res.data?.warning).toBeUndefined()
      expect(await order()).toEqual(expected)
    })

    it('a delete takes the entry out of an order made since the request loaded', async () => {
      await setOrder(undefined)
      afterStore('delete', () => reorder([ID.hello, ID.old]))
      const ctx = createCtx({ currentSchema: withOrder(undefined) })
      expect(await remove(ctx, 'content/blog/old-news')).toMatchObject({ ok: true })
      expect(await order()).toEqual([ID.hello])
    })

    it.each([
      ['a reorder', [other, ID.hello], [other, ID.hello, ID.old]],
      ['an entry put in', [ID.hello, added, other], [ID.hello, ID.old, added, other]],
      ['its neighbour taken out', [other], [ID.old, other]],
      ['this entry put back already', [other, ID.old, ID.hello], [other, ID.old, ID.hello]],
    ])('a restore keeps %s', async (_, theirs, expected) => {
      const ctx = await deletedFrom([ID.hello, ID.old, other])
      afterStore('restore', () => reorder(theirs))
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({ ok: true })
      expect(await order()).toEqual(expected)
    })

    it('a delete keeps the id of an entry put back meanwhile', async () => {
      const loaded = [ID.old, ID.hello]
      await setOrder(loaded)
      afterStore('delete', () => write(files.old, seedText.old))
      const ctx = createCtx({ currentSchema: withOrder(loaded) })
      expect(await remove(ctx, 'content/blog/old-news')).toMatchObject({ ok: true })
      expect(await order()).toEqual(loaded)
    })

    it('a restore leaves out the id of an entry deleted again meanwhile', async () => {
      const ctx = await deletedFrom([ID.hello, ID.old])
      afterStore('restore', () => fs.rm(path.join(branchRoot, files.old)))
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({ ok: true })
      expect(await order()).toEqual([ID.hello])
    })

    it('a delete that lost its lock once the file was gone still takes the id out', async () => {
      const loaded = [ID.old, ID.hello]
      await setOrder(loaded)
      afterStore('delete', () => Promise.reject(new BranchSyncingError('lost', 'unknown')))
      const ctx = createCtx({ currentSchema: withOrder(loaded) })
      expect(await remove(ctx, 'content/blog/old-news')).toMatchObject({ ok: false, status: 409 })
      expect(await order()).toEqual([ID.hello])
    })

    it('a delete refused before it ran leaves the order alone', async () => {
      const loaded = [ID.old, ID.hello]
      await setOrder(loaded)
      const spy = vi
        .spyOn(ContentStore.prototype, 'delete')
        .mockRejectedValue(new BranchSyncingError('busy'))
      onTestFinished(() => spy.mockRestore())
      const ctx = createCtx({ currentSchema: withOrder(loaded) })
      expect(await remove(ctx, 'content/blog/old-news')).toMatchObject({ ok: false, status: 409 })
      expect(await order()).toEqual(loaded)
    })

    it('a restore that lost its lock once the file landed still puts the id back', async () => {
      const ctx = await deletedFrom([ID.hello, ID.old, other])
      afterStore('restore', () => Promise.reject(new BranchSyncingError('lost', 'unknown')))
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({
        status: 409,
        code: 'WRITE_OUTCOME_UNKNOWN',
      })
      expect(await order()).toEqual([ID.hello, ID.old, other])
    })

    it.each([
      ['any number of entries', undefined],
      ['as many entries as there are', 2],
    ])(
      'a restore asked for again, the file back but not the order, repairs it where the type allows %s',
      async (_, maxItems) => {
        await deletedFrom([ID.hello, ID.old, other])
        await write(files.old, seedText.old)
        const current = withOrder([ID.hello, other])
        const ctx = createCtx({
          currentSchema: {
            ...current,
            collections: current.collections!.map((c) => ({
              ...c,
              entries: c.entries?.map((e) => ({ ...e, maxItems })),
            })),
          },
        })
        expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({
          status: 409,
          error: expect.stringMatching(/already on the branch.*where it is\.$/) as string,
        })
        expect(await order()).toEqual([ID.hello, ID.old, other])
      },
    )

    it('says the order was not put right, on a restore or one asked for again', async () => {
      const consoleSpy = mockConsole()
      onTestFinished(() => consoleSpy.restore())
      const ctx = await deletedFrom([ID.hello, ID.old, other])
      // Another editor renames the collection once the file is back.
      const dir = path.join(branchRoot, 'content', BLOG)
      afterStore('restore', () => fs.rename(dir, dir.replace('blog.', 'news.')))
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({
        ok: true,
        data: { warning: expect.stringMatching(/listed last/) as string },
      })
      await fs.rename(dir.replace('blog.', 'news.'), dir)
      const busy = vi
        .spyOn(SchemaOps.prototype, 'changeOrder')
        .mockRejectedValue(new SchemaStoreBusyError())
      onTestFinished(() => busy.mockRestore())
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({
        status: 409,
        error: expect.stringMatching(
          /already on the branch, but its place.*listed last\. Refresh the page to see it\.$/,
        ) as string,
      })
    })

    it('says nothing of an order change that ran but lost its lock', async () => {
      const ctx = await deletedFrom([ID.hello, ID.old])
      const lost = vi
        .spyOn(SchemaOps.prototype, 'changeOrder')
        .mockRejectedValue(new SchemaStoreBusyError('lost the lock', 'unknown'))
      onTestFinished(() => lost.mockRestore())
      const res = await restore(ctx, 'content/blog/old-news', ID.old)
      expect(res).toMatchObject({ ok: true })
      expect(res.data?.warning).toBeUndefined()
    })

    it.each([
      ['held the entry', [ID.old, ID.hello], true],
      ['never held it', [ID.hello], false],
    ])('a delete warns of a failed order change only when the order %s', async (_, ids, warns) => {
      const consoleSpy = mockConsole()
      onTestFinished(() => consoleSpy.restore())
      await setOrder(ids)
      const busy = vi
        .spyOn(SchemaOps.prototype, 'changeOrder')
        .mockRejectedValue(new SchemaStoreBusyError())
      onTestFinished(() => busy.mockRestore())
      const res = await remove(
        createCtx({ currentSchema: withOrder(ids) }),
        'content/blog/old-news',
      )
      expect(res).toMatchObject({ ok: true })
      expect(res.data?.warning !== undefined).toBe(warns)
    })

    it('a restore leaves the order alone when the base did not order the entry', async () => {
      await deletedFrom([ID.hello, other])
      const ctx = createCtx({ currentSchema: withOrder([ID.hello, other]) })
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({ ok: true })
      expect(await order()).toEqual([ID.hello, other])
    })

    it('a restore tells every host the order changed', async () => {
      const ctx = await deletedFrom([ID.hello, ID.old])
      const persist = vi.spyOn(ctx.services.branchSchemaCache, 'invalidate')
      await restore(ctx, 'content/blog/old-news', ID.old)
      expect(persist).toHaveBeenCalledWith(branchRoot)
    })

    it('leaves the order alone when the id is on the branch at another path', async () => {
      const ctx = await deletedFrom([ID.hello, ID.old, other])
      await write(`content/${BLOG}/post.moved.${ID.old}.json`, seedText.old)
      expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({ status: 409 })
      expect(await order()).toEqual([ID.hello, other])
    })
  })

  it('answers 503 when git fails at the pre-write check, writing nothing', async () => {
    const consoleSpy = mockConsole()
    onTestFinished(() => consoleSpy.restore())
    await fs.rm(path.join(branchRoot, files.old))
    let reads = 0
    const ctx = createCtx({
      git: (repoPath) =>
        new (class extends GitManager {
          async headSha() {
            if (++reads > 3) throw new Error('git broke')
            return super.headSha()
          }
        })({ repoPath, baseBranch: 'main', remote: 'origin' }),
    })
    expect(await restore(ctx, 'content/blog/old-news', ID.old)).toMatchObject({
      ok: false,
      status: 503,
    })
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('sees an id another host put elsewhere since the index was read, by its marker', async () => {
    await fs.rm(path.join(branchRoot, files.hello))
    const store = new ContentStore(branchRoot, flattenSchema(schema, 'content'))
    await store.idIndex()
    // Another host restores it into another collection and bumps the marker, as its store does.
    const elsewhere = `content/${PRIVATE}/post.hello.${ID.hello}.json`
    await write(elsewhere, seedText.hello)
    await bumpContentIndexGeneration(branchRoot)
    await expect(
      store.restore(unsafeAsLogicalPath('content/blog'), unsafeAsSlug('hello'), {
        id: unsafeAsContentId(ID.hello),
        entryTypeName: 'post',
        raw: seedText.hello,
      }),
    ).rejects.toThrow('This entry is already on the branch')
    await expect(fs.access(path.join(branchRoot, files.hello))).rejects.toThrow()
  })

  it('refuses with 403 where the user can’t edit, writing nothing', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    const ctx = createCtx({
      rules: [
        { path: unsafeAsPermissionPath('content/blog/**'), edit: { allowedGroups: ['bloggers'] } },
      ],
    })
    expect(await restore(ctx, 'content/blog/old-news', ID.old)).toEqual({
      ok: false,
      status: 403,
      error: 'Forbidden',
    })
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('answers 404 for an id the base doesn’t hold at the path', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    expect(await restore(createCtx(), 'content/blog/old-news', ID.fresh)).toEqual({
      ok: false,
      status: 404,
      error: "This entry isn't on the base branch, so it can't be restored.",
    })
  })

  it('refuses with 409 mid-rebase, writing nothing', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    await fs.mkdir(path.join(branchRoot, '.git', 'rebase-merge'))
    expect(await restore(createCtx(), 'content/blog/old-news', ID.old)).toMatchObject({
      ok: false,
      status: 409,
    })
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('refuses on a branch in review, writing nothing', async () => {
    await fs.rm(path.join(branchRoot, files.old))
    expect(
      await restore(createCtx({ status: 'submitted' }), 'content/blog/old-news', ID.old),
    ).toMatchObject({
      ok: false,
      status: 403,
      error: expect.stringContaining('submitted for review'),
    })
    await expect(fs.access(path.join(branchRoot, files.old))).rejects.toThrow()
  })

  it('is routed', () => {
    expect(
      matchRoute(buildCanopyRoutes(), 'POST', [
        'feature',
        'restore-entry',
        'content',
        'blog',
        'old-news',
      ]),
    ).toMatchObject({
      pattern: [':branch', 'restore-entry', '...entryPath'],
      params: { branch: 'feature', entryPath: 'content/blog/old-news' },
    })
  })
})

/** A branch whose owner removed `ben`, under the real branch access check. */
const shutOutCtx = () =>
  createMockApiContext({
    services: { checkBranchAccess: createCheckBranchAccess('deny') },
    branchContext: {
      ...createMockBranchContext({
        branchName: 'feature',
        access: {
          restricted: true,
          allowedUsers: ['u1'],
          excluded: { ben: { by: 'u1', at: 'now', byAdmin: false } },
        },
      }),
      flatSchema: [],
    },
  })
const ben = { type: 'authenticated' as const, userId: 'ben', groups: [] }

describe('restoring for someone the branch shuts out', () => {
  it("answers a removed person's restore with BRANCH_ACCESS_DENIED", async () => {
    const res = await restoreBranchEntry.handler(
      shutOutCtx(),
      { user: ben },
      {
        branch: unsafeAsBranchName('feature'),
        entryPath: unsafeAsLogicalPath('content/posts/hello'),
      },
      {} as never,
    )
    expect(res).toMatchObject({ ok: false, status: 403, code: 'BRANCH_ACCESS_DENIED' })
  })
})
