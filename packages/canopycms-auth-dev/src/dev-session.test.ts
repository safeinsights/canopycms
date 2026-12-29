import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_USER_ID,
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

  it('is the default user with no cookie, the chosen one after a switch, and nobody signed out', () => {
    expect(getDevSessionUser()).toBe(DEFAULT_USER_ID)
    setDevUserCookie('bob')
    expect(getDevSessionUser()).toBe('bob')
    setDevSignedOutCookie()
    expect(getDevSessionUser()).toBeNull()
  })

  it('tells listeners of a switch here and on focus, until they unsubscribe', () => {
    const seen: Array<string | null> = []
    const stop = subscribeToDevUser(() => seen.push(getDevSessionUser()))
    setDevUserCookie('bob')
    setDevSignedOutCookie()
    document.cookie = 'canopy-dev-user=carol'
    window.dispatchEvent(new Event('focus'))
    expect(seen).toEqual(['bob', null, 'carol'])

    stop()
    setDevUserCookie('dave')
    window.dispatchEvent(new Event('focus'))
    expect(seen).toHaveLength(3)
  })
})
