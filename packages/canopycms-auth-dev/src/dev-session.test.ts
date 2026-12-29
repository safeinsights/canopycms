import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getDevSessionUser,
  setDevSignedOutCookie,
  setDevUserCookie,
  observeDevUser,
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

  it('reports the user now and after each switch here, not a cookie changed elsewhere', () => {
    setDevUserCookie('alice')
    const seen: Array<string | null | undefined> = []
    const stop = observeDevUser((userId) => seen.push(userId))
    document.cookie = 'canopy-dev-user=mallory'
    expect(seen).toEqual(['alice'])
    setDevUserCookie('bob')
    setDevSignedOutCookie()
    expect(seen).toEqual(['alice', 'bob', null])

    stop()
    setDevUserCookie('dave')
    expect(seen).toHaveLength(3)
  })
})
