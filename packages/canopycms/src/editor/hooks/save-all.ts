import type { LogicalPath } from '../../paths/types'
import type { ApiErrorCode } from '../../api/types'
import { CHANGES_KEPT_MESSAGE, ENTRY_CHANGED_MESSAGE } from '../../api/entries-constants'
import { SCHEMA_UNAVAILABLE_CODE } from '../unavailable-entry-type'
import { isUnanswered } from '../unanswered'
import { accessRefusalMessage, EDITOR_ACTIONS } from '../copy'
import { SaveApiError } from './useEntryManager'

/**
 * Why one entry of a Save all was not saved. `unanswered` and `conflict` lose nothing yet, so
 * they warn (yellow); the rest are errors (red).
 */
export type SaveAllFailureKind = 'unanswered' | 'conflict' | 'invalid' | 'blocked' | 'error'

export interface SaveAllFailure {
  contentId: string
  label: string
  path: LogicalPath
  kind: SaveAllFailureKind
  /** A full sentence for the result's list, after the entry's name. */
  reason: string
  /** "Save as new entry", for an entry deleted since its edits started. */
  recreate?: () => void
  /** Refused for now only, so the result's "Try again" can pass it. */
  retryable?: true
}

export interface SaveAllResult {
  branch: string
  /** The entries Save all set out to save. */
  total: number
  saved: Array<{ contentId: string; label: string; path: LogicalPath }>
  failed: SaveAllFailure[]
}

export interface SaveAllProgress {
  /** Entries settled so far, saved or not. */
  done: number
  total: number
}

/** One result toast at a time: a new run replaces it, and leaving its branch takes a partly failed one down. */
export const SAVE_ALL_RESULT_TOAST_ID = 'canopy-save-all-result'

const ENTRY_GONE_CODE = 'ENTRY_GONE' satisfies ApiErrorCode
const BRANCH_SYNCING_CODE = 'BRANCH_SYNCING' satisfies ApiErrorCode

export const SAVE_ALL_REASONS = {
  unanswered: `Saving it may have gone through even though the server didn't answer. Open it and choose "${EDITOR_ACTIONS.refreshFromServer}" to check before saving again.`,
  earlierUnanswered: `An earlier save of it may have gone through even though the server didn't answer. Open it and choose "${EDITOR_ACTIONS.refreshFromServer}" to check before saving again.`,
  staleBase: `It changed on the server since your edits started, so saving would overwrite someone else's changes. Open it and choose "${EDITOR_ACTIONS.refreshFromServer}" to see the latest version (your unsaved edits will be lost).`,
  unknownBase:
    "The editor can't tell which version of it your unsaved changes started from. Open it and save it on its own to confirm the overwrite.",
  unavailable: "Its entry type isn't available in this version of the site, so it can't be saved.",
  noEditAccess: "You don't have edit access to it.",
  forbidden: "You don't have permission to save it. Ask a CanopyCMS admin for access.",
  loadFailed: "It couldn't be loaded from the server, so it wasn't saved. Try Save all again.",
  renamed:
    "It was renamed since your edits started, so it wasn't saved. Your changes moved with it: save again.",
  deleted:
    'It was deleted since your edits started, so it wasn\'t saved. Choose "Save as new entry" to keep your changes.',
  goneUnchecked:
    'It was deleted or renamed since your edits started, so it wasn\'t saved, and the editor couldn\'t check which. Choose "Refresh branch" in the branch menu: if it was renamed, your changes moved with it.',
  unshownText:
    'It holds unsaved text the form can\'t show. Open it and choose "Save" to see and copy that text.',
  otherUser:
    'This browser is now signed in as a different user. Your unsaved changes are kept on this device. Reload the page to continue.',
  failed: 'Save failed. Try again.',
} as const

export const invalidReason = (count: number): string =>
  `${count} ${count === 1 ? 'field needs' : 'fields need'} fixing. Open it to see which.`

/**
 * Classifies a refused or unanswered save the way `handleSave` does, minus its toasts: Save all
 * reports every entry in one result. `ENTRY_GONE`, a may-have-landed 409 and an unanswered write
 * need the caller's follow-up, so they come back as `gone`, `landed?` and `unanswered`.
 */
export function classifySaveAllError(
  err: unknown,
  retryOfUnanswered: boolean,
):
  | { kind: 'gone' }
  | { kind: 'landed?' }
  | { kind: 'unanswered' }
  | {
      kind: Exclude<SaveAllFailureKind, 'unanswered'>
      reason: string
      fieldErrors?: boolean
      retryable?: true
    } {
  if (isUnanswered(err)) return { kind: 'unanswered' }
  if (!(err instanceof SaveApiError)) return { kind: 'error', reason: SAVE_ALL_REASONS.failed }
  if (err.status === 409) {
    if (err.code === ENTRY_GONE_CODE) return { kind: 'gone' }
    // The retry of a save that got no answer, refused as changed, most likely bounced off itself.
    if (
      err.code === 'WRITE_OUTCOME_UNKNOWN' ||
      (retryOfUnanswered && err.serverMessage === ENTRY_CHANGED_MESSAGE)
    ) {
      return { kind: 'landed?' }
    }
    if (err.code === BRANCH_SYNCING_CODE) {
      return { kind: 'conflict', reason: err.message, retryable: true }
    }
    // The version check's own wording names the single-entry recovery, so Save all says it its way.
    const changed = !err.serverMessage || err.serverMessage === ENTRY_CHANGED_MESSAGE
    return { kind: 'conflict', reason: changed ? SAVE_ALL_REASONS.staleBase : err.serverMessage }
  }
  if (err.code === SCHEMA_UNAVAILABLE_CODE) return { kind: 'blocked', reason: err.message }
  if (err.unshownText) return { kind: 'blocked', reason: SAVE_ALL_REASONS.unshownText }
  if (err.status === 422) {
    // The result says once, for every entry, that its changes are kept.
    const reason = err.message.replace(` ${CHANGES_KEPT_MESSAGE}`, '')
    return { kind: 'invalid', reason, fieldErrors: !!err.fieldErrors?.length }
  }
  // A path rule's refusal says only "Forbidden"; the guards' own refusals explain themselves.
  if (err.status === 403) {
    const bare = !err.serverMessage || err.serverMessage === 'Forbidden'
    return {
      kind: 'blocked',
      reason:
        accessRefusalMessage(err.code) ?? (bare ? SAVE_ALL_REASONS.forbidden : err.serverMessage),
    }
  }
  return {
    kind: 'error',
    reason:
      err.code === 'EDITOR_USER_MISMATCH' ? SAVE_ALL_REASONS.otherUser : SAVE_ALL_REASONS.failed,
  }
}
