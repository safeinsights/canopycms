import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineCanopyConfig, defineEntrySchema } from 'canopycms'
import type { AuthPlugin } from 'canopycms/auth'
import type { PreviewLayoutProps } from './preview-page'

/**
 * `onBranch` where a preview's `load` and `layout` call it: at request time on a production
 * `server` deployment, where every read of the build context throws. Contexts, branch workspaces
 * and access checks are real; only the request, and the settings workspace (which needs git), are
 * stand-ins.
 */
const request = vi.hoisted(() => ({ userId: '', settingsRoot: '' }))
vi.mock('next/headers.js', () => ({
  headers: async () => new Headers({ 'x-user': request.userId }),
}))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
}))
vi.mock('canopycms/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('canopycms/server')>()
  return {
    ...actual,
    createCanopyServices: (
      config: Parameters<typeof actual.createCanopyServices>[0],
      options: Parameters<typeof actual.createCanopyServices>[1],
    ) =>
      actual.createCanopyServices(config, {
        ...options,
        getSettingsBranchRoot: async () => request.settingsRoot,
      }),
  }
})

const { createNextCanopy } = await import('./next-canopy')
const { previewView } = await import('./preview-page')

const authPlugin: AuthPlugin = {
  verifiesCredentials: true,
  authenticate: async (context) => {
    const userId = (context as Headers).get('x-user')
    return userId
      ? { success: true, user: { userId, name: userId, email: `${userId}@example.com` } }
      : { success: false, error: 'no session' }
  },
  searchUsers: async () => [],
  getUserMetadata: async () => null,
  getGroupMetadata: async () => null,
  listGroups: async () => [],
}

describe('onBranch at request time on a production server', () => {
  let root: string

  const addBranch = async (name: string, title: string, allowedUsers?: string[]) => {
    const branchRoot = path.join(root, 'content-branches', name)
    const posts = path.join(branchRoot, 'content/posts.aB3cD4eF5gH6')
    await fs.mkdir(posts, { recursive: true })
    await fs.mkdir(path.join(branchRoot, '.canopy-meta'))
    await fs.writeFile(
      path.join(posts, '.collection.json'),
      JSON.stringify({
        name: 'posts',
        entries: [{ name: 'post', format: 'json', schema: 'post' }],
      }),
    )
    await fs.writeFile(path.join(posts, 'post.hello.RRMDbToFJNTf.json'), JSON.stringify({ title }))
    const at = '2026-01-01T00:00:00.000Z'
    await fs.writeFile(
      path.join(branchRoot, '.canopy-meta/branch.json'),
      JSON.stringify({
        schemaVersion: 1,
        branch: {
          name,
          status: 'editing',
          access: allowedUsers ? { allowedUsers } : {},
          createdBy: 'someone-else',
          createdAt: at,
          updatedAt: at,
        },
      }),
    )
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-on-branch-'))
    request.settingsRoot = path.join(root, 'settings')
    await fs.mkdir(request.settingsRoot)
    vi.stubEnv('CANOPYCMS_WORKSPACE_ROOT', root)
    vi.stubEnv('CANOPY_BOOTSTRAP_ADMIN_IDS', 'admin')
    await addBranch('main', 'on main')
    await addBranch('open', 'on open')
    await addBranch('private', 'on private', ['alice'])
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  const site = () =>
    createNextCanopy({
      config: defineCanopyConfig({
        mode: 'prod',
        defaultBaseBranch: 'main',
        defaultActiveBranch: 'main',
        defaultBranchAccess: 'allow',
        defaultPathAccess: 'allow',
        gitBotAuthorName: 'Bot',
        gitBotAuthorEmail: 'bot@example.com',
      }).server,
      authPlugin,
      entrySchemaRegistry: {
        post: defineEntrySchema([{ name: 'title', type: 'string', required: true }]),
      },
    })

  /** Previews `shown` for `userId`, with a load and a layout that both read `listed`. */
  const preview = async (userId: string, shown: string, listed = shown) => {
    request.userId = userId
    const { createPreviewPage, onBranch } = site()
    const titles = async () =>
      (await onBranch(listed).listEntries({ entryType: 'post' })).map((e) => e.data.title)
    const Layout = async ({ branch, entry }: PreviewLayoutProps): Promise<ReactNode> => {
      const nav = await onBranch(listed).buildContentTree()
      const post = await onBranch(branch).readByUrlPath(entry.urlPath, { entryType: 'post' })
      return `${post?.data.title}; nav ${nav.length}`
    }
    const page = createPreviewPage({
      layout: Layout as unknown as (props: PreviewLayoutProps) => ReactNode,
      views: { post: previewView({ view: () => null, load: titles }) },
    })
    const element = (await page({
      params: Promise.resolve({ path: ['posts', 'hello'] }),
      searchParams: Promise.resolve({ branch: shown }),
    })) as ReactElement<PreviewLayoutProps>
    const view = element.props.children as ReactElement<{ extras: string[] }>
    // React would render the layout later in the same request; calling it does what that does.
    return { load: view.props.extras, layout: await Layout(element.props) }
  }

  it('reads the previewed branch from a load and a layout, while the build context throws', async () => {
    const { getCanopyForBuild } = site()
    await expect(async () => (await getCanopyForBuild()).listEntries()).rejects.toThrow(
      /at request time on a production/,
    )

    expect(await preview('bob', 'open')).toEqual({ load: ['on open'], layout: 'on open; nav 1' })
    expect(await preview('alice', 'private')).toEqual({
      load: ['on private'],
      layout: 'on private; nav 1',
    })
  })

  it('gives a load and a layout nothing of a branch the requesting user cannot see', async () => {
    expect(await preview('bob', 'open', 'private')).toEqual({
      load: [],
      layout: 'on open; nav 0',
    })
    await expect(preview('bob', 'private')).rejects.toThrow('NEXT_NOT_FOUND')
  })
})
