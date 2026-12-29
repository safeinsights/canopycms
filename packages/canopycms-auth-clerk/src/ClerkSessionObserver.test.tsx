// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

let auth: { isLoaded: boolean; userId: string | null | undefined }
vi.mock('@clerk/nextjs', () => ({
  useAuth: () => auth,
  useClerk: () => ({}),
  SignIn: () => null,
  UserButton: () => null,
}))

import { useClerkAuthConfig } from './client'

describe('the Clerk session observer', () => {
  it('reports the user once Clerk has loaded, and each change after that', () => {
    const onUserChange = vi.fn()
    function Page() {
      const Observer = useClerkAuthConfig().editor?.SessionObserver
      return Observer ? <Observer onUserChange={onUserChange} /> : null
    }
    auth = { isLoaded: false, userId: undefined }
    const { rerender } = render(<Page />)
    expect(onUserChange).not.toHaveBeenCalled()

    for (const userId of ['alice', null, 'bob']) {
      auth = { isLoaded: true, userId }
      rerender(<Page />)
    }
    expect(onUserChange.mock.calls).toEqual([['alice'], [null], ['bob']])
  })
})
