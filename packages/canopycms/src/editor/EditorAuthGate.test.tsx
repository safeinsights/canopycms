import React, { useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { notifications, notificationsStore } from '@mantine/notifications'
import useSWR from 'swr'

import type { EditorSessionObserverProps, EditorSignInProps } from '../config'
import { createApiClient } from '../api/client'
import { ApiClientProvider, useApiClient } from './context'
import { EditorAuthGate, SLOW_CHECK_MS } from './EditorAuthGate'
import { useUserContext } from './hooks/useUserContext'

// A fake CMS API behind the real client. Each test sets what whoami and every other endpoint
// answer; `html` simulates a 401 whose body is not JSON (e.g. from a proxy).
interface Reply {
  status: number
  body?: unknown
  html?: boolean
  networkError?: boolean
  /** Holds the answer back until this resolves. */
  until?: Promise<void>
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
  await reply.until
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
  whoamiQueue.push({ ...reply, until: held })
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
    observer?: React.ComponentType<EditorSessionObserverProps>
  } = {},
) {
  const { withSignIn = true, signIn = TestSignIn, client, editorMode, observer } = props
  return render(
    <ApiClientProvider client={client} editorMode={editorMode}>
      <EditorAuthGate
        SignInComponent={withSignIn ? signIn : undefined}
        SessionObserver={observer}
        editorMode={editorMode}
      >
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

  describe('when the provider reports who is signed in', () => {
    let report: (userId: string | null | undefined) => void
    let reportNow: (userId: string | null | undefined) => void
    const Observer = ({ onUserChange }: EditorSessionObserverProps) => {
      reportNow = onUserChange
      report = (userId) => act(() => onUserChange(userId))
      return null
    }
    /** A reply held back until `release`, so a test can look before the server has answered. */
    const held = (reply: Reply) => {
      let release = () => {}
      const until = new Promise<void>((resolve) => (release = resolve))
      return { reply: { ...reply, until }, release: () => act(async () => release()) }
    }
    const expectNoEditor = () => {
      expect(screen.queryByTestId('probe-user')).toBeNull()
      expect(screen.queryByDisplayValue('unsaved edit')).toBeNull()
    }
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))))

    async function mountAsAlice() {
      renderGate({ observer: Observer })
      await screen.findByTestId('probe-user')
      report('alice')
      fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved edit' } })
    }

    it('removes the editor on sign-out without asking the server, and offers sign-in', async () => {
      await mountAsAlice()
      report(null)

      expectNoEditor()
      expect(screen.getByTestId('canopy-sign-in-screen')).toBeTruthy()
      expect(calls.whoami).toBe(1)
    })

    it('removes the editor as soon as a session change starts, and waits for its outcome', async () => {
      await mountAsAlice()
      report(undefined)
      expectNoEditor()
      await settle()
      expect(calls.whoami).toBe(1)

      report('alice')
      expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
    })

    it('does not reopen for a session the server still accepts after a sign-out', async () => {
      const early = held(signedInAs('alice'))
      whoamiQueue = [early.reply]
      renderGate({ observer: Observer })
      report(null)
      await early.release()
      await settle()

      expectNoEditor()
      expect(screen.getByTestId('canopy-sign-in-screen')).toBeTruthy()
    })

    it('does not open for a check that starts after the provider said nobody is here', async () => {
      const EagerObserver = ({ onUserChange }: EditorSessionObserverProps) => {
        React.useEffect(() => onUserChange(null), [onUserChange])
        return null
      }
      renderGate({ observer: EagerObserver })
      await settle()

      expect(calls.whoami).toBeGreaterThan(0)
      expectNoEditor()
      expect(screen.getByTestId('canopy-sign-in-screen')).toBeTruthy()
    })

    it('reopens after a sign-out when the sign-in UI reports a user the server accepts', async () => {
      await mountAsAlice()
      report(null)
      fireEvent.click(screen.getByText('report signed in'))

      expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
    })

    it("removes one user's editor before opening the next one's", async () => {
      await mountAsAlice()
      const answer = held(signedInAs('bob'))
      whoamiQueue = [answer.reply]
      report('bob')
      expectNoEditor()

      await answer.release()
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
      expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('')
    })

    it('drops an answer the server was asked for before the change', async () => {
      await mountAsAlice()
      const before = held(signedInAs('bob'))
      const after = held(signedInAs('carol'))
      whoamiQueue = [before.reply, after.reply]
      report('bob')
      report('carol')

      await before.release()
      expectNoEditor()
      await after.release()
      expect((await screen.findByTestId('probe-user')).textContent).toBe('carol')
    })

    it('stays closed when the server cannot be asked about the next user', async () => {
      await mountAsAlice()
      whoamiReply = unavailable
      report('bob')

      expect(await screen.findByText('Retry')).toBeTruthy()
      expectNoEditor()
    })

    it('changes nothing for a first report that agrees, a repeat, or a provider still loading', async () => {
      renderGate({ observer: Observer })
      await screen.findByTestId('probe-user')
      report(undefined)
      report('alice')
      report('alice')

      expect(screen.getByTestId('probe-user')).toBeTruthy()
      expect(calls.whoami).toBe(1)
    })

    it('asks again when the first report names someone else', async () => {
      renderGate({ observer: Observer })
      await screen.findByTestId('probe-user')
      whoamiReply = signedInAs('bob')
      report('bob')

      expectNoEditor()
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
    })

    it('uses the answer to a check already under way when it names the first user reported', async () => {
      const early = held(signedInAs('alice'))
      whoamiQueue = [early.reply]
      renderGate({ observer: Observer })
      report('alice')
      await early.release()

      expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
      expect(calls.whoami).toBe(1)
    })

    it("asks once more, then says so, when the server's answer names someone else", async () => {
      await mountAsAlice()
      report('bob')

      expect(await screen.findByText(/answered for a different user/)).toBeTruthy()
      expectNoEditor()
      expect(calls.whoami).toBe(3)

      whoamiReply = signedInAs('bob')
      fireEvent.click(screen.getByText('Retry'))
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
    })

    it('waits out a cookie that lags its provider', async () => {
      await mountAsAlice()
      whoamiQueue = [signedInAs('alice'), signedInAs('bob')]
      report('bob')

      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
    })

    it('drops an older check when someone signs in at the sign-in screen', async () => {
      const old = held(signedInAs('alice'))
      const EagerObserver = ({ onUserChange }: EditorSessionObserverProps) => {
        React.useEffect(() => onUserChange(null), [onUserChange])
        return <Observer onUserChange={onUserChange} />
      }
      whoamiQueue = [old.reply]
      whoamiReply = unavailable
      renderGate({ observer: EagerObserver })
      report('bob')
      expect(await screen.findByText('Retry')).toBeTruthy()

      await old.release()
      await settle()
      expectNoEditor()
    })

    it('does not uncover the editor while a session change is under way', async () => {
      await mountAsAlice()
      otherReply = unauthorized
      fireEvent.click(screen.getByText('call api'))
      await screen.findByTestId('canopy-sign-in-overlay')
      otherReply = ok
      const answer = held(signedInAs('alice'))
      whoamiQueue = [answer.reply]
      fireEvent.click(screen.getByText('report signed in'))
      report(undefined)
      await answer.release()
      await settle()
      expect(screen.getByTestId('canopy-sign-in-overlay')).toBeTruthy()

      report(null)
      expectNoEditor()
    })

    it('forgets a sign-in still being checked when nobody is signed in after all', async () => {
      await mountAsAlice()
      report(null)
      const answer = held(signedInAs('alice'))
      whoamiQueue = [answer.reply]
      report('alice')
      fireEvent.click(screen.getByText('report signed in'))
      report(null)
      await answer.release()
      await settle()
      expectNoEditor()

      whoamiReply = unauthorized
      report('bob')
      await settle()
      expect(screen.getByTestId('rejected').textContent).toBe('false')
    })

    it('keeps the sign-in screen up while someone signing in there is checked', async () => {
      await mountAsAlice()
      report(null)
      const answer = held(signedInAs('bob'))
      whoamiQueue = [answer.reply]
      report('bob')
      expect(screen.getByTestId('canopy-sign-in-screen')).toBeTruthy()

      await answer.release()
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
    })

    it('closes an editor opened since the last report of nobody, when nobody is reported again', async () => {
      await mountAsAlice()
      report(null)
      fireEvent.click(screen.getByText('report signed in'))
      await screen.findByTestId('probe-user')
      report(null)

      expectNoEditor()
    })

    it('leaves the editor alone when a late report names its user', async () => {
      await mountAsAlice()
      report(null)
      fireEvent.click(screen.getByText('report signed in'))
      await screen.findByTestId('probe-user')
      const asked = calls.whoami
      report('alice')

      expect(screen.getByTestId('probe-user').textContent).toBe('alice')
      expect(calls.whoami).toBe(asked)
    })

    it('offers a reload when a session change never finishes', async () => {
      await mountAsAlice()
      vi.useFakeTimers()
      try {
        report(undefined)
        expect(screen.queryByText('Reload the page')).toBeNull()
        act(() => void vi.advanceTimersByTime(SLOW_CHECK_MS))
        expect(screen.getByText('Reload the page')).toBeTruthy()
      } finally {
        vi.useRealTimers()
      }
    })

    it('opens the editor after a sign-in in another tab', async () => {
      whoamiReply = unauthorized
      renderGate({ observer: Observer })
      await screen.findByTestId('canopy-sign-in-screen')
      report(null)

      whoamiReply = signedInAs('alice')
      report('alice')
      expect((await screen.findByTestId('probe-user')).textContent).toBe('alice')
    })

    it('keeps the overlaid editor and its edits while the same user signs back in', async () => {
      await mountAsAlice()
      otherReply = unauthorized
      fireEvent.click(screen.getByText('call api'))
      await screen.findByTestId('canopy-sign-in-overlay')

      otherReply = ok
      report(undefined)
      report('alice')
      await waitFor(() => expect(screen.queryByTestId('canopy-sign-in-overlay')).toBeNull())
      expect(screen.getByDisplayValue('unsaved edit')).toBeTruthy()
    })

    it('reports a rejection to the user who signed in, and to nobody after a sign-out', async () => {
      const signInDuringLapse = async () => {
        otherReply = unauthorized
        fireEvent.click(screen.getByText('call api'))
        await screen.findByTestId('canopy-sign-in-overlay')
        whoamiReply = unauthorized
        fireEvent.click(screen.getByText('report signed in'))
      }
      await mountAsAlice()
      await signInDuringLapse()
      report('bob')
      await screen.findByTestId('canopy-sign-in-screen')
      expect(screen.getByTestId('rejected').textContent).toBe('true')

      whoamiReply = signedInAs('bob')
      fireEvent.click(screen.getByText('report signed in'))
      await screen.findByTestId('probe-user')
      await signInDuringLapse()
      report(null)
      expect(screen.getByTestId('rejected').textContent).toBe('false')

      // The report that sign-out cut short is not held against whoever comes later.
      whoamiReply = signedInAs('bob')
      report('bob')
      await screen.findByTestId('probe-user')
      whoamiReply = unauthorized
      report('carol')
      await screen.findByTestId('canopy-sign-in-screen')
      expect(screen.getByTestId('rejected').textContent).toBe('false')
    })

    it('closes for a user the server names and the provider does not, until both name them', async () => {
      await mountAsAlice()
      whoamiReply = signedInAs('bob')
      fireEvent.focus(window)
      await screen.findByText(/answered for a different user/)
      expectNoEditor()

      report('bob')
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
      expect(toastTexts()).toEqual(['Signed in as a different user'])
    })

    it('says why the editor changed when the provider reports a switch made elsewhere', async () => {
      await mountAsAlice()
      whoamiReply = signedInAs('bob')
      report('bob')
      await screen.findByTestId('probe-user')
      expect(toastTexts()).toEqual(['Signed in as a different user'])
    })

    it('still checks the next user when the page is focused as their report lands', async () => {
      await mountAsAlice()
      whoamiReply = signedInAs('bob')
      act(() => {
        reportNow('bob')
        window.dispatchEvent(new Event('focus'))
      })
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
    })

    it('keeps the toasts up while only the groups change', async () => {
      await mountAsAlice()
      whoamiReply = signedInAs('bob')
      report('bob')
      await screen.findByTestId('probe-user')
      whoamiReply = {
        status: 200,
        body: { ok: true, status: 200, data: { userId: 'bob', groups: ['g'] } },
      }
      const asked = calls.whoami
      fireEvent.focus(window)
      await waitFor(() => expect(calls.whoami).toBe(asked + 1))
      await settle()
      expect(toastTexts()).toEqual(['Signed in as a different user'])
    })

    it('says why the editor changed though the closed one gets a late 401', async () => {
      await mountAsAlice()
      const late = held(unauthorized)
      otherReply = late.reply
      fireEvent.click(screen.getByText('call api'))
      const answer = held(signedInAs('bob'))
      whoamiQueue = [answer.reply]
      report('bob')
      await late.release()
      expect(screen.queryByTestId('canopy-sign-in-screen')).toBeNull()
      await answer.release()
      await screen.findByTestId('probe-user')
      expect(toastTexts()).toEqual(['Signed in as a different user'])
    })

    it('says nothing when another user signs in over the last one, whoever reports it first', async () => {
      await mountAsAlice()
      otherReply = unauthorized
      fireEvent.click(screen.getByText('call api'))
      await screen.findByTestId('canopy-sign-in-overlay')
      whoamiReply = signedInAs('bob')
      report('bob')
      expect((await screen.findByTestId('probe-user')).textContent).toBe('bob')
      expect(toastTexts()).toEqual([])
    })

    it('says nothing after a sign-out and a sign-in at its own screen', async () => {
      await mountAsAlice()
      report(null)
      whoamiReply = signedInAs('bob')
      fireEvent.click(screen.getByText('report signed in'))
      await screen.findByTestId('probe-user')
      expect(toastTexts()).toEqual([])
    })

    it("clears the last editor's toasts before the next one opens", async () => {
      await mountAsAlice()
      report(null)
      const clean = vi.spyOn(notifications, 'clean')
      whoamiReply = signedInAs('bob')
      report('bob')
      await screen.findByTestId('probe-user')
      expect(clean).toHaveBeenCalled()
    })
  })
})
