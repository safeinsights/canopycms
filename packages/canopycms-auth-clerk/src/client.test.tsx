// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const calls: string[] = []
const signOut = vi.fn(async ({ redirectUrl }: { redirectUrl: string }) => {
  calls.push(`signOut ${redirectUrl}`)
})

vi.mock('@clerk/nextjs', () => ({
  useClerk: () => ({ signOut }),
  UserButton: () => null,
}))
vi.mock('./ClerkSignIn', () => ({ ClerkSignIn: () => null }))
vi.mock('./skip-set-active-action', () => ({ useSkipClerkSetActiveAction: () => undefined }))

import { useClerkAuthConfig } from './client'

describe('useClerkAuthConfig sign-out', () => {
  beforeEach(() => {
    calls.length = 0
    vi.stubGlobal('location', {
      href: 'http://localhost:3000/edit?branch=main#/factor-one',
      assign: (url: string) => calls.push(`load ${url}`),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("returns to the editor page, not Clerk's default '/'", async () => {
    const { result } = renderHook(() => useClerkAuthConfig())
    // The page at the time of the click, not at the time of the render.
    window.location.href = 'http://localhost:3000/edit?branch=draft#x'
    await result.current.editor?.onLogoutClick?.()

    // The page load is what unmounts the signed-out person's editor.
    expect(calls).toEqual([
      'signOut http://localhost:3000/edit?branch=draft',
      'load http://localhost:3000/edit?branch=draft',
    ])
  })

  it('goes to afterSignOutUrl when one is given', async () => {
    const { result } = renderHook(() => useClerkAuthConfig({ afterSignOutUrl: '/goodbye' }))
    await result.current.editor?.onLogoutClick?.()

    expect(calls).toEqual(['signOut /goodbye', 'load /goodbye'])
  })

  it('stays put when signing out fails, since the session is still live', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    signOut.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useClerkAuthConfig())
    await result.current.editor?.onLogoutClick?.()

    expect(calls).toEqual([])
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })
})
