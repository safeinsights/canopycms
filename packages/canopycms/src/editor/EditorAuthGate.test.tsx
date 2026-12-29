import React, { useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { notifications, notificationsStore } from '@mantine/notifications'
import useSWR from 'swr'

import type { EditorSignInProps } from '../config'
import { createApiClient } from '../api/client'
import { ApiClientProvider, useApiClient } from './context'
import { EditorAuthGate } from './EditorAuthGate'
import { useUserContext } from './hooks/useUserContext'

// A fake CMS API behind the real client. Each test sets what whoami and every other endpoint
// answer; `html` simulates a 401 whose body is not JSON (e.g. from a proxy).
interface Reply {
  status: number
  body?: unknown
  html?: boolean
  networkError?: boolean
  /** Answered only once this settles. */
  held?: Promise<void>
}
const signedInAs = (userId: string): Reply => ({
  status: 200,
  body: { ok: true, status: 200, data: { userId, groups: [] } },
})
const unauthorized: Reply = { status: 401, body: { ok: false, status: 401, error: 'Unauthorized' } }
const ok: Reply = { status: 200, body: { ok: true, status: 200, data: { branches: [] } } }
/** What the handler answers an editor bundle built for the other mode (editor-mode-check.ts). */
const modeMismatch = (editorMode: 'prod' | 'dev'): Reply => ({
  status: 412,
  body: {
    ok: false,
    status: 412,
    code: 'EDITOR_MODE_MISMATCH',
    error: `This editor was built for "${editorMode}" mode`,
  },
})
const unavailable: Reply = {
  status: 503,
  body: { ok: false, status: 503, error: 'Workspace unavailable' },
}

let whoamiReply: Reply
/** Answers for the next whoami calls, in order, before falling back to `whoamiReply`. */
let whoamiQueue: Reply[]
let otherReply: Reply
const calls = { whoami: 0, other: 0 }

const fetchMock = vi.fn(async (url: string) => {
  const isWhoami = new URL(url, 'http://localhost').pathname.endsWith('/whoami')
  if (isWhoami) calls.whoami++
  else calls.other++
  const reply = isWhoami ? (whoamiQueue.shift() ?? whoamiReply) : otherReply
  await reply.held
  if (reply.networkError) throw new TypeError('Failed to fetch')
  return {
    status: reply.status,
    ok: reply.status < 400,
    json: async () => {
      if (reply.html) throw new SyntaxError('Unexpected token < in JSON')
      return reply.body
    },
  } as unknown as Response
})

/** Answers the next whoami with `reply`, once released. */
const holdNextWhoami = (reply: Reply) => {
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  whoamiQueue.push({ ...reply, held })
  return { release }
}

const toastTexts = () =>
  notificationsStore.getState().notifications.map(({ title, message }) => title ?? message)

beforeEach(() => {
  notifications.clean()
  whoamiReply = signedInAs('alice')
  whoamiQueue = []
  otherReply = ok
  calls.whoami = 0
  calls.other = 0
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

let probeFetches = 0

/** Stands in for the editor: holds unsaved state, reads identity, fetches through SWR. */
function Probe() {
  const api = useApiClient()
  const { userContext, error } = useUserContext()
  const [draft, setDraft] = useState('')
  useSWR('probe:branches', () => {
    probeFetches++
    return api.branches.list()
  })
  return (
    <div>
      <span data-testid="probe-user">{userContext?.userId ?? 'none'}</span>
      <span data-testid="probe-error">{error ?? ''}</span>
      <input aria-label="draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button onClick={() => void api.branches.list()}>call api</button>
    </div>
  )
}

function TestSignIn({ onSignedIn, sessionRejected }: EditorSignInProps) {
  return (
    <div>
      <span data-testid="rejected">{String(sessionRejected)}</span>
      <button onClick={onSignedIn}>report signed in</button>
    </div>
  )
}

/** Like ClerkSignIn when already signed in: reports once on mount, then offers nothing to click. */
function OneShotSignIn({ onSignedIn, sessionRejected }: EditorSignInProps) {
  const reported = React.useRef(false)
  React.useEffect(() => {
    if (reported.current) return
    reported.current = true
    onSignedIn()
  }, [onSignedIn])
  return <span data-testid="rejected">{String(sessionRejected)}</span>
}

function renderGate(
  props: {
    withSignIn?: boolean
    signIn?: React.ComponentType<EditorSignInProps>
    client?: ReturnType<typeof createApiClient>
    editorMode?: 'prod' | 'dev'
  } = {},
) {
  const { withSignIn = true, signIn = TestSignIn, client, editorMode } = props
  return render(
    <ApiClientProvider client={client} editorMode={editorMode}>
      <EditorAuthGate SignInComponent={withSignIn ? signIn : undefined} editorMode={editorMode}>
        <Probe />
      </EditorAuthGate>
    </ApiClientProvider>,
  )
}

describe('EditorAuthGate', () => {
  beforeEach(() => {
    probeFetches = 0
  })

  it('shows its own screens in the full-window shell, before the editor mounts', () => {
    renderGate()
    const checking = screen.getByTestId('canopy-auth-checking')
    expect(checking.closest('[data-canopy-shell]')).not.toBeNull()
    // The shell locks page scroll, so a screen taller than the window scrolls itself.
    const scroller = checking.closest<HTMLElement>('[data-canopy-region="main"] > *')
    expect(scroller?.style.overflowY).toBe('auto')
  })

  it('mounts the editor once the server accepts the session, sharing its one whoami', async () => {
    renderGate()
    expect(screen.getByTestId('canopy-auth-checking')).toBeTruthy()

    expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
    // findBy resolves on commit, before the editor's effects run; let them run before counting.
    await new Promise((resolve) => setTimeout(resolve, 20))
    // useUserContext read the gate's identity rather than fetching its own.
    expect(calls.whoami).toBe(1)
  })

  it('shows the sign-in screen instead of the editor on a 401, without mounting the editor', async () => {
    whoamiReply = unauthorized
    renderGate()

    await screen.findByTestId('canopy-sign-in-screen')
    expect(screen.getByTestId('rejected').textContent).toBe('false')
    expect(screen.queryByTestId('probe-user')).toBeNull()
    // The unmounted editor issued nothing.
    expect(calls.other).toBe(0)
  })

  it('mounts the editor after the provider reports sign-in and the server agrees', async () => {
    whoamiReply = unauthorized
    renderGate()
    await screen.findByTestId('canopy-sign-in-screen')

    whoamiReply = signedInAs('alice')
    fireEvent.click(screen.getByText('report signed in'))

    expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
    expect(screen.queryByTestId('canopy-sign-in-screen')).toBeNull()
  })

  it('reports sessionRejected instead of looping when the server still rejects after sign-in', async () => {
    whoamiReply = unauthorized
    renderGate()
    await screen.findByTestId('canopy-sign-in-screen')

    fireEvent.click(screen.getByText('report signed in'))

    await waitFor(() => expect(screen.getByTestId('rejected').textContent).toBe('true'))
    // One initial check, one re-check: nothing re-checks on its own.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls.whoami).toBe(2)
    expect(screen.queryByTestId('probe-user')).toBeNull()
  })

  it('reports sessionRejected, not an error, when the re-check gets a non-JSON 401', async () => {
    // A proxy's 401 is still an auth answer: a provider must be able to offer sign-out.
    whoamiReply = unauthorized
    renderGate()
    await screen.findByTestId('canopy-sign-in-screen')

    whoamiReply = { status: 401, html: true }
    fireEvent.click(screen.getByText('report signed in'))

    await waitFor(() => expect(screen.getByTestId('rejected').textContent).toBe('true'))
    expect(screen.queryByTestId('canopy-auth-error')).toBeNull()
  })

  it('offers Retry when the re-check after sign-in fails, so a one-shot provider is not stranded', async () => {
    // ClerkSignIn reports once and then has nothing to click; the gate's Retry is the way out.
    whoamiQueue = [unauthorized, unavailable]
    whoamiReply = signedInAs('alice')
    renderGate({ signIn: OneShotSignIn })

    const retry = await screen.findByText('Retry')
    expect(calls.whoami).toBe(2)
    expect(screen.getByTestId('canopy-sign-in-screen')).toBeTruthy()
    expect(screen.queryByTestId('probe-user')).toBeNull()

    fireEvent.click(retry)
    expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
  })

  it('replaces an earlier Retry error with the rejection when a retried re-check 401s', async () => {
    whoamiReply = unauthorized
    renderGate()
    await screen.findByTestId('canopy-sign-in-screen')

    whoamiReply = { status: 0, networkError: true }
    fireEvent.click(screen.getByText('report signed in'))
    const retry = await screen.findByText('Retry')

    whoamiReply = unauthorized
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByTestId('rejected').textContent).toBe('true'))
    expect(screen.queryByTestId('canopy-auth-error')).toBeNull()
  })

  it('falls back to a plain notice that re-checks instead of reloading', async () => {
    whoamiReply = unauthorized
    renderGate({ withSignIn: false })
    expect(await screen.findByText('Sign in required')).toBeTruthy()

    whoamiReply = signedInAs('alice')
    fireEvent.click(screen.getByText('Continue'))
    expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
  })

  it('treats a non-JSON 401 as signed out, not as a failure', async () => {
    whoamiReply = { status: 401, html: true }
    renderGate()

    await screen.findByTestId('canopy-sign-in-screen')
    expect(screen.queryByTestId('probe-user')).toBeNull()
    expect(screen.queryByTestId('canopy-auth-error')).toBeNull()
  })

  it('shows the error with Retry instead of mounting when whoami fails for a non-auth reason', async () => {
    whoamiReply = unavailable
    renderGate()

    expect((await screen.findByTestId('canopy-auth-error')).textContent).toContain(
      'Workspace unavailable',
    )
    expect(screen.queryByTestId('probe-user')).toBeNull()
    expect(calls.other).toBe(0)

    whoamiReply = signedInAs('alice')
    fireEvent.click(screen.getByText('Retry'))
    expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
  })

  it('keeps unsaved edits through a lapse when the first whoami had failed and been retried', async () => {
    // The editor only ever mounts under a known identity, so the same user signing back in is
    // never mistaken for a different one (which would remount it).
    whoamiReply = unavailable
    renderGate()
    whoamiReply = signedInAs('alice')
    fireEvent.click(await screen.findByText('Retry'))
    await screen.findByTestId('probe-user')
    fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved edit' } })

    otherReply = unauthorized
    fireEvent.click(screen.getByText('call api'))
    await screen.findByTestId('canopy-sign-in-overlay')
    otherReply = ok
    fireEvent.click(screen.getByText('report signed in'))

    await waitFor(() => expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull())
    expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsaved edit')
  })

  it("reaches the sign-in screen through whoami's result when the client is injected", async () => {
    // An injected client has no onUnauthorized wired, so only the result path can see the 401.
    whoamiReply = unauthorized
    renderGate({ client: createApiClient({ fetch: fetchMock as unknown as typeof fetch }) })

    await screen.findByTestId('canopy-sign-in-screen')
  })

  describe('when a session lapses mid-edit', () => {
    async function mountThenLapse() {
      renderGate()
      await screen.findByTestId('probe-user')
      fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved edit' } })

      otherReply = unauthorized
      fireEvent.click(screen.getByText('call api'))
      await screen.findByTestId('canopy-sign-in-overlay')
    }

    it('overlays sign-in on the still-mounted editor, keeping unsaved state', async () => {
      await mountThenLapse()

      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsaved edit')
      expect(screen.getByTestId('rejected').textContent).toBe('false')
    })

    it('keeps the editor and revalidates its data when the same user signs back in', async () => {
      await mountThenLapse()
      const fetchesBefore = probeFetches

      otherReply = ok
      fireEvent.click(screen.getByText('report signed in'))

      await waitFor(() => expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull())
      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsaved edit')
      await waitFor(() => expect(probeFetches).toBeGreaterThan(fetchesBefore))
    })

    it('remounts the editor when a different user signs in', async () => {
      await mountThenLapse()

      whoamiReply = signedInAs('bob')
      otherReply = ok
      fireEvent.click(screen.getByText('report signed in'))

      await waitFor(() => expect(screen.getByTestId('probe-user').textContent).toBe('bob'))
      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('')
    })

    it('keeps the overlay up, with Retry, when the re-check fails for a non-auth reason', async () => {
      await mountThenLapse()
      whoamiReply = unavailable
      fireEvent.click(screen.getByText('report signed in'))

      expect(await screen.findByText('Retry')).toBeTruthy()
      expect(screen.getByTestId('canopy-sign-in-overlay')).toBeTruthy()
      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsaved edit')
    })

    it('does not report a re-check network failure as a rejection when a background 401 lands', async () => {
      await mountThenLapse()
      whoamiReply = { status: 0, networkError: true }
      fireEvent.click(screen.getByText('report signed in'))
      // A request from the still-mounted editor 401s while that re-check is failing.
      fireEvent.click(screen.getByText('call api'))

      await screen.findByText('Retry')
      expect(screen.getByTestId('rejected').textContent).toBe('false')
    })

    it('keeps a rejection visible while the editor behind the overlay keeps getting 401s', async () => {
      await mountThenLapse()
      whoamiReply = unauthorized
      fireEvent.click(screen.getByText('report signed in'))
      await waitFor(() => expect(screen.getByTestId('rejected').textContent).toBe('true'))

      // A background request from the still-mounted editor 401s as well.
      fireEvent.click(screen.getByText('call api'))
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(screen.getByTestId('rejected').textContent).toBe('true')
    })
  })

  describe('on returning to a mounted editor', () => {
    async function mountWithEdit() {
      renderGate()
      await screen.findByTestId('probe-user')
      fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved edit' } })
    }
    const draftText = () => (screen.getByLabelText('draft') as HTMLInputElement).value
    const restoredFromBackButton = () =>
      Object.assign(new Event('pageshow'), { persisted: true }) as Event

    // Longer than the wait for a provider to renew its session.
    const findOverlay = () => screen.findByTestId('canopy-sign-in-overlay', {}, { timeout: 3000 })

    it.each([
      ['window focus', () => fireEvent.focus(window)],
      ['tab visibility', () => fireEvent(document, new Event('visibilitychange'))],
      ['the Back button', () => fireEvent(window, restoredFromBackButton())],
    ])('remounts for a user another tab signed in, on %s', async (_name, comeBack) => {
      await mountWithEdit()
      whoamiReply = signedInAs('bob')
      comeBack()

      await waitFor(() => expect(screen.getByTestId('probe-user').textContent).toBe('bob'))
      expect(draftText()).toBe('')
    })

    it('keeps the editor when the user is the same or the check gets no answer', async () => {
      await mountWithEdit()
      for (const reply of [signedInAs('alice'), unavailable, { status: 0, networkError: true }]) {
        const before = calls.whoami
        whoamiReply = reply
        fireEvent.focus(window)
        await waitFor(() => expect(calls.whoami).toBe(before + 1))
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(screen.getByTestId('probe-user').textContent).toBe('alice')
        expect(draftText()).toBe('unsaved edit')
      }
    })

    it.each([
      ['its own client', false],
      ['an injected client', true],
    ])(
      'overlays sign-in, keeping the edits, when another tab signed out (%s)',
      async (_n, injected) => {
        renderGate(
          injected
            ? { client: createApiClient({ fetch: fetchMock as unknown as typeof fetch }) }
            : {},
        )
        await screen.findByTestId('probe-user')
        fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved edit' } })
        whoamiReply = unauthorized
        fireEvent.focus(window)

        await findOverlay()
        expect(draftText()).toBe('unsaved edit')
        expect(screen.getByTestId('rejected').textContent).toBe('false')
      },
    )

    it('shows no sign-in for a session the provider renews on return', async () => {
      await mountWithEdit()
      whoamiQueue.push(unauthorized)
      fireEvent.focus(window)
      await waitFor(() => expect(calls.whoami).toBe(2))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull()

      await waitFor(() => expect(calls.whoami).toBe(3), { timeout: 3000 })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull()
      expect(draftText()).toBe('unsaved edit')
    })

    it('asks once for a burst of refusals', async () => {
      await mountWithEdit()
      const slow = holdNextWhoami(signedInAs('bob'))
      otherReply = {
        status: 412,
        body: { ok: false, status: 412, code: 'EDITOR_USER_MISMATCH', error: 'other user' },
      }
      const before = calls.other
      for (let i = 0; i < 3; i++) fireEvent.click(screen.getByText('call api'))
      await waitFor(() => expect(calls.other).toBe(before + 3))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(calls.whoami).toBe(2)
      slow.release()
      await waitFor(() => expect(screen.getByTestId('probe-user').textContent).toBe('bob'))
    })

    it('takes only the latest answer, whatever order they arrive in', async () => {
      await mountWithEdit()
      const slow = holdNextWhoami(signedInAs('bob'))
      fireEvent.focus(window)
      fireEvent.focus(window)
      await waitFor(() => expect(calls.whoami).toBe(3))
      slow.release()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.getByTestId('probe-user').textContent).toBe('alice')
      expect(draftText()).toBe('unsaved edit')
    })

    it('ignores a sign-in answer overtaken by a later sign-in', async () => {
      await mountWithEdit()
      whoamiReply = unauthorized
      fireEvent.focus(window)
      await findOverlay()

      const slow = holdNextWhoami(signedInAs('alice'))
      fireEvent.click(screen.getByText('report signed in'))
      whoamiReply = signedInAs('bob')
      fireEvent.click(screen.getByText('report signed in'))
      await waitFor(() => expect(screen.getByTestId('probe-user').textContent).toBe('bob'))
      slow.release()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.getByTestId('probe-user').textContent).toBe('bob')
    })

    it("sends the editor's requests as its user, and asks who is signed in when one is refused", async () => {
      await mountWithEdit()
      fireEvent.click(screen.getByText('call api'))
      const sent = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit]
      expect(sent[1].headers).toMatchObject({ 'x-canopy-editor-user': 'alice' })

      whoamiReply = signedInAs('bob')
      otherReply = {
        status: 412,
        body: { ok: false, status: 412, code: 'EDITOR_USER_MISMATCH', error: 'other user' },
      }
      fireEvent.click(screen.getByText('call api'))
      await waitFor(() => expect(screen.getByTestId('probe-user').textContent).toBe('bob'))
    })

    it("clears the previous user's toasts and says why the editor changed", async () => {
      await mountWithEdit()
      act(() => void notifications.show({ message: 'About an entry of Alice', autoClose: false }))
      whoamiReply = signedInAs('bob')
      fireEvent.focus(window)

      await waitFor(() => expect(toastTexts()).toEqual(['Signed in as a different user']))
    })

    it('says nothing when the user changed through its own sign-in UI', async () => {
      await mountWithEdit()
      whoamiReply = unauthorized
      fireEvent.focus(window)
      await findOverlay()
      act(() => void notifications.show({ message: 'About an entry of Alice', autoClose: false }))

      whoamiReply = signedInAs('bob')
      fireEvent.click(screen.getByText('report signed in'))
      await waitFor(() => expect(screen.getByTestId('probe-user').textContent).toBe('bob'))
      expect(toastTexts()).toEqual([])
    })

    it('leaves the check to the sign-in flow while signed out', async () => {
      await mountWithEdit()
      whoamiReply = unauthorized
      fireEvent.focus(window)
      await findOverlay()

      const before = calls.whoami
      fireEvent.focus(window)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(calls.whoami).toBe(before)
    })
  })

  describe('when the editor was built for the other mode than the server runs', () => {
    it('blocks with both modes and the build variable instead of offering sign-in', async () => {
      whoamiReply = modeMismatch('dev')
      renderGate({ editorMode: 'dev' })

      const notice = await screen.findByTestId('canopy-mode-mismatch')
      expect(notice.textContent).toContain('built for "dev" mode')
      expect(notice.textContent).toContain('runs in "prod" mode')
      expect(notice.textContent).toContain('NEXT_PUBLIC_CANOPY_MODE=prod')
      expect(screen.queryByTestId('canopy-sign-in-screen')).toBeNull()
      expect(screen.queryByText('Retry')).toBeNull()
      expect(screen.queryByTestId('probe-user')).toBeNull()
    })

    // An injected client reports nothing to the provider's signals, so this is the gate's own check.
    it('blocks from the whoami result alone with an injected client', async () => {
      whoamiReply = modeMismatch('dev')
      renderGate({ editorMode: 'dev', client: createApiClient({ editorMode: 'dev' }) })

      expect((await screen.findByTestId('canopy-mode-mismatch')).textContent).toContain(
        'NEXT_PUBLIC_CANOPY_MODE=prod',
      )
      expect(screen.queryByTestId('canopy-auth-error')).toBeNull()
    })

    it('mounts the editor when the server accepts its mode, having sent it', async () => {
      renderGate({ editorMode: 'prod' })

      expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
      expect(screen.queryByTestId('canopy-mode-mismatch')).toBeNull()
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(init.headers).toMatchObject({ 'x-canopy-editor-mode': 'prod' })
    })

    it('overlays a mounted editor when a later request is refused, keeping its edits', async () => {
      renderGate({ editorMode: 'dev' })
      await screen.findByTestId('probe-user')
      fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved edit' } })

      otherReply = modeMismatch('dev')
      fireEvent.click(screen.getByText('call api'))

      expect((await screen.findByTestId('canopy-mode-mismatch')).textContent).toContain(
        'NEXT_PUBLIC_CANOPY_MODE=prod',
      )
      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsaved edit')
    })
  })
})
