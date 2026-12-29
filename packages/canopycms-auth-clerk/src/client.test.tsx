// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
    window.history.replaceState(null, '', '/edit?branch=main#/factor-one')
  })

  it("returns to the editor page, not Clerk's default '/'", async () => {
    const { result } = renderHook(() => useClerkAuthConfig())
    // The page at the time of the click, not at the time of the render.
    window.history.replaceState(null, '', '/edit?branch=draft#x')
    await result.current.editor?.onLogoutClick?.()

    expect(calls).toEqual(['signOut http://localhost:3000/edit?branch=draft'])
  })

  it('goes to afterSignOutUrl when one is given', async () => {
    const { result } = renderHook(() => useClerkAuthConfig({ afterSignOutUrl: '/goodbye' }))
    await result.current.editor?.onLogoutClick?.()

    expect(calls).toEqual(['signOut /goodbye'])
  })

  it('logs a sign-out that fails rather than throwing from the click', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    signOut.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useClerkAuthConfig())
    await result.current.editor?.onLogoutClick?.()

    expect(calls).toEqual([])
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })
})
