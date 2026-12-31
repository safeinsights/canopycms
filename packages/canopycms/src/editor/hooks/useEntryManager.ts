import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { notifications } from '@mantine/notifications'
import type { WriteContentBody } from '../../api/content'
import type { ResolvedFieldConflict } from '../../merge-conflicts'
import type { ApiErrorCode } from '../../api/types'
import type { EditorEntry, EditorCollection } from '../Editor'
import type { LogicalPath } from '../../paths/types'
import type { FormValue } from '../FormRenderer'
import {
  buildWritePayload,
  normalizeContentPayload,
  resolveHomeEntry,
  withPreviewBranch,
} from '../editor-utils'
import { findBodyFieldName } from '../../utils/body-field'
import { flattenGroupFields } from '../../utils/flatten-group-fields'
import { isPlainRecord } from '../../validation/field-traversal'
import { EDITOR_ACTIONS } from '../copy'
import { isDataOnlyFormat } from '../../utils/format'
import { withTitleAtPath } from '../../utils/title-field'
import { getErrorMessage } from '../../utils/error'
import type { EntryFieldError } from '../../validation/entry-validator'
import { useApiClient } from '../context'
import { SCHEMA_UNAVAILABLE_CODE } from '../unavailable-entry-type'
import { entriesKey, fetchEntriesAndSchema } from './useEntriesData'
import { RetryToastMessage } from '../components/RetryToastMessage'
import { isGatewayFailure, isUnanswered, MayHaveLandedError, UnansweredError } from '../unanswered'
import { sanitizeBranchName } from '../../paths/branch-name'
import { isApiTimeoutError } from '../../api/client'
import type { BranchBarStatus } from '../branch-lock'
import {
  markEditorHistoryStart,
  recordHistoryMove,
  undoHistoryMove,
  writeEditorUrl,
} from './editor-history'

const ENTRIES_LOAD_FAILED_TOAST_ID = 'canopy-entries-load-failed'
/** @internal Exported for tests. */
export const RESTORED_ENTRY_GONE_MESSAGE =
  'The entry you returned to is no longer on this branch, so the home page opened.'

// Re-exported so existing imports of `listAllEntries` from this module keep
// working -- the implementation lives in useEntriesData.ts alongside the
// other fetch/key/type pieces useEntryManager shares with the SWR layer.
/** @internal Exported for tests. */
export { listAllEntries } from './useEntriesData'

/**
 * Thrown by saveEntry when the API returns a non-200 response. Carries the
 * HTTP status so callers can distinguish conflict (409) and validation
 * rejection (422) from other errors, plus the server's structured per-field
 * errors (when present) so the form can surface them next to the fields.
 */
export class SaveApiError extends Error {
  constructor(
    public readonly status: number,
    /** The server's (or saveEntry's own) explanation, if any; `message` falls back to the status. */
    public readonly serverMessage?: string,
    public readonly fieldErrors?: EntryFieldError[],
    public readonly code?: ApiErrorCode,
    /** Text of the refused value that no field shows, for the refusal to hand back. */
    public readonly unshownText?: string,
  ) {
    super(serverMessage || `Save failed: ${status}`)
    this.name = 'SaveApiError'
  }
}

/** @internal Exported for tests. */
export const BODY_NOT_LOADED_MESSAGE = `These unsaved changes were made without this entry's body, so saving them would overwrite it. Copy what you want to keep, then choose "${EDITOR_ACTIONS.refreshFromServer}" in the entry's menu, on its name (your unsaved edits will be lost).`

/** @internal Exported for tests. */
export const BODY_UNSHOWN_MESSAGE = `These unsaved changes hold text the form can't show, as when its field was renamed or removed. Copy the text here, then choose "${EDITOR_ACTIONS.refreshFromServer}" in the entry's menu, on its name (your unsaved edits will be lost), and paste it back.`
/** @internal Exported for tests. */
export const BODY_UNSHOWN_CREATING_MESSAGE =
  "These unsaved changes hold text the form can't show, as when its field was renamed or removed. Copy the text here, paste it into the form, then save it as a new entry."
/** Beside the field, where the text isn't: the toast has it. @internal Exported for tests. */
export const BODY_UNSHOWN_FIELD_MESSAGE =
  'Unsaved text for this field can\'t be shown here. Choose "Save" to see and copy it.'

interface StoredEntry {
  dataKeys: ReadonlySet<string>
  body: string
}

const storedEntryOf = (doc: unknown): StoredEntry => ({
  dataKeys: new Set(isPlainRecord(doc) && isPlainRecord(doc.data) ? Object.keys(doc.data) : []),
  body: isPlainRecord(doc) && typeof doc.body === 'string' ? doc.body : '',
})

/** Whether `text` is the body `stored`, but for the blank lines a read has around it. */
const isStoredBody = (text: unknown, stored: string): boolean =>
  typeof text === 'string' && text.trim() === stored.trim()

/**
 * What a save of `value` sends. A value made while the body field had another name, such as an old
 * draft, holds the body under a key neither the schema nor the file has. Without the body field,
 * that text is sent as the body if it is the only such text and its key is `body` or it is the
 * stored body; any other value is refused. Beside a body field that is blank or edited since the
 * read, any text under such a key can be a body the form doesn't show, so the save is refused,
 * unless the entry was never read or is being created: a new file has no body to lose.
 */
const writePayloadOf = (
  entry: EditorEntry,
  value: FormValue,
  stored: StoredEntry | undefined,
  { creating = false } = {},
) => {
  if (!entry.format || isDataOnlyFormat(entry.format)) return buildWritePayload(entry, value)
  const bodyField = findBodyFieldName(entry.schema)
  const storedBody = stored?.body ?? ''
  const known = new Set([
    bodyField,
    ...flattenGroupFields(entry.schema).map((field) => field.name),
    ...(stored?.dataKeys ?? []),
  ])
  const strays = Object.entries(value).flatMap(([key, text]) =>
    typeof text === 'string' && !known.has(key) ? [{ key, text }] : [],
  )
  const texts = strays.filter(({ text }) => text.trim() !== '')

  if (bodyField in value) {
    const shownStored = storedBody.trim() !== '' && isStoredBody(value[bodyField], storedBody)
    if (creating || !stored || texts.length === 0 || shownStored) {
      const { body, ...rest } = value
      const blankStray = strays.some(({ key }) => key === 'body') && isStoredBody(body, '')
      return buildWritePayload(entry, blankStray ? rest : value)
    }
  } else {
    // Two texts can each be the body, so neither is guessed at.
    const [from, another] = texts.length > 0 ? texts : strays.filter(({ key }) => key === 'body')
    if (from && !another && (from.key === 'body' || isStoredBody(from.text, storedBody))) {
      const { [from.key]: _, ...rest } = value
      return buildWritePayload(entry, { ...rest, [bodyField]: from.text })
    }
  }
  // The stored body can be read again, unless its entry is gone.
  const unshown = texts
    .map(({ text }) => text)
    .filter((text) => creating || !isStoredBody(text, storedBody))
  const fieldError = (message: string) => [{ fieldPath: bodyField, message }]
  if (unshown.length === 0) {
    throw new SaveApiError(422, BODY_NOT_LOADED_MESSAGE, fieldError(BODY_NOT_LOADED_MESSAGE))
  }
  throw new SaveApiError(
    422,
    creating ? BODY_UNSHOWN_CREATING_MESSAGE : BODY_UNSHOWN_MESSAGE,
    fieldError(BODY_UNSHOWN_FIELD_MESSAGE),
    undefined,
    unshown.join('\n\n'),
  )
}

/**
 * Thrown by a read for editing when the API answers `SCHEMA_UNAVAILABLE`: the entry's type
 * names a schema the running code lacks, so the entry cannot be opened until that changes.
 */
export class EntrySchemaUnavailableError extends Error {
  constructor(serverMessage?: string) {
    super(serverMessage || 'Entry type unavailable')
    this.name = 'EntrySchemaUnavailableError'
  }
}

/** A legacy name and its sanitized form are one branch. */
const sameSanitizedName = (a: string, b: string): boolean =>
  sanitizeBranchName(a) === sanitizeBranchName(b)

export interface UseEntryManagerOptions {
  initialEntries: EditorEntry[]
  initialSelectedId?: string
  branchName: string
  collections?: EditorCollection[]
  resolvePreviewSrc: (entry: Partial<EditorEntry>) => string | undefined
  /** An entry's route on the site (`buildPreviewRoute`), which picks the home page to open first. */
  resolvePreviewRoute?: (entry: EditorEntry) => string | undefined
  setBusy: (busy: boolean) => void
  /** The bar's row: a failed load is toasted after 'loading' ends, and never on 'not-available'. */
  branchBarState?: BranchBarStatus['value']
  /**
   * Switches to the branch a Back or Forward reached; rejects when the switch does not happen,
   * which it must not once `superseded()` holds: a later move has the URL.
   */
  switchBranch?: (branch: string, superseded: () => boolean) => Promise<void>
  /**
   * Whether `url`, a `?branch=` value, opens the branch `branchName` names, as a short name opens
   * its namespace branch. A change of `branchName` from a branch whose URL form opens the next one
   * is no switch: the open entry stays. Defaults to comparing sanitized forms.
   */
  sameBranch?: (url: string, branchName: string) => boolean
  /** What `?branch=` carries for a branch (its short name); defaults to the name as given. */
  urlBranchName?: (branch: string) => string
  /** Called when a Back or Forward has opened another entry. */
  onHistoryRestore?: () => void
  /**
   * Called as each explicit refresh starts: every save, create, rename, delete and schema change
   * refreshes the entries, so what reads the same branch state reloads here.
   */
  onContentRefresh?: (branch: string) => void
  /**
   * The conflicts a save of an entry resolves (useConflictChoices.ts): `pending` names them as the
   * save sends them, and `onSaved` hears which the save sent and which the server cleared.
   */
  conflictResolutions?: {
    pending: (branch: string, contentId: string) => ResolvedFieldConflict[]
    onSaved: (
      branch: string,
      contentId: string,
      sent: ResolvedFieldConflict[],
      cleared: ResolvedFieldConflict[],
    ) => void
  }
}

/** `withChanges: false` leaves the branch's changes to the caller, who reads them itself. */
interface RefreshOptions {
  withChanges?: boolean
}

export interface UseEntryManagerReturn {
  selectedPath: string
  /** Opens an entry the user chose, adding a history entry, so Back returns to the one before. */
  setSelectedPath: (path: string) => void
  /** Leaves no entry open if `path` on `branch` is still open, as after deleting it. */
  closeEntry: (path: string, branch: string) => void
  entries: EditorEntry[]
  setEntries: (entries: EditorEntry[]) => void
  collections: EditorCollection[]
  currentEntry: EditorEntry | undefined
  /**
   * Entry-type schema names available on this branch, from the same schema
   * fetch that builds `collections`/`entries`. Exposed here so Editor.tsx's
   * schema-editor "available schemas" list doesn't need its own separate
   * fetch of the same schema endpoint.
   */
  availableSchemas: string[]
  /** True while the first entry load for the current branch is in flight (initial load, per branch). */
  entriesInitializing: boolean
  /** The branch's last entries fetch failed; its "Could not load content" toast offers Retry. */
  entriesLoadFailed: boolean
  navigatorOpen: boolean
  setNavigatorOpen: (open: boolean) => void
  refreshEntries: (branch?: string, refresh?: RefreshOptions) => Promise<EditorEntry[]>
  /** `refreshEntries`, resolving to the collections it read too. */
  refreshContent: (
    branch?: string,
    refresh?: RefreshOptions,
  ) => Promise<{ entries: EditorEntry[]; collections: EditorCollection[] }>
  handleCreateEntry: (collectionPath: LogicalPath, entryTypeName?: string) => Promise<void>
  renameEntry: (path: string, newSlug: string) => Promise<void>
  /** `isCurrent`, asked once the read lands, says whether to record its OCC token. */
  loadEntry: (entry: EditorEntry, isCurrent?: () => boolean) => Promise<FormValue>
  /** Reads an entry's server value without recording the OCC token that `loadEntry` records. */
  readEntryValue: (entry: EditorEntry) => Promise<FormValue>
  saveEntry: (entry: EditorEntry, value: FormValue) => Promise<FormValue>
  /**
   * The OCC version token currently held for `contentId` ON THE BRANCH BEING
   * SHOWN, or undefined when none is known (never loaded/saved on this branch,
   * or the server didn't send a version). Branch-qualified internally, exactly
   * like the token lookup `saveEntry` performs, so callers can't accidentally
   * read another branch's mtime.
   *
   * Exposed so useDraftManager can pin the server version a draft was based on
   * and detect, before a save goes out, that the token has moved on since (the
   * cross-session case: a draft restored from localStorage, then a fresh load
   * that captured a NEWER token, which would otherwise sail through the
   * server's conflict check and revert whoever wrote that newer version).
   */
  getEntryVersion: (contentId: string) => number | undefined
  /** Whether an entry of this branch, as last loaded or saved, has references over the limit. */
  isOverReferenceLimit: (contentId: string) => boolean
  /** Holds `version` as the token for `contentId`, for a change the server made itself. */
  adoptEntryVersion: (contentId: string, version: number) => void
  /**
   * Opens an entry a save reported gone (`ENTRY_GONE`) at its new path, found by content ID,
   * which a rename keeps. Undefined if deleted; the list is then not refreshed, which would close
   * the form holding its unsaved changes.
   */
  followMovedEntry: (entry: EditorEntry) => Promise<EditorEntry | undefined>
  /**
   * Creates `entry` again at its path from `value` (`expectedVersion: null`, so refused if the
   * path is taken) and opens the new entry. An unanswered create counts as created when the list
   * then shows it. Undefined when the list does not show it yet, or the branch changed.
   */
  recreateEntry: (entry: EditorEntry, value: FormValue) => Promise<EditorEntry | undefined>
  collectionByPath: Map<LogicalPath, EditorCollection>
  // Entry create modal state
  createModalOpen: boolean
  createModalCollection: EditorCollection | null
  createModalError: string | null
  createModalCreating: boolean
  /**
   * Slugs already taken in `createModalCollection`, derived from the
   * already-loaded `entries` list. Lets the create modal reject an obvious
   * collision client-side with a clear message, before ever hitting the
   * server's authoritative 409 guard.
   */
  createModalExistingSlugs: Set<string>
  /** `title` is written to the entry type's `titleField`, so the new entry opens already titled. */
  handleCreateModalSubmit: (slug: string, entryTypeName: string, title?: string) => Promise<void>
  closeCreateModal: () => void
}

/**
 * One branch's fetched view, stamped with the branch that produced it so a
 * stale record can never be rendered under a different branch. Committed
 * atomically -- the three fields always describe the same fetch.
 */
interface BranchView {
  branch: string
  entries: EditorEntry[]
  collections: EditorCollection[]
  availableSchemas: string[]
}

// Module-level singletons for the derived-empty fallbacks. These must be
// referentially stable: `collectionByPath` and `currentEntry` memoize on them,
// and a fresh `[]` each render would invalidate both on every render while a
// branch's data is in flight. Never mutate them.
const EMPTY_ENTRIES: EditorEntry[] = []
const EMPTY_COLLECTIONS: EditorCollection[] = []
const EMPTY_SCHEMAS: string[] = []

/**
 * The URL's `entry`: a path; `''` for no entry and the navigator open (the crash screen's escape
 * from an entry that crashes the editor); null opens the home page (`resolveHomeEntry`).
 */
const readUrlEntry = (): string | null =>
  typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('entry')

/** The current URL with `branch` and the `entry` that `selectedPath` shows, as `readUrlEntry` reads it. */
const entryUrl = (selectedPath: string, noEntry: boolean, branch?: string): string => {
  const url = new URL(window.location.href)
  if (branch) url.searchParams.set('branch', branch)
  if (selectedPath) {
    url.searchParams.set('entry', selectedPath)
  } else if (noEntry) {
    // Kept, so a reload still opens no entry.
    url.searchParams.set('entry', '')
  } else {
    url.searchParams.delete('entry')
  }
  return url.toString()
}

/**
 * Custom hook for managing editor entries (CRUD operations).
 */
export function useEntryManager(options: UseEntryManagerOptions): UseEntryManagerReturn {
  const apiClient = useApiClient()
  const { mutate: globalMutate } = useSWRConfig()
  // The fetched view of ONE branch, committed as a single record stamped with
  // the branch it came from. Everything below derives from it and falls back to
  // empty whenever the stamp doesn't match the branch currently being shown, so
  // another branch's content is unrenderable by construction.
  //
  // This replaced three independent mirrors (entries/collections/
  // availableSchemas), which were only ever reset by a SUCCESSFUL commit. Every
  // early return in the commit effect below therefore left the previous
  // branch's data on screen: no cached data yet for the new branch (the common
  // case -- any first visit to a branch, for the whole duration of its fetch),
  // or a stale SWR slot. The editor then auto-selected one of those stale
  // entries (see the selection effect below), and a save could file its OCC
  // token under one contentId and look it up under another. Deriving from a
  // stamped record fixes that structurally instead of relying on every code
  // path remembering to clear.
  const [view, setView] = useState<BranchView>(() => ({
    branch: options.branchName,
    entries: options.initialEntries,
    collections: options.collections ?? [],
    availableSchemas: [],
  }))
  const isCurrentBranchView = view.branch === options.branchName
  const entriesState = isCurrentBranchView ? view.entries : EMPTY_ENTRIES
  const collectionsState = isCurrentBranchView ? view.collections : EMPTY_COLLECTIONS
  const availableSchemas = isCurrentBranchView ? view.availableSchemas : EMPTY_SCHEMAS

  // Exposed as `setEntries` (see the return value). Merges rather than
  // replaces -- a bare record write would wipe `collections`/
  // `availableSchemas` -- and never grafts another branch's collections under
  // the current branch's stamp.
  const setEntries = (entries: EditorEntry[]) => {
    setView((prev) =>
      prev.branch === options.branchName
        ? { ...prev, entries }
        : { branch: options.branchName, entries, collections: [], availableSchemas: [] },
    )
  }

  // Initialize with prop value or empty (URL sync happens in effect after mount)
  const [selectedPath, setSelectedPath] = useState<string>(options.initialSelectedId ?? '')
  const selectedPathRef = useRef(selectedPath)
  selectedPathRef.current = selectedPath
  // Counts selections through the returned setter, not this hook's own fallbacks.
  const selectionsByCallerRef = useRef(0)
  // The path the user chose, which the URL sync pushes; any other selection replaces the URL.
  const pushTargetRef = useRef<string | null>(null)
  // The `entry` a Back onto another branch opens once that branch shows; a later move drops it.
  const entryAfterBranchChangeRef = useRef<{ branch: string; entry: string | null } | undefined>(
    undefined,
  )
  // Counts Back and Forward moves, so a branch switch one asked for knows when another followed.
  const historyMovesRef = useRef(0)
  // The path a Back or Forward opened, until the entries show whether it is still there.
  const restoredPathRef = useRef<string | null>(null)
  // The editor's own page: a Back off it to another page of the host is no move between entries.
  const editorPathRef = useRef(typeof window === 'undefined' ? '' : window.location.pathname)
  const onHistoryRestoreRef = useRef(options.onHistoryRestore)
  onHistoryRestoreRef.current = options.onHistoryRestore
  const [navigatorOpen, setNavigatorOpen] = useState(() => readUrlEntry() === '')
  const isInitialMount = useRef(true)
  const hasSyncedFromUrl = useRef(false)
  // The warnings can quote the entry, so a save that outlives its editor shows them to no one.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  // OCC version tokens — captured on load, sent on save. Keyed by
  // `${branch}:${contentId}`, NOT contentId alone: the token is a file mtime,
  // which is inherently per-branch (each branch clone has its own file). With
  // a branch-agnostic key, a late-resolving load response from the PREVIOUS
  // branch can repopulate the map after the branch-change clear() below and
  // poison the next save with the old branch's mtime — a deterministic 409
  // ("modified by another editor") on save-after-switch, proven by e2e trace.
  // The contentId half matches how useDraftManager keys drafts and loaded
  // values, so a form value and its token always belong to the same file even
  // when a path is deleted and recreated; it also survives a rename.
  const entryVersionsRef = useRef<Map<string, number>>(new Map())
  // Keyed as `entryVersionsRef`.
  const storedEntriesRef = useRef<Map<string, StoredEntry>>(new Map())
  const versionKey = (branch: string, contentId: string) => `${branch}:${contentId}`
  // Keyed as `entryVersionsRef`.
  const [overLimit, setOverLimit] = useState<ReadonlySet<string>>(new Set())
  const noteOverLimit = (branch: string, contentId: string | undefined, over = false) => {
    if (!contentId) return
    const key = versionKey(branch, contentId)
    setOverLimit((prev) => {
      if (prev.has(key) === over) return prev
      const next = new Set(prev)
      if (over) next.add(key)
      else next.delete(key)
      return next
    })
  }
  // PER-BRANCH monotonic tokens guarding every commit of the fetched
  // `BranchView` record above, shared by BOTH the automatic SWR-backed load
  // (below) and explicit `refreshEntries()` calls. `claimed` bumps the
  // moment an attempt's request starts (baked into that attempt's result
  // tag); `committed` is the tag seq currently reflected in state, per
  // branch.
  //
  // Commit rule: `tag.seq >= committed(tag.branch)` -- never move a branch's
  // view backwards -- NOT `tag.seq === claimed(tag.branch)` ("newest attempt
  // wins"). Two reasons:
  //
  // 1. SWR replays a branch's cached tagged result on a switch back, and
  //    that tag carries the seq claimed when it was originally fetched --
  //    older than the newest claim by then. A newest-attempt rule would fail
  //    that valid cache hit and never commit it, and when the switch back
  //    also lands inside SWR's dedupingInterval no revalidation follows
  //    either, leaving the previous branch's entries on screen indefinitely.
  //    The committed-seq rule always accepts a replayed tag.
  // 2. On remount these refs reset to empty maps while SWR's own cache
  //    (owned by the `SWRProvider` above this component) survives, so a
  //    replayed tag can carry a seq higher than anything this instance ever
  //    claimed, yet still be the newest data known for that branch.
  //
  // Trade-off: when two same-branch attempts race and the older response
  // settles second, it commits transiently before the newer overwrites it on
  // settle. An older response than what's already displayed is still
  // rejected outright; every commit site also checks the tag's branch
  // against options.branchName at settle time to keep cross-branch bleed
  // out.
  const refreshSeqRef = useRef<{ claimed: Map<string, number>; committed: Map<string, number> }>({
    claimed: new Map(),
    committed: new Map(),
  })
  const claimRefreshSeq = (branch: string): number => {
    const next = (refreshSeqRef.current.claimed.get(branch) ?? 0) + 1
    refreshSeqRef.current.claimed.set(branch, next)
    return next
  }
  const committedRefreshSeq = (branch: string): number =>
    refreshSeqRef.current.committed.get(branch) ?? 0
  // The branch currently shown, readable at SETTLE time from async closures
  // that captured an older render's `options` (refreshEntries below runs
  // across renders; its captured options.branchName goes stale the moment
  // the user switches mid-flight, which is exactly when the check matters).
  const currentBranchRef = useRef(options.branchName)
  currentBranchRef.current = options.branchName
  const sameBranchRef = useRef(options.sameBranch ?? sameSanitizedName)
  sameBranchRef.current = options.sameBranch ?? sameSanitizedName
  const urlBranchNameRef = useRef(options.urlBranchName)
  urlBranchNameRef.current = options.urlBranchName
  const urlBranchOf = (branch: string): string => urlBranchNameRef.current?.(branch) ?? branch
  // Read by the selection check, which runs only when the entries or the selection change.
  const resolvePreviewRouteRef = useRef(options.resolvePreviewRoute)
  resolvePreviewRouteRef.current = options.resolvePreviewRoute
  const recordCommittedRefreshSeq = (branch: string, seq: number): void => {
    refreshSeqRef.current.committed.set(branch, seq)
    // A commit also implies any future claim must outrank this tag, so a
    // replayed high-seq tag (remount case above) keeps ordering coherent.
    if ((refreshSeqRef.current.claimed.get(branch) ?? 0) < seq) {
      refreshSeqRef.current.claimed.set(branch, seq)
    }
  }

  // Entry create modal state
  const [createModalOpen, setCreateModalOpen] = useState(false)
  const [createModalCollection, setCreateModalCollection] = useState<EditorCollection | null>(null)
  const [createModalError, setCreateModalError] = useState<string | null>(null)
  const [createModalCreating, setCreateModalCreating] = useState(false)

  // Store the URL entry param on mount (before any effects change the URL)
  const initialUrlEntry = useRef<string | null | undefined>(undefined)
  if (initialUrlEntry.current === undefined) {
    initialUrlEntry.current = readUrlEntry()
  }
  // Set by the URL's empty `entry` or by `closeEntry`; honoured until an entry is selected or the
  // branch changes, after which a lost selection opens the home page again.
  const noEntryRequested = useRef(initialUrlEntry.current === '')
  const selectEntryPath = useCallback((path: string) => {
    selectionsByCallerRef.current += 1
    pushTargetRef.current = path
    setSelectedPath(path)
  }, [])
  // No entry open, as the URL's empty `entry` asks, where a lost selection opens the home page.
  // Replaces the history entry: it follows a delete, which Back could not undo.
  const closeEntry = useCallback((path: string, branch: string) => {
    if (selectedPathRef.current !== path || currentBranchRef.current !== branch) return
    noEntryRequested.current = true
    selectionsByCallerRef.current += 1
    setSelectedPath('')
  }, [])

  const collectionByPath = useMemo(() => {
    const map = new Map<LogicalPath, EditorCollection>()
    const walk = (collections: EditorCollection[]) => {
      for (const c of collections) {
        map.set(c.path, c)
        if (c.children) {
          walk(c.children)
        }
      }
    }
    walk(collectionsState)
    return map
  }, [collectionsState])

  // The entries keep the URL form of their fetch's time, which the listing can change since; the
  // frame keys on `src`, so its branch is the current form.
  const previewBranch = urlBranchOf(options.branchName)
  const currentEntry = useMemo(() => {
    const entry = entriesState.find((e) => e.path === selectedPath)
    const previewSrc =
      entry?.previewSrc && previewBranch
        ? withPreviewBranch(entry.previewSrc, previewBranch)
        : entry?.previewSrc
    return entry && previewSrc !== entry.previewSrc ? { ...entry, previewSrc } : entry
  }, [entriesState, selectedPath, previewBranch])

  // Slugs already used within the collection currently open in the create
  // modal. Collision is keyed on collectionPath + slug only (not entryType):
  // ContentStore resolves an existing entry by slug alone within a
  // collection, regardless of which entry type the create form has selected.
  const createModalExistingSlugs = useMemo(() => {
    if (!createModalCollection) return new Set<string>()
    return new Set(
      entriesState
        .filter((e) => e.collectionPath === createModalCollection.path && e.slug)
        .map((e) => e.slug as string),
    )
  }, [entriesState, createModalCollection])

  // The read both entry paths share; returns the raw payload so `loadEntry` can take its version.
  const readEntryPayload = async (entry: EditorEntry, requestBranch: string) => {
    if (!entry.collectionPath) {
      throw new Error('Entry missing collectionPath')
    }
    // Build path from collectionPath and slug (if it's a collection entry)
    const path = entry.slug ? `${entry.collectionPath}/${entry.slug}` : entry.collectionPath
    const result = await apiClient.content.read({
      branch: requestBranch,
      path,
    })
    if (!result.ok) {
      if (result.code === SCHEMA_UNAVAILABLE_CODE)
        throw new EntrySchemaUnavailableError(result.error)
      throw new Error(`Load failed: ${result.status}${result.error ? ` — ${result.error}` : ''}`)
    }
    return result.data
  }

  const loadEntry = async (entry: EditorEntry, isCurrent: () => boolean = () => true) => {
    // Pin the branch this request targets: if the user switches branches
    // while the read is in flight, the token must be recorded under the
    // branch that actually served it, not the current one.
    const requestBranch = options.branchName
    const data = await readEntryPayload(entry, requestBranch)
    // Capture OCC version token for next save
    if (entry.contentId && typeof data?.version === 'number' && isCurrent()) {
      const key = versionKey(requestBranch, entry.contentId)
      entryVersionsRef.current.set(key, data.version)
      storedEntriesRef.current.set(key, storedEntryOf(data))
    }
    if (isCurrent()) noteOverLimit(requestBranch, entry.contentId, data?.referencesOverLimit)
    return normalizeContentPayload(data, entry.schema)
  }

  // The same read as `loadEntry`, minus the token capture. A value read this way can be
  // compared against but never saved against: only `loadEntry` makes an entry saveable.
  const readEntryValue = async (entry: EditorEntry) =>
    normalizeContentPayload(await readEntryPayload(entry, options.branchName), entry.schema)

  // Read side of the same branch-qualified token map `saveEntry` writes/reads.
  // Deliberately keyed off the CURRENT branch (not a pinned one): callers use
  // it to reason about the entry they are looking at right now.
  const getEntryVersion = (contentId: string): number | undefined =>
    entryVersionsRef.current.get(versionKey(options.branchName, contentId))

  const adoptEntryVersion = (contentId: string, version: number): void => {
    entryVersionsRef.current.set(versionKey(options.branchName, contentId), version)
  }

  const saveEntry = async (entry: EditorEntry, value: FormValue) => {
    if (!entry.collectionPath) {
      throw new Error('Entry missing collectionPath')
    }
    // Pin the branch this save targets (same rationale as loadEntry): the
    // token lookup and the write must agree on the branch even if a switch
    // lands mid-flight.
    const requestBranch = options.branchName
    // Build path from collectionPath and slug (if it's a collection entry)
    const path = entry.slug ? `${entry.collectionPath}/${entry.slug}` : entry.collectionPath
    const writeParams: { branch: string; path: string; entryType?: string } = {
      branch: requestBranch,
      path,
    }
    if (entry.entryType) writeParams.entryType = entry.entryType
    const expectedVersion = entryVersionsRef.current.get(versionKey(requestBranch, entry.contentId))
    // Every entry saved here already exists (creates go through handleCreateModalSubmit), so
    // no token means this entry was never successfully read on this branch and nothing could check the save
    // against other editors' work. Refused as a conflict; the server refuses it too.
    if (expectedVersion === undefined) {
      throw new SaveApiError(
        409,
        "This entry hasn't finished loading, so it can't be saved yet. Reload it and try again (your unsaved edits will be lost).",
      )
    }
    const payload = writePayloadOf(
      entry,
      value,
      storedEntriesRef.current.get(versionKey(requestBranch, entry.contentId)),
    )
    const resolving = options.conflictResolutions?.pending(requestBranch, entry.contentId) ?? []
    const writeBody: WriteContentBody = {
      ...(payload as unknown as WriteContentBody),
      expectedVersion,
      ...(resolving.length > 0 && { resolvedConflicts: resolving }),
    }
    const result = await apiClient.content.write(writeParams, writeBody)
    if (isGatewayFailure(result)) throw new UnansweredError()
    if (!result.ok)
      throw new SaveApiError(result.status, result.error, result.fieldErrors, result.code)
    if (resolving.length > 0) {
      options.conflictResolutions?.onSaved(
        requestBranch,
        entry.contentId,
        resolving,
        result.data?.resolvedConflicts ?? [],
      )
    }
    // Update stored version token from write response
    if (typeof result.data?.version === 'number') {
      const key = versionKey(requestBranch, entry.contentId)
      entryVersionsRef.current.set(key, result.data.version)
      storedEntriesRef.current.set(key, storedEntryOf(result.data))
    }
    noteOverLimit(requestBranch, entry.contentId, result.data?.referencesOverLimit)
    // Warning-level issues from the adopter's validateEntry hook: saved, but surface them
    const validationWarnings = result.data?.validationWarnings
    if (mountedRef.current && validationWarnings && validationWarnings.length > 0) {
      notifications.show({
        // Stable per-entry id: the underlying condition (e.g. an unknown
        // schema key) is typically permanent until a developer edits the
        // schema, so every save on this entry re-fires this notification.
        // Mantine treats a missing `id` as "always append" -- without one,
        // five saves left five identical sticky (autoClose: false) toasts
        // stacked on screen. A stable id makes each subsequent call REPLACE
        // the prior toast in place instead.
        id: `save-warnings-${entry.contentId}`,
        title: 'Saved with warnings',
        // '; '-joined: the notification collapses newlines, so '\n' would run the
        // issues together (matches the '; ' join the save-rejection path uses).
        message: validationWarnings
          .map((issue) =>
            issue.fieldPath ? `${issue.fieldPath}: ${issue.message}` : issue.message,
          )
          .join('; '),
        color: 'yellow',
        autoClose: false,
        withCloseButton: true,
      })
    }
    return normalizeContentPayload(result.data, entry.schema)
  }

  // The branch's entries as the server lists them now, without replacing the list on screen.
  const listEntriesUncommitted = async (branch: string): Promise<EditorEntry[]> =>
    (
      await fetchEntriesAndSchema(apiClient, branch, {
        resolvePreviewSrc: options.resolvePreviewSrc,
      })
    ).entries

  // Commits a fresh list and opens what `pick` finds (returned either way), unless the user was
  // off `fromPath` or chose another entry or branch since. Not judged after the refresh, which
  // moves the selection off a vanished `fromPath` on its own.
  const refreshAndOpen = async (
    branch: string,
    fromPath: string,
    pick: (e: EditorEntry) => boolean,
  ): Promise<EditorEntry | undefined> => {
    const stillOnIt = selectedPathRef.current === fromPath
    const selections = selectionsByCallerRef.current
    const found = (await refreshEntries(branch)).find(pick)
    if (!found || branch !== currentBranchRef.current) return undefined
    if (stillOnIt && selections === selectionsByCallerRef.current) setSelectedPath(found.path)
    return found
  }

  const followMovedEntry = async (entry: EditorEntry): Promise<EditorEntry | undefined> => {
    const branch = options.branchName
    const movedHere = (e: EditorEntry) => e.contentId === entry.contentId && e.path !== entry.path
    if (!(await listEntriesUncommitted(branch)).some(movedHere)) return undefined
    return refreshAndOpen(branch, entry.path, movedHere)
  }

  // After a create that landed, a failed refresh is "not listed yet", never a failed create.
  const openCreated = (branch: string, fromPath: string, pick: (e: EditorEntry) => boolean) =>
    refreshAndOpen(branch, fromPath, pick).catch((err: unknown) => {
      console.error(err)
      return undefined
    })

  const recreateEntry = async (
    entry: EditorEntry,
    value: FormValue,
  ): Promise<EditorEntry | undefined> => {
    if (!entry.collectionPath) {
      throw new Error('Entry missing collectionPath')
    }
    const branch = options.branchName
    const path = entry.slug ? `${entry.collectionPath}/${entry.slug}` : entry.collectionPath
    const writeParams: { branch: string; path: string; entryType?: string } = { branch, path }
    if (entry.entryType) writeParams.entryType = entry.entryType
    const stored = storedEntriesRef.current.get(versionKey(branch, entry.contentId))
    // The new entry, not the gone one a lagging list may still show at that path.
    const createdHere = (e: EditorEntry) => e.path === entry.path && e.contentId !== entry.contentId
    let result: Awaited<ReturnType<typeof apiClient.content.write>>
    try {
      result = await apiClient.content.write(writeParams, {
        ...(writePayloadOf(entry, value, stored, {
          creating: true,
        }) as unknown as WriteContentBody),
        expectedVersion: null,
      })
      if (isGatewayFailure(result)) throw new UnansweredError()
    } catch (err) {
      // An unanswered create may have landed: if the list now has a new entry at the path, it did.
      if (!isUnanswered(err)) throw err
      const listed = await listEntriesUncommitted(branch).catch(() => [])
      if (!listed.some(createdHere)) throw err
      const landed = await openCreated(branch, entry.path, createdHere)
      // No answer, so no version: read it, as a draft moved onto the entry needs it as its base.
      if (landed) await loadEntry(landed).catch(console.error)
      return landed
    }
    if (!result.ok)
      throw new SaveApiError(result.status, result.error, result.fieldErrors, result.code)
    const created = await openCreated(branch, entry.path, createdHere)
    if (created && typeof result.data?.version === 'number') {
      entryVersionsRef.current.set(versionKey(branch, created.contentId), result.data.version)
    }
    return created
  }

  // Explicit reload: always issues a fresh, independent fetch (never
  // deduped/coalesced against an in-flight automatic load) so callers that
  // just mutated content (save, create, rename, schema change) are
  // guaranteed to see their own write reflected. Seq-guarded per the
  // refreshSeqRef doc comment above; also warms the SWR cache for `branch`
  // so a later automatic re-fetch of the same key (e.g. switching away and
  // back) can reuse it instead of refetching.
  const refreshContent = async (
    branch: string = options.branchName,
    { withChanges = true }: RefreshOptions = {},
  ): Promise<{ entries: EditorEntry[]; collections: EditorCollection[] }> => {
    if (!branch) return { entries: [], collections: [] }
    if (withChanges) options.onContentRefresh?.(branch)
    const seq = claimRefreshSeq(branch)
    const fetched = await fetchEntriesAndSchema(apiClient, branch, {
      resolvePreviewSrc: options.resolvePreviewSrc,
    })
    if (seq >= committedRefreshSeq(branch)) {
      // Warm the SWR cache for this branch (it's this branch's own slot, so
      // a later switch back can replay it), but only commit component state
      // when the user is still ON this branch at settle time -- with
      // per-branch seqs, a branch switch no longer advances the old
      // branch's counter, so this check is what stops a late refresh of the
      // switched-away branch from overwriting the new branch's view.
      void globalMutate(entriesKey(branch), { fetched, seq, branch }, { revalidate: false })
      if (branch === currentBranchRef.current) {
        recordCommittedRefreshSeq(branch, seq)
        setView({ branch, ...fetched })
      }
    }
    return fetched
  }

  const refreshEntries = async (
    branch: string = options.branchName,
    refresh?: RefreshOptions,
  ): Promise<EditorEntry[]> => (await refreshContent(branch, refresh)).entries

  const handleCreateEntry = async (collectionPath: LogicalPath, _?: string) => {
    const col = collectionByPath.get(collectionPath)
    if (!col || col.type === 'entry') {
      return
    }

    setCreateModalCollection(col)
    setCreateModalError(null)
    setCreateModalOpen(true)
  }

  const handleCreateModalSubmit = async (slug: string, entryTypeName: string, title?: string) => {
    if (!createModalCollection) return

    setCreateModalCreating(true)
    setCreateModalError(null)

    try {
      const selectedType = createModalCollection.entryTypes?.find((et) => et.name === entryTypeName)
      const format = selectedType?.format || createModalCollection.format

      // expectedVersion: null is the create-intent signal the server
      // enforces authoritatively (see content-store.ts's write() OCC block
      // and api/content.ts's writeContentHandler) -- "this slug must not
      // already exist yet". The client always sends create intent here,
      // never a blind update, so a same-slug create cannot silently
      // overwrite existing content.
      const data =
        title && selectedType?.titleField ? withTitleAtPath(selectedType.titleField, title) : {}
      const payload = isDataOnlyFormat(format)
        ? { format: format as 'json' | 'yaml', data, expectedVersion: null }
        : { format, data, body: '', expectedVersion: null }

      // Use collection path (e.g., "content/posts") not name (e.g., "posts")
      const path = `${createModalCollection.path}/${slug}`
      const result = await apiClient.content.write(
        {
          branch: options.branchName,
          path,
          entryType: entryTypeName,
        },
        payload as unknown as WriteContentBody,
      )

      if (isGatewayFailure(result)) throw new UnansweredError()
      if (!result.ok) {
        const errorMsg = 'error' in result ? result.error : `Create failed: ${result.status}`
        throw new Error(errorMsg)
      }

      const refreshed = await refreshEntries()
      notifications.show({ message: 'Created new entry', color: 'green' })

      // Explicitly navigate to the newly created entry.
      // We find it by matching collectionPath + slug rather than comparing entry
      // counts, which avoids stale-closure race conditions where entriesState is
      // still empty when this function runs (slow server / cold start).
      const createdEntry = refreshed.find(
        (e) => e.collectionPath === createModalCollection.path && e.slug === slug,
      )
      if (createdEntry) {
        pushTargetRef.current = createdEntry.path
        setSelectedPath(createdEntry.path)
      } else {
        console.warn(
          `[useEntryManager] Could not navigate to newly created entry: ` +
            `collection=${createModalCollection.path} slug=${slug}`,
        )
      }
      setCreateModalOpen(false)
      setCreateModalCollection(null)
    } catch (err) {
      console.error(err)
      const errorMessage = err instanceof Error ? err.message : 'Create failed'
      setCreateModalError(errorMessage)
      // An unanswered create may have landed; the content tree then shows it.
      if (isUnanswered(err)) void refreshEntries().catch(console.error)
    } finally {
      setCreateModalCreating(false)
    }
  }

  const closeCreateModal = () => {
    setCreateModalOpen(false)
    setCreateModalCollection(null)
    setCreateModalError(null)
    setCreateModalCreating(false)
  }

  const renameEntry = async (path: string, newSlug: string): Promise<void> => {
    const renaming = entriesState.find((e) => e.path === path)
    const contentId = renaming?.contentId
    const label = renaming?.label ?? path
    // As `refreshAndOpen`: the new path opens only if the user is still on the entry and branch.
    const branch = options.branchName
    const stillOnIt = selectedPathRef.current === path
    const selections = selectionsByCallerRef.current
    // The rename landed whatever the refresh does. The new path is selected only once the list
    // holds it: before that, the selection check would find it missing and open the home page.
    const landed = async (newPath: string | undefined) => {
      const listed = await refreshEntries().catch((err: unknown) => {
        console.error(err)
        return null
      })
      if (
        newPath &&
        listed?.some((e) => e.path === newPath) &&
        stillOnIt &&
        selections === selectionsByCallerRef.current &&
        branch === currentBranchRef.current
      ) {
        setSelectedPath(newPath)
      }
      notifications.show({ message: 'Entry renamed', color: 'green' })
    }
    options.setBusy(true)
    try {
      const result = await apiClient.content.renameEntry(
        {
          branch: options.branchName,
          path,
        },
        { newSlug },
      )
      if (isGatewayFailure(result)) throw new UnansweredError()
      if (!result.ok) {
        const errorMsg = 'error' in result ? result.error : `Rename failed: ${result.status}`
        throw new Error(errorMsg)
      }
      await landed(result.data?.newPath)
    } catch (err) {
      console.error(err)
      if (!isUnanswered(err)) throw err
      // Re-listed by content ID, under the new slug it landed. Still at the old path proves
      // nothing: past the client's deadline the server may still be working.
      const listed = await listEntriesUncommitted(options.branchName).catch(() => null)
      const now = contentId ? listed?.find((e) => e.contentId === contentId) : undefined
      if (now && now.path !== path && now.slug === newSlug) {
        await landed(now.path)
        return
      }
      void refreshEntries().catch(console.error)
      throw new MayHaveLandedError(
        `Changing the URL of "${label}" may have gone through even though the server didn't answer. Check the "Content" panel before trying again.`,
      )
    } finally {
      options.setBusy(false)
    }
  }

  // Clear selection when branch changes (reactive pattern). Data loading
  // itself is handled below by the SWR-backed fetch -- this effect only
  // owns the "clear stale selection" side effect.
  // The shown branch's URL form, refreshed while it stays shown: a full name can be another
  // branch's short name, and only the URL form says which branch it is against a later listing.
  const shownBranchRef = useRef({ name: options.branchName, url: urlBranchOf(options.branchName) })
  if (shownBranchRef.current.name === options.branchName) {
    shownBranchRef.current.url = urlBranchOf(options.branchName)
  }
  useEffect(() => {
    if (!options.branchName) return
    const previous = shownBranchRef.current.url
    shownBranchRef.current = { name: options.branchName, url: urlBranchOf(options.branchName) }
    // On initial mount, preserve the initial selection from URL
    // On a later switch to another branch, clear selection
    if (isInitialMount.current) {
      isInitialMount.current = false
    } else if (!sameBranchRef.current(previous, options.branchName)) {
      const restored = entryAfterBranchChangeRef.current
      entryAfterBranchChangeRef.current = undefined
      const entry =
        restored && sameBranchRef.current(restored.branch, options.branchName)
          ? restored.entry
          : undefined
      noEntryRequested.current = entry === ''
      setSelectedPath(entry ?? '')
      if (entry !== undefined) {
        restoredPathRef.current = entry
        setNavigatorOpen(entry === '')
        onHistoryRestoreRef.current?.()
      }
      // Bound version-map growth across switches. Correctness no longer
      // depends on this clear: tokens are keyed by `${branch}:${contentId}`
      // (see entryVersionsRef), so a late response from the previous branch
      // can't poison the new branch's saves even if it lands after this.
      entryVersionsRef.current.clear()
      storedEntriesRef.current.clear()
    }
  }, [options.branchName])

  // Automatic schema + entries load, keyed per branch. SWR dedupes
  // concurrent mounts of the same key (e.g. React Strict Mode's double
  // effect invoke) into a single request. `entriesSwrKey` is null when
  // there's no branch yet, which pauses fetching entirely.
  //
  // The fetcher tags its result with a `refreshSeqRef` token the moment the
  // underlying request actually starts, so this automatic load and any
  // explicit `refreshEntries()` call race-guard against EACH OTHER through
  // the same shared counter (see the doc comment on refreshSeqRef above) --
  // not just against other automatic loads.
  const entriesSwrKey = options.branchName ? entriesKey(options.branchName) : null
  const {
    data: taggedEntries,
    error: entriesError,
    isLoading: entriesIsLoading,
    isValidating: entriesIsValidating,
  } = useSWR(entriesSwrKey, () => {
    // Claim the seq token synchronously, the instant the underlying request
    // actually starts -- matching how the explicit refreshEntries() path
    // claims it (before its first await) -- so races between the two are
    // ordered by when each attempt STARTED, not by unrelated differences in
    // how many microtask hops SWR's own dispatch machinery adds before the
    // fetcher body runs.
    const branch = options.branchName
    const seq = claimRefreshSeq(branch)
    return fetchEntriesAndSchema(apiClient, branch, {
      resolvePreviewSrc: options.resolvePreviewSrc,
    }).then((fetched) => ({ fetched, seq, branch }))
  })

  // Commit the current branch's tagged data -- both fresh settles AND SWR
  // cache replays on a switch back to an earlier-visited branch (the
  // effect re-runs on options.branchName so the replayed tag, whose object
  // identity didn't change, still gets (re)committed). The seq comparison is
  // the per-branch committed-seq rule -- see refreshSeqRef's doc comment for
  // why it is not "newest claim wins" and why a global counter broke cached
  // replays. The branch check keeps a tag from ever committing under a
  // different branch's view.
  useEffect(() => {
    if (!taggedEntries) return
    if (taggedEntries.branch !== options.branchName) return
    if (taggedEntries.seq < committedRefreshSeq(taggedEntries.branch)) {
      // The cached tag for the CURRENT branch is older than what this
      // instance already displayed for it (e.g. a slow automatic load's
      // settle overwrote the SWR slot after a newer explicit refresh
      // committed). State already shows newer data, so don't regress it --
      // but the SWR slot is stale now, so ask for a revalidation; inside
      // the dedupingInterval nothing else would refresh this key.
      void globalMutate(entriesKey(taggedEntries.branch))
      return
    }
    recordCommittedRefreshSeq(taggedEntries.branch, taggedEntries.seq)
    setView({ branch: taggedEntries.branch, ...taggedEntries.fetched })
    // Deps: only the tag and the current branch matter; the seq helpers and
    // globalMutate are stable. (This file is plain .ts, so the
    // react-hooks/exhaustive-deps rule isn't active here anyway -- same note
    // as useCommentSystem.ts.)
  }, [taggedEntries, options.branchName])

  // Mirrors the automatic load's in-flight state onto the shared busy flag.
  // Explicit refreshEntries() calls intentionally do NOT toggle this (they
  // never did, pre-SWR) -- callers that need a busy indicator around an
  // explicit refresh (e.g. renameEntry) already bracket setBusy themselves.
  useEffect(() => {
    options.setBusy(entriesIsValidating)
  }, [entriesIsValidating, options.setBusy])

  // True while the current branch's entries are not yet on screen. Lets the empty editor pane
  // show "Loading…" instead of briefly flashing "Select an item…". Each branch has its own SWR
  // cache slot, so this is naturally per-branch.
  //
  // `!isCurrentBranchView` is part of the condition, not just `isLoading`: SWR reports
  // `isLoading: false` whenever ANY cached data exists for the key, and the committed record
  // can also lag a settled fetch by a render. Without it there would be a window that is
  // simultaneously "showing nothing" and "not loading".
  //
  // `!entriesError` is what keeps that window from becoming permanent. The provider sets
  // `shouldRetryOnError: false`, so a failed load never resolves on its own: the stamp would
  // never match, and the pane would sit at "Loading content…" forever with no retry
  // affordance. On error we fall through to the normal empty state, and the effect below
  // says what happened.
  const entriesInitializing =
    Boolean(options.branchName) && !entriesError && (entriesIsLoading || !isCurrentBranchView)

  // Surface a failed automatic load. The pre-SWR code showed a notification and logged once
  // per failure; the SWR migration dropped that, and since `shouldRetryOnError` is false the
  // failure is terminal until something else revalidates the key -- so without this the editor
  // would just show an empty content tree with no explanation. Keyed by branch (switching
  // branches can report a fresh failure) and cleared whenever there's no error, so returning
  // to a branch that fails again still reports.
  const notifiedErrorBranchRef = useRef<string | null>(null)
  useEffect(() => {
    if (!entriesError || !options.branchName || options.branchBarState === 'not-available') {
      if (notifiedErrorBranchRef.current !== null) notifications.hide(ENTRIES_LOAD_FAILED_TOAST_ID)
      notifiedErrorBranchRef.current = null
      return
    }
    if (options.branchBarState === 'loading') return
    if (notifiedErrorBranchRef.current === options.branchName) return
    const branch = options.branchName
    notifiedErrorBranchRef.current = branch
    console.error(entriesError)
    // A shown toast with this id ignores `show`, so another branch's would keep its Retry.
    notifications.hide(ENTRIES_LOAD_FAILED_TOAST_ID)
    notifications.show({
      id: ENTRIES_LOAD_FAILED_TOAST_ID,
      title: 'Could not load content',
      // A timeout's message is written for people; any other is a diagnostic, kept for Details.
      message: createElement(RetryToastMessage, {
        message: isApiTimeoutError(entriesError)
          ? entriesError.message
          : "The editor couldn't fetch this branch's entries.",
        details: isApiTimeoutError(entriesError) ? undefined : getErrorMessage(entriesError),
        onRetry: () => {
          notifications.hide(ENTRIES_LOAD_FAILED_TOAST_ID)
          notifiedErrorBranchRef.current = null
          void globalMutate(entriesKey(branch))
        },
      }),
      color: 'red',
      autoClose: false,
    })
  }, [entriesError, options.branchName, options.branchBarState])

  // Validate selected entry when entries change
  useEffect(() => {
    if (selectedPath) noEntryRequested.current = false
    // Skip validation if entries haven't loaded yet
    if (entriesState.length === 0) return

    // On first load with entries, sync from URL if we haven't already
    if (!hasSyncedFromUrl.current) {
      hasSyncedFromUrl.current = true
      // If there's an entry in the URL that exists in entries, select it
      if (initialUrlEntry.current && entriesState.find((e) => e.path === initialUrlEntry.current)) {
        setSelectedPath(initialUrlEntry.current!)
        return
      }
    }

    const restored = restoredPathRef.current === selectedPath
    if (restored) restoredPathRef.current = null

    // If the selected entry exists, keep it
    if (entriesState.find((e) => e.path === selectedPath)) return

    if (selectedPath === '' && noEntryRequested.current) return

    if (restored && selectedPath) {
      notifications.show({ message: RESTORED_ENTRY_GONE_MESSAGE, color: 'blue' })
    }
    setSelectedPath(resolveHomeEntry(entriesState, resolvePreviewRouteRef.current)?.path ?? '')
  }, [entriesState, selectedPath])

  // Update URL when selection changes (skip until URL sync has happened)
  useEffect(() => {
    if (typeof window === 'undefined') return
    // Pushed only once listed: a path the check above replaces would leave a stale entry behind.
    const push =
      pushTargetRef.current === selectedPath && entriesState.some((e) => e.path === selectedPath)
    pushTargetRef.current = null
    // Don't update URL until we've synced from it first
    if (!hasSyncedFromUrl.current) return
    if (window.location.pathname !== editorPathRef.current) return
    writeEditorUrl(
      entryUrl(selectedPath, noEntryRequested.current, urlBranchOf(currentBranchRef.current)),
      push,
    )
  }, [selectedPath])

  const entriesRef = useRef(entriesState)
  entriesRef.current = entriesState
  const switchBranchRef = useRef(options.switchBranch)
  switchBranchRef.current = options.switchBranch
  // Back and Forward open the entry their URL names, without a reload.
  useEffect(() => {
    if (typeof window === 'undefined') return
    markEditorHistoryStart()
    const restore = () => {
      const moved = recordHistoryMove()
      if (moved === null || window.location.pathname !== editorPathRef.current) return
      historyMovesRef.current += 1
      entryAfterBranchChangeRef.current = undefined
      const params = new URLSearchParams(window.location.search)
      const entry = params.get('entry')
      const branch = params.get('branch')
      const current = currentBranchRef.current
      if (branch && !sameBranchRef.current(branch, current)) {
        const move = historyMovesRef.current
        const stay = () => {
          if (move !== historyMovesRef.current) return
          if (moved) undoHistoryMove(moved)
          else {
            const url = entryUrl(
              selectedPathRef.current,
              noEntryRequested.current,
              urlBranchOf(currentBranchRef.current),
            )
            writeEditorUrl(url, false)
          }
        }
        const switchBranch = switchBranchRef.current
        if (!switchBranch) {
          stay()
          return
        }
        entryAfterBranchChangeRef.current = { branch, entry }
        if (!hasSyncedFromUrl.current) initialUrlEntry.current = entry
        switchBranch(branch, () => move !== historyMovesRef.current).catch(() => {
          if (move === historyMovesRef.current) entryAfterBranchChangeRef.current = undefined
          stay()
        })
        return
      }
      // A Back is a selection, so a rename, move or re-create landing afterwards leaves it open.
      selectionsByCallerRef.current += 1
      noEntryRequested.current = entry === ''
      setNavigatorOpen(entry === '')
      if (!hasSyncedFromUrl.current) {
        initialUrlEntry.current = entry
        setSelectedPath(entry ?? '')
        return
      }
      const target =
        entry ?? resolveHomeEntry(entriesRef.current, resolvePreviewRouteRef.current)?.path ?? ''
      if (target === selectedPathRef.current) return
      restoredPathRef.current = target
      // A path no longer listed falls back to the home page, through the selection check above.
      setSelectedPath(target)
      onHistoryRestoreRef.current?.()
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])

  return {
    selectedPath,
    setSelectedPath: selectEntryPath,
    closeEntry,
    entries: entriesState,
    setEntries,
    collections: collectionsState,
    currentEntry,
    availableSchemas,
    entriesInitializing,
    entriesLoadFailed: Boolean(options.branchName) && Boolean(entriesError),
    navigatorOpen,
    setNavigatorOpen,
    refreshEntries,
    refreshContent,
    handleCreateEntry,
    renameEntry,
    loadEntry,
    readEntryValue,
    saveEntry,
    getEntryVersion,
    isOverReferenceLimit: (contentId) => overLimit.has(versionKey(options.branchName, contentId)),
    adoptEntryVersion,
    followMovedEntry,
    recreateEntry,
    collectionByPath: collectionByPath,
    createModalOpen,
    createModalCollection,
    createModalError,
    createModalCreating,
    createModalExistingSlugs,
    handleCreateModalSubmit,
    closeCreateModal,
  }
}
