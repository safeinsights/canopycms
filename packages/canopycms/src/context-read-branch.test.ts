import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BranchWorkspaceManager } from './branch-workspace'
import { createTestServices } from './config-test'
import { ContentStoreError } from './content-store'
import { createCanopyContext } from './context'
import { GitManager } from './git-manager'
import type { BranchAccessControl } from './types'

/**
 * Real branch workspaces under a temporary prod workspace root. Only git is stubbed (the clone is
 * a bare mkdir, the checkout a no-op), so `provisioned` records every workspace the code under
 * test sets up and a provisioned branch leaves a real directory and `branch.json` behind.
 */
const provisioned: string[] = []

const schema = {
  collections: [
    {
      name: 'posts',
      path: 'posts',
      entries: [
        {
          name: 'post',
          format: 'json' as const,
          default: true,
          schema: [{ name: 'title', type: 'string' as const }],
        },
      ],
    },
  ],
}

const USER = {
  type: 'authenticated' as const,
  userId: 'editor-1',
  name: 'Editor',
  email: 'editor@example.com',
  groups: [],
}

describe('read / readByUrlPath with a branch option', () => {
  let workspaceRoot: string
  let settingsRoot: string
  const branchRoot = (name: string) => path.join(workspaceRoot, 'content-branches', name)

  const contextFor = async (
    defaultBranchAccess: 'allow' | 'deny' = 'allow',
    defaultActiveBranch = 'main',
    defaultPathAccess: 'allow' | 'deny' = 'allow',
  ) => {
    const config = {
      mode: 'prod' as const,
      defaultBaseBranch: 'main',
      defaultActiveBranch,
      defaultBranchAccess,
      defaultPathAccess,
      schema,
    }
    const services = await createTestServices(config, {
      getSettingsBranchRoot: () => Promise.resolve(settingsRoot),
    })
    const ctx = await createCanopyContext({ services, extractUser: async () => USER }).getContext()
    return { ctx, services }
  }

  const addBranch = async (name: string, title: string, access: BranchAccessControl = {}) => {
    const { services } = await contextFor()
    await new BranchWorkspaceManager(services.config).openOrCreateBranch({
      branchName: name,
      mode: 'prod',
      access,
      createdBy: 'someone-else',
    })
    const postsDir = path.join(branchRoot(name), 'content/posts')
    await fs.mkdir(postsDir, { recursive: true })
    await fs.writeFile(
      path.join(postsDir, 'post.hello.RRMDbToFJNTf.json'),
      JSON.stringify({ title }),
    )
    await fs.writeFile(path.join(postsDir, 'RRMDbToFJNTf.profile.json'), `profile ${title}`)
    provisioned.length = 0
  }

  const exists = (p: string) =>
    fs.access(p).then(
      () => true,
      () => false,
    )

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-read-branch-'))
    settingsRoot = path.join(workspaceRoot, 'settings')
    await fs.mkdir(settingsRoot, { recursive: true })
    vi.stubEnv('CANOPYCMS_WORKSPACE_ROOT', workspaceRoot)
    provisioned.length = 0
    vi.spyOn(GitManager, 'resolveCloneRemoteUrl').mockResolvedValue(
      path.join(workspaceRoot, 'remote.git'),
    )
    vi.spyOn(GitManager, 'cloneWorkspace').mockImplementation(async (_remote, workspacePath) => {
      await fs.mkdir(workspacePath, { recursive: true })
    })
    vi.spyOn(GitManager.prototype, 'checkoutFreshClone').mockImplementation(async (branch) => {
      provisioned.push(branch)
    })
    vi.spyOn(GitManager.prototype, 'setSparseCone').mockResolvedValue()
    vi.spyOn(GitManager.prototype, 'ensureGitExclude').mockResolvedValue()
    await addBranch('main', 'on main')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  })

  const readHello = (ctx: Awaited<ReturnType<typeof contextFor>>['ctx'], branch?: string) =>
    ctx.read<{ title: string }>({ entryPath: 'content/posts', slug: 'hello', branch })

  const expectNotFound = async (promise: Promise<unknown>) => {
    const err = await promise.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ContentStoreError)
    expect((err as ContentStoreError).code).toBe('NOT_FOUND')
  }

  it('reads an existing branch the user can access', async () => {
    await addBranch('feature', 'on feature')
    const { ctx } = await contextFor()

    expect((await readHello(ctx, 'feature')).data.title).toBe('on feature')
    expect(
      (await ctx.readByUrlPath<{ title: string }>('/posts/hello', { branch: 'feature' }))?.data,
    ).toEqual({ title: 'on feature' })
  })

  it('never provisions a requested branch that does not exist, and reads it as not-found', async () => {
    for (const access of ['deny', 'allow'] as const) {
      const { ctx } = await contextFor(access)

      const read = readHello(ctx, 'never-created')
      const byUrl = ctx.readByUrlPath('/posts/hello', { branch: 'never-created' })
      await Promise.allSettled([read, byUrl])

      expect(provisioned).toEqual([])
      expect(await exists(branchRoot('never-created'))).toBe(false)
      await expectNotFound(read)
      expect(await byUrl).toBeNull()
    }
  })

  it('still provisions through the editor’s branch-create path, after which the branch reads', async () => {
    const { ctx, services } = await contextFor()
    await expectNotFound(readHello(ctx, 'feature'))

    // What api/branch.ts's createBranchHandler calls.
    await new BranchWorkspaceManager(services.config).openOrCreateBranch({
      branchName: 'feature',
      mode: 'prod',
      createdBy: USER.userId,
    })
    expect(provisioned).toEqual(['feature'])
    const postsDir = path.join(branchRoot('feature'), 'content/posts')
    await fs.mkdir(postsDir, { recursive: true })
    await fs.writeFile(
      path.join(postsDir, 'post.hello.RRMDbToFJNTf.json'),
      JSON.stringify({ title: 'created' }),
    )

    const { ctx: next } = await contextFor()
    expect((await readHello(next, 'feature')).data.title).toBe('created')
  })

  it('reads a branch the user cannot access as not-found, without reading its files', async () => {
    await addBranch('feature', 'on feature', { allowedUsers: ['someone-else'] })
    const { ctx, services } = await contextFor()
    const schemaSpy = vi.spyOn(services.branchSchemaCache, 'getSchema')
    const contentSpy = vi.spyOn(services, 'checkContentAccess')

    await expectNotFound(readHello(ctx, 'feature'))
    expect(await ctx.readByUrlPath('/posts/hello', { branch: 'feature' })).toBeNull()

    expect(schemaSpy).not.toHaveBeenCalledWith(
      branchRoot('feature'),
      expect.anything(),
      expect.anything(),
    )
    expect(contentSpy).not.toHaveBeenCalled()
  })

  it('reads an un-ACL’d branch as not-found under defaultBranchAccess "deny"', async () => {
    await addBranch('feature', 'on feature')
    const { ctx } = await contextFor('deny')

    await expectNotFound(readHello(ctx, 'feature'))
    // The base branch stays readable through the protected-base-branch grant.
    expect((await readHello(ctx)).data.title).toBe('on main')
  })

  it('reads a name that cannot name a workspace as not-found rather than failing the page', async () => {
    const { ctx } = await contextFor()
    // A file beside the workspaces, as the branch registry's branches.json is.
    await fs.writeFile(path.join(workspaceRoot, 'content-branches', 'stray.json'), '{}')

    // Over-long: past any filesystem's NAME_MAX, so loading it fails ENAMETOOLONG.
    for (const branch of ['../main', 'a'.repeat(300), 'stray.json']) {
      await expectNotFound(readHello(ctx, branch))
      expect(await ctx.readByUrlPath('/posts/hello', { branch })).toBeNull()
      expect(await ctx.listEntries({ branch })).toEqual([])
    }
    expect(provisioned).toEqual([])
  })

  it('reads the active branch for a null branch, as URLSearchParams.get gives for an absent one', async () => {
    const { ctx } = await contextFor()
    const branch = null as unknown as string

    expect((await readHello(ctx, branch)).data.title).toBe('on main')
    expect((await ctx.readByUrlPath<{ title: string }>('/posts/hello', { branch }))?.data).toEqual({
      title: 'on main',
    })
    expect((await ctx.listEntries({ branch })).map((e) => e.slug)).toEqual(['hello'])
  })

  it('reads a repeated ?branch= that arrives as an array as not-found', async () => {
    await addBranch('feature', 'on feature')
    const { ctx } = await contextFor()
    // Untyped page props hand this through as-is.
    const branch = ['feature', 'main'] as unknown as string

    await expectNotFound(readHello(ctx, branch))
    expect(await ctx.readByUrlPath('/posts/hello', { branch })).toBeNull()
  })

  it('provisions the active branch on first read, named or not', async () => {
    await fs.rm(branchRoot('main'), { recursive: true, force: true })
    const { ctx } = await contextFor()

    await expectNotFound(readHello(ctx))
    expect(provisioned).toEqual(['main'])
    expect(await exists(path.join(branchRoot('main'), '.canopy-meta/branch.json'))).toBe(true)

    await fs.rm(branchRoot('main'), { recursive: true, force: true })
    provisioned.length = 0
    const { ctx: next } = await contextFor()
    await expectNotFound(readHello(next, 'main'))
    expect(provisioned).toEqual(['main'])
  })

  it('lists nothing from an active branch the user cannot access, without reading it, and read throws FORBIDDEN', async () => {
    await addBranch('feature', 'on feature', { allowedUsers: ['someone-else'] })
    const { ctx, services } = await contextFor('allow', 'feature')
    const schemaSpy = vi.spyOn(services.branchSchemaCache, 'getSchema')

    expect(await ctx.listEntries()).toEqual([])
    expect(await ctx.buildContentTree()).toEqual([])
    expect(schemaSpy).not.toHaveBeenCalled()

    await expect(readHello(ctx)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(await ctx.readByUrlPath('/posts/hello')).toBeNull()
  })

  describe("dev's auto-provisioned active branch under defaultBranchAccess 'deny'", () => {
    // defaultBaseBranch is set, so the active branch (git HEAD in a real dev server) is not the
    // base, and the context provisions its workspace as 'canopycms-context'.
    const contextIn = async (mode: 'dev' | 'prod') => {
      const config = {
        mode,
        defaultBaseBranch: 'main',
        defaultActiveBranch: 'fix/x',
        defaultBranchAccess: 'deny' as const,
        defaultPathAccess: 'allow' as const,
        schema,
      }
      const services = await createTestServices(config, {
        getSettingsBranchRoot: () => Promise.resolve(settingsRoot),
      })
      await new BranchWorkspaceManager(services.config).openOrCreateBranch({
        branchName: 'fix/x',
        mode,
        createdBy: 'canopycms-context',
      })
      const root =
        mode === 'dev'
          ? path.join(workspaceRoot, 'project/.canopy-dev/content-branches/fix-x')
          : branchRoot('fix-x')
      await fs.mkdir(path.join(root, 'content/posts'), { recursive: true })
      await fs.writeFile(
        path.join(root, 'content/posts/post.hello.RRMDbToFJNTf.json'),
        JSON.stringify({ title: 'on fix/x' }),
      )
      return createCanopyContext({ services, extractUser: async () => USER }).getContext()
    }

    beforeEach(() => {
      vi.spyOn(process, 'cwd').mockReturnValue(path.join(workspaceRoot, 'project'))
    })

    it('reads for a non-admin user in dev', async () => {
      const ctx = await contextIn('dev')
      expect((await readHello(ctx)).data.title).toBe('on fix/x')
    })

    it('stays FORBIDDEN in prod', async () => {
      const ctx = await contextIn('prod')
      await expect(readHello(ctx)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    })
  })

  describe('onBranch', () => {
    type Reads = ReturnType<Awaited<ReturnType<typeof contextFor>>['ctx']['onBranch']>
    const HELLO = { entryPath: 'content/posts', slug: 'hello' }

    const expectNothing = async (reads: Reads) => {
      await expectNotFound(reads.read(HELLO))
      expect(await reads.readByUrlPath('/posts/hello')).toBeNull()
      expect(await reads.listEntries()).toEqual([])
      expect(await reads.buildContentTree()).toEqual([])
      expect(await reads.readSibling('/posts/hello', 'profile.json')).toBeNull()
    }

    it('reads the named branch through all four reads, and the active branch with none', async () => {
      await addBranch('feature', 'on feature')
      const { ctx } = await contextFor()

      for (const [branch, title] of [
        ['feature', 'on feature'],
        [undefined, 'on main'],
        ['', 'on main'],
      ] as const) {
        const reads = ctx.onBranch(branch)
        expect((await reads.read(HELLO)).data).toEqual({ title })
        expect((await reads.readByUrlPath('/posts/hello'))?.data).toEqual({ title })
        expect((await reads.listEntries()).map((e) => e.data)).toEqual([{ title }])
        const [posts] = await reads.buildContentTree()
        expect(posts.children?.map((node) => node.entry?.data)).toEqual([{ title }])
      }
    })

    it('shows nothing of a branch the user cannot access', async () => {
      await addBranch('feature', 'on feature', { allowedUsers: ['someone-else'] })
      const { ctx } = await contextFor()

      await expectNothing(ctx.onBranch('feature'))
    })

    it('shows nothing of a missing branch, provisioning none, nor of a malformed or repeated one', async () => {
      const { ctx } = await contextFor()

      for (const branch of ['never-created', '../main', ['main'] as unknown as string]) {
        await expectNothing(ctx.onBranch(branch))
      }
      expect(provisioned).toEqual([])
    })

    it('applies path permissions on a branch the user can access', async () => {
      await addBranch('feature', 'on feature')
      const { ctx } = await contextFor('allow', 'main', 'deny')
      const reads = ctx.onBranch('feature')

      await expect(reads.read(HELLO)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(await reads.readByUrlPath('/posts/hello')).toBeNull()
      expect(await reads.listEntries()).toEqual([])
      expect(await reads.buildContentTree()).toEqual([])
      expect(await reads.readSibling('/posts/hello', 'profile.json')).toBeNull()
    })

    it('keeps its branch when an untyped caller passes another', async () => {
      await addBranch('feature', 'on feature')
      const { ctx } = await contextFor()
      const reads = ctx.onBranch('feature')
      const other = { branch: 'main' } as object

      expect((await reads.read({ ...HELLO, ...other })).data).toEqual({ title: 'on feature' })
      expect((await reads.readByUrlPath('/posts/hello', other))?.data).toEqual({
        title: 'on feature',
      })
      expect((await reads.listEntries(other)).map((e) => e.data)).toEqual([{ title: 'on feature' }])
      const [posts] = await reads.buildContentTree(other)
      expect(posts.children?.[0].entry?.data).toEqual({ title: 'on feature' })
    })
  })

  it('readSibling reads from the branch named, and nothing for no entry or a hostile name', async () => {
    await addBranch('feature', 'on feature')
    const { ctx } = await contextFor()

    expect(await ctx.readSibling('/posts/hello', 'profile.json')).toBe('profile on main')
    expect(await ctx.readSibling('/posts/hello', 'profile.json', { branch: 'feature' })).toBe(
      'profile on feature',
    )
    expect(await ctx.onBranch('feature').readSibling('/posts/hello', 'profile.json')).toBe(
      'profile on feature',
    )
    expect(await ctx.readSibling('/posts/absent', 'profile.json')).toBeNull()
    for (const name of [
      '../posts/RRMDbToFJNTf.profile.json',
      '',
      '../../../.canopy-meta/branch.json',
    ]) {
      expect(await ctx.readSibling('/posts/hello', name)).toBeNull()
    }
  })

  it('readSibling shows nothing of a branch, or an entry, the user cannot read', async () => {
    await addBranch('feature', 'on feature', { allowedUsers: ['someone-else'] })
    const { ctx } = await contextFor()
    for (const branch of ['feature', 'never-created', ['main'] as unknown as string]) {
      expect(await ctx.readSibling('/posts/hello', 'profile.json', { branch })).toBeNull()
    }
    const { ctx: denied } = await contextFor('allow', 'main', 'deny')
    expect(await denied.readSibling('/posts/hello', 'profile.json')).toBeNull()
  })

  it("readSibling throws neither a server path nor content when the entry's own read fails", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx } = await contextFor()
    const entryFile = path.join(branchRoot('main'), 'content/posts/post.hello.RRMDbToFJNTf.json')
    const failure = () =>
      ctx.readSibling('/posts/hello', 'profile.json').then(
        () => 'resolved',
        (e: Error & { cause?: unknown }) =>
          JSON.stringify({ ...e, message: e.message, cause: e.cause ?? null }),
      )

    const sibling = path.join(branchRoot('main'), 'content/posts/RRMDbToFJNTf.big.txt')
    await fs.writeFile(sibling, 'x'.repeat(5 * 1024 * 1024 + 1))
    await expect(ctx.readSibling('/posts/hello', 'big.txt')).rejects.toThrow(/larger than/)

    await fs.writeFile(entryFile, 'TOPSECRET not json')
    expect(await failure()).toContain('content/posts/hello could not be read')
    expect(await failure()).not.toMatch(/TOPSECRET/)
    expect(logged).toHaveBeenCalled()

    await fs.rm(entryFile)
    await fs.symlink(entryFile, entryFile)
    expect(await failure()).not.toContain(workspaceRoot)
  })

  it('readSibling logs which read failed, without a credential in the cause', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, services } = await contextFor()
    vi.spyOn(services.branchSchemaCache, 'getSchema').mockRejectedValue(
      new Error('clone of https://x-access-token:SECRET@example.com/repo.git failed'),
    )
    await expect(ctx.readSibling('/posts/hello', 'profile.json')).rejects.toThrow(
      'content/posts/hello could not be read',
    )
    const line = logged.mock.calls.flat().join(' ')
    expect(line).toContain('could not read "content/posts/hello"')
    expect(line).toContain('example.com/repo.git')
    expect(line).not.toContain('SECRET')
  })

  it('readByUrlPath returns an entry only when it is of the entryType asked for', async () => {
    const { ctx } = await contextFor()
    const byType = (entryType: string | string[]) =>
      ctx.readByUrlPath<{ title: string }>('/posts/hello', { entryType })

    expect((await byType('post'))?.data.title).toBe('on main')
    expect((await byType(['page', 'post']))?.data.title).toBe('on main')
    // A longer name holding the wanted one is another type, as is another case.
    for (const entryType of ['page', 'postcard', 'pos', 'Post', '', [], ['page', 'doc']]) {
      expect(await byType(entryType)).toBeNull()
    }
  })

  it('readByUrlPath does not take a guessed type for a file whose name records none', async () => {
    await fs.writeFile(
      path.join(branchRoot('main'), 'content/posts/legacy.json'),
      '{"title":"old"}',
    )
    const { ctx } = await contextFor()

    expect((await ctx.readByUrlPath('/posts/legacy'))?.meta).toMatchObject({ entryType: 'post' })
    expect(await ctx.readByUrlPath('/posts/legacy', { entryType: 'post' })).toBeNull()
  })

  it('ignores the branch option at build time, reading the checkout', async () => {
    const checkout = path.join(workspaceRoot, 'checkout')
    await fs.mkdir(path.join(checkout, 'content/posts'), { recursive: true })
    await fs.writeFile(
      path.join(checkout, 'content/posts/post.hello.RRMDbToFJNTf.json'),
      JSON.stringify({ title: 'in checkout' }),
    )
    await fs.writeFile(path.join(checkout, 'content/posts/RRMDbToFJNTf.profile.json'), 'built')
    vi.spyOn(process, 'cwd').mockReturnValue(checkout)
    vi.stubEnv('CANOPY_BUILD_MODE', 'true')
    const { ctx } = await contextFor()

    expect((await readHello(ctx, 'never-created')).data.title).toBe('in checkout')
    expect(
      (await ctx.readByUrlPath<{ title: string }>('/posts/hello', { branch: '../main' }))?.data,
    ).toEqual({ title: 'in checkout' })
    expect(await ctx.readSibling('/posts/hello', 'profile.json')).toBe('built')
    expect(provisioned).toEqual([])
  })
})
