'use client'

import React, { useEffect, useLayoutEffect, useMemo, useState, useRef } from 'react'

import {
  ActionIcon,
  Alert,
  Box,
  Button,
  Center,
  Menu,
  Paper,
  Skeleton,
  Stack,
  Text,
  Tooltip,
  VisuallyHidden,
  useTree,
} from '@mantine/core'
import {
  IconChevronDown,
  IconChevronUp,
  IconDots,
  IconFolderPlus,
  IconPlus,
} from '@tabler/icons-react'
import { useHotkeys, useMediaQuery } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'

type TreeController = ReturnType<typeof useTree>

const noop = (): void => {}
const NO_PREVIEW = 'No preview for this entry.'

import type {
  ContentFormat,
  EditorPreviewConfig,
  EntrySchema,
  EntryTypeUnavailable,
  MdxAllowlist,
} from '../config'
import {
  EntryNavigator,
  type ContentPanelReveal,
  type EntryFilter,
  type EntryNavCollection,
} from './EntryNavigator'
import type { CustomFieldRenderers, FormValue } from './FormRenderer'
import { FormRenderer } from './FormRenderer'
import { PreviewPane } from './PreviewPane'
import { displayPreviewPath, previewPageKey } from './preview-path'
import { showPreviewLinkOutcome } from './components/PreviewLinkToast'
import type { OperatingMode } from '../operating-mode'
import { clientOperatingStrategy } from '../operating-mode/client'
import { EditorShell } from './shell/EditorShell'
import { FORM_PANE_ID, PaneLayout } from './shell/PaneLayout'
import { SidePanelHost } from './shell/SidePanelHost'
import { CanopyCMSProvider, type CanopyThemeOptions } from './theme'
import { BranchManager, getBranchPermissions, type BranchSummary } from './BranchManager'
import { ShareBranchDialog } from './sharing/ShareBranchDialog'
import { BranchCreatedToast } from './sharing/BranchCreatedToast'
import { canShareBranch } from './sharing/sharing-mode'
import { createdSummary } from './sharing/created-branch'
import { CREATED_BRANCH_GRACE_MS } from './hooks/useBranchManager'
import { useBaseUpdate } from './hooks/useBaseUpdate'
import { BaseUpdateNotice } from './components/BaseUpdateNotice'
import {
  WAITING_NOTICE,
  WAITING_SUBMIT_REASON,
  getLatestChangesTooltip,
  type BaseUpdateControl,
  type BaseUpdateWait,
} from './base-update-wait'
import { BranchesDrawer } from './components/BranchesDrawer'
import { CommentsPanel } from './CommentsPanel'
import { GroupManager } from './GroupManager'
import { PermissionManager } from './PermissionManager'
import { SystemHealthPanel } from './admin/SystemHealthPanel'
// Import directly from helpers to avoid server-only code in authorization barrel
import { isAdmin, isPrivileged, isReviewer } from '../authorization/helpers'
import { reviewRoleOf } from '../authorization/review-role'
import { fieldBreadcrumb } from './field-breadcrumb'
import type { CommentThread } from '../comment-store'
import {
  buildPreviewRoute,
  buildPreviewSrc,
  isPreviewOn,
  buildCollectionLabels,
  entryStatusLabel,
  entryTypeLabel,
  buildBreadcrumbSegments,
  entryNameSource,
} from './editor-utils'
import {
  useEditorLayout,
  useDraftManager,
  useEntryManager,
  useGroupManager,
  usePermissionManager,
  useCommentSystem,
  useBranchManager,
  useUserContext,
  useSchemaManager,
} from './hooks'
import { useBranchActions } from './hooks/useBranchActions'
import { branchAddress, displayBranchName } from './branch-names'
import { useBranchChangesData, useEntryChangeData } from './hooks/useBranchChangesData'
import { useBranchConflictsData, useEntryConflictData } from './hooks/useConflictsData'
import { useConflictChoices } from './hooks/useConflictChoices'
import { openConfirm } from './utils/confirm-modal'
import { canopyPathOf } from './undo-change'
import type { EntryConflictChoice, MergeConflictListItem } from '../api/merge-conflicts'
import type { FieldConflict } from './conflict-cards'
import { placeOf } from './conflict-choices'
import type { EntryChoiceRefusal } from './components/ConflictsGroup'
import { entryConflictNotice } from './conflict-notice'
import type {
  EntryChangesSubject,
  EntryChangesUndo,
  RestoreRefusal,
} from './components/EntryChangesDrawer'
import { LazyEntryChangesDrawer } from './components/LazyEntryChangesDrawer'
import type { BranchChangeEntry } from '../api/branch-changes'
import type { UnsavedSummary } from './hooks/useDraftManager'
import type { StampedEntry } from '../stamp-on-publish'
import {
  CONTENT_PANEL_WIDTH_MAX,
  CONTENT_PANEL_WIDTH_MIN,
  editorLayoutStorageKey,
} from './hooks/useEditorLayout'
import { EntrySchemaUnavailableError } from './hooks/useEntryManager'
import { useEntryLinkResolution } from './hooks/useEntryLinkResolution'
import { useReferenceResolution } from './hooks/useReferenceResolution'
import { usePreviewMarks } from './hooks/usePreviewMarks'
import { branchBarStatus, describeBranchLock } from './branch-lock'
import { EDITOR_ACTIONS, NO_EDIT_ACCESS_REASON } from './copy'
import { EditorHeader, EditorRail, EntryHeader } from './components'
import { showSaveAllResult } from './components/SaveAllResult'
import { RenameEntryModal } from './components/RenameEntryModal'
import { focusIfIdle, focusIsIdle, rememberOpener, returnTarget } from './utils/focus-return'
import { modKeyLabel } from './platform'
import { EntryCreateModal, type EntryType } from './components/EntryCreateModal'
import { ConfirmDeleteModal } from './components/ConfirmDeleteModal'
import { ReferencedByList, referencedDeleteMessage } from './components/ReferencedByList'
import type { EntryReferencedBy } from '../api/entries'
import { NoEditPermissionNotice } from './components/NoEditPermissionNotice'
import { BranchNotAvailableNotice } from './components/BranchNotAvailableNotice'
import { BranchesLoadFailedNotice } from './components/BranchesLoadFailedNotice'
import { ReadOnlyDraftNotice } from './components/ReadOnlyDraftNotice'
import { ReferenceLimitNotice } from './components/ReferenceLimitNotice'
import { UnavailableEntryNotice } from './components/UnavailableEntryNotice'
import { unavailableSchemaRefs } from './unavailable-entry-type'
import { EditorCrashBoundary } from './components/EditorCrashScreen'
import {
  CollectionEditor,
  type ExistingCollection,
  type ExistingEntryType,
  type RestoredCollectionInput,
} from './schema-editor'
import { collectionDraftLanded, type CollectionDraft } from './schema-editor/collection-draft'
import { hideCollectionOutcomeUnknown } from './hooks/useSchemaManager'
import type { LogicalPath, ContentId } from '../paths/types'
import {
  AssetContextProvider,
  SiteMdxAllowContext,
  authenticatedAssetBase,
  useApiClient,
} from './context'
import { EntryLinkContext, type EntryLinkOption } from './fields/entry-link'
import { MediaLibrary } from './media/MediaLibrary'
import {
  removalAnchors,
  restoreRemoval,
  movedThreadsNote,
  openThreadsWithin,
  restoredFieldPath,
  type FieldRemoval,
} from './undo-removal'
import { formatCanopyPath } from './canopy-path'
import { itemKeysOnPath, resolveThreadPath, withItemKeys } from '../item-keys'
import {
  ENTRY_NOT_LOADED_COMMENT_MESSAGE,
  NEW_ITEM_COMMENT_MESSAGE,
} from './comments/item-anchor-copy'
import { findFieldTarget, focusFieldTarget } from './field-target'
import { PreviewFollowContext, usePreviewFollow } from './hooks/usePreviewFollow'
import { UndoToastMessage } from './components/UndoToastMessage'
import { getNotificationDuration } from './utils/env'
import { MayHaveLandedError, isGatewayFailure, isUnanswered } from './unanswered'
import type { ReleaseOutcome } from './components/ReleaseHoldButton'
import { releaseConflictsHold } from './release-hold'

export interface EditorEntry {
  path: LogicalPath // Logical path (no IDs/extensions)
  contentId: ContentId // 12-char content ID (required - used for draft keying)
  /** What the editor calls the entry: its title, or a labelled singleton's type label. */
  label: string
  /** The entry's title, kept where `label` is a singleton's type label: link text and search use it. */
  title?: string
  status?: string
  schema: EntrySchema
  previewSrc?: string
  collectionPath?: LogicalPath
  collectionName?: string
  slug?: string
  format?: ContentFormat
  entryType?: string // Entry type name (e.g. 'post', 'settings') — used when saving to collections with multiple types
  type?: 'entry'
  canEdit?: boolean
  /** Set when the entry's type has no schema in the running code; `schema` is then empty. */
  unavailable?: EntryTypeUnavailable
}

/**
 * Summary of an entry type for UI display.
 * Contains just enough info to show type picker and create entries.
 */
export interface EditorEntryType {
  name: string
  label?: string
  format: ContentFormat
  default?: boolean
  maxItems?: number
  /** Set when the type has no schema in the running code; it cannot be created or edited. */
  unavailable?: EntryTypeUnavailable
  /** Data path of the field that titles an entry of this type; the create form asks for it first. */
  titleField?: readonly string[]
}

export interface EditorCollection {
  path: LogicalPath // Logical path
  contentId?: ContentId // 12-char content ID (optional, from directory name)
  name: string
  label?: string
  format: ContentFormat // Default entry type's format (for backwards compatibility)
  type: 'collection' | 'entry'
  entryTypes?: EditorEntryType[] // All entry types in this collection
  order?: readonly string[] // Embedded IDs for ordering entries and children
  children?: EditorCollection[]
  /** False when this user's path permissions refuse a new entry here (the entries listing). */
  canAddEntry?: boolean
}

/** The collection at `path` in a collection tree. */
const findCollection = (
  cols: EditorCollection[] | undefined,
  path: string,
): EditorCollection | undefined => {
  if (!cols) return undefined
  for (const col of cols) {
    if (col.path === path) return col
    const found = findCollection(col.children, path)
    if (found) return found
  }
  return undefined
}

/** An entry-level choice waiting on its confirm, and the conflict it settles. */
interface EntryChoiceTarget {
  logicalPath: string
  id: string
  mergeSha: string
  title: string
  choice: EntryConflictChoice
}

export interface EditorProps {
  entries: EditorEntry[]
  title: string
  siteTitle?: string
  branchName?: string
  operatingMode: OperatingMode
  collections?: EditorCollection[]
  contentRoot?: string
  entryLinkUrl?: import('../entry-link-resolver').EntryLinkUrlResolver
  initialSelectedId?: string
  initialValues?: Record<string, FormValue>
  renderPreview?: (entry: EditorEntry, value: FormValue | undefined) => React.ReactNode
  onCreateEntry?: (collectionPath: LogicalPath) => Promise<void> | void
  themeOptions?: CanopyThemeOptions
  /** `editor.previewBase` from config (see `buildPreviewSrc`); `false` marks entries with no page. */
  previewBaseByCollection?: Record<string, string | false>
  /** `editor.previewPrefix` from config: put in front of every preview iframe `src` (see `buildPreviewSrc`). */
  previewPrefix?: string
  /** `editor.preview` from config: which entries the preview pane shows (see `isPreviewOn`). */
  preview?: EditorPreviewConfig
  /** `mdxAllow` from config: what fields checked as MDX accept, so the toolbar writes nothing else. */
  mdxAllow?: MdxAllowlist
  currentUser?: string
  canResolveComments?: boolean
  /**
   * `CanopyClientConfig.basePath` - the deployment prefix the host Next.js app is served under
   * (e.g. `/preview-123`). Prefixed onto every preview iframe `src` this component builds via
   * `buildPreviewSrc`, so the iframe navigates to the entry's real served URL instead of the
   * un-prefixed root. Undefined means the app is served at its origin's root (no-op).
   */
  basePath?: string
  /**
   * Adopter-supplied overrides for how specific field types render, keyed by
   * field `type` (see `FormRenderer`'s `customRenderers` prop). Threaded
   * straight through to `FormRenderer` so this documented extension point is
   * reachable from the public `CanopyEditor`/`CanopyEditorPage` surface, not
   * just from a direct `FormRenderer` usage.
   */
  customRenderers?: CustomFieldRenderers
  AccountComponent?: React.ComponentType
  onAccountClick?: () => void
  onLogoutClick?: () => void
}

// Stable fallbacks, so reference resolution's memo and effect don't re-run on every render
// while no entry is open.
const EMPTY_SCHEMA: EntrySchema = []
const CONTENT_PANEL_ID = 'canopy-content-panel'
const EMPTY_VALUE: FormValue = {}

/**
 * High-level editor wrapper that wires entry navigation, form rendering,
 * saving/loading, and preview rendering using entry definitions.
 */
export const Editor: React.FC<EditorProps> = (props) => (
  <EditorCrashBoundary themeOptions={props.themeOptions}>
    <EditorContent {...props} />
  </EditorCrashBoundary>
)

const EditorContent: React.FC<EditorProps> = ({
  entries,
  title,
  siteTitle = title,
  branchName = '',
  collections,
  contentRoot,
  entryLinkUrl,
  initialSelectedId,
  initialValues,
  renderPreview,
  onCreateEntry,
  themeOptions,
  operatingMode,
  previewBaseByCollection,
  previewPrefix,
  preview,
  mdxAllow,
  currentUser = 'current-user',
  canResolveComments = true,
  basePath,
  AccountComponent,
  onAccountClick,
  onLogoutClick,
  customRenderers,
}) => {
  const [branchesLoading, setBranchesLoading] = useState(false)
  const [entriesLoading, setEntriesLoading] = useState(false)
  const [commentsLoading] = useState(false)
  const busy = branchesLoading || entriesLoading || commentsLoading

  const [groupManagerOpen, setGroupManagerOpen] = useState(false)
  const [permissionManagerOpen, setPermissionManagerOpen] = useState(false)
  const [branchManagerOpen, setBranchManagerOpen] = useState(false)
  const [branchOverlayOpen, setBranchOverlayOpen] = useState(false)
  // Read as a create finishes: the drawer, while open, says so itself.
  const branchManagerOpenRef = useRef(branchManagerOpen)
  branchManagerOpenRef.current = branchManagerOpen
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  // The Share dialog opened from the top bar or a create's toast, kept after closing so it can exit.
  const [barShare, setBarShare] = useState<{
    /** The branch as it was when opened; the listing's copy stands in once it has one. */
    target: BranchSummary
    /**
     * When `target` is a create's own answer, the time until which it may stand in for a listing's
     * copy: a new branch's grace. Past it, a branch no listing holds is gone, and so is the dialog.
     */
    answerUntil?: number
    expired?: true
    opened: boolean
    returnFocusTo: () => HTMLElement | null
  } | null>(null)
  useEffect(() => {
    if (!barShare?.answerUntil || barShare.expired) return
    const timer = setTimeout(
      () => setBarShare((now) => (now === barShare ? { ...now, expired: true } : now)),
      Math.max(barShare.answerUntil - Date.now(), 0),
    )
    return () => clearTimeout(timer)
  }, [barShare])
  const shareControlRef = useRef<HTMLButtonElement>(null)
  // Each opening remounts Branches; one from New branch… starts on its new-branch form.
  const [branchManagerOpening, setBranchManagerOpening] = useState({ seq: 0, create: false })
  const openBranchesDrawer = (create: boolean) => {
    branchOpenerRef.current = rememberOpener()
    setBranchManagerOpening(({ seq }) => ({ seq: seq + 1, create }))
    setBranchManagerOpen(true)
  }
  const [mediaLibraryOpen, setMediaLibraryOpen] = useState(false)
  const [systemHealthOpen, setSystemHealthOpen] = useState(false)

  const [collectionEditorOpen, setCollectionEditorOpen] = useState(false)
  const [editingCollection, setEditingCollection] = useState<ExistingCollection | null>(null)
  const [collectionEditorParentPath, setCollectionEditorParentPath] = useState<
    LogicalPath | undefined
  >(undefined)
  const [collectionEditorError, setCollectionEditorError] = useState<string | null>(null)
  // What the last unanswered collection create or details save sent, until its dialog's opener
  // sees it land on a fresh read, a matching save succeeds, or the user discards it.
  const collectionDraftRef = useRef<CollectionDraft | null>(null)
  // The draft the open dialog was filled from, if any: its save replaces that draft.
  const refilledDraftRef = useRef<CollectionDraft | null>(null)
  // What the dialog fills in, decided by its opener against a fresh tree.
  const [restoredCollectionInput, setRestoredCollectionInput] =
    useState<RestoredCollectionInput | null>(null)
  // Each open or close of the collection dialog moves it on, so a slow open answers only if current.
  const collectionOpeningRef = useRef(0)

  const navigatorToggleRef = useRef<HTMLButtonElement>(null)
  const mediaButtonRef = useRef<HTMLButtonElement>(null)
  const branchToggleRef = useRef<HTMLButtonElement>(null)
  const settingsToggleRef = useRef<HTMLButtonElement>(null)
  // Null when the branches drawer opened from a menu item; see `rememberOpener`.
  const branchOpenerRef = useRef<HTMLElement | null>(null)
  // Null when the panel opened from a menu item, which unmounts on click, or with focus on the page.
  const navigatorOpenerRef = useRef<HTMLElement | null>(null)
  const entryFilterRef = useRef<HTMLInputElement>(null)

  const [renameModalOpen, setRenameModalOpen] = useState(false)
  const [renamingEntry, setRenamingEntry] = useState<EditorEntry | null>(null)
  const [renameModalError, setRenameModalError] = useState<{
    message: string
    mayHaveLanded: boolean
  } | null>(null)
  const [renameModalSaving, setRenameModalSaving] = useState(false)

  const [deleteCollectionModalOpen, setDeleteCollectionModalOpen] = useState(false)
  const [deletingCollectionPath, setDeletingCollectionPath] = useState<LogicalPath | null>(null)
  const [deleteEntryModalOpen, setDeleteEntryModalOpen] = useState(false)
  const [deletingEntryPath, setDeletingEntryPath] = useState<LogicalPath | null>(null)
  // Named at open: a delete that lands takes the entry out of the list while the dialog fades.
  const [deletingEntryLabel, setDeletingEntryLabel] = useState<string>()
  // Set once the server refuses a delete because other entries reference the entry.
  const [deletingEntryReferencedBy, setDeletingEntryReferencedBy] =
    useState<EntryReferencedBy | null>(null)
  const [deleteInProgress, setDeleteInProgress] = useState(false)
  // A rename or delete asked for from the top bar's entry menu, whose item is gone once it acts.
  const [entryChangeFromMenu, setEntryChangeFromMenu] = useState(false)
  const contentToggleRef = useRef<HTMLButtonElement>(null)

  // Draft compile/render error reported by the preview page (null = renders cleanly)
  const [previewError, setPreviewError] = useState<{ message: string; fieldPath?: string } | null>(
    null,
  )

  const apiClient = useApiClient()

  const { userContext } = useUserContext()

  // Admin surfaces (permissions, groups, system health, collection management and entry order,
  // whose API routes all take the `admin` guard) render only for admins: each menu item, action
  // and drawer mount is gated here. Until whoami answers, the user counts as no admin.
  const userIsAdmin = isAdmin(userContext?.groups)
  // Name lookups take the `privileged` guard (admins and reviewers); no lookup is sent that would
  // only be refused. Comment surfaces name their people for everyone (getCommentUserMetadata).
  const canResolveUserNames = isPrivileged(userContext?.groups)
  // Reviewers and admins resolve any thread; everyone else only the threads they started.
  const canResolveAnyComment = canResolveComments && isReviewer(userContext?.groups)
  // The signed-in user, so "started by me" matches the thread authors the server records.
  const commentUserId = userContext?.userId ?? currentUser

  // Below 64em (1024px) the editor starts stacked and the content panel never docks.
  const wideWindow =
    useMediaQuery('(min-width: 64em)', true, { getInitialValueInEffect: false }) !== false
  const {
    loaded: layoutLoaded,
    layout,
    setLayout,
    highlightEnabled,
    setHighlightEnabled,
    previewFollowsForm,
    setPreviewFollowsForm,
    sideSplitPercent,
    stackedSplitPercent,
    setSplitPercent,
    previewWidth,
    setPreviewWidth,
    siteChrome,
    setSiteChrome,
    contentPanelOpen,
    setContentPanelOpen,
    contentPanelWidth,
    setContentPanelWidth,
  } = useEditorLayout({
    storageKey: editorLayoutStorageKey(basePath),
    defaultLayout: wideWindow ? 'side' : 'stacked',
  })
  // A wide window docks the content panel: beside the panes side by side, and beside the form row
  // only when stacked, so the preview keeps its full width. A narrow one lays it over the form.
  const contentPanelDocked = wideWindow

  // Comments state (shared between useCommentSystem and useBranchManager)
  const [commentsForBranchSummaries, setCommentsForBranchSummaries] = useState<CommentThread[]>([])

  // 1. Branch manager (provides branchNameState, no dependencies)
  const resolveUnsavedRef = useRef<() => Promise<UnsavedSummary>>(async () => ({
    count: 0,
    labels: [],
  }))
  const applySubmitStampsRef = useRef<(stamped: readonly StampedEntry[]) => void>(() => {})
  // Reloads the open branch's comments after a request for changes, whose note is a comment; the
  // comment system is built further down.
  const reloadCommentsRef = useRef<(branch: string) => void>(() => {})
  // Set once useBaseUpdate below exists; it depends on the drafts.
  const requestLatestRef = useRef<() => Promise<void>>(async () => {})
  const modifiedCountRef = useRef(0)
  const namesBranchRef = useRef<(branch: string) => boolean>(() => false)
  // Set once the entries and the changes read exist.
  const rereadPinnedBranchRef = useRef<(branch: string) => Promise<void>>(async () => {})
  const {
    branchName: branchNameState,
    setBranchName,
    branches,
    branchSummaries,
    currentBranch,
    currentAddress,
    listedBranch,
    namesBranch,
    urlBranchName,
    branchesLoadFailed,
    branchesLoaded,
    addCreatedBranch,
    handleSubmit,
    handleWithdraw,
    handleApprove,
    handleRequestChanges,
    handleDelete,
    handleArchive,
    handleReloadBranchData,
    loadBranches,
  } = useBranchManager({
    initialBranch: branchName,
    operatingMode,
    setBusy: setBranchesLoading,
    comments: commentsForBranchSummaries,
    // The draft manager comes later, as it depends on this hook's branch.
    getUnsaved: () => resolveUnsavedRef.current(),
    onStamped: (stamped) => applySubmitStampsRef.current(stamped),
    onChangesRequested: (branch) => reloadCommentsRef.current(branch),
    onReviewPinned: (branch) => rereadPinnedBranchRef.current(branch),
    // Only the open branch, with nothing unsaved: its wait and answer show where the user is.
    latestChangesAfterWithdraw: (branch) =>
      namesBranchRef.current(branch) && modifiedCountRef.current === 0
        ? () => requestLatestRef.current()
        : undefined,
  })

  // Content mutations (add/delete/rename/reorder entries) are locked whenever the
  // server says writes are blocked -- the protected base branch, or a workflow
  // status past 'editing' (submitted for review, approved, archived). The flag is
  // computed server-side by the same getBranchProtection() call the writableBranch
  // guard uses, so the UI can never drift from what the API will accept.
  //
  // `?? true`: with no answer from the server (branches fetch in flight or
  // failed, or an older server without the flag) the editor must stay locked. A
  // brief flash of locked, corrected when the list loads, is safer than a flash
  // of unlocked that invites a click the server rejects -- and the pane shows a
  // loading state during that window anyway.
  const branchContentLocked = currentBranch?.writeBlocked ?? true
  // What the page calls the open branch; everything keyed or sent per branch uses branchNameState.
  const branchLabel = currentBranch ? displayBranchName(currentBranch) : branchNameState

  const branchLoading = !currentBranch && (branchesLoading || branchSummaries.length === 0)
  // No lock reason is true yet while the list is unanswered; once it has failed, or answered
  // without this branch, the lock says which.
  const branchPending = !currentBranch && !branchesLoaded && !branchesLoadFailed
  const currentSummary = branchSummaries.find((b) => b.name === currentBranch?.name)
  const barShareBranch =
    barShare &&
    (branchSummaries.find((b) => b.name === barShare.target.name) ??
      // Past the grace nothing new opens, but an open dialog stays until it is closed. A closed
      // one stays too, so a branch dropped as it closes can't cut short its exit's focus return.
      ((barShare.answerUntil && (!barShare.expired || barShare.opened)) || !barShare.opened
        ? barShare.target
        : undefined))
  const summariesRef = useRef(branchSummaries)
  summariesRef.current = branchSummaries
  const openBarShare = (
    target: BranchSummary,
    returnFocusTo: () => HTMLElement | null = () =>
      shareControlRef.current?.isConnected ? shareControlRef.current : branchToggleRef.current,
    answerUntil?: number,
  ) => setBarShare({ target, answerUntil, opened: true, returnFocusTo })

  // Conflicts a merge left on the open branch (api/merge-conflicts.ts): read while its listing
  // names any, and the choices made on their cards that no save has sent yet.
  const branchConflicts = useBranchConflictsData(
    apiClient,
    branchNameState,
    currentBranch?.conflictFiles,
    // Every viewer reads it, as a hold on the branch names no entry.
    true,
  )
  const openConflictCount = currentBranch?.conflictFiles?.length
    ? (branchConflicts.data?.openCount ?? currentBranch.conflictFiles.length)
    : 0
  const conflictChoices = useConflictChoices(branchNameState)
  // A save that sent choices re-reads what they resolved; set once the readers exist, below.
  const conflictsSavedRef = useRef<() => void>(() => {})
  // An admin's "Keep your version" on a collection's conflicts; set once the resolver exists, below.
  const keepConflictsRef = useRef<(items: readonly MergeConflictListItem[]) => void>(() => {})
  // The "Get latest changes" toast's "Show changes"; set once the drawer exists, below.
  const showConflictsRef = useRef<() => void>(() => {})
  // The same inputs EditorHeader gives its own check, for the lock copy that names the way forward.
  const branchReviewRole = reviewRoleOf(
    {
      status: currentBranch?.status,
      createdBy: currentBranch?.createdBy,
      users: currentBranch?.access.allowedUsers,
      groups: currentBranch?.access.allowedGroups,
      isProtected: currentBranch?.isProtected ?? true,
      pullRequestState: currentBranch?.pullRequestState,
    },
    userContext,
  )
  const branchReviewing = branchReviewRole === 'reviewing'
  const branchPullRequestClosed = branchReviewRole === 'reviewing-closed'
  const branchMissing = !currentBranch && branchesLoaded
  // The bar's lock-state row, with the inputs EditorHeader gets, for the states that must agree.
  const branchBarState = branchBarStatus({
    branchStatus: currentBranch?.status,
    branchReadOnly: currentBranch?.readOnly,
    branchWriteBlocked: branchContentLocked,
    branchPending,
    branchMissing,
    isProtected: currentBranch?.isProtected,
  }).value
  // With no branch named, the bar shows no row, so neither do the empty states.
  const branchNotAvailable = !!branchNameState && branchBarState === 'not-available'

  // Set once the branch actions below exist; they depend on the drafts, which depend on the entries.
  const switchBranchRef = useRef<(branch: string, superseded: () => boolean) => Promise<void>>(
    async () => {},
  )
  // Set once the changes read exists; it waits on the panel state, declared after the entries.
  const reloadChangesRef = useRef<(branch: string) => Promise<void>>(async () => {})
  const rereadChangesRef = useRef<() => Promise<void>>(async () => {})

  const previewContext = useMemo(
    () => ({ previewBaseByCollection, preview, contentRoot }),
    [previewBaseByCollection, preview, contentRoot],
  )

  // 2. Entry manager (depends on branchNameState, owns selectedPath)
  const {
    selectedPath,
    setSelectedPath,
    closeEntry,
    entries: entriesState,
    collections: collectionsFromApi,
    currentEntry,
    availableSchemas,
    entriesInitializing,
    entriesLoadFailed,
    navigatorOpen,
    setNavigatorOpen,
    refreshEntries,
    refreshContent,
    handleCreateEntry,
    renameEntry,
    loadEntry,
    readEntryValue,
    saveEntry,
    isOverReferenceLimit,
    getEntryVersion,
    adoptEntryVersion,
    followMovedEntry,
    recreateEntry,
    createModalOpen,
    createModalCollection,
    createModalError,
    createModalCreating,
    createModalExistingSlugs,
    handleCreateModalSubmit,
    closeCreateModal,
  } = useEntryManager({
    initialEntries: entries,
    initialSelectedId,
    branchName: branchNameState,
    collections,
    resolvePreviewSrc: (entry) =>
      buildPreviewSrc(entry, {
        ...previewContext,
        branchName: urlBranchName(branchNameState),
        previewPrefix,
        basePath,
      }),
    resolvePreviewRoute: (entry) => buildPreviewRoute(entry, previewContext),
    setBusy: setEntriesLoading,
    branchBarState,
    switchBranch: (branch, superseded) => switchBranchRef.current(branch, superseded),
    // A short name in the URL is no switch to another branch.
    sameBranch: namesBranch,
    urlBranchName,
    onContentRefresh: (branch) => void reloadChangesRef.current(branch),
    conflictResolutions: {
      pending: conflictChoices.pending,
      onSaved: (branch, contentId, sent) => {
        conflictChoices.sent(branch, contentId, sent)
        conflictsSavedRef.current()
      },
    },
    // To the entry menu, which names the entry opened; a dialog keeps focus.
    onHistoryRestore: () =>
      requestAnimationFrame(() => {
        if (!document.activeElement?.closest('[role="dialog"]')) {
          navigatorToggleRef.current?.focus({ preventScroll: true })
        }
      }),
  })
  // The "Not available" empty states wait for the load to answer with nothing: content that does
  // load, for a branch the list lags in granting, shows as usual.
  const branchShowsNotAvailable =
    branchNotAvailable && !entriesInitializing && entriesState.length === 0
  // An unpinned editor takes its branch from the branch list, so without the list it has none.
  const branchListFailed = !branchNameState && branchesLoadFailed

  // The content overlay and a maximized preview hide the form; `navigatorOpen` is only the
  // overlay's. Anything that focuses something in the form reveals it first. Opening an entry
  // closes the overlay only, so the preview stays maximized across entries (see
  // `previewShownMaximized` for the loads in between).
  const [previewMaximized, setPreviewMaximized] = useState(false)
  const revealForm = () => {
    setNavigatorOpen(false)
    setPreviewMaximized(false)
  }
  const openEntry = (path: string) => {
    setSelectedPath(path)
    setNavigatorOpen(false)
  }
  // A preview link opens its entry, or a page no entry has in a new tab. The opener is cut by hand,
  // since `noopener` would hide whether the browser blocked the tab.
  const openPreviewLink = (href: string) => {
    const mount = { basePath, previewPrefix }
    const base = window.location.href
    const page = previewPageKey(href, mount, base)
    const entry =
      page === undefined
        ? undefined
        : entriesState.find(
            (e) => e.previewSrc && previewPageKey(e.previewSrc, mount, base) === page,
          )
    if (entry) {
      openEntry(entry.path)
      return
    }
    const opened = window.open(href, '_blank')
    if (opened) opened.opener = null
    const url = new URL(href)
    const shown = url.origin === window.location.origin ? `${url.pathname}${url.search}` : href
    showPreviewLinkOutcome(href, displayPreviewPath(shown, mount), Boolean(opened))
  }

  // An open overlay docks open, as the URL's ask for no entry does at load; `navigatorOpen` is only
  // the overlay's, so a docked panel never resurfaces as one. Waits for the stored preferences, so
  // the open state it sets lands on them, not on the defaults they replace.
  useEffect(() => {
    if (layoutLoaded && contentPanelDocked && navigatorOpen) {
      setContentPanelOpen(true)
      setNavigatorOpen(false)
    }
  }, [layoutLoaded, contentPanelDocked, navigatorOpen, setContentPanelOpen, setNavigatorOpen])

  // Keeps the entry-type list referentially stable while the create modal shows
  // the same collection: a new array on every render would churn Mantine's
  // Select `data` identity and give EntryCreateModal's form-seeding effect a
  // spurious reason to reset the user's input.
  const createModalEntryTypes = useMemo<EntryType[]>(
    () =>
      createModalCollection?.entryTypes?.map((et) => ({
        name: et.name,
        label: et.label,
        format: et.format,
        default: et.default,
        maxItems: et.maxItems,
        unavailable: et.unavailable,
        titleField: et.titleField,
      })) ?? [],
    [createModalCollection],
  )

  // The route a slug's page is served at, shown under the slug: `buildPreviewSrc`'s route before
  // its prefix, base path, trailing slash and `?branch=`. Undefined when the entry has no page.
  const previewPathFor = (entry: {
    collectionPath: string
    collectionName?: string
    slug: string
    entryType?: string
  }): string | undefined => buildPreviewRoute(entry, previewContext)

  // Use collections from API (falls back to props if not loaded yet)
  const activeCollections = collectionsFromApi.length > 0 ? collectionsFromApi : collections

  // A preview error belongs to the entry that reported it.
  useEffect(() => {
    setPreviewError(null)
  }, [currentEntry?.contentId])

  // 3. Draft manager (depends on branchNameState, selectedPath from useEntryManager)
  const {
    drafts,
    setDrafts,
    loadedValues,
    setLoadedValues,
    forgetLoadedValues,
    readGeneration,
    loadedValue,
    effectiveValue,
    modifiedCount,
    editedFiles,
    handleSave,
    singleSaving,
    lastSaved,
    handleSaveAll,
    saveAllProgress,
    isSaveAllRunning,
    handleDiscardDrafts,
    handleDiscardFileDraft,
    handleReload,
    isSelectedDirty,
    isDirtyForEntry,
    resolveUnsaved,
    fieldErrors,
    draftStorageFailed,
    applySubmitStamps,
  } = useDraftManager({
    userId: userContext?.userId,
    branchName: branchNameState,
    selectedPath,
    currentEntry,
    entries: entriesState,
    initialValues,
    loadEntry,
    readEntryValue,
    saveEntry,
    getEntryVersion,
    adoptEntryVersion,
    followMovedEntry,
    recreateEntry,
    setBusy: setEntriesLoading,
    // The errors are in the form.
    onSaveBlocked: () => setPreviewMaximized(false),
    onBranchAccessLost: () => void loadBranches().catch(console.error),
    onSaved: () => {
      void refreshEntries(branchNameState).catch((err) =>
        console.error('Failed to refresh entries after save', err),
      )
    },
    // An Undo built on a discarded draft would put back an item the server's copy already has.
    // A conflict choice is part of the draft, so it goes with it.
    onDraftsReset: (contentId) => {
      dismissUndoToasts(contentId)
      conflictChoices.clear(contentId)
    },
    pendingIds: conflictChoices.pendingIds,
  })
  resolveUnsavedRef.current = resolveUnsaved
  applySubmitStampsRef.current = applySubmitStamps

  // "Get latest changes" on the open branch: the worker rewrites its files meanwhile, so the form
  // is read-only while it waits (`latestWaiting`), and every clean entry is read again after.
  const baseUpdate = useBaseUpdate({
    branch: currentBranch,
    operatingMode,
    permitted: !!currentSummary && getBranchPermissions(currentSummary, userContext).canSubmit,
    unsavedCount: modifiedCount,
    onUpdated: () => {
      setLoadedValues((prev) =>
        Object.fromEntries(
          Object.entries(prev).filter(([contentId]) => draftsRef.current[contentId] !== undefined),
        ),
      )
      void Promise.all([handleReloadBranchData(), refreshEntries(branchNameState)]).catch(
        console.error,
      )
    },
    onShowConflicts: () => showConflictsRef.current(),
  })
  requestLatestRef.current = baseUpdate.request
  // The open branch was pinned for its reviews: its entries, their changes and every clean entry
  // are read again, every one while it is locked, which shows the saved copy over a draft.
  rereadPinnedBranchRef.current = async (branch) => {
    if (!namesBranch(branch, branchNameState)) return
    forgetLoadedValues((id) => !branchContentLocked && draftsRef.current[id] !== undefined)
    await Promise.all([
      refreshEntries(branchNameState, { withChanges: false }),
      rereadChangesRef.current(),
    ])
  }
  modifiedCountRef.current = modifiedCount
  namesBranchRef.current = (branch) => namesBranch(branch, branchNameState)
  // The request in flight counts as waiting: a save landing before the worker reads the branch
  // would make it fail.
  const latestWait: BaseUpdateWait =
    baseUpdate.requesting && baseUpdate.wait === 'none' ? 'waiting' : baseUpdate.wait
  const latestWaiting = latestWait === 'waiting'
  const baseUpdateControl: BaseUpdateControl | undefined = baseUpdate.available
    ? {
        wait: baseUpdate.wait,
        requesting: baseUpdate.requesting,
        blockedReason: baseUpdate.blockedReason,
        tooltip: getLatestChangesTooltip(currentBranch?.baseBranch, userIsAdmin),
        onRequest: () => void baseUpdate.request(),
      }
    : undefined
  // Content writes wait on the branch's lock, and on the latest changes coming in.
  const contentLocked = branchContentLocked || latestWaiting

  // 4. Branch actions (depends on resolveUnsaved, setBranchName)
  const {
    handleBranchChange,
    confirmCreate: confirmCreateBranch,
    handleCreateBranch,
    confirmOpen: branchConfirmOpen,
  } = useBranchActions({
    branchName: branchNameState,
    branchLabel,
    setBranchName,
    getUnsaved: resolveUnsaved,
    onReloadBranches: () => loadBranches(),
    onBranchCreated: addCreatedBranch,
    urlBranchName,
    sameBranch: namesBranch,
    userId: userContext?.userId,
    announceCreated: (label, created) => {
      if (branchManagerOpenRef.current) return
      const id = `branch-created-${created?.name ?? label}`
      const answerUntil = Date.now() + CREATED_BRANCH_GRACE_MS
      const share =
        created && canShareBranch(created, userContext)
          ? () => {
              const listed = summariesRef.current.find((b) => b.name === created.name)
              // The create's own answer stands in until a listing holds the branch, within its
              // grace; past that a branch no listing holds is gone, and nothing opens.
              if (listed) openBarShare(listed)
              else if (Date.now() < answerUntil) {
                openBarShare(createdSummary(created), undefined, answerUntil)
              }
              notifications.hide(id)
            }
          : undefined
      const toast = {
        id,
        color: 'green',
        message: (
          <BranchCreatedToast
            label={label}
            onShare={share}
            onHold={() => notifications.update({ ...toast, autoClose: false })}
            onRelease={() => notifications.update(toast)}
          />
        ),
        autoClose: getNotificationDuration(8000),
        withCloseButton: true,
      }
      notifications.show(toast)
    },
  })
  // Only a Back or Forward calls this: it switches to the listed branch, by an address that opens
  // it alone, replacing the entry it arrived at. With no listing, the name is unchecked and could
  // be either form, so the move is refused.
  switchBranchRef.current = async (branch, superseded) => {
    const listed = listedBranch(branch)
    if (!listed) {
      if (branches.length > 0) {
        notifications.show({
          message: `Branch “${branch}” no longer exists or you can no longer open it, so you're still on “${branchLabel}”.`,
          color: 'yellow',
        })
      }
      throw new Error(`Branch ${branch} is not listed`)
    }
    await handleBranchChange(branchAddress(branches, listed), { push: false, superseded })
  }

  // 5. Comment system (depends on branchNameState)
  const {
    comments,
    getCommentUser,
    focusedFieldPath,
    highlightThreadId,
    commentsPanelOpen,
    setCommentsPanelOpen,
    handleAddComment,
    handleResolveThread,
    handleJumpToField,
    handleJumpToEntry,
    handleJumpToBranch,
    loadComments,
  } = useCommentSystem({
    branchName: branchNameState,
    selectedPath,
    currentEntry,
    currentUser: commentUserId,
    canResolveComments: canResolveAnyComment,
    setSelectedPath,
    setBranchManagerOpen: (open) =>
      open ? openBranchesDrawer(false) : setBranchManagerOpen(false),
    onCommentsChange: setCommentsForBranchSummaries,
    onRevealForm: revealForm,
  })

  reloadCommentsRef.current = (branch) => {
    if (branch === branchNameState) void loadComments(branchNameState)
  }

  const { reveal: previewReveal, follow: followInPreview } = usePreviewFollow({
    enabled: previewFollowsForm,
    branch: branchNameState,
    entryId: currentEntry?.contentId,
  })

  const {
    groupsData,
    groupsLoading,
    handleSaveGroups,
    handleSearchUsers,
    handleGetUserMetadata,
    handleSearchExternalGroups,
  } = useGroupManager({ isOpen: groupManagerOpen })
  // The comments and branches responses name their people, without email; a privileged lookup
  // adds the email.
  const getCommentUserMetadata = canResolveUserNames ? handleGetUserMetadata : getCommentUser

  const { permissionsData, permissionsLoading, handleSavePermissions, handleListGroups } =
    usePermissionManager({
      isOpen: permissionManagerOpen,
    })

  // 6. Schema manager (depends on branchNameState)
  const {
    createCollection,
    updateCollection,
    deleteCollection,
    addEntryType,
    updateEntryType,
    removeEntryType,
    updateOrder,
    deleteEntry,
    isLoading: schemaLoading,
  } = useSchemaManager({
    branchName: branchNameState,
    onSchemaChange: () => refreshEntries(branchNameState),
  })

  // Read-only content shows the saved value, never a draft; a restored draft is kept, unseen,
  // until it is discarded or the branch unlocks.
  const contentReadOnly = contentLocked || currentEntry?.canEdit === false
  const displayValue = contentReadOnly ? loadedValue : effectiveValue
  // Read when an edit lands, which an upload or other async field work can do renders later.
  const contentReadOnlyRef = useRef(contentReadOnly)
  contentReadOnlyRef.current = contentReadOnly

  // Undo for a form Remove: a toast whose Undo puts the item back into the entry's draft as it
  // is then, through a functional update, so edits made since are kept. It acts only on the
  // branch and entry it was raised for, and its toast closes when either changes. An object's
  // Clear offers its Undo in the form instead (FormRenderer), which a save ends via `savedValue`.
  const loadedValuesRef = useRef(loadedValues)
  loadedValuesRef.current = loadedValues
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  // Open Undo toasts, by id, with the entry each belongs to.
  const undoToastsRef = useRef(new Map<string, string>())
  const nextUndoToastRef = useRef(0)
  const dismissUndoToasts = (contentId?: string) => {
    undoToastsRef.current.forEach((entry, id) => {
      if (contentId !== undefined && entry !== contentId) return
      notifications.hide(id)
      undoToastsRef.current.delete(id)
    })
  }
  const handleFieldRemoved = (removal: FieldRemoval) => {
    const contentId = currentEntry?.contentId
    if (!contentId || contentReadOnlyRef.current) return
    const branch = branchNameState
    const fields = schema
    // Taken from the value this render shows, which the removal has not reached yet.
    const anchored: FieldRemoval = {
      ...removal,
      anchors: displayValue ? removalAnchors(fields, displayValue, removal) : undefined,
    }
    // Open threads keyed inside what was removed leave their fields for the entry's thread list.
    const movedThreads = currentEntry
      ? openThreadsWithin(
          displayComments,
          currentEntry.path,
          removal.kind === 'list-item' ? [...removal.listPath, removal.index] : removal.path,
        )
      : 0
    nextUndoToastRef.current += 1
    const id = `canopy-undo-${nextUndoToastRef.current}`
    let used = false
    const undo = () => {
      // A closing toast stays clickable while it animates out: act once, and only while open.
      if (used) return
      used = true
      const open = undoToastsRef.current.has(id)
      notifications.hide(id)
      undoToastsRef.current.delete(id)
      if (!open) {
        notifications.show({
          message: `Too late to undo removing ${removal.label}.`,
          color: 'yellow',
        })
        return
      }
      if (
        currentBranchRef.current !== branch ||
        currentContentIdRef.current !== contentId ||
        contentReadOnlyRef.current
      ) {
        return
      }
      const now = draftsRef.current[contentId] ?? loadedValuesRef.current[contentId]
      if (!now || !restoreRemoval(fields, now, anchored)) {
        notifications.show({
          message: `Couldn't undo removing ${removal.label}: that part of the entry has changed. Add it again if you still need it.`,
          color: 'yellow',
        })
        return
      }
      const restoredPath = formatCanopyPath(restoredFieldPath(fields, now, removal))
      setDrafts((prev) => {
        const base = prev[contentId] ?? loadedValuesRef.current[contentId]
        const restored = base ? restoreRemoval(fields, base, anchored) : undefined
        return restored ? { ...prev, [contentId]: restored } : prev
      })
      // The toast's Undo button unmounts with it, so focus goes to the restored row once rendered.
      revealForm()
      requestAnimationFrame(() => {
        const target = findFieldTarget(restoredPath)
        if (target) focusFieldTarget(target.element)
      })
    }
    undoToastsRef.current.set(id, contentId)
    const toast = {
      id,
      message: (
        <UndoToastMessage
          label={removal.label}
          note={movedThreadsNote(movedThreads)}
          onUndo={undo}
          onHold={() => notifications.update({ ...toast, autoClose: false })}
          onRelease={() => notifications.update(toast)}
        />
      ),
      autoClose: getNotificationDuration(8000),
      withCloseButton: true,
      onClose: () => undoToastsRef.current.delete(id),
    }
    notifications.show(toast)
  }
  useEffect(() => () => dismissUndoToasts(), [currentEntry?.contentId, branchNameState])
  // Only once the branch has answered, so the fail-closed lock while it loads raises no notice.
  const draftHidden =
    contentReadOnly && currentBranch !== undefined && !!currentEntry && isSelectedDirty()
  // While the latest changes come in, the waiting notice says the draft comes back; it is the one notice.
  const hiddenDraftNotice = draftHidden && !latestWaiting

  const collectionLabels = useMemo(
    () => buildCollectionLabels(activeCollections),
    [activeCollections],
  )
  const schema = currentEntry?.schema ?? EMPTY_SCHEMA

  // Field threads follow their items' keys, placed in their entry's value where it is at hand.
  const entryValue = (entry: EditorEntry): FormValue | undefined => {
    if (entry.path === currentEntry?.path) return displayValue
    // As `displayValue` would show it: read-only content shows its saved value, not a draft.
    const readOnly = contentLocked || entry.canEdit === false
    return (readOnly ? undefined : drafts[entry.contentId]) ?? loadedValues[entry.contentId]
  }
  const displayComments = useMemo(() => {
    const byPath = new Map(entriesState.map((entry) => [entry.path as string, entry]))
    return comments.map((thread) => {
      const entry = thread.entryPath ? byPath.get(thread.entryPath) : undefined
      const value = entry ? entryValue(entry) : undefined
      if (thread.type !== 'field' || !thread.canopyPath || !thread.itemKeys?.length) return thread
      if (!entry || !value) return thread
      const path = resolveThreadPath(entry.schema, value, thread.canopyPath, thread.itemKeys)
      if (path === null) return { ...thread, onRemovedItem: true }
      return path === thread.canopyPath ? thread : { ...thread, canopyPath: path }
    })
    // `entryValue` reads the open entry, its shown value, and the drafts and loads.
  }, [comments, entriesState, currentEntry, displayValue, drafts, loadedValues, contentLocked])

  // A jump into another entry waits for its value to place the thread; the stored path may be stale.
  const [pendingFieldJump, setPendingFieldJump] = useState<{
    entryPath: string
    canopyPath: string
    threadId: string
  } | null>(null)
  // A field whose comments are already open is still followed in the preview.
  const jumpToField = (entryPath: string, canopyPath: string, threadId: string) => {
    handleJumpToField(entryPath, canopyPath, threadId)
    followInPreview?.(canopyPath)
  }
  const jumpToThreadField = (entryPath: string, canopyPath: string, threadId: string) => {
    if (entryPath === currentEntry?.path) {
      jumpToField(entryPath, canopyPath, threadId)
      return
    }
    setPendingFieldJump({ entryPath, canopyPath, threadId })
    setSelectedPath(entryPath)
  }
  useEffect(() => {
    if (!pendingFieldJump) return
    if (selectedPath !== pendingFieldJump.entryPath) {
      setPendingFieldJump(null)
      return
    }
    if (currentEntry?.path !== pendingFieldJump.entryPath || !displayValue) return
    const { entryPath, canopyPath, threadId } = pendingFieldJump
    setPendingFieldJump(null)
    const placed = displayComments.find((t) => t.id === threadId)
    // A thread whose item is gone lives on its entry, not at the index it was made at.
    if (placed?.onRemovedItem) handleJumpToEntry(entryPath, threadId)
    else jumpToField(entryPath, placed?.canopyPath ?? canopyPath, threadId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpToField reads this render's follow
  }, [pendingFieldJump, selectedPath, currentEntry, displayValue, displayComments])

  // A thread on an item only the draft has is refused: a discard would leave it on nothing.
  const handleAddDisplayedComment: typeof handleAddComment = async (
    text,
    type,
    entryPath,
    canopyPath,
    threadId,
  ) => {
    if (
      type !== 'field' ||
      threadId ||
      !canopyPath ||
      !currentEntry ||
      entryPath !== currentEntry.path ||
      !displayValue
    ) {
      return handleAddComment(text, type, entryPath, canopyPath, threadId)
    }
    const itemKeys = itemKeysOnPath(currentEntry.schema, displayValue, canopyPath)
    if (!itemKeys?.length) return handleAddComment(text, type, entryPath, canopyPath)
    // The field's control says so before anyone types (`commentBlockedReason`); this is the backstop.
    if (!loadedValue) throw new Error(ENTRY_NOT_LOADED_COMMENT_MESSAGE)
    if (onUnsavedItem(itemKeys, canopyPath)) throw new Error(NEW_ITEM_COMMENT_MESSAGE)
    return handleAddComment(text, type, entryPath, canopyPath, undefined, itemKeys)
  }
  const onUnsavedItem = (itemKeys: string[], canopyPath: string): boolean =>
    !currentEntry ||
    !loadedValue ||
    resolveThreadPath(currentEntry.schema, loadedValue, canopyPath, itemKeys) === null
  // Says nothing until the saved value is known, which is what tells a new item from a saved one.
  const commentBlockedReason = (canopyPath: string): string | undefined => {
    if (!currentEntry || !displayValue || !loadedValue) return undefined
    const itemKeys = itemKeysOnPath(currentEntry.schema, displayValue, canopyPath)
    return itemKeys?.length && onUnsavedItem(itemKeys, canopyPath)
      ? NEW_ITEM_COMMENT_MESSAGE
      : undefined
  }

  const commentEntryLabel = (entryPath: string) =>
    entriesState.find((e) => e.path === entryPath)?.label
  // Only the open entry's value is at hand; for another entry the breadcrumb falls back to its
  // schema's field labels.
  // Items are named only where a value placed the thread; otherwise its indexes may be stale.
  const commentFieldLabel = (thread: CommentThread) => {
    const entry = entriesState.find((e) => e.path === thread.entryPath)
    if (!entry || !thread.canopyPath) return undefined
    const value = entryValue(entry)
    // While a removal is only in the draft, the saved value still holds the item to name.
    const saved = thread.onRemovedItem ? loadedValues[entry.contentId] : undefined
    const savedPath = saved
      ? resolveThreadPath(entry.schema, saved, thread.canopyPath, thread.itemKeys)
      : null
    if (saved && savedPath !== null) {
      return fieldBreadcrumb(entry.schema, saved, savedPath).join(' › ')
    }
    const placed = !!value && !thread.onRemovedItem
    const items = placed || !thread.itemKeys?.length
    return fieldBreadcrumb(entry.schema, placed ? value : undefined, thread.canopyPath, {
      items,
    }).join(' › ')
  }

  // Gated on `loadedValues[contentId]` (not `drafts[contentId]`) so a
  // restored-from-localStorage draft never skips the load: skipping left
  // `loadedValues[contentId]` permanently undefined, which made dirty-
  // tracking meaningless (a draft with no loaded value counts as dirty
  // everywhere in useDraftManager) and silently starved the entry of a
  // fresh server read. The draft is still preserved as an overlay below —
  // only the "did we ever fetch the server value" gate changed.
  //
  // In-flight loads, keyed `${branch}:${contentId}` -- NOT the bare contentId.
  // The same contentId exists on every branch (branches are clones and IDs are
  // embedded in filenames), so a bare-id key made the PREVIOUS branch's pending
  // load dedupe away the NEW branch's load entirely: the new branch's read was
  // never issued, and the old response then settled into the shared state under
  // that same id. Qualifying the key lets both loads coexist; the branch check
  // at settle time decides which one is allowed to write.
  const loadingEntryIdsRef = useRef<Set<string>>(new Set())
  // The entry (keyed like `loadingEntryIdsRef`) whose last read failed, and Retry's bump that
  // runs the load effect below again.
  const [loadFailedKey, setLoadFailedKey] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  // Reset during render, not in an effect, so returning to a failed entry never paints its Alert
  // for the frame before its load starts again.
  const selectionKey = `${branchNameState}:${currentEntry?.contentId ?? ''}`
  const [loadFailedSelection, setLoadFailedSelection] = useState(selectionKey)
  if (loadFailedSelection !== selectionKey) {
    setLoadFailedSelection(selectionKey)
    setLoadFailedKey(null)
  }
  // Entries (keyed like `loadingEntryIdsRef`) whose read the API refused as SCHEMA_UNAVAILABLE.
  // The ref stops the load effect retrying them; the state re-renders the notice.
  const schemaUnavailableRef = useRef<Set<string>>(new Set())
  const [schemaUnavailableKeys, setSchemaUnavailableKeys] = useState<ReadonlySet<string>>(new Set())
  // A refetch of entries or schema is the signal the server's schema may have changed, so every
  // refusal is forgotten and the next open of each entry reads it once more. Declared before the
  // load effect so a refetch's retry sees the cleared set in the same commit.
  useEffect(() => {
    if (schemaUnavailableRef.current.size === 0) return
    schemaUnavailableRef.current = new Set()
    setSchemaUnavailableKeys(new Set())
  }, [entriesState, collectionsFromApi])
  // A successful read (File > Reload) of a refused entry ends the refusal.
  useEffect(() => {
    if (schemaUnavailableRef.current.size === 0) return
    const stale = [...schemaUnavailableRef.current].filter((key) => {
      const [keyBranch, ...id] = key.split(':')
      return keyBranch === branchNameState && loadedValues[id.join(':')] !== undefined
    })
    if (stale.length === 0) return
    stale.forEach((key) => schemaUnavailableRef.current.delete(key))
    setSchemaUnavailableKeys(new Set(schemaUnavailableRef.current))
  }, [loadedValues, branchNameState])
  // The contentId this effect is CURRENTLY targeting, kept in sync every
  // render (not in an effect -- it must be current by the time an in-flight
  // load's `finally`/`catch` runs, which can be after several re-renders).
  // Lets a load whose entry the user has since navigated away from tell
  // it's stale when it settles, so it doesn't clear the shared loading flag
  // out from under a NEWER load that's still in flight, and doesn't surface
  // a "Failed to load entry" notification for content nobody is looking at
  // anymore.
  const currentContentIdRef = useRef<ContentId | undefined>(currentEntry?.contentId)
  currentContentIdRef.current = currentEntry?.contentId
  // Same idea for the branch, and for the same reason useEntryManager keeps its
  // own `currentBranchRef`: an async settle runs several renders later, so the
  // branch captured in its closure is exactly the value that goes stale when
  // the user switches mid-flight -- which is the only moment the check matters.
  const currentBranchRef = useRef(branchNameState)
  currentBranchRef.current = branchNameState

  useEffect(() => {
    const contentId = currentEntry?.contentId
    // Pin the branch this load targets. `loadEntry` pins the same value
    // internally (that is the branch its OCC token gets recorded under), so
    // comparing against it at settle time answers "is the state I'm about to
    // write still the state of the branch on screen?".
    const requestBranch = branchNameState
    const inFlightKey = `${requestBranch}:${contentId ?? ''}`
    const generation = readGeneration.current
    const loadingKey = `${inFlightKey}#${generation}`
    const load = async () => {
      if (!currentEntry || !contentId || loadedValues[contentId] !== undefined) return
      // An unavailable type has no schema to read it against; the server would refuse the read.
      if (currentEntry.unavailable || schemaUnavailableRef.current.has(inFlightKey)) return
      // Guard against overlapping renders re-firing the same in-flight load
      // (e.g. `currentEntry` getting a new object reference from an entries
      // refresh while the fetch below is still pending).
      if (loadingEntryIdsRef.current.has(loadingKey)) return
      loadingEntryIdsRef.current.add(loadingKey)
      setEntriesLoading(true)
      setLoadFailedKey((failed) => (failed === inFlightKey ? null : failed))
      try {
        const loaded = await loadEntry(currentEntry, () => readGeneration.current === generation)
        // A branch switch during the await makes this response another
        // branch's content. Writing it would (a) show it as the new branch's
        // content and (b) satisfy the skip gate above, permanently suppressing
        // the new branch's own load -- which also leaves the new branch's OCC
        // token unset, so saveEntry refuses every save of the entry. Drop it
        // instead; the new branch has its own load running under its own key.
        if (currentBranchRef.current !== requestBranch) return
        if (readGeneration.current !== generation) return
        setLoadedValues((prev) => ({ ...prev, [contentId]: loaded }))
        // No draft is seeded here. `effectiveValue` is
        // `drafts[id] ?? loadedValues[id]`, so the form renders from the line
        // above alone; seeding `drafts[id] = loaded` only manufactured a
        // pristine draft for every entry the user merely OPENED, which
        // useDraftManager then persisted to localStorage -- restored next
        // session as a dirty, stale full-content snapshot.
      } finally {
        loadingEntryIdsRef.current.delete(loadingKey)
        // Clear the shared flag if this load's entry is still selected on the
        // branch it was loaded for, OR if no other load remains in flight. The
        // second arm matters when the user navigates from a slow-loading entry
        // to one that's ALREADY loaded: no new load starts, so "a newer
        // selection's own load owns the flag now" doesn't hold -- without it,
        // this stale settle would leave `entriesLoading` (and therefore
        // `busy`) stuck true with nothing left to clear it.
        if (
          (currentBranchRef.current === requestBranch &&
            currentContentIdRef.current === contentId &&
            readGeneration.current === generation) ||
          loadingEntryIdsRef.current.size === 0
        ) {
          setEntriesLoading(false)
        }
      }
    }
    load().catch((err) => {
      if (err instanceof EntrySchemaUnavailableError) {
        schemaUnavailableRef.current.add(inFlightKey)
        setSchemaUnavailableKeys((prev) => new Set(prev).add(inFlightKey))
        return
      }
      console.error(err)
      // Same staleness guard as above: don't tell the user an entry failed
      // to load when they've already navigated to a different one (or to a
      // different branch).
      if (
        currentBranchRef.current === requestBranch &&
        currentContentIdRef.current === contentId &&
        readGeneration.current === generation
      ) {
        notifications.show({ message: 'Failed to load entry', color: 'red' })
        setLoadFailedKey(inFlightKey)
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable setters, run only on entry/path/branch/loadedValues change
  }, [currentEntry, loadedValues, selectedPath, branchNameState, loadAttempt])

  // The collection dialog's entry types, with schema and usage, as the branch has them; null when
  // the API refuses the read or the collection is gone, and a rejection when the read times out.
  const readEntryTypes = async (
    collectionPath: LogicalPath,
  ): Promise<ExistingEntryType[] | null> => {
    const result = await apiClient.schema.getCollection({
      branch: branchNameState,
      collectionPath,
    })
    const withUsage = result.ok ? result.data?.entryTypesWithUsage : undefined
    return withUsage
      ? withUsage.map(
          (et): ExistingEntryType => ({
            name: et.name,
            label: et.label,
            format: et.format,
            schema: et.schemaRef,
            default: et.default,
            maxItems: et.maxItems,
            usageCount: et.usageCount,
          }),
        )
      : null
  }

  const handleOpenCollectionEditor = async (
    collection: EditorCollection | null,
    parentPath?: LogicalPath,
  ) => {
    const opening = ++collectionOpeningRef.current
    const branch = branchNameState
    const stillCurrent = () =>
      opening === collectionOpeningRef.current && currentBranchRef.current === branch
    // A draft is checked on a fresh tree first: refilling a create that landed would duplicate it.
    const draft = collectionDraftRef.current
    // A details save that changed the slug and landed is reopened at its new path, never refilled.
    const atNewPath =
      draft?.kind === 'details' &&
      !!draft.updates.slug &&
      collection?.path ===
        `${draft.collectionPath.slice(0, draft.collectionPath.lastIndexOf('/') + 1)}${draft.updates.slug}`
    const refills =
      draft?.branch === branch &&
      (draft.kind === 'create'
        ? !collection && draft.input.parentPath === parentPath
        : collection?.path === draft.collectionPath || atNewPath)
    let restore: RestoredCollectionInput | null = null
    if (draft && refills) {
      const fresh = await refreshContent(branch).catch((err: unknown) => {
        console.error(err)
        return null
      })
      if (!stillCurrent()) return
      if (fresh && collectionDraftLanded(fresh.collections, draft)) {
        settleCollectionDraft(draft)
      } else if (
        collectionDraftRef.current === draft &&
        !atNewPath &&
        (fresh || draft.kind === 'details')
      ) {
        // A create no read has ruled out stays unfilled; a details save resends the same change.
        restore = draft.kind === 'create' ? draft.input : draft.updates
      }
    }
    if (collection) {
      // The tree's entry types, the fallback, carry no schema or usage.
      const read = await readEntryTypes(collection.path).catch(() => null)
      if (!stillCurrent()) return
      const entries =
        read ??
        (collection.entryTypes ?? []).map(
          (et): ExistingEntryType => ({
            name: et.name,
            label: et.label,
            format: et.format,
            schema: '',
            default: et.default,
            maxItems: et.maxItems,
          }),
        )
      setEditingCollection({
        name: collection.name,
        label: collection.label,
        logicalPath: collection.path,
        entries,
      })
      setCollectionEditorParentPath(undefined)
    } else {
      setEditingCollection(null)
      setCollectionEditorParentPath(parentPath)
    }
    refilledDraftRef.current = restore ? draft : null
    setRestoredCollectionInput(restore)
    setCollectionEditorError(null)
    setCollectionEditorOpen(true)
  }

  const handleCloseCollectionEditor = () => {
    collectionOpeningRef.current++
    setCollectionEditorOpen(false)
    setEditingCollection(null)
    setCollectionEditorParentPath(undefined)
    setCollectionEditorError(null)
  }

  const handleCollectionSave = async (
    data: Parameters<typeof createCollection>[0] | Parameters<typeof updateCollection>[1],
    isNew: boolean,
  ) => {
    setCollectionEditorError(null)
    // createCollection/updateCollection are contractually non-throwing (they
    // return result objects — see useSchemaManager), so branch on `result.ok`
    // instead of try/catch.
    const draft = collectionDraftRef.current
    if (isNew) {
      const input = data as Parameters<typeof createCollection>[0]
      const result = await createCollection(input)
      // A retried create that had landed makes a second collection, so an unanswered one closes
      // the dialog too, leaving the hook's toast to say to check the "Content" panel first.
      if (result.ok || result.unanswered) {
        if (!result.ok) {
          collectionDraftRef.current = { branch: branchNameState, kind: 'create', input }
        } else if (
          collectionDraftRef.current === draft &&
          draft?.kind === 'create' &&
          draft.branch === branchNameState &&
          draft.input.parentPath === input.parentPath &&
          (draft === refilledDraftRef.current || draft.input.name === input.name)
        ) {
          collectionDraftRef.current = null
        }
        handleCloseCollectionEditor()
      } else {
        setCollectionEditorError(result.error)
      }
    } else if (editingCollection) {
      const updates = data as Parameters<typeof updateCollection>[1]
      const collectionPath = editingCollection.logicalPath
      const result = await updateCollection(collectionPath, updates)
      // An unanswered save may have renamed the collection, leaving `editingCollection`'s path
      // stale, so the dialog closes; the hook's toast says to reopen it and check.
      if (result.ok || result.unanswered) {
        // An update with no defined value sent nothing worth filling in again.
        const sent = Object.values(updates).some((value) => value !== undefined)
        if (!result.ok && sent) {
          collectionDraftRef.current = {
            branch: branchNameState,
            kind: 'details',
            collectionPath,
            updates,
          }
        } else if (
          result.ok &&
          collectionDraftRef.current === draft &&
          draft?.kind === 'details' &&
          draft.branch === branchNameState &&
          draft.collectionPath === collectionPath
        ) {
          collectionDraftRef.current = null
        }
        handleCloseCollectionEditor()
      } else {
        setCollectionEditorError(result.error)
      }
    }
  }

  /** The draft's write landed: drop it, take its warning down and say so, once. */
  const settleCollectionDraft = (draft: CollectionDraft) => {
    if (collectionDraftRef.current !== draft) return
    collectionDraftRef.current = null
    setRestoredCollectionInput(null)
    hideCollectionOutcomeUnknown()
    notifications.show({
      message:
        draft.kind === 'create' ? `Collection "${draft.input.name}" created` : 'Collection updated',
      color: 'green',
    })
  }

  const handleDeleteCollection = (collectionPath: LogicalPath) => {
    setDeletingCollectionPath(collectionPath)
    setDeleteCollectionModalOpen(true)
  }

  const confirmDeleteCollection = async () => {
    if (!deletingCollectionPath) return
    setDeleteInProgress(true)
    try {
      await deleteCollection(deletingCollectionPath)
      setDeleteCollectionModalOpen(false)
      setDeletingCollectionPath(null)
    } finally {
      setDeleteInProgress(false)
    }
  }

  const handleDeleteEntry = (entryPath: LogicalPath, fromMenu = false) => {
    setEntryChangeFromMenu(fromMenu)
    setDeletingEntryPath(entryPath)
    setDeletingEntryLabel(entriesState.find((e) => e.path === entryPath)?.label)
    setDeletingEntryReferencedBy(null)
    setDeleteEntryModalOpen(true)
  }

  // What the dialog names stays until the next delete, so its exit shows no change of text.
  const closeDeleteEntryModal = () => setDeleteEntryModalOpen(false)

  const confirmDeleteEntry = async () => {
    // Its button stays clickable while the closed dialog fades; that click deletes nothing.
    if (!deleteEntryModalOpen || !deletingEntryPath) return
    setDeleteInProgress(true)
    try {
      // The user has seen the referencing entries only once the server has named them.
      const result = await deleteEntry(deletingEntryPath, {
        confirmReferenced: deletingEntryReferencedBy !== null,
      })
      if (!result.ok && 'referencedBy' in result) {
        setDeletingEntryReferencedBy(result.referencedBy)
        return
      }
      if (result.ok) closeEntry(deletingEntryPath, branchNameState)
      closeDeleteEntryModal()
    } finally {
      setDeleteInProgress(false)
    }
  }

  const handleRenameEntry = (entryPath: string, fromMenu = false) => {
    const entry = entriesState.find((e) => e.path === entryPath)
    if (!entry) {
      notifications.show({ message: 'Entry not found', color: 'red' })
      return
    }
    setEntryChangeFromMenu(fromMenu)
    setRenamingEntry(entry)
    setRenameModalError(null)
    setRenameModalOpen(true)
  }

  const handleRenameSubmit = async (newSlug: string) => {
    if (!renameModalOpen || !renamingEntry) return
    setRenameModalSaving(true)
    setRenameModalError(null)
    try {
      await renameEntry(renamingEntry.path, newSlug)
      setRenameModalOpen(false)
    } catch (err) {
      setRenameModalError({
        message: err instanceof Error ? err.message : 'Rename failed',
        mayHaveLanded: err instanceof MayHaveLandedError,
      })
    } finally {
      setRenameModalSaving(false)
    }
  }

  const handleReorderEntry = async (
    collectionPath: LogicalPath,
    contentId: string,
    direction: 'up' | 'down',
  ) => {
    // Resolve against `collectionsFromApi`, NOT `activeCollections`: the latter
    // falls back to the build-time `collections` prop whenever the fetch is
    // still empty -- exactly the state mid-branch-switch. A write resolved
    // against that fallback would silently PATCH the OLD branch's `order` onto
    // the NEW branch instead of hitting the not-found guard below; reading
    // `collectionsFromApi` directly makes "not yet loaded" and "loaded, no such
    // collection" the same not-found outcome.
    const collection = findCollection(collectionsFromApi, collectionPath)
    if (!collection) {
      // A silent no-op on a clicked menu item reads as a broken button --
      // tell the user why nothing happened instead of leaving them to
      // wonder. This fires legitimately during the ordinary branch-switch
      // window (data not there YET), not only on a genuine error, so it's a
      // transient "try again" notice rather than an error-red one.
      notifications.show({
        message: 'Content is still loading for this branch — try again in a moment.',
        color: 'yellow',
      })
      return
    }

    let currentOrder: string[]
    if (collection.order && collection.order.length > 0) {
      currentOrder = [...collection.order]
    } else {
      const collectionEntries = entriesState.filter((e) => e.collectionPath === collectionPath)
      const entryIds = collectionEntries
        .map((e) => e.contentId)
        .filter((id): id is ContentId => !!id)
      const subCollectionIds = (collection.children ?? [])
        .map((child) => child.contentId)
        .filter((id): id is ContentId => !!id)
      currentOrder = [...entryIds, ...subCollectionIds]
    }

    const currentIndex = currentOrder.indexOf(contentId)
    if (currentIndex === -1) return

    const newIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1
    if (newIndex < 0 || newIndex >= currentOrder.length) return

    const newOrder = [...currentOrder]
    ;[newOrder[currentIndex], newOrder[newIndex]] = [newOrder[newIndex], newOrder[currentIndex]]

    await updateOrder(collectionPath, newOrder)
  }

  // The entry's type has no schema here, or the API refused its read as unavailable. Its
  // form is replaced by a notice, so nothing about it can be saved.
  const isEntryUnavailable = (entry: EditorEntry): boolean =>
    !!entry.unavailable || schemaUnavailableKeys.has(`${branchNameState}:${entry.contentId}`)
  const currentEntryUnavailable = !!currentEntry && isEntryUnavailable(currentEntry)

  // Determine if we should hide the root collection (but keep its context for ordering)
  const hiddenRootPath = useMemo(() => {
    if (activeCollections?.length === 1 && activeCollections[0].path === contentRoot) {
      return contentRoot
    }
    return undefined
  }, [activeCollections, contentRoot])

  const navCollections = useMemo<EntryNavCollection[] | undefined>(() => {
    if (!activeCollections) return undefined

    const grouped = new Map<string, EntryNavCollection['entries']>()
    entriesState.forEach((entry) => {
      if (!entry.collectionPath) return
      const list = grouped.get(entry.collectionPath) ?? []
      list.push({
        path: entry.path,
        label: entry.label,
        title: entry.title,
        slug: entry.slug,
        status: entryStatusLabel(activeCollections, entry),
        route: buildPreviewRoute(entry, previewContext),
        missing: entry.status === 'missing' || undefined,
        noPage: !entry.previewSrc || undefined,
        contentId: entry.contentId,
        readOnly: entry.canEdit === false || undefined,
        conflictNotice: !!(
          entry.contentId && currentBranch?.conflictFiles?.includes(entry.contentId)
        ),
        unavailable: isEntryUnavailable(entry) || undefined,
      })
      grouped.set(entry.collectionPath, list)
    })

    const build = (node: EditorCollection): EntryNavCollection => {
      const entries = grouped.get(node.path) ?? []
      const children = node.children?.map((child) => build(child)) ?? []
      const unavailableRefs = unavailableSchemaRefs(node.entryTypes)
      // Conflicts on the collection's settings or other files, which no entry's "Show changes"
      // reaches; the API names them to admins only, by the collection's path.
      const keepable = userIsAdmin
        ? (branchConflicts.data?.conflicts ?? []).filter(
            (c) =>
              c.logicalPath === node.path && !entriesState.some((e) => e.contentId === c.contentId),
          )
        : []
      // No entry can be created where every entry type is unavailable.
      const allUnavailable =
        !!node.entryTypes?.length && node.entryTypes.every((et) => et.unavailable)
      // A collection that holds only collections has no entry type to add (`entryTypes` is
      // undefined when its list is empty).
      const addable = node.type !== 'entry' && !allUnavailable && (node.entryTypes?.length ?? 0) > 0
      const canAddEntry = addable && node.canAddEntry !== false

      return {
        path: node.path,
        label: node.label ?? node.name,
        type: node.type,
        contentId: node.contentId,
        order: node.order,
        entries: entries.length > 0 ? entries : undefined,
        children: children.length > 0 ? children : undefined,
        conflictNotice:
          !!(node.contentId && currentBranch?.conflictFiles?.includes(node.contentId)) ||
          keepable.length > 0,
        ...(keepable.length > 0 && {
          conflictKeep: {
            label: keepable.every((c) => c.path.endsWith('.collection.json'))
              ? 'Keep your version of its settings'
              : 'Keep your version of its files',
            onKeep: () => keepConflictsRef.current(keepable),
          },
        }),
        unavailableSchemaRefs: unavailableRefs.length > 0 ? unavailableRefs : undefined,
        addRefused: (addable && node.canAddEntry === false) || undefined,
        onAdd: canAddEntry
          ? () => (onCreateEntry ? onCreateEntry(node.path) : handleCreateEntry(node.path))
          : undefined,
        onEdit:
          userIsAdmin && node.type === 'collection'
            ? () => handleOpenCollectionEditor(node)
            : undefined,
        onAddSubCollection:
          userIsAdmin && node.type === 'collection'
            ? () => handleOpenCollectionEditor(null, node.path)
            : undefined,
        onDelete:
          userIsAdmin && node.type === 'collection'
            ? () => handleDeleteCollection(node.path)
            : undefined,
      }
    }
    return activeCollections.map((node) => build(node))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handler refs are stable, rebuild only on data changes
  }, [
    activeCollections,
    entriesState,
    onCreateEntry,
    handleCreateEntry,
    contentRoot,
    previewContext,
    currentBranch,
    schemaUnavailableKeys,
    userIsAdmin,
    branchConflicts.data,
  ])

  const findShortcut =
    modKeyLabel() === '⌘' ? { label: '⌘P', keys: 'Meta+P' } : { label: 'Ctrl+P', keys: 'Control+P' }
  // Mod+P opens a closed docked panel only until Enter, Escape from inside it or focus leaves it;
  // the stored preference stays closed. A row menu, the Content button or any other ask opens it
  // for good.
  const [contentPanelTransient, setContentPanelTransient] = useState(false)
  if (contentPanelTransient && !contentPanelDocked) setContentPanelTransient(false)
  // Docked, the content panel's open state is the stored preference; as an overlay it is
  // `navigatorOpen`, which starts open when the URL asks for no entry.
  const contentPanelShown = contentPanelDocked
    ? contentPanelOpen || contentPanelTransient
    : navigatorOpen
  const setContentPanelShown = (open: boolean) => {
    if (!contentPanelDocked) return setNavigatorOpen(open)
    setContentPanelOpen(open)
    setContentPanelTransient(false)
  }
  // The overlay lives in the form pane, under a maximized preview.
  const contentOverlayShown = !contentPanelDocked && contentPanelShown
  useEffect(() => {
    if (contentOverlayShown) setPreviewMaximized(false)
  }, [contentOverlayShown])
  // Bumped on every ask for the panel, so one already open still takes focus.
  const [contentPanelFocusRequest, setContentPanelFocusRequest] = useState(0)
  const openNavigator = ({ transient = false } = {}) => {
    // Focus already in the panel isn't an opener: the panel's own close would hand focus back to it.
    // Nor is the page, once the panel is shown: focus dropped there from where it came.
    const opener = rememberOpener()
    if (
      !document.getElementById(CONTENT_PANEL_ID)?.contains(document.activeElement) &&
      (opener || !contentPanelShown)
    ) {
      navigatorOpenerRef.current = opener
    }
    // In the commit that opens the overlay, so the form panel is no longer inert when the overlay
    // mounts, then or a frame later as its slide starts, and serves its focus request.
    if (!contentPanelDocked) setPreviewMaximized(false)
    // A pending Enter focus nulls the panel's return of focus, and only Enter's close may lose it.
    setFormFocusPath(null)
    if (transient && contentPanelDocked && !contentPanelOpen) setContentPanelTransient(true)
    else setContentPanelShown(true)
    setContentPanelFocusRequest((request) => request + 1)
  }
  const keepContentPanelOpen = () => {
    if (contentPanelTransient) setContentPanelShown(true)
  }
  const [formFocusPath, setFormFocusPath] = useState<string | null>(null)
  const formFocusRestoredRef = useRef(false)
  // `[]` (tagsToIgnore) and `true` (contenteditable) let it fire from fields and the MDX editor.
  useHotkeys(
    [
      [
        'mod+P',
        (event) => {
          // Mantine's `mod` is Ctrl or ⌘ everywhere; on macOS Ctrl+P moves the caret up a line.
          if (modKeyLabel() === '⌘' && !event.metaKey) return
          // Keeps the browser's print dialog shut, even when the panel can't open.
          event.preventDefault()
          // Opened under a modal or drawer, it would take the keyboard from the one in use.
          if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
          setEntryFilter('all')
          const field = entryFilterRef.current
          if (field && document.activeElement === field) field.select()
          else openNavigator({ transient: true })
        },
        { preventDefault: false },
      ],
    ],
    [],
    true,
  )
  // A collection crumb, or the entry menu's "Show in content panel", opens the panel as the rail's
  // Content button does, then the row takes focus.
  const [contentReveal, setContentReveal] = useState<ContentPanelReveal>()
  // Only ever rises: the navigator serves each seq once, and the request is cleared once served.
  const revealSeqRef = useRef(0)
  const revealInContentPanel = (
    reveal: { kind: 'collection' | 'entry'; path: string } | { kind: 'unsaved' },
  ) => {
    openNavigator()
    revealSeqRef.current += 1
    setContentReveal({ ...reveal, seq: revealSeqRef.current })
  }
  // An ask the panel closed on before serving it must not fire when the panel next opens.
  useEffect(() => {
    if (!contentPanelShown) setContentReveal(undefined)
  }, [contentPanelShown])
  // The content panel's All / Unsaved / Changed filter. It stays as chosen, emptied by a save or
  // not, except that Mod+P finds among all entries and another branch has its own sets: both reset it.
  const [entryFilter, setEntryFilter] = useState<EntryFilter>('all')
  useEffect(() => setEntryFilter('all'), [branchNameState])
  const showUnsaved = () => {
    setEntryFilter('unsaved')
    revealInContentPanel({ kind: 'unsaved' })
  }
  // What the branch changes against its base, read while the panel shows so Changed has its count,
  // and while an entry is open so its header knows to offer "Show changes".
  // The protected base has nothing to compare. Changed keeps its place while the branch list loads,
  // so the control doesn't re-flow then, and reads once the branch is known not to be the base. A
  // list that failed, or lacks the branch, offers none, so a branch just created can lack Changed
  // until the list catches up.
  const changesOffered = branchPending || currentBranch?.isProtected === false
  const changesAvailable = !!currentBranch && currentBranch.isProtected === false
  const changesRead = (contentPanelShown || !!currentEntry) && changesAvailable
  const branchChanges = useBranchChangesData(apiClient, branchNameState, changesRead)
  reloadChangesRef.current = async (branch) => {
    if (branch === branchNameState) await branchChanges.reload()
  }
  rereadChangesRef.current = branchChanges.reread
  // Submit, withdraw and a review move the branch's status, which no entries refresh follows.
  const changesStatusRef = useRef({ branch: branchNameState, status: currentBranch?.status })
  useEffect(() => {
    const seen = changesStatusRef.current
    changesStatusRef.current = { branch: branchNameState, status: currentBranch?.status }
    if (seen.branch === branchNameState && seen.status && seen.status !== currentBranch?.status) {
      void branchChanges.reload()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` is fresh each branch; only a status move matters
  }, [branchNameState, currentBranch?.status])
  // "Show changes": the entry compared stays set after a close, so the closing drawer keeps it.
  const [changesSubject, setChangesSubject] = useState<EntryChangesSubject>()
  const [changesOpen, setChangesOpen] = useState(false)
  // Its comparison stays keyed until the close transition ends, so the closing drawer keeps it.
  const [changesShown, setChangesShown] = useState(false)
  // Who opened the drawer, and the control that stands in for it once it is gone.
  const changesOpenerRef = useRef<{ el: HTMLElement | null; standIn: () => HTMLElement | null }>({
    el: null,
    standIn: () => null,
  })
  const showChangesRef = useRef<HTMLButtonElement>(null)
  // A confirm never opens over the drawer, nor while it closes: its focus return would take
  // focus out of the confirm. So "Delete entry" closes the drawer, and its exit opens the confirm.
  const deleteAfterChangesRef = useRef<LogicalPath>()
  useEffect(() => {
    deleteAfterChangesRef.current = undefined
    setChangesOpen(false)
    setChangesShown(false)
  }, [branchNameState])
  const entryChange = useEntryChangeData(
    apiClient,
    branchNameState,
    (changesOpen || changesShown) && changesSubject
      ? {
          logicalPath: changesSubject.logicalPath,
          from: changesSubject.from,
          id: changesSubject.contentId,
        }
      : undefined,
  )
  // The drawer's entry's conflicts, read while it shows one the branch lists.
  const changesConflictTarget =
    (changesOpen || changesShown) &&
    changesSubject?.contentId &&
    currentBranch?.conflictFiles?.includes(changesSubject.contentId as ContentId)
      ? { logicalPath: changesSubject.logicalPath, id: changesSubject.contentId }
      : undefined
  const entryConflict = useEntryConflictData(apiClient, branchNameState, changesConflictTarget)
  conflictsSavedRef.current = () => {
    void Promise.all([
      branchConflicts.reload(),
      entryConflict.reload(),
      handleReloadBranchData(),
    ]).catch(console.error)
  }
  // "Edit" on a card closes the drawer, and its exit focuses the field in the form.
  const focusAfterChangesRef = useRef<FieldConflict>()
  // An entry-level choice that replaces stored work, "Delete entry" or "Use latest version",
  // confirms once the drawer has closed; any way out of the confirm but Confirm opens it again.
  const confirmAfterChangesRef = useRef<EntryChoiceTarget>()
  const focusConflictField = (field: FieldConflict) => {
    revealForm()
    requestAnimationFrame(() => {
      const id = currentEntry?.contentId
      const value = id && (draftsRef.current[id] ?? loadedValuesRef.current[id])
      const schema = currentEntry?.schema
      if (!value || !schema) return
      const at = canopyPathOf(value, placeOf(field))
      const target = at && findFieldTarget(formatCanopyPath(at))
      if (target) focusFieldTarget(target.element)
    })
  }
  const resolveEntryConflict = async (
    logicalPath: string,
    id: string,
    mergeSha: string,
    choice: EntryConflictChoice,
    entryGone?: true,
  ): Promise<EntryChoiceRefusal | undefined> => {
    const branch = branchNameState
    const failed: EntryChoiceRefusal = {
      tone: 'error',
      message: 'Couldn’t save your choice. Try again.',
    }
    let answer: Awaited<ReturnType<typeof apiClient.conflicts.resolveEntry>> | undefined
    try {
      answer = await apiClient.conflicts.resolveEntry(
        { branch, entryPath: logicalPath },
        { id: id as ContentId, mergeSha, choice, ...(entryGone && { entryGone }) },
      )
    } catch (err) {
      if (!isUnanswered(err)) return failed
    }
    if (!answer || isGatewayFailure(answer) || answer.code === 'WRITE_OUTCOME_UNKNOWN') {
      // Reading the conflict again settles it: the card goes if the choice went through.
      void Promise.all([entryConflict.reload(), branchConflicts.reload()]).catch(console.error)
      return {
        tone: 'warning',
        message:
          'Your choice may have gone through even though the server didn’t answer. If this card is still here, choose again.',
      }
    }
    if (!answer.ok) {
      // The record moved on, or the entry moved or left the branch: what is left to choose shows.
      if (answer.code === 'CONFLICT_CHANGED' || answer.code === 'ENTRY_GONE') {
        void Promise.all([
          entryConflict.reload(),
          branchConflicts.reload(),
          refreshEntries(branch),
        ]).catch(console.error)
      }
      if (answer.status !== 409) return { ...failed, message: answer.error ?? failed.message }
      const error = answer.error ?? failed.message
      // A latest version that can't replace this entry leaves keeping yours, then editing it.
      return {
        tone: 'warning',
        message:
          choice === 'use-latest' && !answer.code
            ? `${error} Choose "${EDITOR_ACTIONS.keepYourVersion}", then edit it to match.`
            : error,
      }
    }
    // The entry's file may have changed, so its saved copy is read again.
    setLoadedValues((prev) => {
      if (!(id in prev)) return prev
      const { [id]: _reread, ...rest } = prev
      return rest
    })
    void Promise.all([
      branchConflicts.reload(),
      entryConflict.reload(),
      handleReloadBranchData(),
      refreshEntries(branch),
    ]).catch(console.error)
    return undefined
  }
  // An admin's release of a branch held as its record of conflicts was set aside.
  const handleReleaseConflictsHold = async (): Promise<ReleaseOutcome> => {
    const result = await releaseConflictsHold(apiClient, branchNameState)
    if ('released' in result) {
      notifications.show({
        message:
          result.wasHeld === true
            ? 'Hold released.'
            : result.wasHeld === false
              ? 'This branch was already released.'
              : 'This branch is no longer on hold.',
        color: 'green',
      })
      void branchConflicts.reload()
    }
    return result
  }
  keepConflictsRef.current = (items) => {
    void Promise.all(
      items.map((c) =>
        c.logicalPath
          ? resolveEntryConflict(c.logicalPath, c.contentId, c.mergeSha, 'keep')
          : Promise.resolve(undefined),
      ),
    ).then((answers) => {
      const refusals = answers.filter((r): r is EntryChoiceRefusal => r !== undefined)
      if (refusals.length === 0) return
      const more =
        refusals.length > 1 ? ` (${refusals.length} of ${items.length} weren’t kept.)` : ''
      notifications.show({
        message: `${refusals[0].message}${more}`,
        color: refusals.some((r) => r.tone === 'error') ? 'red' : 'yellow',
        autoClose: false,
      })
    })
  }
  const changesResolveEntry =
    changesSubject && entryConflict.data
      ? async (
          choice: EntryConflictChoice,
          { entryGone }: { entryGone?: true },
        ): Promise<EntryChoiceRefusal | undefined> => {
          const { contentId: id, mergeSha, kind } = entryConflict.data ?? {}
          if (!id || !mergeSha) return undefined
          if (choice === 'delete' || (choice === 'use-latest' && kind === 'unreadable')) {
            confirmAfterChangesRef.current = {
              logicalPath: changesSubject.logicalPath,
              id,
              mergeSha,
              title: changesSubject.title,
              choice,
            }
            setChangesOpen(false)
            return undefined
          }
          return resolveEntryConflict(changesSubject.logicalPath, id, mergeSha, choice, entryGone)
        }
      : undefined
  const confirmEntryChoice = (target: EntryChoiceTarget) => {
    const branch = branchNameState
    const deleting = target.choice === 'delete'
    let confirmed = false
    openConfirm({
      title: deleting ? 'Delete entry?' : 'Use the latest version?',
      children: (
        <Text size="sm">
          {deleting
            ? `“${target.title}” was deleted in the latest version. Deleting it here too removes your changes to it.`
            : `Your saved changes to “${target.title}” are replaced by the latest version.`}
        </Text>
      ),
      labels: {
        confirm: deleting ? EDITOR_ACTIONS.deleteEntry : EDITOR_ACTIONS.useLatestVersion,
        cancel: 'Cancel',
      },
      confirmProps: { color: 'red' },
      // Any way out but Confirm, Escape and the close button included, returns to "Show changes".
      onClose: () => {
        if (confirmed) return
        setChangesOpen(true)
        setChangesShown(true)
      },
      onConfirm: () => {
        confirmed = true
        void resolveEntryConflict(
          target.logicalPath,
          target.id,
          target.mergeSha,
          target.choice,
        ).then((refusal) => {
          if (refusal) {
            notifications.show({
              message: refusal.message,
              color: refusal.tone === 'error' ? 'red' : 'yellow',
              autoClose: false,
            })
          } else if (deleting) {
            closeEntry(target.logicalPath, branch)
          }
        })
      },
    })
  }
  // A choice made on an earlier merge of a field no longer counts once the record moved on, and
  // an entry whose conflicts are gone keeps none.
  const retainChoices = conflictChoices.retain
  const keepEntryChoices = conflictChoices.keepEntries
  // An entry no longer listed with conflicts, resolved elsewhere or by a later merge, keeps none.
  const listedConflicts = currentBranch?.conflictFiles?.length
    ? branchConflicts.data?.conflicts
    : currentBranch
      ? []
      : undefined
  const listedIds = listedConflicts?.map((c) => c.contentId).join(',')
  useEffect(() => {
    if (listedIds !== undefined) keepEntryChoices(new Set(listedIds.split(',').filter(Boolean)))
  }, [listedIds, keepEntryChoices])
  useEffect(() => {
    const id = changesConflictTarget?.id
    if (!id || entryConflict.data === undefined) return
    retainChoices(id, entryConflict.data?.fields ?? [])
  }, [changesConflictTarget?.id, entryConflict.data, retainChoices])
  // The toast's "Show changes" opens the first entry with conflicts, then, once it is open and
  // listed as changed, its drawer.
  const [pendingConflictShow, setPendingConflictShow] = useState<string>()
  showConflictsRef.current = () => {
    const branch = branchNameState
    void apiClient.conflicts
      .list({ branch })
      .then((answer) => {
        if (branch !== currentBranchRef.current) return
        const first = answer.ok
          ? answer.data?.conflicts.find(
              (c) => c.logicalPath && entriesState.some((e) => e.path === c.logicalPath),
            )
          : undefined
        if (!first?.logicalPath) return
        setPendingConflictShow(first.logicalPath)
        openEntry(first.logicalPath)
      })
      .catch(console.error)
  }
  useEffect(() => {
    if (!pendingConflictShow) return
    if (selectedPath !== pendingConflictShow) {
      setPendingConflictShow(undefined)
      return
    }
    if (currentEntry?.path !== pendingConflictShow) return
    const change = branchChanges.data?.entries.find(
      (e) => e.status !== 'deleted' && e.logicalPath === pendingConflictShow,
    )
    if (!change) return
    setPendingConflictShow(undefined)
    showEntryChanges(change, currentEntry.label ?? currentEntry.slug ?? '', 'header')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- showEntryChanges reads this render
  }, [pendingConflictShow, selectedPath, currentEntry, branchChanges.data])
  const showOpenEntryChanges = () => {
    const change =
      currentEntry &&
      branchChanges.data?.entries.find(
        (e) => e.status !== 'deleted' && e.logicalPath === currentEntry.path,
      )
    if (change) showEntryChanges(change, currentEntry.label ?? currentEntry.slug ?? '', 'header')
  }
  // The open entry's conflicts, said above its form, with the way to "Show changes".
  const openEntryConflictNotice =
    currentEntry?.contentId && currentBranch?.conflictFiles?.includes(currentEntry.contentId)
      ? {
          message: entryConflictNotice(
            branchConflicts.data?.conflicts.find((c) => c.contentId === currentEntry.contentId),
          ),
          onShowChanges: branchChanges.data?.entries.some(
            (e) => e.status !== 'deleted' && e.logicalPath === currentEntry.path,
          )
            ? showOpenEntryChanges
            : undefined,
        }
      : undefined
  const openEntryChange =
    currentEntry &&
    branchChanges.data?.entries.find(
      (e) => e.status !== 'deleted' && e.logicalPath === currentEntry.path,
    )
  const referenceTitles = useMemo(
    () => new Map(entriesState.map((e) => [e.contentId as string, e.title ?? e.label])),
    [entriesState],
  )
  const referenceTitle = useMemo(() => (id: string) => referenceTitles.get(id), [referenceTitles])
  /** A logical path in the labels the content tree shows: "Blog › hello". */
  const humanEntryPath = (logicalPath: string): string => {
    const parts = logicalPath.split('/').filter(Boolean)
    const collections = parts
      .slice(1, -1)
      .map((_, i) => collectionLabels.get(parts.slice(0, i + 2).join('/')))
      .filter((label): label is string => !!label)
    return [...collections, parts[parts.length - 1]].join(' › ')
  }
  const showEntryChanges = (
    entry: BranchChangeEntry,
    title: string,
    from: 'header' | 'deleted row',
  ) => {
    // The header's button gives way to the entry menu's trigger; a deleted entry's row, gone with
    // its panel, to the rail's Content button, never to another entry's controls.
    changesOpenerRef.current = {
      el: rememberOpener(),
      standIn:
        from === 'header'
          ? () => showChangesRef.current ?? navigatorToggleRef.current ?? contentToggleRef.current
          : () => contentToggleRef.current,
    }
    // A deleted entry has no row to read a schema from, so it borrows its type's from a sibling.
    const fields =
      entriesState.find((e) => e.path === entry.logicalPath)?.schema ??
      entriesState.find(
        (e) => e.collectionPath === entry.collectionPath && e.entryType === entry.entryType,
      )?.schema ??
      EMPTY_SCHEMA
    deleteAfterChangesRef.current = undefined
    setChangesSubject({
      logicalPath: entry.logicalPath,
      contentId: entry.contentId,
      status: entry.status,
      title,
      fields,
      ...(entry.previousLogicalPath && {
        from: entry.previousLogicalPath,
        movedFromLabel: humanEntryPath(entry.previousLogicalPath),
      }),
    })
    setChangesOpen(true)
    setChangesShown(true)
  }
  const changesReturnTarget = () =>
    returnTarget(changesOpenerRef.current.el, changesOpenerRef.current.standIn)
  // Where a refused comparison can still be looked at: the entry itself, if the branch has it and
  // it isn't the one open, and the pull request, for those who review it.
  const changesOpenEntry =
    changesSubject &&
    changesSubject.status !== 'deleted' &&
    changesSubject.logicalPath !== currentEntry?.path &&
    entriesState.some((e) => e.path === changesSubject.logicalPath)
      ? () => {
          setChangesOpen(false)
          openEntry(changesSubject.logicalPath)
        }
      : undefined
  const changesPullRequestUrl = isReviewer(userContext?.groups)
    ? currentBranch?.pullRequestUrl
    : undefined
  // The drawer's undo, delete and restore follow the form's rules: hidden without edit access,
  // disabled with the branch lock's reason while the branch takes no writes. Undo writes the open
  // entry's draft, through the functional update the remove-Undo uses, so it is an unsaved edit.
  const changesSubjectOpen =
    !!changesSubject &&
    !!currentEntry &&
    changesSubject.status !== 'deleted' &&
    changesSubject.logicalPath === currentEntry.path &&
    (changesSubject.contentId === undefined || changesSubject.contentId === currentEntry.contentId)
  const changesLockReason = latestWaiting
    ? WAITING_NOTICE
    : branchContentLocked
      ? describeBranchLock({
          branchStatus: currentBranch?.status,
          branchReadOnly: currentBranch?.readOnly,
          branchWriteBlocked: true,
          branchPending,
          branchMissing,
          reviewing: branchReviewing,
          pullRequestClosed: branchPullRequestClosed,
          approveBlocked: currentBranch?.approveBlocked,
        })
      : undefined
  const changesUndo: EntryChangesUndo | undefined =
    changesSubjectOpen && currentEntry && displayValue
      ? {
          // What the form shows: a draft hidden behind a lock isn't what the cards compare.
          value: displayValue,
          saved: loadedValues[currentEntry.contentId],
          update: (update) => {
            if (contentReadOnlyRef.current) return
            const contentId = currentEntry.contentId
            setDrafts((prev) => {
              const value = prev[contentId] ?? loadedValuesRef.current[contentId]
              if (!value) return prev
              const next = update(value)
              return next === value ? prev : { ...prev, [contentId]: next }
            })
          },
          threadsWithin: (path) => openThreadsWithin(displayComments, currentEntry.path, path),
        }
      : undefined
  // An entry the branch deleted has no row to carry `canEdit`; its collection's `canAddEntry`
  // stands in, and the server judges the entry's own path.
  const deletedSubjectCollection =
    changesSubject?.status === 'deleted'
      ? changesSubject.logicalPath.slice(0, changesSubject.logicalPath.lastIndexOf('/'))
      : undefined
  const restoreRefusedByPath =
    deletedSubjectCollection !== undefined &&
    findCollection(collectionsFromApi, deletedSubjectCollection)?.canAddEntry === false
  const changesRestoreEntry =
    changesSubject?.status === 'deleted' && changesSubject.contentId
      ? async (): Promise<RestoreRefusal | undefined> => {
          const { logicalPath, contentId, title } = changesSubject
          const branch = branchNameState
          let answer: Awaited<ReturnType<typeof apiClient.changes.restore>> | undefined
          try {
            answer = await apiClient.changes.restore(
              { branch, entryPath: logicalPath },
              { id: contentId as ContentId },
            )
          } catch (err) {
            if (!isUnanswered(err)) {
              return { tone: 'error', message: 'Couldn’t restore this entry. Try again.' }
            }
          }
          // A 409 whose write may have run is as unanswered as a timeout.
          const outcomeUnknown =
            !!answer &&
            !answer.ok &&
            (isGatewayFailure(answer) || answer.code === 'WRITE_OUTCOME_UNKNOWN')
          if (answer && !answer.ok && !outcomeUnknown) {
            return {
              tone: answer.status === 409 ? 'warning' : 'error',
              message: answer.error ?? 'Couldn’t restore this entry. Try again.',
            }
          }
          // Unmounted, as when the user changes, it must raise no toast naming this entry.
          if (!mountedRef.current) return undefined
          const entries = await refreshEntries(branch).catch(() => undefined)
          if (!mountedRef.current) return undefined
          void branchChanges.reload()
          if (answer?.ok && answer.data?.warning) {
            notifications.show({ message: answer.data.warning, color: 'yellow' })
          }
          if (answer?.ok && !entries) {
            notifications.show({
              message: `"${title}" is restored. Refresh the page to see it in the "Content" panel.`,
              color: 'yellow',
            })
            setChangesOpen(false)
            return undefined
          }
          // Unanswered, the entry list settles it: this entry, by id, listed again.
          if (
            !answer?.ok &&
            !entries?.some((e) => e.path === logicalPath && e.contentId === contentId)
          ) {
            return {
              tone: 'warning',
              message: `Restoring "${title}" may have gone through, but the server couldn’t confirm it. Check the "Content" panel for it before trying again.`,
            }
          }
          setChangesOpen(false)
          openEntry(logicalPath)
          return undefined
        }
      : undefined
  const changesDeleteEntry =
    changesSubjectOpen && changesSubject?.status === 'added'
      ? () => {
          deleteAfterChangesRef.current = changesSubject.logicalPath as LogicalPath
          setChangesOpen(false)
        }
      : undefined
  const runSaveAll = () => {
    void handleSaveAll()
      .then((result) => {
        if (!result) return
        showSaveAllResult(result, {
          // Focus goes to the entry's menu, where its reason's "Refresh from server" is.
          onOpenEntry: (path) => {
            openEntry(path)
            requestAnimationFrame(() => navigatorToggleRef.current?.focus())
          },
          onRetry: runSaveAll,
        })
      })
      .catch(console.error)
  }
  // The entry menu's trigger stands in for its item; once the entry is deleted, the rail's Content
  // button, where another entry is found.
  const entryChangeReturnTarget = entryChangeFromMenu
    ? () => navigatorToggleRef.current ?? contentToggleRef.current
    : undefined
  const navigatorReturnTarget = () =>
    returnTarget(navigatorOpenerRef.current, () => navigatorToggleRef.current)
  const branchReturnTarget = () =>
    returnTarget(branchOpenerRef.current, () => branchToggleRef.current)
  const settingsReturnTarget = () => settingsToggleRef.current

  // Keyed by its members, so the same set keeps its identity as drafts change on every keystroke.
  const dirtyKey = editedFiles
    .map((file) => file.path)
    .sort()
    .join('\n')
  const dirtyPaths = useMemo<ReadonlySet<string>>(
    () => new Set(dirtyKey ? dirtyKey.split('\n') : []),
    [dirtyKey],
  )

  // Slugs of the entries beside the one being renamed, for the duplicate check.
  const renameExistingSlugs = useMemo<ReadonlySet<string>>(
    () =>
      new Set(
        entriesState
          .filter(
            (e) =>
              e.collectionPath === renamingEntry?.collectionPath &&
              e.contentId !== renamingEntry?.contentId &&
              e.slug,
          )
          .map((e) => e.slug as string),
      ),
    [entriesState, renamingEntry],
  )

  // Tree expansion state - persists across panel close/open
  const treeExpandedStateRef = useRef<Record<string, boolean>>({})

  const treeControllerRef = useRef<TreeController | null>(null)

  const handleTreeControllerReady = (controller: TreeController) => {
    treeControllerRef.current = controller
  }

  const handleExpandedStateChange = (state: Record<string, boolean>) => {
    treeExpandedStateRef.current = state
  }

  const handleCollapseAll = () => {
    treeControllerRef.current?.collapseAllNodes()
    treeExpandedStateRef.current = {}
  }

  const handleExpandAll = () => {
    treeControllerRef.current?.expandAllNodes()
    treeExpandedStateRef.current = treeControllerRef.current?.expandedState ?? {}
  }

  const { resolveEntryLinks } = useEntryLinkResolution({
    entries: entriesState,
    contentRoot,
    entryLinkUrl,
  })

  // Resolved here, outside the form and its per-field crash boundaries, and during render, so
  // the preview never receives a bare reference id: a reference is its target or `null`.
  const { resolvedValue: previewValue, loadingState: previewLoadingState } = useReferenceResolution(
    {
      value: displayValue ?? EMPTY_VALUE,
      fields: schema,
      branch: branchNameState,
      entryKey: currentEntry?.contentId,
    },
  )

  const previewFrameData = useMemo(
    () => (displayValue ? resolveEntryLinks(previewValue) : displayValue),
    [previewValue, displayValue, resolveEntryLinks],
  )

  // Entry link context for the InsertEntryLink toolbar button
  const entryLinkContextValue = useMemo(
    () => ({
      entries: entriesState.map(
        (e): EntryLinkOption => ({
          contentId: e.contentId,
          label: e.label,
          title: e.title,
          slug: e.slug,
          collectionPath: e.collectionPath,
          collectionName: e.collectionName,
        }),
      ),
    }),
    [entriesState],
  )

  const CenteredMessage = ({ children }: { children: React.ReactNode }) => (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100%',
      }}
    >
      <Text size="sm" c="dimmed">
        {children}
      </Text>
    </div>
  )

  // A page that says it has nothing to show is asked again the next time its entry opens.
  const [noViewSrc, setNoViewSrc] = useState<string | undefined>()
  const entrySrc = currentEntry?.previewSrc
  if (noViewSrc !== undefined && noViewSrc !== entrySrc) setNoViewSrc(undefined)
  // Once the pane has unmounted with its focus, the entry's menu takes it, where Back lands too.
  const noViewTookFocusRef = useRef(false)
  useLayoutEffect(() => {
    if (noViewSrc !== undefined && noViewTookFocusRef.current) {
      focusIfIdle(navigatorToggleRef.current)
    }
    noViewTookFocusRef.current = false
  }, [noViewSrc])
  const shownPreviewSrc =
    currentEntry && entrySrc !== noViewSrc && isPreviewOn(currentEntry, previewContext)
      ? entrySrc
      : undefined

  const {
    onMarks: onPreviewMarks,
    clearMarks: clearPreviewMarks,
    marksNothing: previewMarksNothing,
    inexactMarks: previewInexactMarks,
  } = usePreviewMarks({
    src: shownPreviewSrc,
    highlightEnabled,
    fields: schema,
    data: displayValue,
  })

  // Only the default preview has the toolbar that maximizes and restores it. It stays maximized
  // while an entry loads. With no value after a failed load and no draft, the form shows instead,
  // and the choice reapplies once a value arrives.
  const previewCanMaximize = !renderPreview && Boolean(shownPreviewSrc) && !currentEntryUnavailable
  // The open entry's data is loading, not failed: the preview keeps its last page, dimmed.
  const previewPending =
    previewCanMaximize &&
    !previewFrameData &&
    loadFailedKey !== `${branchNameState}:${currentEntry?.contentId}`
  const previewShownMaximized =
    previewMaximized && previewCanMaximize && (Boolean(previewFrameData) || previewPending)
  useEffect(() => {
    if (!previewCanMaximize) setPreviewMaximized(false)
  }, [previewCanMaximize])

  // Enter in the transient panel focuses the opened entry's first field once it renders, else the
  // form pane; focus the user moved by then stays. A tree click, preview link or Back moves none.
  useEffect(() => {
    if (!formFocusPath) return
    if (selectedPath !== formFocusPath) return setFormFocusPath(null)
    if (currentEntry?.path !== formFocusPath) return
    const formShown = schema.length > 0 && !!displayValue
    const fieldless =
      currentEntryUnavailable ||
      currentEntry.canEdit === false ||
      schema.length === 0 ||
      loadFailedKey === `${branchNameState}:${currentEntry.contentId}`
    if (!formShown && !fieldless) return
    // Restoring the preview hands focus to its Maximize button; that isn't the user moving on.
    const focusedByRestore = formFocusRestoredRef.current ? document.activeElement : null
    formFocusRestoredRef.current = false
    const frame = requestAnimationFrame(() => {
      if (!focusIsIdle() && document.activeElement !== focusedByRestore) {
        return setFormFocusPath(null)
      }
      // The form is in view first; the next run focuses it.
      if (previewShownMaximized) {
        formFocusRestoredRef.current = true
        return setPreviewMaximized(false)
      }
      setFormFocusPath(null)
      const pane = document.getElementById(FORM_PANE_ID)
      const field = formShown ? pane?.querySelector<HTMLElement>('[data-canopy-field]') : null
      if (field) focusFieldTarget(field)
      else pane?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [
    formFocusPath,
    selectedPath,
    currentEntry,
    currentEntryUnavailable,
    schema.length,
    displayValue,
    loadFailedKey,
    branchNameState,
    previewShownMaximized,
  ])
  const [paneResizing, setPaneResizing] = useState(false)

  const previewErrorField = previewError?.fieldPath
    ? fieldBreadcrumb(schema, displayValue, previewError.fieldPath).join(' › ')
    : ''

  // An unavailable entry previews nothing: the site cannot read it, and a stored draft would
  // otherwise mount the frame at a page that answers not-found. The pane stays mounted while an
  // entry loads, so its toolbar never leaves on a switch.
  const defaultPreview =
    shownPreviewSrc && (previewFrameData || previewPending) && !currentEntryUnavailable ? (
      <PreviewPane
        src={shownPreviewSrc}
        onNoView={(src, hasFocus) => {
          setNoViewSrc(src)
          noViewTookFocusRef.current = hasFocus && src === entrySrc
        }}
        pending={previewPending}
        data={previewFrameData}
        isLoading={previewLoadingState}
        highlightEnabled={highlightEnabled}
        onPreviewError={setPreviewError}
        onMarks={onPreviewMarks}
        assetBase={authenticatedAssetBase(basePath)}
        mount={{ basePath, previewPrefix }}
        previewWidth={previewWidth}
        onPreviewWidthChange={setPreviewWidth}
        onHighlightToggle={() => {
          setHighlightEnabled(!highlightEnabled)
          clearPreviewMarks()
        }}
        marksNothing={previewMarksNothing}
        inexactMarks={previewInexactMarks}
        showMarkDiagnostics={userIsAdmin}
        layout={layout}
        maximized={previewShownMaximized}
        onMaximizedChange={(maximized) => {
          // A docked panel stays beside a maximized preview; an overlay one would sit inert under it.
          if (maximized && !contentPanelDocked) setNavigatorOpen(false)
          setPreviewMaximized(maximized)
        }}
        resizing={paneResizing}
        siteChrome={siteChrome}
        onSiteChromeChange={setSiteChrome}
        reveal={previewReveal}
        previewFollowsForm={previewFollowsForm}
        // Only beside a form, the one thing it follows.
        onPreviewFollowsFormChange={
          !currentEntryUnavailable &&
          currentEntry?.canEdit !== false &&
          schema.length > 0 &&
          // Kept while the next entry loads, so the toolbar never changes under a switch.
          (displayValue || previewPending)
            ? setPreviewFollowsForm
            : undefined
        }
        onNavigate={openPreviewLink}
        notice={
          previewError && (
            <Alert
              color="red"
              title="Preview error"
              withCloseButton
              onClose={() => setPreviewError(null)}
              radius={0}
            >
              {previewErrorField
                ? `${previewErrorField}: ${previewError.message}`
                : previewError.message}
            </Alert>
          )
        }
      />
    ) : (
      <Paper
        withBorder
        shadow="xs"
        h="100%"
        bg="var(--mantine-color-body)"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {/* The form pane beside it offers Switch branch…, so this one only says why. */}
        {!currentEntry && branchShowsNotAvailable ? (
          <BranchNotAvailableNotice align="center" data-testid="preview-branch-not-available" />
        ) : branchListFailed ? (
          <BranchesLoadFailedNotice align="center" data-testid="preview-branches-load-failed" />
        ) : (
          <Text size="sm" c="dimmed">
            {!branchNameState && busy
              ? 'Setting up your branch workspace…'
              : entriesInitializing
                ? 'Loading content…'
                : currentEntry && !shownPreviewSrc
                  ? NO_PREVIEW
                  : 'Select an item to start editing.'}
          </Text>
        )}
      </Paper>
    )

  const breadcrumbSegments = useMemo(
    () => buildBreadcrumbSegments(currentEntry, collectionLabels),
    [collectionLabels, currentEntry],
  )

  // The browser tab names the open entry and the site.
  const tabTitle = currentEntry
    ? `${currentEntry.label ?? currentEntry.slug} · ${siteTitle}`
    : siteTitle
  // The host page's title comes back on unmount only if the tab still shows the editor's: a route
  // navigated to may have set its own by then.
  const writtenTitleRef = useRef<string | null>(null)
  useEffect(() => {
    const hostTitle = document.title
    return () => {
      if (document.title === writtenTitleRef.current) document.title = hostTitle
    }
  }, [])
  useEffect(() => {
    document.title = tabTitle
    writtenTitleRef.current = tabTitle
  }, [tabTitle])

  const openBranchManager = (options?: { create?: boolean }) => {
    openBranchesDrawer(options?.create === true)
    // Always retry, not only when branchless. Besides the form pane's Retry on a
    // branchless start, opening the manager retries a failed branches fetch, and the fetch
    // is terminal on its own: SWRProvider sets shouldRetryOnError and
    // revalidateOnFocus false, and useBranchesData's refreshInterval
    // is 0 without data. Reloading is idempotent.
    loadBranches().catch(console.error)
  }

  const contentPanel = (
    <SidePanelHost
      id={CONTENT_PANEL_ID}
      title="Content"
      mode={contentPanelDocked ? 'docked' : 'overlay'}
      opened={contentPanelShown}
      width={contentPanelWidth}
      minWidth={CONTENT_PANEL_WIDTH_MIN}
      maxWidth={CONTENT_PANEL_WIDTH_MAX}
      onWidthChange={setContentPanelWidth}
      onClose={() => setContentPanelShown(false)}
      focusRequest={contentPanelFocusRequest}
      closeOnEscape={contentPanelTransient}
      // An entry opened by Enter takes focus in its form instead.
      returnFocusTo={() => (formFocusPath ? null : navigatorReturnTarget())}
      onFocusLeave={
        contentPanelTransient
          ? (target) => {
              if (!contentToggleRef.current?.contains(target)) setContentPanelTransient(false)
            }
          : undefined
      }
      data-testid="content-panel"
      actions={
        <>
          {navCollections &&
            navCollections.length > 0 &&
            !contentLocked &&
            (navCollections[0].onAdd || navCollections[0].onAddSubCollection) && (
              <Menu
                shadow="md"
                width={200}
                withinPortal
                position="bottom-end"
                // Its items open dialogs outside the panel, which would close a transient one.
                onOpen={keepContentPanelOpen}
              >
                <Tooltip label="Content actions" withinPortal>
                  <Menu.Target>
                    <ActionIcon variant="subtle" color="gray" aria-label="Content actions">
                      <IconDots size={16} />
                    </ActionIcon>
                  </Menu.Target>
                </Tooltip>
                <Menu.Dropdown>
                  {navCollections[0].onAdd && (
                    <Menu.Item
                      leftSection={<IconPlus size={14} />}
                      onClick={() => navCollections[0].onAdd?.()}
                    >
                      Add entry…
                    </Menu.Item>
                  )}
                  {navCollections[0].onAddSubCollection && (
                    <>
                      {navCollections[0].onAdd && <Menu.Divider />}
                      <Menu.Label>Admin</Menu.Label>
                      <Menu.Item
                        leftSection={<IconFolderPlus size={14} />}
                        onClick={() => navCollections[0].onAddSubCollection?.()}
                      >
                        Add collection…
                      </Menu.Item>
                    </>
                  )}
                </Menu.Dropdown>
              </Menu>
            )}
          <Tooltip label="Collapse all folders" withinPortal>
            <ActionIcon
              variant="subtle"
              color="gray"
              onClick={handleCollapseAll}
              aria-label="Collapse all folders"
            >
              <IconChevronUp size={16} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Expand all folders" withinPortal>
            <ActionIcon
              variant="subtle"
              color="gray"
              onClick={handleExpandAll}
              aria-label="Expand all folders"
            >
              <IconChevronDown size={16} />
            </ActionIcon>
          </Tooltip>
        </>
      }
    >
      <Box px="md">
        <EntryNavigator
          collections={navCollections}
          items={
            navCollections
              ? undefined
              : entriesState.map((e) => ({
                  path: e.path,
                  label: e.label,
                  title: e.title,
                  slug: e.slug,
                  status: entryStatusLabel(activeCollections, e),
                  route: buildPreviewRoute(e, previewContext),
                  missing: e.status === 'missing' || undefined,
                  noPage: !e.previewSrc || undefined,
                  readOnly: e.canEdit === false || undefined,
                }))
          }
          selectedPath={selectedPath}
          onSelect={openEntry}
          onTreeControllerReady={handleTreeControllerReady}
          expandedStateRef={treeExpandedStateRef}
          onExpandedStateChange={handleExpandedStateChange}
          onDeleteEntry={handleDeleteEntry}
          onRenameEntry={handleRenameEntry}
          onReorderEntry={userIsAdmin ? handleReorderEntry : undefined}
          hiddenRootPath={hiddenRootPath}
          loading={entriesInitializing}
          readOnly={contentLocked}
          readOnlyReason={
            branchPending
              ? undefined
              : latestWaiting
                ? WAITING_NOTICE
                : describeBranchLock({
                    branchStatus: currentBranch?.status,
                    branchReadOnly: currentBranch?.readOnly,
                    branchWriteBlocked: branchContentLocked,
                    branchMissing,
                    reviewing: branchReviewing,
                    pullRequestClosed: branchPullRequestClosed,
                    approveBlocked: currentBranch?.approveBlocked,
                  })
          }
          dirtyPaths={dirtyPaths}
          reveal={contentReveal}
          onRevealed={() => setContentReveal(undefined)}
          entryFilter={entryFilter === 'changed' && !changesOffered ? 'all' : entryFilter}
          onEntryFilterChange={setEntryFilter}
          onShowUnsaved={showUnsaved}
          onShowDeletedChanges={(entry, label) => showEntryChanges(entry, label, 'deleted row')}
          branchChanges={
            changesOffered
              ? {
                  base: branchChanges.data?.base ?? currentBranch?.baseBranch ?? 'the base branch',
                  data: branchChanges.data,
                  error: branchChanges.error,
                  onRetry: () => void branchChanges.reload(),
                  retrying: branchChanges.isValidating,
                }
              : undefined
          }
          unsavedCount={modifiedCount}
          unsavedEntries={editedFiles}
          entryListFailed={entriesLoadFailed && entriesState.length === 0}
          branchNotAvailable={branchShowsNotAvailable}
          onSwitchBranch={() => openBranchManager()}
          filterRef={entryFilterRef}
          filterShortcut={findShortcut}
          onFilterEnter={
            contentPanelTransient
              ? (path) => {
                  openEntry(path)
                  setContentPanelTransient(false)
                  setFormFocusPath(path)
                }
              : undefined
          }
          onFilterEscape={contentPanelTransient ? () => setContentPanelTransient(false) : undefined}
          onRowMenuOpen={keepContentPanelOpen}
        />
      </Box>
    </SidePanelHost>
  )

  return (
    <CanopyCMSProvider {...(themeOptions ?? {})}>
      <AssetContextProvider basePath={basePath}>
        <EditorShell
          topBar={
            <EditorHeader
              branchName={branchNameState}
              branchLabel={branchLabel}
              branchStatus={currentBranch?.status}
              busy={busy}
              modifiedCount={modifiedCount}
              onShowUnsaved={showUnsaved}
              draftStorageFailed={draftStorageFailed}
              userContext={userContext}
              branchCreatedBy={currentBranch?.createdBy}
              branchPullRequestState={currentBranch?.pullRequestState}
              branchAccess={currentBranch?.access}
              // Fail-closed for the same reason branchContentLocked above is:
              // isProtected/writeBlocked gate real actions in EditorHeader and EntryHeader
              // (hiding Submit, disabling Save and Save all), so a missing wire value must read as
              // "protected"/"blocked", not "unprotected"/"unblocked".
              // branchWriteBlocked reuses branchContentLocked itself rather than
              // re-deriving `?? true` a second time here, so there is exactly one
              // fail-closed computation of "are writes blocked" in this component.
              branchIsProtected={currentBranch?.isProtected ?? true}
              branchServerProtected={currentBranch?.isProtected}
              branchReadOnly={currentBranch?.readOnly}
              branchHold={currentBranch?.hold}
              openConflicts={openConflictCount}
              conflictRecordHeld={
                branchConflicts.data?.held
                  ? { ...(userIsAdmin && { onRelease: handleReleaseConflictsHold }) }
                  : undefined
              }
              branchApproveBlocked={currentBranch?.approveBlocked}
              branchWriteBlocked={branchContentLocked}
              branchLoading={branchLoading}
              branchPending={branchPending}
              branchMissing={branchMissing}
              branchToggleRef={branchToggleRef}
              baseUpdate={baseUpdateControl}
              latestWait={latestWait}
              latestChangesWaiting={baseUpdate.latestChangesWaiting}
              sharing={{
                branch: currentSummary,
                loading: branchPending,
                user: userContext,
                getUserMetadata: getCommentUserMetadata,
                onShare: (returnFocusTo) =>
                  currentSummary && openBarShare(currentSummary, returnFocusTo),
              }}
              shareControlRef={shareControlRef}
              onBranchReloadData={() => {
                void Promise.all([handleReloadBranchData(), refreshEntries(branchNameState)]).catch(
                  console.error,
                )
              }}
              onBranchDiscardDrafts={() => handleDiscardDrafts(() => branchToggleRef.current)}
              onBranchManagerOpen={openBranchManager}
              onNewBranch={() => openBranchManager({ create: true })}
              onSaveAll={runSaveAll}
              saveAllProgress={saveAllProgress}
              // On any entry: EntryHeader's `saving` is the open entry's alone.
              singleSaving={singleSaving !== null}
              // Save all finds each draft's entry in the list, so with none listed it would save nothing.
              entryListFailed={entriesLoadFailed && entriesState.length === 0}
              onSubmit={(returnFocusTo) => {
                if (branchNameState && !isSaveAllRunning()) {
                  handleSubmit(currentAddress, returnFocusTo).catch(console.error)
                }
              }}
              onWithdraw={(returnFocusTo) => {
                if (branchNameState && !isSaveAllRunning()) {
                  handleWithdraw(currentAddress, returnFocusTo).catch(console.error)
                }
              }}
              onApprove={(returnFocusTo) => {
                if (branchNameState && !isSaveAllRunning()) {
                  handleApprove(currentAddress, returnFocusTo).catch(console.error)
                }
              }}
              onRequestChanges={(returnFocusTo) => {
                if (branchNameState && !isSaveAllRunning()) {
                  handleRequestChanges(currentAddress, returnFocusTo).catch(console.error)
                }
              }}
            />
          }
          rail={
            <EditorRail
              contentPanelOpen={contentPanelShown}
              contentPanelId={CONTENT_PANEL_ID}
              onContentToggle={() =>
                contentPanelTransient
                  ? keepContentPanelOpen()
                  : contentPanelShown
                    ? setContentPanelShown(false)
                    : openNavigator()
              }
              contentToggleRef={contentToggleRef}
              contentShortcut={findShortcut}
              unsavedCount={modifiedCount}
              onCommentsOpen={
                clientOperatingStrategy(operatingMode ?? 'prod').supportsComments() &&
                branchNameState
                  ? () => setCommentsPanelOpen(true)
                  : undefined
              }
              commentsOpen={commentsPanelOpen}
              unresolvedCommentCount={comments.filter((t) => !t.resolved).length}
              mediaLibraryOpen={mediaLibraryOpen}
              onMediaLibraryOpen={() => setMediaLibraryOpen(true)}
              mediaButtonRef={mediaButtonRef}
              layout={layout}
              onLayoutChange={setLayout}
              layoutBlocked={previewShownMaximized}
              onPermissionManagerOpen={
                userIsAdmin ? () => setPermissionManagerOpen(true) : undefined
              }
              onGroupManagerOpen={userIsAdmin ? () => setGroupManagerOpen(true) : undefined}
              onSystemHealthOpen={userIsAdmin ? () => setSystemHealthOpen(true) : undefined}
              settingsToggleRef={settingsToggleRef}
              AccountComponent={AccountComponent}
              onAccountClick={onAccountClick}
              onLogoutClick={onLogoutClick}
            />
          }
          panel={contentPanelDocked && layout === 'side' ? contentPanel : undefined}
          main={
            <Box h="100%" style={{ display: 'flex', flexDirection: 'column' }}>
              <EntryHeader
                currentEntry={currentEntry}
                // True exactly while the form below shows "Setting up…" or "Loading content…".
                entryLoading={!currentEntry && ((!branchNameState && busy) || entriesInitializing)}
                branchName={branchNameState}
                busy={busy}
                breadcrumbSegments={breadcrumbSegments}
                // A draft kept for an unavailable entry stays in storage but cannot be saved.
                hasUnsavedChanges={
                  !currentEntryUnavailable && !contentReadOnly && isSelectedDirty()
                }
                entryHasDraft={isSelectedDirty()}
                entryReadOnly={currentEntry?.canEdit === false}
                entryUnavailable={currentEntryUnavailable}
                draftStorageFailed={draftStorageFailed}
                branchStatus={currentBranch?.status}
                branchReadOnly={currentBranch?.readOnly}
                branchWriteBlocked={branchContentLocked}
                writesWaitReason={latestWaiting ? WAITING_NOTICE : undefined}
                branchLoading={branchLoading}
                branchPending={branchPending}
                branchMissing={branchMissing}
                branchReviewing={branchReviewing}
                branchPullRequestClosed={branchPullRequestClosed}
                branchApproveBlocked={currentBranch?.approveBlocked}
                onCollectionOpen={(path) => revealInContentPanel({ kind: 'collection', path })}
                onEntryReveal={() =>
                  currentEntry && revealInContentPanel({ kind: 'entry', path: currentEntry.path })
                }
                navigatorToggleRef={navigatorToggleRef}
                onShowChanges={
                  openEntryChange
                    ? () =>
                        showEntryChanges(
                          openEntryChange,
                          currentEntry?.label ?? currentEntry?.slug ?? '',
                          'header',
                        )
                    : undefined
                }
                showChangesPending={changesOffered && !!currentEntry}
                showChangesRef={showChangesRef}
                onFileReload={() => handleReload(() => navigatorToggleRef.current)}
                onFileDiscardDraft={() => handleDiscardFileDraft(() => navigatorToggleRef.current)}
                onEntryRename={() => currentEntry && handleRenameEntry(currentEntry.path, true)}
                onEntryDelete={() => currentEntry && handleDeleteEntry(currentEntry.path, true)}
                onSave={currentEntryUnavailable ? noop : handleSave}
                saveAllRunning={!!saveAllProgress}
                saving={
                  singleSaving?.branch === branchNameState &&
                  singleSaving.contentId === currentEntry?.contentId
                }
                savedSignal={lastSaved?.seq}
                savedHere={
                  lastSaved?.branch === branchNameState &&
                  lastSaved.contentId === currentEntry?.contentId
                }
              />
              {/* A maximized preview covers the panes only, so the entry header stays above it. */}
              <Box style={{ flex: '1 1 0%', minHeight: 0 }}>
                <PaneLayout
                  formAside={contentPanelDocked && layout === 'stacked' ? contentPanel : undefined}
                  formOverlay={contentPanelDocked ? undefined : contentPanel}
                  formInert={contentOverlayShown}
                  previewMaximized={previewShownMaximized}
                  // Sizing the pane, by pointer or key, gives the page the pane's width.
                  onSeparatorDrag={(dragging) => {
                    setPaneResizing(dragging)
                    if (dragging) setPreviewWidth('fit')
                  }}
                  arrangement={layout}
                  sideSplitPercent={sideSplitPercent}
                  stackedSplitPercent={stackedSplitPercent}
                  onSplitPercentChange={(arrangement, percent) => {
                    setSplitPercent(arrangement, percent)
                    setPreviewWidth('fit')
                  }}
                  preview={
                    renderPreview && currentEntry && !currentEntryUnavailable
                      ? renderPreview(currentEntry, displayValue)
                      : defaultPreview
                  }
                  form={
                    !currentEntry && branchShowsNotAvailable ? (
                      <Center h="100%">
                        <BranchNotAvailableNotice
                          align="center"
                          onSwitchBranch={() => openBranchManager()}
                          data-testid="form-branch-not-available"
                        />
                      </Center>
                    ) : branchListFailed ? (
                      <Center h="100%">
                        <BranchesLoadFailedNotice
                          align="center"
                          onRetry={() => void loadBranches().catch(console.error)}
                          retrying={busy}
                          data-testid="form-branches-load-failed"
                        />
                      </Center>
                    ) : !currentEntry ? (
                      <CenteredMessage>
                        {!branchNameState && busy
                          ? 'Setting up your branch workspace…'
                          : entriesInitializing
                            ? 'Loading content…'
                            : 'Select an item to start editing.'}
                      </CenteredMessage>
                    ) : currentEntryUnavailable ? (
                      <UnavailableEntryNotice
                        schemaRefs={
                          currentEntry.unavailable ? [currentEntry.unavailable.schemaRef] : []
                        }
                      />
                    ) : currentEntry.canEdit === false ? (
                      <NoEditPermissionNotice entryLabel={currentEntry.label} />
                    ) : schema.length > 0 && displayValue ? (
                      <EntryLinkContext.Provider value={entryLinkContextValue}>
                        <SiteMdxAllowContext.Provider value={mdxAllow}>
                          <PreviewFollowContext.Provider value={followInPreview ?? null}>
                            <FormRenderer
                              notice={
                                (latestWait !== 'none' ||
                                  hiddenDraftNotice ||
                                  isOverReferenceLimit(currentEntry.contentId)) && (
                                  <>
                                    {latestWait !== 'none' && (
                                      <BaseUpdateNotice
                                        wait={latestWait}
                                        hidesDraft={draftHidden && latestWaiting}
                                      />
                                    )}
                                    {isOverReferenceLimit(currentEntry.contentId) && (
                                      <ReferenceLimitNotice readOnly={contentReadOnly} />
                                    )}
                                    {hiddenDraftNotice && (
                                      <ReadOnlyDraftNotice
                                        permanentlyReadOnly={
                                          (currentBranch?.isProtected ?? true) ||
                                          currentBranch?.status === 'archived'
                                        }
                                        // A hidden draft's discard changes nothing on screen, so it says so.
                                        onDiscard={() =>
                                          handleDiscardFileDraft(() => navigatorToggleRef.current, {
                                            announce: true,
                                          })
                                        }
                                      />
                                    )}
                                  </>
                                )
                              }
                              fields={schema}
                              value={displayValue}
                              readOnly={contentReadOnly}
                              onRemoved={handleFieldRemoved}
                              savedValue={loadedValue}
                              commentBlockedReason={commentBlockedReason}
                              removedItemFieldLabel={commentFieldLabel}
                              onGetUserMetadata={getCommentUserMetadata}
                              header={{
                                title: currentEntry.label,
                                typeLabel: entryTypeLabel(activeCollections, currentEntry),
                              }}
                              // The one writer of drafts. Read-only content gets none, whatever a
                              // field emits (MDXEditor's mount-time normalisation included).
                              onChange={(next) => {
                                const contentId = currentEntry?.contentId
                                if (contentId && !contentReadOnlyRef.current) {
                                  // Every list item keeps a key, whatever field made it.
                                  const keyed = withItemKeys(schema, next, 'random')
                                  setDrafts((prev) => ({ ...prev, [contentId]: keyed }))
                                }
                              }}
                              customRenderers={customRenderers}
                              branch={branchNameState}
                              comments={displayComments}
                              currentEntryPath={selectedPath}
                              currentUserId={commentUserId}
                              canResolve={canResolveAnyComment}
                              focusedFieldPath={focusedFieldPath}
                              highlightThreadId={highlightThreadId}
                              onAddComment={handleAddDisplayedComment}
                              onResolveThread={handleResolveThread}
                              fieldErrors={fieldErrors}
                              format={currentEntry.format}
                              conflictNotice={openEntryConflictNotice}
                            />
                          </PreviewFollowContext.Provider>
                        </SiteMdxAllowContext.Provider>
                      </EntryLinkContext.Provider>
                    ) : schema.length === 0 ? (
                      <CenteredMessage>No fields to edit.</CenteredMessage>
                    ) : loadFailedKey !== `${branchNameState}:${currentEntry.contentId}` ? (
                      <Stack gap="lg" p="md" data-testid="entry-loading-skeleton">
                        {[0, 1, 2].map((row) => (
                          <Stack key={row} gap={6}>
                            <Skeleton h={12} w={120} />
                            <Skeleton h={36} />
                          </Stack>
                        ))}
                      </Stack>
                    ) : (
                      <Alert
                        color="red"
                        variant="light"
                        m="md"
                        title="This entry couldn't be loaded."
                        data-testid="entry-load-failed"
                      >
                        <Button
                          variant="default"
                          onClick={() => {
                            setLoadFailedKey(null)
                            setLoadAttempt((attempt) => attempt + 1)
                          }}
                        >
                          Retry
                        </Button>
                      </Alert>
                    )
                  }
                />
              </Box>
              {/* Always mounted, so screen readers hear a preview give way after the entry opened. */}
              <VisuallyHidden role="status" data-testid="no-view-status">
                {noViewSrc !== undefined && noViewSrc === entrySrc && NO_PREVIEW}
              </VisuallyHidden>
            </Box>
          }
          overlays={
            <>
              <BranchesDrawer
                opened={branchManagerOpen}
                onClose={() => setBranchManagerOpen(false)}
                confirmOpen={branchConfirmOpen || branchOverlayOpen}
                returnFocusTo={branchReturnTarget}
              >
                <BranchManager
                  key={branchManagerOpening.seq}
                  startCreating={branchManagerOpening.create}
                  branches={branchSummaries}
                  mode={operatingMode}
                  user={userContext}
                  currentBranchName={currentBranch?.name ?? branchNameState}
                  currentWorkflowBlockedReason={
                    saveAllProgress
                      ? 'Wait for Save all to finish.'
                      : latestWaiting
                        ? WAITING_SUBMIT_REASON
                        : undefined
                  }
                  currentBaseUpdate={baseUpdateControl}
                  onSelect={async (name) => {
                    try {
                      await handleBranchChange(name)
                      setBranchManagerOpen(false)
                    } catch (err) {
                      console.error('Branch change failed or was cancelled:', err)
                      // Don't close branch manager if there was an error or user cancelled
                    }
                  }}
                  onBeforeCreate={confirmCreateBranch}
                  onCreate={handleCreateBranch}
                  // A Save all mid-run on the open branch would be submitted partway through.
                  onSubmit={(name) => {
                    if (namesBranch(name, branchNameState) && isSaveAllRunning()) return
                    handleSubmit(name).catch((err) => console.error(err))
                  }}
                  onWithdraw={(name) => {
                    if (namesBranch(name, branchNameState) && isSaveAllRunning()) return
                    handleWithdraw(name).catch((err) => console.error(err))
                  }}
                  onApprove={(name) => {
                    if (namesBranch(name, branchNameState) && isSaveAllRunning()) return
                    handleApprove(name).catch((err) => console.error(err))
                  }}
                  onRequestChanges={(name) => {
                    if (namesBranch(name, branchNameState) && isSaveAllRunning()) return
                    handleRequestChanges(name).catch((err) => console.error(err))
                  }}
                  onDelete={(name) => {
                    handleDelete(name).catch((err) => console.error(err))
                  }}
                  onArchive={(name) => {
                    if (namesBranch(name, branchNameState) && isSaveAllRunning()) return
                    handleArchive(name).catch((err) => console.error(err))
                  }}
                  onClose={() => setBranchManagerOpen(false)}
                  comments={comments}
                  currentUserId={commentUserId}
                  canResolve={canResolveAnyComment}
                  onAddComment={handleAddComment}
                  onResolveThread={handleResolveThread}
                  highlightThreadId={highlightThreadId}
                  onGetUserMetadata={canResolveUserNames ? handleGetUserMetadata : undefined}
                  onGetOwnerMetadata={getCommentUserMetadata}
                  onGetCommentUserMetadata={getCommentUserMetadata}
                  onAccessChanged={() => void loadBranches().catch(console.error)}
                  onOverlayChange={setBranchOverlayOpen}
                />
              </BranchesDrawer>
              {barShareBranch && userContext && (
                <ShareBranchDialog
                  // Beside CommentsPanel, which the branch's name keys too.
                  key={`share:${barShareBranch.name}`}
                  opened={!!barShare?.opened}
                  onClose={() => setBarShare((current) => current && { ...current, opened: false })}
                  onChanged={() => void loadBranches().catch(console.error)}
                  branch={barShareBranch}
                  urlName={urlBranchName(barShareBranch.name)}
                  user={userContext}
                  getUserMetadata={getCommentUserMetadata}
                  returnFocusTo={barShare?.returnFocusTo}
                />
              )}
              {changesSubject && (
                <LazyEntryChangesDrawer
                  opened={changesOpen}
                  onClose={() => setChangesOpen(false)}
                  onExited={() => {
                    setChangesShown(false)
                    const editing = focusAfterChangesRef.current
                    focusAfterChangesRef.current = undefined
                    if (editing) focusConflictField(editing)
                    const confirming = confirmAfterChangesRef.current
                    confirmAfterChangesRef.current = undefined
                    if (confirming) confirmEntryChoice(confirming)
                    const deleting = deleteAfterChangesRef.current
                    deleteAfterChangesRef.current = undefined
                    // Opened as from the entry menu, whose trigger stands in for the gone button.
                    if (deleting && deleting === changesSubject.logicalPath) {
                      handleDeleteEntry(deleting, true)
                    }
                  }}
                  returnFocusTo={changesReturnTarget}
                  base={branchChanges.data?.base ?? currentBranch?.baseBranch ?? 'the base branch'}
                  subject={{
                    ...changesSubject,
                    unsavedEdits:
                      changesSubject.logicalPath === currentEntry?.path && isSelectedDirty(),
                  }}
                  state={entryChange}
                  referenceTitle={referenceTitle}
                  onOpenEntry={changesOpenEntry}
                  pullRequestUrl={changesPullRequestUrl}
                  undo={changesUndo}
                  noEditReason={
                    (changesSubjectOpen && currentEntry?.canEdit === false) || restoreRefusedByPath
                      ? NO_EDIT_ACCESS_REASON
                      : undefined
                  }
                  lockedReason={changesLockReason}
                  onDeleteEntry={changesDeleteEntry}
                  onRestoreEntry={
                    // A deleted entry with conflicts open is settled on its conflict card first: a
                    // deleted-on-branch card restores it, and with field conflicts a restore would
                    // bring back the latest version unchanged, which "Show changes" doesn't list,
                    // leaving them with nowhere to be chosen. Once they're kept, this offers it.
                    entryConflict.data ? undefined : changesRestoreEntry
                  }
                  conflicts={
                    changesConflictTarget
                      ? {
                          state: entryConflict,
                          adminBaseBranch: userIsAdmin ? currentBranch?.baseBranch : undefined,
                          choices: conflictChoices.choicesFor(changesConflictTarget.id),
                          onChoose: (field, choice, decided) =>
                            conflictChoices.choose(
                              changesConflictTarget.id,
                              field.key,
                              field.mergeSha,
                              choice,
                              decided,
                            ),
                          onEdit: changesSubjectOpen
                            ? (field) => {
                                focusAfterChangesRef.current = field
                                setChangesOpen(false)
                              }
                            : undefined,
                          onResolveEntry: changesResolveEntry,
                          unsavedEdits: isDirtyForEntry(changesSubject.logicalPath),
                        }
                      : undefined
                  }
                />
              )}
              {branchNameState && (
                <CommentsPanel
                  key={branchNameState}
                  opened={commentsPanelOpen}
                  branchName={branchLabel}
                  comments={displayComments}
                  canResolve={canResolveAnyComment}
                  currentUserId={commentUserId}
                  entryLabel={commentEntryLabel}
                  fieldLabel={commentFieldLabel}
                  onAddComment={handleAddDisplayedComment}
                  onResolveThread={handleResolveThread}
                  onClose={() => setCommentsPanelOpen(false)}
                  onJumpToField={jumpToThreadField}
                  onGetUserMetadata={getCommentUserMetadata}
                  onJumpToEntry={handleJumpToEntry}
                  onJumpToBranch={handleJumpToBranch}
                />
              )}

              {userIsAdmin && (
                <GroupManager
                  opened={groupManagerOpen}
                  onClose={() => setGroupManagerOpen(false)}
                  returnFocusTo={settingsReturnTarget}
                  internalGroups={groupsData}
                  loading={groupsLoading}
                  canEdit={userIsAdmin}
                  onSave={handleSaveGroups}
                  onSearchUsers={handleSearchUsers}
                  onGetUserMetadata={handleGetUserMetadata}
                  onSearchExternalGroups={handleSearchExternalGroups}
                />
              )}

              {userIsAdmin && (
                <PermissionManager
                  opened={permissionManagerOpen}
                  onClose={() => setPermissionManagerOpen(false)}
                  returnFocusTo={settingsReturnTarget}
                  collections={activeCollections}
                  contentRoot={contentRoot}
                  permissions={permissionsData}
                  loading={permissionsLoading}
                  canEdit={userIsAdmin}
                  onSave={handleSavePermissions}
                  onSearchUsers={handleSearchUsers}
                  onGetUserMetadata={handleGetUserMetadata}
                  onListGroups={handleListGroups}
                />
              )}

              {userIsAdmin && (
                <SystemHealthPanel
                  opened={systemHealthOpen}
                  onClose={() => setSystemHealthOpen(false)}
                  returnFocusTo={settingsReturnTarget}
                />
              )}

              <MediaLibrary
                opened={mediaLibraryOpen}
                onClose={() => setMediaLibraryOpen(false)}
                mode="manage"
                returnFocusTo={() => mediaButtonRef.current}
              />

              {userIsAdmin && (
                <CollectionEditor
                  isOpen={collectionEditorOpen}
                  editingCollection={editingCollection}
                  parentPath={collectionEditorParentPath}
                  availableSchemas={availableSchemas}
                  onSave={handleCollectionSave}
                  onAddEntryType={
                    editingCollection
                      ? (path, entryType) => addEntryType(path, entryType)
                      : undefined
                  }
                  onUpdateEntryType={
                    editingCollection
                      ? (path, name, updates) => updateEntryType(path, name, updates)
                      : undefined
                  }
                  onRemoveEntryType={
                    editingCollection ? (path, name) => removeEntryType(path, name) : undefined
                  }
                  onReloadEntryTypes={editingCollection ? readEntryTypes : undefined}
                  onClose={handleCloseCollectionEditor}
                  isSaving={schemaLoading}
                  error={collectionEditorError}
                  restored={restoredCollectionInput}
                  onDiscardRestored={() => {
                    collectionDraftRef.current = null
                    setRestoredCollectionInput(null)
                  }}
                />
              )}

              {renamingEntry && (
                <RenameEntryModal
                  isOpen={renameModalOpen}
                  entryLabel={renamingEntry.label}
                  nameSource={entryNameSource(
                    activeCollections,
                    renamingEntry,
                    entryValue(renamingEntry),
                  )}
                  hasPage={!!renamingEntry.previewSrc}
                  currentSlug={renamingEntry.slug || ''}
                  onSave={handleRenameSubmit}
                  // `renamingEntry` stays until the next rename, so the dialog plays its exit and
                  // returns focus.
                  onClose={() => {
                    setRenameModalOpen(false)
                    setRenameModalError(null)
                  }}
                  isSaving={renameModalSaving}
                  returnFocusTo={entryChangeReturnTarget}
                  error={renameModalError?.mayHaveLanded ? null : renameModalError?.message}
                  warning={renameModalError?.mayHaveLanded ? renameModalError.message : null}
                  existingSlugs={renameExistingSlugs}
                  previewPath={(slug) =>
                    previewPathFor({
                      collectionPath: renamingEntry.collectionPath ?? '',
                      collectionName: renamingEntry.collectionName,
                      slug,
                      entryType: renamingEntry.entryType,
                    })
                  }
                />
              )}

              {createModalCollection && (
                <EntryCreateModal
                  isOpen={createModalOpen}
                  collectionLabel={createModalCollection.label || createModalCollection.name}
                  entryTypes={createModalEntryTypes}
                  onCreate={handleCreateModalSubmit}
                  onClose={closeCreateModal}
                  isCreating={createModalCreating}
                  error={createModalError}
                  existingSlugs={createModalExistingSlugs}
                  previewPath={(slug, entryTypeName) =>
                    previewPathFor({
                      collectionPath: createModalCollection.path,
                      collectionName: createModalCollection.name,
                      slug,
                      entryType: entryTypeName,
                    })
                  }
                />
              )}

              <ConfirmDeleteModal
                isOpen={deleteCollectionModalOpen}
                title="Delete Collection"
                message="Are you sure you want to delete this collection? This cannot be undone."
                confirmLabel="Delete Collection"
                onConfirm={confirmDeleteCollection}
                onClose={() => {
                  setDeleteCollectionModalOpen(false)
                  setDeletingCollectionPath(null)
                }}
                loading={deleteInProgress}
              />

              <ConfirmDeleteModal
                isOpen={deleteEntryModalOpen}
                title="Delete entry"
                message={
                  deletingEntryReferencedBy
                    ? referencedDeleteMessage(deletingEntryReferencedBy)
                    : `Delete ${deletingEntryLabel ? `"${deletingEntryLabel}"` : 'this entry'}? This cannot be undone.`
                }
                confirmLabel={deletingEntryReferencedBy ? 'Delete anyway' : 'Delete entry'}
                onConfirm={confirmDeleteEntry}
                onClose={closeDeleteEntryModal}
                loading={deleteInProgress}
                returnFocusTo={entryChangeReturnTarget}
              >
                {deletingEntryReferencedBy && (
                  <ReferencedByList
                    referencedBy={deletingEntryReferencedBy}
                    onOpenEntry={(entryPath) => {
                      closeDeleteEntryModal()
                      openEntry(entryPath)
                    }}
                  />
                )}
              </ConfirmDeleteModal>
            </>
          }
        />
      </AssetContextProvider>
    </CanopyCMSProvider>
  )
}

export default Editor
