import React from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { SWRConfig } from 'swr'
import type { EditorEntry, EditorCollection } from './Editor'
import { Editor } from './Editor'
import { ApiClientProvider } from './context'
import { unsafeAsLogicalPath, unsafeAsContentId } from '../paths/test-utils'
import { RESERVED_GROUPS } from '../authorization'
import { mockConsole } from '../test-utils/console-spy'
import { SYSTEM_USER_ID } from '../system-users'
import { listedBranchPath, plainBranchPath } from '../test-utils/branch-wire'
import { draftStorageKey } from './hooks/useDraftManager'

// Editor.tsx no longer wraps its own SWR cache (only CanopyEditor.tsx does,
// via SWRProvider) -- these tests render <Editor> directly, so they need
// their own SWRConfig with an isolated `provider: () => new Map()` cache.
// Without it every `it()` in this file would share SWR's true global cache,
// and since they all use branch "main" the same cache keys (e.g.
// "canopy:entries:main") would collide across tests, serving stale data
// from an earlier test instead of hitting each test's own fetch mock.
const renderWithProviders = (ui: React.ReactElement) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 2000 }}>
      <ApiClientProvider>{ui}</ApiClientProvider>
    </SWRConfig>,
  )

// Mock @mantine/modals
vi.mock('@mantine/modals', () => ({
  ModalsProvider: ({ children }: { children: React.ReactNode }) => children,
  modals: {
    openConfirmModal: vi.fn(),
  },
}))

// Mock @mantine/notifications' imperative `notifications` API so the "no
// stale notification" assertion below can check the mock directly, rather
// than depending on Mantine's real notifications portal/animation timing
// rendering into the jsdom tree. Keep the real `Notifications` component
// (via importOriginal) -- CanopyCMSProvider (theme.tsx) renders it
// unconditionally and would crash without it.
vi.mock('@mantine/notifications', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mantine/notifications')>()
  return {
    ...actual,
    notifications: {
      show: vi.fn(),
      hide: vi.fn(),
    },
  }
})

const originalMatchMedia = window.matchMedia
const originalResizeObserver = window.ResizeObserver

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia
  }

  if (!window.ResizeObserver) {
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(window as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      ResizeObserver as typeof ResizeObserver
  }
})

afterAll(() => {
  if (originalMatchMedia) {
    window.matchMedia = originalMatchMedia
  }
  if (originalResizeObserver) {
    window.ResizeObserver = originalResizeObserver
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // Drafts persist per user and branch and every test in this
  // file uses branch "main", so without this a draft written by one test would
  // be restored by the next one's mount.
  window.localStorage.clear()
})

const okJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const signedInUser = { ok: true, status: 200, data: { userId: 'user-1', groups: [] } }

/**
 * Read the persisted draft map for a branch, so the assertion is about which
 * entries have drafts -- not about the serialization format.
 */
/** Opens the content panel from the rail, unless it is open already. */
const openContentPanel = () => {
  const toggle = screen.getByTestId('content-panel-toggle')
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
}

const readPersistedDrafts = (branch: string): Record<string, unknown> => {
  const raw = window.localStorage.getItem(draftStorageKey('user-1', branch))
  if (!raw) return {}
  return (JSON.parse(raw) as { drafts: Record<string, unknown> }).drafts
}

describe('Editor integration', () => {
  it('loads an entry and persists changes via the content API', async () => {
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'), // 12-char content ID (must match API response)
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        // A real, unlocked branch -- NOT the 404 "no branch endpoint"
        // shorthand this test used before Change 1. `currentBranch` failing
        // to resolve (which a 404 always produces, since branches stays [])
        // now fails CLOSED (locks Save), and this test's point is the plain
        // load/save flow, not branch-lock behavior, so it needs a real,
        // unlocked branch to resolve against.
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { title: 'Loaded title', version: 100 } }),
        )
      }
      if (plainBranchPath(url).startsWith(entryApiPath) && init?.method === 'PUT') {
        const body = JSON.parse(init.body as string)
        return Promise.resolve(okJson({ ok: true, status: 200, data: body.data }))
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    // Wait for the entry data to be loaded and form to render with loaded value
    let input: HTMLInputElement
    await waitFor(() => {
      const el = screen.queryByRole('textbox', {
        name: /title/i,
      }) as HTMLInputElement | null
      expect(el).not.toBeNull()
      expect(el?.value).toBe('Loaded title')
      input = el!
    })

    // Verify save button is disabled when there are no unsaved changes
    let saveButton = await screen.findByRole('button', { name: /^save$/i })
    expect(saveButton.getAttribute('aria-disabled')).toBe('true')

    // Make a change to the form
    fireEvent.change(input!, { target: { value: 'Modified title' } })

    // Verify save button becomes enabled after making a change
    await waitFor(() => {
      saveButton = screen.getByRole('button', { name: /^save$/i })
      expect(saveButton.getAttribute('aria-disabled')).toBeNull()
    })

    fireEvent.click(saveButton)

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            (url as string).startsWith(listedBranchPath(entryApiPath)) &&
            (init as RequestInit | undefined)?.method === 'PUT',
        ),
      ).toBe(true),
    )

    const saveCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        (url as string).startsWith(listedBranchPath(entryApiPath)) &&
        (init as RequestInit | undefined)?.method === 'PUT',
    )
    expect(saveCall).toBeTruthy()
    const body = JSON.parse((saveCall?.[1] as RequestInit).body as string)
    // With path-based routing, collection and slug are in the URL, not the body
    expect(body).toMatchObject({
      format: 'json',
      data: { title: 'Modified title' },
      expectedVersion: 100,
    })
  })

  it('turns read-only, as not available, once a save is refused for branch access', async () => {
    mockConsole()
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }
    // The branch list holds the branch until the save is refused, as a removal leaves it.
    let removed = false
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        const branches = removed
          ? []
          : [
              {
                name: 'main',
                status: 'editing',
                access: {},
                createdBy: 'user-1',
                createdAt: '2024-01-01',
                updatedAt: '2024-01-01',
                isProtected: false,
                readOnly: false,
                writeBlocked: false,
                submitBlocked: false,
              },
            ]
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { branches, defaultBranch: 'main' } }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: entry.schema },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (plainBranchPath(url).startsWith(entryApiPath) && init?.method === 'PUT') {
        removed = true
        return Promise.resolve(
          okJson(
            {
              ok: false,
              status: 403,
              code: 'BRANCH_ACCESS_DENIED',
              error: "You don't have access to this branch.",
            },
            403,
          ),
        )
      }
      if (plainBranchPath(url) === entryApiPath) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { title: 'Loaded title', version: 100 } }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    let input: HTMLInputElement | null = null
    await waitFor(() => {
      input = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(input?.value).toBe('Loaded title')
    })
    fireEvent.change(input!, { target: { value: 'Modified title' } })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /^save$/i }).getAttribute('aria-disabled'),
      ).toBeNull(),
    )
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }))

    await waitFor(() =>
      expect(screen.getByTestId('branch-status').textContent).toBe('Not available · read-only'),
    )
  })

  it("carries an unsaved draft onto the version a submit's stamp left", async () => {
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const stamp = '2026-10-14T09:00:00.000Z'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [
        { name: 'title', type: 'string' },
        { name: 'publishedAt', type: 'datetime', stampOnPublish: true },
      ],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }
    const branch = {
      name: 'main',
      status: 'editing',
      access: {},
      createdBy: SYSTEM_USER_ID,
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
      isProtected: false,
      readOnly: false,
      writeBlocked: false,
      submitBlocked: false,
    }
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { branches: [branch], defaultBranch: 'main' } }),
        )
      }
      if (plainBranchPath(url).endsWith('/api/canopycms/main/submit') && init?.method === 'POST') {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branch: { ...branch, status: 'submitted' },
              stamped: [
                {
                  contentId: 'def456ABC123',
                  fields: { publishedAt: stamp },
                  previousVersion: 100,
                  version: 150,
                },
              ],
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: entry.schema },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: { title: 'Loaded title', publishedAt: '', version: 100 },
          }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const { modals } = await import('@mantine/modals')

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )
    let input: HTMLInputElement
    await waitFor(() => {
      const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(el?.value).toBe('Loaded title')
      input = el!
    })
    fireEvent.change(input!, { target: { value: 'Unsaved title' } })
    await waitFor(() => expect(readPersistedDrafts('main')).toHaveProperty('def456ABC123'))

    fireEvent.click(await screen.findByTestId('submit-button'))
    await waitFor(() => expect(vi.mocked(modals.openConfirmModal)).toHaveBeenCalled())
    await act(async () => {
      vi.mocked(modals.openConfirmModal).mock.lastCall?.[0].onConfirm?.()
    })

    await waitFor(() =>
      expect(readPersistedDrafts('main').def456ABC123).toMatchObject({
        title: 'Unsaved title',
        publishedAt: stamp,
      }),
    )
    // Once the branch is editable again, the draft saves against the stamped version.
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).startsWith(listedBranchPath(entryApiPath)) && init?.method === 'PUT',
      )
      expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({
        data: { title: 'Unsaved title', publishedAt: stamp },
        expectedVersion: 150,
      })
    })
  })

  it('opening an entry without editing it manufactures no draft (nothing persisted, nothing "modified")', async () => {
    // D4: the entry-load effect used to seed `drafts[contentId] = loaded` on
    // every successful load, and useDraftManager persists every drafts change
    // to localStorage. Merely BROWSING entries therefore wrote a pristine
    // full-content snapshot per entry, which the next session restored as a
    // dirty draft (a restored draft with no loadedValues entry counts as
    // dirty) -- reporting phantom "N files modified", prompting on branch
    // switch, and, worst, letting a stale snapshot be saved over a
    // colleague's intervening work under a freshly captured OCC token.
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { title: 'Loaded title', version: 100 } }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    // The entry loaded and renders from `loadedValues` alone -- no draft seed
    // is needed for the form to show server content.
    await waitFor(() => {
      const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(el).not.toBeNull()
      expect(el?.value).toBe('Loaded title')
    })

    // Nothing was persisted for an entry the user only looked at.
    await waitFor(() => {
      expect(Object.keys(readPersistedDrafts('main'))).toEqual([])
    })

    // ...and the editor agrees there is nothing modified.
    const saveButton = await screen.findByRole('button', { name: /^save$/i })
    expect(saveButton.getAttribute('aria-disabled')).toBe('true')
  })

  it('names the entry by its label and whom to ask, and renders no form, for an entry the user cannot edit', async () => {
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
      canEdit: false,
    }

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                  canEdit: false,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { title: 'Loaded title', version: 100 } }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    const notice = await screen.findByTestId('no-edit-permission-notice')
    expect(notice.textContent).toBe(
      'You don\'t have edit access to "hello". Ask a CanopyCMS admin to grant it in "Manage permissions".',
    )
    expect(screen.queryByRole('textbox', { name: /title/i })).toBeNull()
  })

  it('a branch switch during an in-flight entry load shows the NEW branch content and saves with its OCC token', async () => {
    // D3: the entry-load effect keyed its skip gate, its in-flight dedup set
    // and its state writes on the bare contentId, with no branch qualifier and
    // no re-check of the current branch after the await. So the OLD branch's
    // still-pending read settled into `loadedValues[contentId]`, which (a) made
    // the gate suppress the NEW branch's load, leaving old-branch content on
    // screen under the new branch, and (b) left the new branch's OCC token
    // (keyed `${branch}:${contentId}`) unset, so the save went out with no
    // expectedVersion at all -- a blind cross-branch overwrite that can never
    // 409.
    const entryPath = 'content/posts/hello'
    const contentId = 'def456ABC123'
    const mainRead = `/api/canopycms/main/content/${entryPath}`
    const featureRead = `/api/canopycms/feature/content/${entryPath}`

    const entry: EditorEntry = {
      path: unsafeAsLogicalPath(entryPath),
      contentId: unsafeAsContentId(contentId),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }

    const branch = (name: string) => ({
      name,
      status: 'editing',
      access: {},
      createdBy: 'user-1',
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
      isProtected: false,
      readOnly: false,
      writeBlocked: false,
      submitBlocked: false,
    })

    // The `main` read is held open so the branch switch lands while it is
    // still in flight -- the exact window the race needs.
    let releaseMainRead: () => void = () => {}
    const mainReadReleased = new Promise<void>((resolve) => {
      releaseMainRead = resolve
    })

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: { branches: [branch('main'), branch('feature')], defaultBranch: 'main' },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId,
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (plainBranchPath(url) === mainRead && (!init || !init.method || init.method === 'GET')) {
        return mainReadReleased.then(() =>
          okJson({ ok: true, status: 200, data: { title: 'MAIN title', version: 100 } }),
        )
      }
      if (
        plainBranchPath(url) === featureRead &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { title: 'FEATURE title', version: 200 } }),
        )
      }
      if (plainBranchPath(url).startsWith(featureRead) && init?.method === 'PUT') {
        const body = JSON.parse(init.body as string)
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { ...body.data, version: 201 } }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    const readCalls = (target: string) =>
      fetchMock.mock.calls.filter(([u, i]) => {
        const calledUrl = typeof u === 'string' ? u : u instanceof URL ? u.toString() : u.url
        const method = (i as RequestInit | undefined)?.method
        return plainBranchPath(calledUrl) === target && (!method || method === 'GET')
      }).length

    // main's read is in flight (and deliberately still unresolved).
    await waitFor(() => expect(readCalls(mainRead)).toBeGreaterThan(0))

    // Switch to `feature` while main's read is still pending.
    fireEvent.click(screen.getByTestId('branch-dropdown-button'))
    fireEvent.click(await screen.findByTestId('manage-branches-menu-item'))
    fireEvent.click(await screen.findByTestId('switch-to-branch-button-feature'))

    // Proof the switch landed (feature's own entries fetch went out)...
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) => {
          const calledUrl = typeof u === 'string' ? u : u instanceof URL ? u.toString() : u.url
          return calledUrl.includes(`${listedBranchPath('/api/canopycms/feature/')}entries`)
        }),
      ).toBe(true)
    })
    // ...and feature's entry read is issued WHILE main's is still pending.
    // This is the half of the fix that lives in the in-flight dedup set: with
    // a bare-contentId key, main's pending load deduped feature's away
    // entirely and this read never happened at all.
    await waitFor(() => expect(readCalls(featureRead)).toBeGreaterThan(0))

    // Only now let main's stale read settle, i.e. strictly after the switch.
    releaseMainRead()

    // The editor shows feature's content, not the late main response.
    const input = await waitFor(() => {
      const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(el).not.toBeNull()
      expect(el?.value).toBe('FEATURE title')
      return el as HTMLInputElement
    })

    // ...and main's late response does not overwrite it a moment later. This
    // is the other half of the fix (the re-check of the current branch after
    // the await): without it feature's content renders first and is then
    // silently replaced by main's. A macrotask boundary drains the whole
    // promise chain behind main's fetch, so if the write were going to happen
    // it has happened by here.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect((screen.getByRole('textbox', { name: /title/i }) as HTMLInputElement).value).toBe(
      'FEATURE title',
    )

    // ...and a save on feature carries feature's OCC token, so a concurrent
    // edit there would 409 instead of being blindly overwritten.
    fireEvent.change(input, { target: { value: 'Edited on feature' } })
    const saveButton = await waitFor(() => {
      const btn = screen.getByRole('button', { name: /^save$/i })
      expect(btn.getAttribute('aria-disabled')).toBeNull()
      return btn
    })
    fireEvent.click(saveButton)

    const saveCall = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u, i]) => {
        const calledUrl = typeof u === 'string' ? u : u instanceof URL ? u.toString() : u.url
        return (
          calledUrl.startsWith(listedBranchPath(featureRead)) &&
          (i as RequestInit | undefined)?.method === 'PUT'
        )
      })
      expect(call).toBeTruthy()
      return call as [string, RequestInit]
    })
    const body = JSON.parse(saveCall[1].body as string)
    expect(body.expectedVersion).toBe(200)
  })

  it('abandoning an in-flight entry load does not surface a stale failure notification, and the newly selected entry still loads correctly', async () => {
    // Regression test for the entry-load race: navigate A -> B while A is
    // still in flight, then let A settle (with a failure) AFTER B has
    // already started loading. A's stale settle must not show a "Failed to
    // load entry" notification to a user who has already moved on to B, and
    // B's own load must still complete normally afterward.
    //
    // A's rejected loadEntry() still logs via console.error (the staleness
    // guard only suppresses the user-facing notification, not the log) --
    // wrap with mockConsole() so that expected error doesn't fail CI's
    // no-stderr-output check.
    const consoleSpy = mockConsole()
    const entryAApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entryA: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }
    const entryBApiPath = '/api/canopycms/main/content/content/posts/world'
    const entryB: EditorEntry = {
      ...entryA,
      path: unsafeAsLogicalPath('content/posts/world'),
      contentId: unsafeAsContentId('ghi789DEF456'),
      label: 'World',
      slug: 'world',
    }

    // Hand-controlled resolvers for each entry's GET, keyed by URL, so the
    // test can settle them in a specific (out-of-order-relative-to-selection) sequence.
    const resolvers: Record<string, (v: Response) => void> = {}
    const pending = (url: string) =>
      new Promise<Response>((resolve) => {
        resolvers[url] = resolve
      })

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        // A real, unlocked branch -- NOT the 404 "no branch endpoint"
        // shorthand this test used before Change 1. `currentBranch` failing
        // to resolve (which a 404 always produces, since branches stays [])
        // now fails CLOSED (locks Save), and this test's point is the plain
        // load/save flow, not branch-lock behavior, so it needs a real,
        // unlocked branch to resolve against.
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entryA.schema,
                  order: [],
                },
              ],
              entries: [entryA, entryB].map((e) => ({
                logicalPath: e.path,
                contentId: e.contentId,
                collectionPath: e.collectionPath,
                collectionName: e.collectionName,
                slug: e.slug,
                format: e.format,
                entryType: 'post',
                physicalPath: `/content/posts.abc123XYZ789/post.${e.slug}.${e.contentId}.json`,
                exists: true,
              })),
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        (plainBranchPath(url) === entryAApiPath || plainBranchPath(url) === entryBApiPath) &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return pending(plainBranchPath(url))
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entryA, entryB]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        initialSelectedId={entryA.path}
        themeOptions={{}}
      />,
    )

    // Entry A's load starts (parked, not yet resolved).
    await waitFor(() => expect(resolvers[entryAApiPath]).toBeDefined())

    // Navigate to entry B via the content panel while A is still in flight.
    openContentPanel()
    await waitFor(() => expect(screen.getByTestId('entry-nav-item-world')).toBeDefined())
    fireEvent.click(screen.getByTestId('entry-nav-item-world'))

    // Entry B's load starts too (also parked) -- both now in flight.
    await waitFor(() => expect(resolvers[entryBApiPath]).toBeDefined())

    // Settle A -- the ABANDONED entry -- with a failure, after B has already
    // started loading.
    resolvers[entryAApiPath](okJson({ ok: false, status: 500 }, 500))

    // Give the rejected loadEntry() promise a tick to propagate to the
    // effect's .catch() handler.
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => plainBranchPath(String(u)) === entryBApiPath)).toBe(
        true,
      )
    })

    const { notifications } = await import('@mantine/notifications')
    // A's failure must not have shown the generic failure toast -- the user
    // already moved on to B.
    expect(notifications.show).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to load entry' }),
    )

    // Now settle B successfully.
    resolvers[entryBApiPath](okJson({ ok: true, status: 200, data: { title: 'World title' } }))

    // B's field renders with its own loaded value -- the load pipeline
    // recovered correctly and wasn't left in a broken state by A's stale
    // settle.
    await waitFor(() => {
      const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(el).not.toBeNull()
      expect(el?.value).toBe('World title')
    })

    // Still no stale notification for A, even after B finished loading.
    expect(notifications.show).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to load entry' }),
    )

    consoleSpy.restore()
  })

  it('still loads the entry from the server when a localStorage draft already exists for it, and the draft overlays the loaded value', async () => {
    // Regression test for: entry load used to be skipped whenever
    // `drafts[contentId]` was already set (e.g. restored from localStorage on
    // a fresh page load). That left `loadedValues[contentId]` permanently
    // undefined, which made dirty-tracking meaningless (a draft with no
    // loaded value is conservatively treated as dirty everywhere) and meant
    // the entry's real server content was never fetched this session.
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }

    // Seed a pre-existing draft in localStorage, as if a previous session
    // left unsaved edits behind.
    window.localStorage.setItem(
      draftStorageKey('user-1', 'main'),
      JSON.stringify({
        v: 2,
        drafts: { def456ABC123: { title: 'Draft title from localStorage' } },
        baseVersions: { def456ABC123: 100 },
      }),
    )

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        // A real, unlocked branch -- NOT the 404 "no branch endpoint"
        // shorthand this test used before Change 1. `currentBranch` failing
        // to resolve (which a 404 always produces, since branches stays [])
        // now fails CLOSED (locks Save), and this test's point is the plain
        // load/save flow, not branch-lock behavior, so it needs a real,
        // unlocked branch to resolve against.
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(okJson({ ok: true, status: 200, data: { title: 'Loaded title' } }))
      }
      if (plainBranchPath(url).startsWith(entryApiPath) && init?.method === 'PUT') {
        const body = JSON.parse(init.body as string)
        return Promise.resolve(okJson({ ok: true, status: 200, data: body.data }))
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)

    try {
      renderWithProviders(
        <Editor
          entries={[entry]}
          title="Test Editor"
          branchName="main"
          operatingMode="dev"
          themeOptions={{}}
        />,
      )

      // The GET for the entry must still fire despite the pre-existing draft.
      await waitFor(() => {
        expect(
          fetchMock.mock.calls.some(
            ([url, init]) =>
              plainBranchPath(String(url)) === entryApiPath &&
              (!init || !(init as RequestInit).method || (init as RequestInit).method === 'GET'),
          ),
        ).toBe(true)
      })

      // The form shows the draft's value, not the loaded value: the draft
      // survives as an overlay on top of the now-populated loaded value.
      await waitFor(() => {
        const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
        expect(el).not.toBeNull()
        expect(el?.value).toBe('Draft title from localStorage')
      })

      // Save is enabled: the draft genuinely differs from the (now loaded)
      // server value, so dirty-tracking is truthful rather than a permanent
      // false positive.
      await waitFor(() => {
        const saveButton = screen.getByRole('button', { name: /^save$/i })
        expect(saveButton.getAttribute('aria-disabled')).toBeNull()
      })
    } finally {
      window.localStorage.removeItem(draftStorageKey('user-1', 'main'))
    }
  })

  it('never sends a save for an entry whose load failed, even with a restored draft on screen', async () => {
    // A restored draft renders without a successful load, so the editor holds no OCC token for
    // the entry. A save from that state could not be checked against other editors' changes,
    // so it must be refused as a conflict rather than sent version-less.
    const consoleSpy = mockConsole()
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }
    window.localStorage.setItem(
      draftStorageKey('user-1', 'main'),
      JSON.stringify({
        v: 2,
        drafts: { def456ABC123: { title: 'Draft title from localStorage' } },
        baseVersions: { def456ABC123: 100 },
      }),
    )

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        // A real, unlocked branch -- NOT the 404 "no branch endpoint"
        // shorthand this test used before Change 1. `currentBranch` failing
        // to resolve (which a 404 always produces, since branches stays [])
        // now fails CLOSED (locks Save), and this test's point is the plain
        // load/save flow, not branch-lock behavior, so it needs a real,
        // unlocked branch to resolve against.
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(okJson({ ok: false, status: 500, error: 'read failed' }, 500))
      }
      if (plainBranchPath(url).startsWith(entryApiPath) && init?.method === 'PUT') {
        const body = JSON.parse(init.body as string)
        return Promise.resolve(okJson({ ok: true, status: 200, data: body.data }))
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)
    const isPut = ([url, init]: Parameters<typeof fetchMock>) =>
      plainBranchPath(String(url)).startsWith(entryApiPath) && init?.method === 'PUT'

    try {
      renderWithProviders(
        <Editor
          entries={[entry]}
          title="Test Editor"
          branchName="main"
          operatingMode="dev"
          themeOptions={{}}
        />,
      )
      const { notifications } = await import('@mantine/notifications')
      await waitFor(() =>
        expect(notifications.show).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'Failed to load entry' }),
        ),
      )
      let saveButton!: HTMLElement
      await waitFor(() => {
        const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
        expect(el?.value).toBe('Draft title from localStorage')
        saveButton = screen.getByRole('button', { name: /^save$/i })
        expect(saveButton.getAttribute('aria-disabled')).toBeNull()
      })

      fireEvent.click(saveButton)

      await waitFor(() =>
        expect(notifications.show).toHaveBeenCalledWith(
          expect.objectContaining({
            message:
              "This entry hasn't finished loading, so it can't be saved yet. Reload it and try again (your unsaved edits will be lost).",
          }),
        ),
      )
      expect(fetchMock.mock.calls.some(isPut)).toBe(false)
      expect(consoleSpy).toHaveErrored(/Load failed: 500/)
      expect(consoleSpy).toHaveErrored(/hasn't finished loading/)
    } finally {
      window.localStorage.removeItem(draftStorageKey('user-1', 'main'))
      consoleSpy.restore()
    }
  })

  it('shows the read-only banner, keeps Save disabled despite unsaved changes, and hides Submit on the protected base branch', async () => {
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }

    // The branch list answers only once released, so the rows can be seen while it is pending.
    let releaseBranches!: () => void
    const branchesAnswered = new Promise<void>((resolve) => {
      releaseBranches = resolve
    })
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return branchesAnswered.then(() =>
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'canopycms-system',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  // Server-computed protected-base-branch flags (prod).
                  isProtected: true,
                  readOnly: true,
                  writeBlocked: true,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                // buildEditorCollections (editor-config.ts) only turns 'collection'
                // items into navigable EntryNavigator nodes -- the 'entry-type' item
                // below alone produces no tree node to open/inspect.
                {
                  type: 'collection',
                  logicalPath: 'content/posts',
                  name: 'posts',
                  label: 'Posts',
                  entries: [{ name: 'post', format: 'json', schema: entry.schema }],
                },
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: entry.schema,
                  order: [],
                },
              ],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(okJson({ ok: true, status: 200, data: { title: 'Loaded title' } }))
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="prod"
        themeOptions={{}}
      />,
    )

    // While the branch list is pending the rows hold their slot: no lock with a false reason.
    openContentPanel()
    await waitFor(() => {
      expect(screen.getByTestId('entry-nav-item-posts')).toBeDefined()
    })
    expect(screen.queryAllByTestId('branch-lock')).toHaveLength(0)
    expect(screen.getAllByTestId('branch-lock-pending').length).toBeGreaterThan(0)
    expect(screen.getByTestId('branch-status').textContent).toBe('Loading branch…')
    releaseBranches()

    // The bar says the branch is read-only and offers New branch….
    await waitFor(() => {
      expect(screen.getByTestId('branch-status').textContent).toBe('Protected · read-only')
    })
    expect(screen.getByRole('button', { name: 'New branch…' })).toBeDefined()

    // Submit is hidden entirely (not just disabled) on the protected branch.
    expect(screen.queryByTestId('submit-button')).toBeNull()

    // The form is read-only: typing writes no draft, so Save stays disabled.
    let input: HTMLInputElement
    await waitFor(() => {
      const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(el).not.toBeNull()
      input = el!
    })
    fireEvent.change(input!, { target: { value: 'Modified title' } })

    await waitFor(() => {
      const saveButton = screen.getByTestId('save-button')
      expect(saveButton.getAttribute('aria-disabled')).toBe('true')
    })

    // Open the entry navigator from the rail and confirm the
    // read-only branch hides every mutation affordance: the per-collection
    // context menu (EntryNavigator's readOnly gating) and the drawer header's
    // "Content actions" button (Add entry/Add collection for the root), which
    // reads navCollections[0].onAdd directly and would otherwise bypass
    // EntryNavigator's gating entirely.
    openContentPanel()

    await waitFor(() => {
      expect(screen.getByTestId('entry-nav-item-posts')).toBeDefined()
    })
    expect(screen.queryByTestId('collection-menu-posts')).toBeNull()
    expect(screen.queryByRole('button', { name: /content actions/i })).toBeNull()
    // A lock stands in the menu's slot, giving the lock's reason.
    const lock = within(screen.getByTestId('entry-nav-item-posts')).getByTestId('branch-lock')
    expect(document.getElementById(lock.getAttribute('aria-describedby')!)?.textContent).toBe(
      'The base branch is read-only. Create a branch to make changes.',
    )

    // The bar's New branch… lands on the new-branch form, its name field focused.
    fireEvent.click(screen.getByTestId('new-branch-button'))
    const nameInput = await screen.findByTestId('branch-name-input')
    await waitFor(() => expect(document.activeElement).toBe(nameInput))
  })

  it('shows each row a lock saying the branch details could not be loaded when the fetch fails', async () => {
    // The deliberate 500 makes useBranchManager report via console.error, which vitest's console
    // interceptor fails the run on; swallow it here.
    mockConsole()
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(okJson({ ok: false, status: 500 }, 500))
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'collection',
                  logicalPath: 'content/posts',
                  name: 'posts',
                  label: 'Posts',
                  entries: [{ name: 'post', format: 'json', schema: [] }],
                },
              ],
              entrySchemas: {},
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [
                {
                  logicalPath: 'content/posts',
                  contentId: 'abc123XYZ789',
                  name: 'posts',
                  type: 'collection',
                  format: 'json',
                  schema: [],
                  order: [],
                },
              ],
              entries: [],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[]}
        title="Test Editor"
        branchName="main"
        operatingMode="prod"
        themeOptions={{}}
      />,
    )

    openContentPanel()
    const lock = await waitFor(() =>
      within(screen.getByTestId('entry-nav-item-posts')).getByTestId('branch-lock'),
    )
    expect(document.getElementById(lock.getAttribute('aria-describedby')!)?.textContent).toMatch(
      /could not be loaded/,
    )
    expect(screen.queryAllByTestId('branch-lock-pending')).toHaveLength(0)
  })

  it('grants an admin who is neither creator nor in ACL an enabled Withdraw button on a protected base branch stuck in "submitted"', async () => {
    // Recovery-flow regression: the base branch's system-branch grant is
    // disabled once protected (see EditorHeader's canPerformAction), so an
    // admin must fall back to the privileged-user grant instead -- otherwise
    // a base branch wrongly stuck in 'submitted' has no self-serve recovery.
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'submitted',
                  access: {},
                  createdBy: 'canopycms-system',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: true,
                  readOnly: true,
                  writeBlocked: true,
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.endsWith('/whoami')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: { userId: 'admin-1', groups: [RESERVED_GROUPS.ADMINS] },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { schema: {}, flatSchema: [], entrySchemas: {} } }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: { collections: [], entries: [], pagination: { hasMore: false, limit: 50 } },
          }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[]}
        title="Test Editor"
        branchName="main"
        operatingMode="prod"
        themeOptions={{}}
      />,
    )

    await waitFor(() => {
      const withdrawButton = screen.getByTestId('withdraw-button')
      expect(withdrawButton.getAttribute('aria-disabled')).toBeNull()
    })
  })

  it('fails closed -- disables Save and hides Submit -- when the resolved branch is missing writeBlocked/isProtected on the wire (version skew)', async () => {
    // Distinct from the read-only-banner test above: THIS branch resolves
    // (currentBranch is defined, status is 'editing', nothing is actually
    // protected) but the server simply didn't emit the newer flags at all --
    // the version-skew scenario branchContentLocked's `?? true` default
    // exists for. Before Change 1, `currentBranch?.writeBlocked ?? false`
    // would render this branch UNLOCKED and let Save send a request the
    // server has no basis to accept.
    const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
    const entry: EditorEntry = {
      path: unsafeAsLogicalPath('content/posts/hello'),
      contentId: unsafeAsContentId('def456ABC123'),
      label: 'Hello',
      status: 'entry',
      schema: [{ name: 'title', type: 'string' }],
      collectionPath: unsafeAsLogicalPath('content/posts'),
      collectionName: 'posts',
      slug: 'hello',
      format: 'json',
      type: 'entry',
    }

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  // writeBlocked/isProtected/readOnly/submitBlocked all
                  // deliberately ABSENT -- an older server that predates
                  // these wire fields.
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                },
              ],
              defaultBranch: 'main',
            },
          }),
        )
      }
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              schema: {},
              flatSchema: [
                {
                  type: 'entry-type',
                  logicalPath: 'content/posts/post',
                  name: 'post',
                  parentPath: 'content/posts',
                  format: 'json',
                  schemaRef: 'postSchema',
                },
              ],
              entrySchemas: { postSchema: [{ name: 'title', type: 'string' }] },
            },
          }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              collections: [],
              entries: [
                {
                  logicalPath: entry.path,
                  contentId: 'def456ABC123',
                  collectionPath: entry.collectionPath,
                  collectionName: entry.collectionName,
                  slug: entry.slug,
                  format: entry.format,
                  entryType: 'post',
                  physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.json',
                  exists: true,
                },
              ],
              pagination: { hasMore: false, limit: 50 },
            },
          }),
        )
      }
      if (
        plainBranchPath(url) === entryApiPath &&
        (!init || !init.method || init.method === 'GET')
      ) {
        return Promise.resolve(okJson({ ok: true, status: 200, data: { title: 'Loaded title' } }))
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })

    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[entry]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    let input: HTMLInputElement
    await waitFor(() => {
      const el = screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null
      expect(el).not.toBeNull()
      input = el!
    })
    fireEvent.change(input!, { target: { value: 'Modified title' } })

    // writeBlocked's absence fails closed, not as "server says go ahead": the
    // form is read-only, the edit writes no draft, and Save stays disabled.
    expect(input!.readOnly).toBe(true)
    expect(readPersistedDrafts('main')).not.toHaveProperty('def456ABC123')
    await waitFor(() => {
      const saveButton = screen.getByTestId('save-button')
      expect(saveButton.getAttribute('aria-disabled')).toBe('true')
    })

    // isProtected's absence must also fail closed -- Submit hides entirely,
    // the same treatment a genuinely protected branch gets, rather than
    // rendering enabled (or disabled-with-tooltip) as an ordinary editing
    // branch would.
    expect(screen.queryByTestId('submit-button')).toBeNull()
  })

  describe('reorder mid-branch-switch (Editor.tsx handleReorderEntry)', () => {
    // Two sub-collections of a "content/posts" parent, referenced by the
    // BUILD-TIME `collections` prop -- the data `activeCollections` falls
    // back to whenever the fetched view (`collectionsFromApi`) is empty.
    const subA: EditorCollection = {
      path: unsafeAsLogicalPath('content/posts/sub-a'),
      contentId: unsafeAsContentId('subA00000001'),
      name: 'sub-a',
      label: 'Sub A',
      format: 'json',
      type: 'collection',
    }
    const subB: EditorCollection = {
      path: unsafeAsLogicalPath('content/posts/sub-b'),
      contentId: unsafeAsContentId('subB00000002'),
      name: 'sub-b',
      label: 'Sub B',
      format: 'json',
      type: 'collection',
    }
    const buildTimeCollections: EditorCollection[] = [
      {
        path: unsafeAsLogicalPath('content/posts'),
        name: 'posts',
        label: 'Posts',
        format: 'json',
        type: 'collection',
        order: ['subA00000001', 'subB00000002'],
        children: [subA, subB],
      },
    ]

    // A branch list that leaves the branch unlocked (editing, unprotected),
    // so the reorder UI is reachable at all -- otherwise Change 1's
    // fail-closed default would hide it and these tests would prove nothing.
    const adminWhoami = {
      ok: true,
      status: 200,
      data: { userId: 'admin-1', groups: [RESERVED_GROUPS.ADMINS] },
    }

    const unlockedBranchesResponse = {
      ok: true,
      status: 200,
      data: {
        branches: [
          {
            name: 'main',
            status: 'editing',
            access: {},
            createdBy: 'user-1',
            createdAt: '2024-01-01',
            updatedAt: '2024-01-01',
            isProtected: false,
            readOnly: false,
            writeBlocked: false,
            submitBlocked: false,
          },
        ],
        defaultBranch: 'main',
      },
    }

    const openNavigatorAndFindSubA = async () => {
      openContentPanel()
      // hiddenRootPath collapses the single "content/posts" root (contentRoot
      // is pinned to it below), so its children render directly at the top
      // level with no expand click needed.
      await waitFor(() => {
        expect(screen.getByTestId('entry-nav-item-sub-a')).toBeDefined()
      })
    }

    it('does not call the update-order API and notifies the user when collectionsFromApi is empty, even though build-time collections are non-empty', async () => {
      const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/canopycms/branches')) {
          return Promise.resolve(okJson(unlockedBranchesResponse))
        }
        // Entry order is an admin action (its API takes the `admin` guard).
        if (url.endsWith('/whoami')) {
          return Promise.resolve(okJson(adminWhoami))
        }
        if (url.includes('/schema') && !url.includes('/schema/')) {
          // Empty flatSchema -- collectionsFromApi (buildEditorCollections)
          // resolves to [] for this branch, the same shape as the gap
          // between a branch switch and the new branch's fetch committing.
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: { schema: {}, flatSchema: [], entrySchemas: {} },
            }),
          )
        }
        if (url.includes('/entries')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: { collections: [], entries: [], pagination: { hasMore: false, limit: 50 } },
            }),
          )
        }
        return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
      })
      vi.stubGlobal('fetch', fetchMock)

      renderWithProviders(
        <Editor
          entries={[]}
          collections={buildTimeCollections}
          contentRoot="content/posts"
          title="Test Editor"
          branchName="main"
          operatingMode="dev"
          themeOptions={{}}
        />,
      )

      // Branch data has loaded and content is unlocked: "Loading branch…" leaves no status behind.
      await waitFor(() => {
        expect(screen.queryByTestId('branch-status')).toBeNull()
      })

      await openNavigatorAndFindSubA()

      fireEvent.click(screen.getByTestId('collection-menu-sub-a'))
      const moveDown = await screen.findByText('Move down')
      fireEvent.click(moveDown)

      const { notifications } = await import('@mantine/notifications')
      await waitFor(() => {
        expect(vi.mocked(notifications.show)).toHaveBeenCalledWith(
          expect.objectContaining({ color: 'yellow' }),
        )
      })

      // The not-found guard fired before any write went out.
      expect(
        fetchMock.mock.calls.some(([u, i]) => {
          const calledUrl = typeof u === 'string' ? u : u instanceof URL ? u.toString() : u.url
          return (
            calledUrl.includes('/schema/order/') &&
            (i as RequestInit | undefined)?.method === 'PATCH'
          )
        }),
      ).toBe(false)
    })

    it('reorders normally once collectionsFromApi has loaded (regression guard for the fix above)', async () => {
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/canopycms/branches')) {
          return Promise.resolve(okJson(unlockedBranchesResponse))
        }
        // Entry order is an admin action (its API takes the `admin` guard).
        if (url.endsWith('/whoami')) {
          return Promise.resolve(okJson(adminWhoami))
        }
        if (url.includes('/schema') && !url.includes('/schema/')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: {
                schema: {},
                flatSchema: [
                  {
                    type: 'collection',
                    logicalPath: 'content/posts',
                    name: 'posts',
                    label: 'Posts',
                    order: ['subA00000001', 'subB00000002'],
                  },
                  {
                    type: 'collection',
                    logicalPath: 'content/posts/sub-a',
                    parentPath: 'content/posts',
                    contentId: 'subA00000001',
                    name: 'sub-a',
                    label: 'Sub A',
                  },
                  {
                    type: 'collection',
                    logicalPath: 'content/posts/sub-b',
                    parentPath: 'content/posts',
                    contentId: 'subB00000002',
                    name: 'sub-b',
                    label: 'Sub B',
                  },
                ],
                entrySchemas: {},
              },
            }),
          )
        }
        if (url.includes('/entries')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: { collections: [], entries: [], pagination: { hasMore: false, limit: 50 } },
            }),
          )
        }
        if (url.includes('/schema/order/') && init?.method === 'PATCH') {
          return Promise.resolve(okJson({ ok: true, status: 200, data: { success: true } }))
        }
        return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
      })
      vi.stubGlobal('fetch', fetchMock)

      renderWithProviders(
        <Editor
          entries={[]}
          collections={buildTimeCollections}
          contentRoot="content/posts"
          title="Test Editor"
          branchName="main"
          operatingMode="dev"
          themeOptions={{}}
        />,
      )

      await waitFor(() => {
        expect(screen.queryByTestId('branch-status')).toBeNull()
      })

      await openNavigatorAndFindSubA()

      fireEvent.click(screen.getByTestId('collection-menu-sub-a'))
      const moveDown = await screen.findByText('Move down')
      fireEvent.click(moveDown)

      await waitFor(() => {
        expect(
          fetchMock.mock.calls.some(([u, i]) => {
            const calledUrl = typeof u === 'string' ? u : u instanceof URL ? u.toString() : u.url
            return (
              calledUrl.includes('/schema/order/') &&
              (i as RequestInit | undefined)?.method === 'PATCH'
            )
          }),
        ).toBe(true)
      })

      const orderCall = fetchMock.mock.calls.find(([u, i]) => {
        const calledUrl = typeof u === 'string' ? u : u instanceof URL ? u.toString() : u.url
        return (
          calledUrl.includes('/schema/order/') && (i as RequestInit | undefined)?.method === 'PATCH'
        )
      })
      const body = JSON.parse((orderCall?.[1] as RequestInit).body as string)
      expect(body.order).toEqual(['subB00000002', 'subA00000001'])
    })
  })

  // This test verifies the fix for the bug where the last manually expanded collection
  // wouldn't persist when the drawer closed and reopened. The fix captures the tree's
  // expanded state synchronously when the drawer closes, preventing race conditions
  // with async callbacks.
  it.skip('preserves tree expansion state when drawer closes and reopens', async () => {
    // Test skipped: Requires full Editor render with all subcomponents.
    // The functionality is verified by the calculatePathToEntry unit tests
    // and manual testing in the actual application.
  })
})

describe('branches-fetch failure recovery', () => {
  it.each([
    [
      'the branch manager is opened',
      async () => {
        fireEvent.click(screen.getByTestId('branch-dropdown-button'))
        fireEvent.click(await screen.findByTestId('manage-branches-menu-item'))
      },
    ],
    [
      "the bar's Refresh branch is pressed",
      async () => fireEvent.click(screen.getByTestId('refresh-branch-button')),
    ],
  ])('retries the branches fetch when %s on a pinned branch', async (_label, retry) => {
    // The write lock now fails CLOSED on missing branch data, which turned a
    // pre-existing gate into a lockout: opening the branch manager only called
    // loadBranches() `if (!branchNameState)`, and every ordinary adopter pins a
    // branch. Meanwhile the fetch is terminal on its own -- SWRProvider sets
    // shouldRetryOnError and revalidateOnFocus false, and useBranchesData's
    // refreshInterval is 0 without data -- so one network blip locked the
    // editor for the whole session behind a "Manage Branches" button that
    // pointedly did not retry. Only a page reload got out.
    // The deliberate 500 below makes useBranchManager report the failure via
    // console.error, and vitest's onConsoleLog interceptor fails the whole run
    // on a stray console write. Swallow it here and assert it instead.
    const consoleSpy = mockConsole()
    let branchCalls = 0
    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
      if (url.endsWith('/api/canopycms/branches')) {
        branchCalls += 1
        // Fail the FIRST fetch only: the retry must be able to succeed, or
        // this test would pass just as well against a retry that never runs.
        if (branchCalls === 1) return Promise.resolve(okJson({ ok: false, status: 500 }, 500))
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: {
              branches: [
                {
                  name: 'main',
                  status: 'editing',
                  access: {},
                  createdBy: 'user-1',
                  createdAt: '2024-01-01',
                  updatedAt: '2024-01-01',
                  isProtected: false,
                  readOnly: false,
                  writeBlocked: false,
                  submitBlocked: false,
                },
              ],
            },
          }),
        )
      }
      // Real shapes, not a bare `data: {}`: fetchEntriesAndSchema maps over
      // `data.flatSchema`, so an empty object makes it throw
      // "Cannot read properties of undefined (reading 'map')" as an UNHANDLED
      // rejection — which vitest reports separately from test results and
      // fails the run on, even while every assertion passes.
      if (url.includes('/schema') && !url.includes('/schema/')) {
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { schema: {}, flatSchema: [], entrySchemas: {} } }),
        )
      }
      if (url.includes('/entries')) {
        return Promise.resolve(
          okJson({
            ok: true,
            status: 200,
            data: { collections: [], entries: [], pagination: { hasMore: false, limit: 50 } },
          }),
        )
      }
      return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithProviders(
      <Editor
        entries={[]}
        collections={[]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    // The failed fetch leaves the editor locked -- that part is correct and is
    // what the fail-closed default is for.
    await waitFor(() => expect(branchCalls).toBe(1))
    await waitFor(() =>
      expect(screen.getByTestId('branch-status').textContent).toBe(
        'Details unavailable · read-only',
      ),
    )

    await retry()

    // A second request goes out...
    await waitFor(() => expect(branchCalls).toBeGreaterThan(1))
    // ...and the editor actually recovers, without a reload.
    await waitFor(() => expect(screen.queryByTestId('branch-status')).toBeNull())

    // The failure was reported, not swallowed silently.
    expect(consoleSpy).toHaveErrored(/Failed to load branches/)
    consoleSpy.restore()
  })

  it('says a branch the list answered without is not available, and offers Switch branch…', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
        if (url.endsWith('/api/canopycms/branches')) {
          return Promise.resolve(okJson({ ok: true, status: 200, data: { branches: [] } }))
        }
        if (url.includes('/schema') && !url.includes('/schema/')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: { schema: {}, flatSchema: [], entrySchemas: {} },
            }),
          )
        }
        if (url.includes('/entries')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: { collections: [], entries: [], pagination: { hasMore: false, limit: 50 } },
            }),
          )
        }
        return Promise.resolve(okJson({ ok: true, status: 200, data: {} }))
      }),
    )

    renderWithProviders(
      <Editor
        entries={[]}
        collections={[]}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
      />,
    )

    await waitFor(() =>
      expect(screen.getByTestId('branch-status').textContent).toBe('Not available · read-only'),
    )
    expect(screen.getByTestId('switch-branch-button')).toBeTruthy()
    expect(screen.queryByTestId('refresh-branch-button')).toBeNull()
  })
})

describe('preview pane', () => {
  // The editor mirrors its selection into `?entry=`, which would otherwise outlive a test.
  afterEach(() => window.history.replaceState({}, '', '/'))

  const rootEntry = (slug: string, contentId: string): EditorEntry => ({
    path: unsafeAsLogicalPath(`content/${slug}`),
    contentId: unsafeAsContentId(contentId),
    label: slug,
    status: 'entry',
    schema: [{ name: 'title', type: 'string' }],
    collectionPath: unsafeAsLogicalPath('content'),
    collectionName: 'content',
    slug,
    format: 'json',
    type: 'entry',
  })
  const about = rootEntry('about', 'abtAAAAAAAAA')
  const settings = rootEntry('settings', 'setAAAAAAAAA')

  const stubApi = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/whoami')) return Promise.resolve(okJson(signedInUser))
        if (url.endsWith('/api/canopycms/branches')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: {
                branches: [
                  {
                    name: 'main',
                    status: 'editing',
                    access: {},
                    createdBy: 'user-1',
                    createdAt: '2024-01-01',
                    updatedAt: '2024-01-01',
                    isProtected: false,
                    readOnly: false,
                    writeBlocked: false,
                    submitBlocked: false,
                  },
                ],
                defaultBranch: 'main',
              },
            }),
          )
        }
        if (url.includes('/schema') && !url.includes('/schema/')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: {
                schema: {},
                flatSchema: [
                  {
                    type: 'entry-type',
                    logicalPath: 'content/page',
                    name: 'page',
                    parentPath: 'content',
                    format: 'json',
                    schemaRef: 'pageSchema',
                  },
                ],
                entrySchemas: { pageSchema: [{ name: 'title', type: 'string' }] },
              },
            }),
          )
        }
        if (url.includes('/entries')) {
          return Promise.resolve(
            okJson({
              ok: true,
              status: 200,
              data: {
                collections: [],
                entries: [about, settings].map((e) => ({
                  logicalPath: e.path,
                  contentId: e.contentId,
                  collectionPath: e.collectionPath,
                  collectionName: e.collectionName,
                  slug: e.slug,
                  format: e.format,
                  entryType: 'page',
                  physicalPath: `/content/page.${e.slug}.${e.contentId}.json`,
                  exists: true,
                })),
                pagination: { hasMore: false, limit: 50 },
              },
            }),
          )
        }
        return Promise.resolve(
          okJson({ ok: true, status: 200, data: { title: 'Loaded', version: 1 } }),
        )
      }),
    )

  const renderSelected = (entry: EditorEntry) =>
    renderWithProviders(
      <Editor
        entries={[about, settings]}
        initialSelectedId={entry.path}
        title="Test Editor"
        branchName="main"
        operatingMode="dev"
        themeOptions={{}}
        contentRoot="content"
        previewPrefix="/edit/preview"
        previewBaseByCollection={{ 'content/settings': false }}
      />,
    )

  it("frames a root entry's own page, not the site root", async () => {
    stubApi()
    const { baseElement } = renderSelected(about)

    await waitFor(() =>
      expect(baseElement.querySelector('iframe')?.getAttribute('src')).toBe(
        '/edit/preview/about?branch=main',
      ),
    )
  })

  it('says an entry with no page has no preview, and frames nothing', async () => {
    stubApi()
    const { baseElement } = renderSelected(settings)

    await waitFor(() =>
      expect(
        (screen.queryByRole('textbox', { name: /title/i }) as HTMLInputElement | null)?.value,
      ).toBe('Loaded'),
    )
    expect(screen.getByText('No preview for this entry.')).toBeTruthy()
    expect(baseElement.querySelector('iframe')).toBeNull()
  })
})
