/**
 * Refuses a request whose editor was opened by another user than its credentials name, as after a
 * sign-in in another tab. `whoami` is exempt: the editor learns the new user from it.
 */

export const EDITOR_USER_HEADER = 'x-canopy-editor-user'

export const EDITOR_USER_MISMATCH_STATUS = 412

export const EDITOR_USER_MISMATCH_MESSAGE =
  'This browser is now signed in as a different user than this editor was opened by, so the request was refused. Reload the page to continue.'

export const editorUserHeaderValue = (userId: string): string => encodeURIComponent(userId)

export const isEditorUserMismatch = (header: string | null, userId: string): boolean =>
  !!header && header !== editorUserHeaderValue(userId)
