import type { HeadersLike } from 'canopycms/auth'

export const DEV_USER_COOKIE_NAME = 'canopy-dev-user'
export const DEV_USER_COOKIE_MAX_AGE = 60 * 60 * 24 * 7 // 7 days
export const DEFAULT_USER_ID = 'dev_user1_2nK8mP4xL9'

/** Reserved cookie value for "signed out": with no cookie, dev auth uses the default user. */
export const DEV_SIGNED_OUT = '__canopy_signed_out__'

// Anchored, so a cookie whose name merely ends in "canopy-dev-user" is not read as this one.
const DEV_USER_COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${DEV_USER_COOKIE_NAME}=([^;]+)`)

/**
 * Server-side: Extract cookie value from HTTP headers
 */
export function getDevUserCookieFromHeaders(headers: HeadersLike): string | null {
  const cookie = headers.get('Cookie')
  if (!cookie) return null

  return cookie.match(DEV_USER_COOKIE_PATTERN)?.[1] ?? null
}

/**
 * Client-side: Read cookie from document.cookie
 */
export function getDevUserCookie(): string | null {
  if (typeof document === 'undefined') return null

  return document.cookie.match(DEV_USER_COOKIE_PATTERN)?.[1] ?? null
}

/**
 * Client-side: Set dev user cookie
 */
export function setDevUserCookie(userId: string): void {
  if (typeof document === 'undefined') return

  document.cookie = `${DEV_USER_COOKIE_NAME}=${userId}; path=/; max-age=${DEV_USER_COOKIE_MAX_AGE}; SameSite=Lax`
  window.dispatchEvent(new Event(DEV_USER_CHANGE_EVENT))
}

const DEV_USER_CHANGE_EVENT = 'canopy-dev-user-change'

/**
 * Client-side: who the cookie says is signed in, null when signed out, or undefined with no cookie,
 * when the server's configurable default user applies and the browser cannot name it.
 */
export function getDevSessionUser(): string | null | undefined {
  const cookie = getDevUserCookie()
  return cookie === DEV_SIGNED_OUT ? null : (cookie ?? undefined)
}

/**
 * Client-side: reports who is signed in now and after each switch in this tab. A cookie changed
 * elsewhere is not reported: the editor learns of it from a 401, and keeps unsaved edits.
 */
export function observeDevUser(report: (userId: string | null | undefined) => void): () => void {
  const reportNow = () => report(getDevSessionUser())
  reportNow()
  window.addEventListener(DEV_USER_CHANGE_EVENT, reportNow)
  return () => window.removeEventListener(DEV_USER_CHANGE_EVENT, reportNow)
}

/** Client-side: sign out (clearing the cookie would only return to the default user). */
export function setDevSignedOutCookie(): void {
  setDevUserCookie(DEV_SIGNED_OUT)
}

/** Client-side: clear the cookie, returning to the default user. */
export function clearDevUserCookie(): void {
  if (typeof document === 'undefined') return

  document.cookie = `${DEV_USER_COOKIE_NAME}=; path=/; max-age=0`
}
