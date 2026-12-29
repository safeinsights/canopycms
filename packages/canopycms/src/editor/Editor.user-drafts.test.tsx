/**
 * Drafts belong to the signed-in user: another person signing in on the same browser neither sees
 * nor can save them, and their owner gets them back.
 */
import React from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifications } from '@mantine/notifications'

import type { EditorSignInProps, EntrySchema } from '../config'
import { Editor } from './Editor'
import { EditorAuthGate } from './EditorAuthGate'
import { ApiClientProvider } from './context'
import { EDITOR_USER_HEADER, isEditorUserMismatch } from '../auth/editor-user-check'
import { mockConsole } from '../test-utils/console-spy'
import { plainBranchPath } from '../test-utils/branch-wire'

const CONTENT_ID = 'def456ABC123'
const ENTRY_PATH = 'content/posts/hello'
const schema: EntrySchema = [{ name: 'title', type: 'string', label: 'Title' }]

/** The user the browser's session belongs to, or null when signed out. */
let session: string | null
/** What each accepted write sent, and whose session it went out under. */
let writes: Array<{ user: string | null; body: string }>
/** Set to answer whoami with a failure. */
let whoamiDown: boolean
/** Answers an accepted write; a promise holds it. */
let answerWrite: () => Response | Promise<Response>

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify({ ok: status < 400, status, ...body }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const entryGone = () => json(409, { code: 'ENTRY_GONE', error: 'This entry was deleted or moved.' })

const answer = (url: string, init?: RequestInit): Response | Promise<Response> => {
  if (session === null) return json(401, { error: 'Unauthorized' })
  const method = init?.method ?? 'GET'
  if (url.endsWith('/whoami') && whoamiDown) return json(503, { error: 'Unavailable' })
  if (url.endsWith('/whoami')) return json(200, { data: { userId: session, groups: [] } })
  if (isEditorUserMismatch(new Headers(init?.headers).get(EDITOR_USER_HEADER), session)) {
    return json(412, { code: 'EDITOR_USER_MISMATCH', error: 'Another user is signed in.' })
  }
  if (url.endsWith('/api/canopycms/branches')) {
    return json(200, {
      data: {
        branches: [
          {
            name: 'main',
            status: 'editing',
            access: {},
            createdBy: 'alice',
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
    })
  }
  if (url.includes('/schema')) {
    return json(200, {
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
        entrySchemas: { postSchema: schema },
      },
    })
  }
  if (url.includes('/entries')) {
    return json(200, {
      data: {
        collections: [],
        entries: [
          {
            logicalPath: ENTRY_PATH,
            contentId: CONTENT_ID,
            collectionPath: 'content/posts',
            collectionName: 'posts',
            slug: 'hello',
            format: 'json',
            entryType: 'post',
            physicalPath: `/content/posts.abc123XYZ789/post.hello.${CONTENT_ID}.json`,
            exists: true,
          },
        ],
        pagination: { hasMore: false, limit: 50 },
      },
    })
  }
  if (plainBranchPath(url).split('?')[0].endsWith(`/main/content/${ENTRY_PATH}`)) {
    if (method === 'GET') return json(200, { data: { title: 'Loaded title', version: 100 } })
    writes.push({ user: session, body: String(init?.body) })
    return answerWrite()
  }
  return json(200, { data: {} })
}

function SignIn({ onSignedIn }: EditorSignInProps) {
  return <button onClick={onSignedIn}>report signed in</button>
}

const openEditor = () =>
  render(
    <ApiClientProvider>
      <EditorAuthGate SignInComponent={SignIn}>
        <Editor
          entries={[]}
          initialSelectedId={ENTRY_PATH}
          title="Test Editor"
          branchName="main"
          operatingMode="prod"
          themeOptions={{}}
        />
      </EditorAuthGate>
    </ApiClientProvider>,
  )

const titleField = () => screen.queryByRole('textbox', { name: 'Title' }) as HTMLInputElement | null

const expectTitle = (value: string) => waitFor(() => expect(titleField()?.value).toBe(value))

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)))

/** Everything the browser's storage holds, whatever key it is under. */
const storedText = () =>
  Object.keys(window.localStorage)
    .map((key) => window.localStorage.getItem(key))
    .join('\n')

const typeDraft = async (text: string) => {
  await expectTitle('Loaded title')
  await waitFor(() => expect(titleField()?.readOnly).toBe(false))
  fireEvent.change(titleField()!, { target: { value: text } })
  await waitFor(() => expect(storedText()).toContain(text))
}

/** Bob's editor: the server's copy, nothing unsaved, and nothing Save could write. */
const expectNoDraft = async () => {
  await expectTitle('Loaded title')
  await settle()
  expect(titleField()?.value).toBe('Loaded title')
  expect(screen.queryByTestId('entry-unsaved-dot')).toBeNull()
  expect(document.body.textContent).not.toMatch(/\d unsaved/)
}

beforeEach(() => {
  session = 'alice'
  writes = []
  whoamiDown = false
  answerWrite = () => json(200, { data: { title: 'Saved title', version: 101 } })
  notifications.clean()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => answer(input, init)),
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('drafts across users of one browser', () => {
  it("does not show one user's draft to the next, and gives it back to its owner", async () => {
    const alice = openEditor()
    await typeDraft('Alice private edit')
    alice.unmount()

    session = 'bob'
    const bob = openEditor()
    await expectNoDraft()
    bob.unmount()

    session = 'alice'
    openEditor()
    await expectTitle('Alice private edit')
  })

  it('swaps drafts when a different user signs in over a lapsed session, without a reload', async () => {
    const consoleSpy = mockConsole()
    openEditor()
    await typeDraft('Alice private edit')

    session = null
    fireEvent.click(screen.getByTestId('branch-dropdown-button'))
    fireEvent.click(await screen.findByTestId('manage-branches-menu-item'))
    await screen.findByTestId('canopy-sign-in-overlay')

    session = 'bob'
    fireEvent.click(screen.getByText('report signed in'))
    await waitFor(() => expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull())
    await expectNoDraft()
    expect(storedText()).toContain('Alice private edit')
    expect(consoleSpy).toHaveErrored('Unauthorized')
  })

  it('keeps the form and its draft when the same user signs back in over a lapsed session', async () => {
    const consoleSpy = mockConsole()
    openEditor()
    await typeDraft('Alice private edit')

    session = null
    fireEvent.click(screen.getByTestId('branch-dropdown-button'))
    fireEvent.click(await screen.findByTestId('manage-branches-menu-item'))
    await screen.findByTestId('canopy-sign-in-overlay')

    session = 'alice'
    fireEvent.click(screen.getByText('report signed in'))
    await waitFor(() => expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull())
    await expectTitle('Alice private edit')
    expect(consoleSpy).toHaveErrored('Unauthorized')
  })

  it('swaps drafts on returning to a tab whose session another tab gave to a different user', async () => {
    openEditor()
    await typeDraft('Alice private edit')

    session = 'bob'
    fireEvent.focus(window)
    await expectNoDraft()
    expect(storedText()).toContain('Alice private edit')
    expect(writes).toEqual([])
  })

  const save = () => fireEvent.click(screen.getByTestId('save-button'))
  const saveAsNew = () => screen.queryByRole('button', { name: 'Save as new entry' })

  it('saves the signed-in user their own draft', async () => {
    openEditor()
    await typeDraft('Alice private edit')
    save()
    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]).toMatchObject({ user: 'alice' })
    expect(writes[0].body).toContain('Alice private edit')
  })

  it('takes the previous user\'s "Save as new entry" toast down with their editor', async () => {
    const consoleSpy = mockConsole()
    answerWrite = entryGone
    openEditor()
    await typeDraft('Alice private edit')
    save()
    await waitFor(() => expect(saveAsNew()).not.toBeNull())

    session = 'bob'
    fireEvent.focus(window)
    await expectNoDraft()
    expect(saveAsNew()).toBeNull()
    expect(consoleSpy).toHaveErrored('deleted or moved')
  })

  it('raises no toast for a save that fails after its editor has gone', async () => {
    const consoleSpy = mockConsole()
    let release = () => {}
    answerWrite = () => new Promise((resolve) => (release = () => resolve(entryGone())))
    openEditor()
    await typeDraft('Alice private edit')
    save()
    await waitFor(() => expect(writes).toHaveLength(1))

    session = 'bob'
    fireEvent.focus(window)
    await expectNoDraft()
    release()
    await settle()
    expect(document.body.textContent).not.toContain('not saved')
    expect(document.body.textContent).toContain('Signed in as a different user')
    expect(consoleSpy).toHaveErrored('deleted or moved')
  })

  it("keeps a late save's warnings, which can quote the entry, out of the next user's editor", async () => {
    let release = () => {}
    const saved = {
      title: 'Alice private edit',
      version: 101,
      validationWarnings: [{ fieldPath: 'title', message: 'Odd title: Alice private edit' }],
    }
    answerWrite = () =>
      new Promise((resolve) => (release = () => resolve(json(200, { data: saved }))))
    openEditor()
    await typeDraft('Alice private edit')
    save()
    await waitFor(() => expect(writes).toHaveLength(1))

    session = 'bob'
    fireEvent.focus(window)
    await expectNoDraft()
    release()
    await settle()
    expect(document.body.textContent).not.toContain('Alice private edit')
    expect(document.body.textContent).toContain('Signed in as a different user')
  })

  it("refuses the previous user's save while the editor cannot learn who is signed in", async () => {
    const consoleSpy = mockConsole()
    openEditor()
    await typeDraft('Alice private edit')
    session = 'bob'
    whoamiDown = true
    fireEvent.focus(window)
    await settle()
    save()
    await screen.findByText('Another user is signed in.')
    expect(writes).toEqual([])

    whoamiDown = false
    fireEvent.focus(window)
    await expectNoDraft()
    expect(writes).toEqual([])
    expect(consoleSpy).toHaveErrored('Another user is signed in')
  })

  it('never shows a draft stored without a user', async () => {
    window.localStorage.setItem(
      'canopycms:drafts:main',
      JSON.stringify({
        v: 2,
        drafts: { [CONTENT_ID]: { title: 'Unowned edit' } },
        baseVersions: { [CONTENT_ID]: 100 },
      }),
    )
    openEditor()
    await expectNoDraft()
  })
})
