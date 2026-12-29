import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getDevSessionUser,
  setDevSignedOutCookie,
  setDevUserCookie,
  subscribeToDevUser,
} from './cookie-utils'

describe('the dev session', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', { cookie: '' })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is unknown with no cookie, the chosen user after a switch, and nobody once signed out', () => {
    expect(getDevSessionUser()).toBeUndefined()
    setDevUserCookie('bob')
    expect(getDevSessionUser()).toBe('bob')
    setDevSignedOutCookie()
    expect(getDevSessionUser()).toBeNull()
  })

  it('tells listeners of a switch, until they unsubscribe', () => {
    const seen: Array<string | null | undefined> = []
    const stop = subscribeToDevUser(() => seen.push(getDevSessionUser()))
    setDevUserCookie('bob')
    setDevSignedOutCookie()
    expect(seen).toEqual(['bob', null])

    stop()
    setDevUserCookie('dave')
    expect(seen).toHaveLength(2)
  })
})
