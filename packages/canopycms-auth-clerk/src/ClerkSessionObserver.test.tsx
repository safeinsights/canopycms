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
  it('reports each user, nobody, and the not-loaded state a sign-out starts with', () => {
    const onUserChange = vi.fn()
    function Page() {
      const Observer = useClerkAuthConfig().editor?.SessionObserver
      return Observer ? <Observer onUserChange={onUserChange} /> : null
    }
    auth = { isLoaded: false, userId: undefined }
    const { rerender } = render(<Page />)
    const states: Array<typeof auth> = [
      { isLoaded: true, userId: 'alice' },
      { isLoaded: false, userId: undefined },
      { isLoaded: true, userId: null },
      { isLoaded: true, userId: 'bob' },
    ]
    for (const state of states) {
      auth = state
      rerender(<Page />)
    }
    expect(onUserChange.mock.calls).toEqual([[undefined], ['alice'], [undefined], [null], ['bob']])
  })
})
