/**
 * A body field is the one the schema marks `isBody: true`, whatever its name: the form shows the
 * file's body in it, and an edit there is the body a save sends.
 */
import React from 'react'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { notifications } from '@mantine/notifications'
import { SWRConfig } from 'swr'
import type { EntrySchema } from '../config'
import type { EditorEntry } from './Editor'
import { Editor } from './Editor'
import { ApiClientProvider } from './context'
import { BODY_NOT_LOADED_MESSAGE } from './hooks/useEntryManager'
import { mockConsole } from '../test-utils/console-spy'
import { plainBranchPath } from '../test-utils/branch-wire'
import { unsafeAsLogicalPath, unsafeAsContentId } from '../paths/test-utils'

vi.mock('@mantine/modals', () => ({
  ModalsProvider: ({ children }: { children: React.ReactNode }) => children,
  modals: { openConfirmModal: vi.fn() },
}))

vi.mock('@mantine/notifications', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mantine/notifications')>()
  return { ...actual, notifications: { show: vi.fn(), hide: vi.fn() } }
})

// The rich-text editor can't be typed into under jsdom; the field's value contract can.
vi.mock('./fields/MarkdownField', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fields/MarkdownField')>()
  return {
    ...actual,
    MarkdownField: ({
      dataCanopyField,
      value,
      onChange,
    }: {
      dataCanopyField?: string
      value: string
      onChange: (v: string) => void
    }) => (
      <textarea
        data-testid={`markdown-${dataCanopyField}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    ),
  }
})

const entryApiPath = '/api/canopycms/main/content/content/posts/hello'
const schema: EntrySchema = [
  { name: 'title', type: 'string', label: 'Title' },
  { name: 'content', type: 'markdown', label: 'Body', isBody: true, required: true },
]
const entry: EditorEntry = {
  path: unsafeAsLogicalPath('content/posts/hello'),
  contentId: unsafeAsContentId('def456ABC123'),
  label: 'Hello',
  status: 'entry',
  schema,
  collectionPath: unsafeAsLogicalPath('content/posts'),
  collectionName: 'posts',
  slug: 'hello',
  format: 'mdx',
  type: 'entry',
}

const okJson = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, status: 200, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

const stored = {
  format: 'mdx',
  data: { title: 'Hello' },
  body: 'Loaded body',
  bodyFieldName: 'content',
}
let saves: Array<Record<string, unknown>> = []

const stubApi = (doc: Record<string, unknown> = stored) => {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/api/canopycms/branches')) {
      return Promise.resolve(
        okJson({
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
        }),
      )
    }
    if (url.includes('/schema') && !url.includes('/schema/')) {
      return Promise.resolve(
        okJson({
          schema: {},
          flatSchema: [
            {
              type: 'entry-type',
              logicalPath: 'content/posts/post',
              name: 'post',
              parentPath: 'content/posts',
              format: 'mdx',
              schemaRef: 'postSchema',
            },
          ],
          entrySchemas: { postSchema: schema },
        }),
      )
    }
    if (url.includes('/entries')) {
      return Promise.resolve(
        okJson({
          collections: [
            {
              logicalPath: 'content/posts',
              contentId: 'abc123XYZ789',
              name: 'posts',
              type: 'collection',
              format: 'mdx',
              schema,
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
              physicalPath: '/content/posts.abc123XYZ789/post.hello.def456ABC123.mdx',
              exists: true,
            },
          ],
          pagination: { hasMore: false, limit: 50 },
        }),
      )
    }
    if (plainBranchPath(url) === entryApiPath && (!init?.method || init.method === 'GET')) {
      return Promise.resolve(okJson({ ...doc, version: 100 }))
    }
    if (plainBranchPath(url).startsWith(entryApiPath) && init?.method === 'PUT') {
      const sent = JSON.parse(init.body as string)
      saves.push(sent)
      return Promise.resolve(
        okJson({ format: sent.format, data: sent.data, body: sent.body, version: 101 }),
      )
    }
    return Promise.resolve(okJson({}))
  })
  vi.stubGlobal('fetch', fetchMock)
}

const renderEditor = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 2000 }}>
      <ApiClientProvider>
        <Editor
          entries={[entry]}
          title="Test Editor"
          branchName="main"
          operatingMode="dev"
          themeOptions={{}}
          initialSelectedId={entry.contentId}
        />
      </ApiClientProvider>
    </SWRConfig>,
  )

const bodyInput = () => screen.findByTestId<HTMLTextAreaElement>('markdown-content')

const save = async () => {
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: /^save$/i }).getAttribute('aria-disabled'),
    ).toBeNull(),
  )
  fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
}

describe('Editor: a body field not named body', () => {
  beforeEach(() => {
    saves = []
    stubApi()
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  it('opens holding the stored body, and saves an edit as the body', async () => {
    renderEditor()
    const input = await bodyInput()
    await waitFor(() => expect(input.value).toBe('Loaded body'))

    fireEvent.change(input, { target: { value: 'Edited body' } })
    await save()

    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Hello' }, body: 'Edited body' })
    expect(saves[0].data).not.toHaveProperty('content')
    await waitFor(() => expect(input.value).toBe('Edited body'))
  })

  const restoreDraft = (draft: Record<string, unknown>) =>
    window.localStorage.setItem(
      'canopycms:drafts:main',
      JSON.stringify({
        v: 2,
        drafts: { [entry.contentId]: draft },
        baseVersions: { [entry.contentId]: 100 },
      }),
    )

  it('sends the body of a restored draft that holds it under body', async () => {
    restoreDraft({ title: 'Drafted', body: 'Loaded body' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Drafted' }, body: 'Loaded body' })
    expect(saves[0].data).not.toHaveProperty('body')
  })

  it('sends the body of a draft made while the field had another name', async () => {
    restoreDraft({ title: 'Drafted', prose: 'Loaded body\n' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Drafted' }, body: 'Loaded body\n' })
    expect(saves[0].data).not.toHaveProperty('prose')
  })

  it('keeps a frontmatter key put back beside the body the field shows', async () => {
    restoreDraft({ title: 'Drafted', content: 'Loaded body', body: 'Stray' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { body: 'Stray' }, body: 'Loaded body' })
  })

  it('saves what was typed where there was no body to show', async () => {
    stubApi({ ...stored, body: '' })
    restoreDraft({ title: 'Drafted', content: 'Typed', body: '' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Drafted' }, body: 'Typed' })
    expect(saves[0].data).not.toHaveProperty('body')
  })

  it.each([
    ['holds no body', { title: 'Drafted' }],
    [
      'typed over the body of a renamed field',
      { title: 'Drafted', content: 'Typed', prose: 'Loaded body' },
    ],
    [
      'typed over a body it did not show',
      { title: 'Drafted', content: 'Typed', body: 'Loaded body' },
    ],
  ])('refuses to save a restored draft that %s', async (_, draft) => {
    mockConsole()
    restoreDraft(draft)
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()

    await waitFor(() =>
      expect(vi.mocked(notifications.show)).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Save rejected', message: BODY_NOT_LOADED_MESSAGE }),
      ),
    )
    expect(saves).toEqual([])
  })

  it('keeps a frontmatter key named body that the file itself has', async () => {
    stubApi({ ...stored, data: { title: 'Hello', body: 'Stray' } })
    renderEditor()
    const input = await bodyInput()
    await waitFor(() => expect(input.value).toBe('Loaded body'))
    fireEvent.change(input, { target: { value: 'Edited body' } })
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({
      data: { title: 'Hello', body: 'Stray' },
      body: 'Edited body',
    })
  })
})
