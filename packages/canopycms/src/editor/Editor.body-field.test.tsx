/**
 * A body field is the one the schema marks `isBody: true`, whatever its name: the form shows the
 * file's body in it, and an edit there is the body a save sends.
 */
import React from 'react'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MantineProvider } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { SWRConfig } from 'swr'
import type { EntrySchema } from '../config'
import type { EditorEntry } from './Editor'
import { Editor } from './Editor'
import { ApiClientProvider } from './context'
import { draftStorageKey } from './hooks/useDraftManager'
import {
  BODY_NOT_LOADED_MESSAGE,
  BODY_UNSHOWN_FIELD_MESSAGE,
  BODY_UNSHOWN_MESSAGE,
} from './hooks/useEntryManager'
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
  // As a read returns it: the file's blank line before the body and newline after it.
  body: '\nLoaded body\n',
  bodyFieldName: 'content',
}
let saves: Array<Record<string, unknown>> = []

const stubApi = (doc: Record<string, unknown> = stored) => {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/whoami')) return Promise.resolve(okJson({ userId: 'user-1', groups: [] }))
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
    await waitFor(() => expect(input.value).toBe('\nLoaded body\n'))

    fireEvent.change(input, { target: { value: 'Edited body' } })
    await save()

    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Hello' }, body: 'Edited body' })
    expect(saves[0].data).not.toHaveProperty('content')
    await waitFor(() => expect(input.value).toBe('Edited body'))
  })

  const restoreDraft = (draft: Record<string, unknown>) =>
    window.localStorage.setItem(
      draftStorageKey('user-1', 'main'),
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
    restoreDraft({ title: 'Drafted', prose: 'Loaded body' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Drafted' }, body: 'Loaded body' })
    expect(saves[0].data).not.toHaveProperty('prose')
  })

  it('keeps a frontmatter key put back beside the stored body', async () => {
    const content = 'Loaded body'
    restoreDraft({ title: 'Drafted', content, body: 'Stray' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { body: 'Stray' }, body: content })
  })

  it('sends a body edited under body in a draft without the body field', async () => {
    restoreDraft({ title: 'Drafted', body: 'Edited there' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Drafted' }, body: 'Edited there' })
  })

  // A key the schema or the file has is data, whatever text it holds.
  it.each([
    ['the schema has', {}, { title: 'Loaded body' }],
    ['the file has', { note: 'Loaded body' }, { title: 'Drafted', note: 'Loaded body' }],
  ])('saves a body edited beside a key %s that holds the same text', async (_, inFile, data) => {
    stubApi({ ...stored, data: inFile })
    restoreDraft({ ...data, content: 'Edited body' })
    renderEditor()
    await screen.findByDisplayValue(data.title)
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data, body: 'Edited body' })
  })

  it('keeps an unknown key holding the same text as the body the field shows', async () => {
    restoreDraft({ title: 'Drafted', content: 'Loaded body', note: 'Loaded body' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { note: 'Loaded body' }, body: 'Loaded body' })
  })

  it('saves what was typed where there was no body to show', async () => {
    stubApi({ ...stored, body: '\n' })
    restoreDraft({ title: 'Drafted', content: 'Typed', body: '\n' })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({ data: { title: 'Drafted' }, body: 'Typed' })
    expect(saves[0].data).not.toHaveProperty('body')
  })

  it.each([
    ['holds no body', { title: 'Drafted' }],
    ['holds a list under body', { title: 'Drafted', body: ['x'] }],
    ['holds null under body', { title: 'Drafted', body: null }],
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
        expect.objectContaining({ title: 'Save rejected' }),
      ),
    )
    // The toast points to the list above the form, which holds the whole sentence.
    expect(screen.getAllByText(BODY_NOT_LOADED_MESSAGE, { exact: false })).not.toEqual([])
    expect(saves).toEqual([])
  })

  it.each([
    ['without the body field', { title: 'Drafted', prose: 'Typed there' }, 'Typed there'],
    [
      'typed into while it showed no body',
      { title: 'Drafted', content: 'Typed', prose: 'My long edited body' },
      'My long edited body',
    ],
    [
      'typed into beside a body edited under body',
      { title: 'Drafted', content: 'Typed', body: 'Edited there' },
      'Edited there',
    ],
    [
      'typed over the stored body, which needs no copy',
      { title: 'Drafted', content: 'Typed', prose: 'Loaded body', aside: 'Two', n: 3, gone: ' ' },
      'Two',
    ],
    [
      'with text of several gone fields',
      { title: 'Drafted', prose: 'One', aside: 'Two' },
      'One\n\nTwo',
    ],
  ])('hands back text no field shows, from a draft %s', async (_, draft, text) => {
    mockConsole()
    restoreDraft(draft)
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()

    const refusal = await waitFor(() => {
      const shown = vi
        .mocked(notifications.show)
        .mock.calls.find(([toast]) => toast.title === '"hello" not saved')
      expect(shown).toBeDefined()
      return shown![0]
    })
    expect(refusal.autoClose).toBe(false)
    const toast = render(<MantineProvider>{refusal.message}</MantineProvider>)
    expect(toast.getByText(BODY_UNSHOWN_MESSAGE)).toBeTruthy()
    expect(toast.getByTestId('note-not-saved-text').textContent).toBe(text)
    expect(toast.getByRole('button', { name: 'Copy text' })).toBeTruthy()
    expect((await screen.findAllByText(BODY_UNSHOWN_FIELD_MESSAGE)).length).toBeGreaterThan(0)
    expect(saves).toEqual([])
  })

  it.each([
    ['two texts that can each be the body', { prose: 'Loaded body', body: 'Two' }],
    ['a blank body beside the text', { body: '', prose: 'Two' }],
  ])('guesses at no body, from a draft with %s', async (_, draft) => {
    mockConsole()
    restoreDraft({ title: 'Drafted', ...draft })
    renderEditor()
    await screen.findByDisplayValue('Drafted')
    await save()
    await waitFor(() =>
      expect(vi.mocked(notifications.show)).toHaveBeenCalledWith(
        expect.objectContaining({ title: '"hello" not saved', autoClose: false }),
      ),
    )
    expect(saves).toEqual([])
  })

  it('keeps a frontmatter key named body that the file itself has', async () => {
    stubApi({ ...stored, data: { title: 'Hello', body: 'Stray' } })
    renderEditor()
    const input = await bodyInput()
    await waitFor(() => expect(input.value).toBe('\nLoaded body\n'))
    fireEvent.change(input, { target: { value: 'Edited body' } })
    await save()
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toMatchObject({
      data: { title: 'Hello', body: 'Stray' },
      body: 'Edited body',
    })
  })
})
