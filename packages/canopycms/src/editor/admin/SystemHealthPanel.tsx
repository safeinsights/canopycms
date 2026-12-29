'use client'

/**
 * SystemHealthPanel - Admin-only modal surfacing observability endpoints:
 * task-queue/worker liveness (Overview), task recovery (Tasks), and
 * branch-directory recovery (Branches).
 *
 * Visibility is the caller's responsibility: Editor.tsx renders/opens this
 * only for admins (see isAdmin(userContext?.groups)); this component does not
 * re-check that itself, same as GroupManager and PermissionManager.
 */

import { useRef, useState, type RefObject } from 'react'
import {
  Alert,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Modal,
  NumberInput,
  Paper,
  SegmentedControl,
  SimpleGrid,
  Spoiler,
  Stack,
  Table,
  Tabs,
  Text,
  ThemeIcon,
  Tooltip,
} from '@mantine/core'
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react'
import { openConfirm } from '../utils/confirm-modal'
import { focusReturnProps } from '../utils/focus-return'
import { formatRelativeTime } from '../relative-time'
import { EDITOR_ACTIONS } from '../copy'
import type { AgeDeletionHold } from '../../branch-archive'
import {
  useSystemHealth,
  type UseSystemHealthReturn,
  type AdminTaskStatus,
  type DeletableTaskStatus,
} from './useSystemHealth'
import type { AdminStatusData, WorkerLiveness } from '../../api/admin'
import type { DuplicateContentId } from '../../content-id-index'
import type { OperatingMode } from '../../operating-mode'
import type { Task, CorruptTaskFile } from '../../task-queue'
import type { BranchHealthEntry, DuplicateIdScan } from '../../branch-health'
import {
  ageDeletionHold,
  archivedBefore,
  archivedCutoff,
  deletableByAge,
} from '../../branch-archive'
import type {
  ArchivedSweepReport,
  BaseRefreshReport,
  BaseSchemaHold,
  BranchHold,
  BranchMetadata,
  UnpublishableBranch,
  UnpublishableBranchesReport,
} from '../../types'
import { escapeForLog } from '../../utils/escape-text'
import { TooltipDetail } from '../components/TooltipDetail'
import { DISMISS_UNPUBLISHED_ATTRIBUTE, UnpublishedAtMergeAlert } from './UnpublishedAtMergeAlert'
import { ConflictsStatusAlert } from './ConflictsStatusAlert'
import {
  HOLD_BADGE,
  branchHoldMessage,
  branchStatusPresentation,
  endSentence,
} from '../branch-status'

// ============================================================================
// Small pure helpers
// ============================================================================

const PROVISIONING_LOCK_FRESH_MS = 5 * 60_000
const ORPHAN_YOUTH_THRESHOLD_MS = 15 * 60_000

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Humanize a millisecond duration as e.g. "45s", "12m", "3h 5m", "2d 4h". */
function formatAgeMs(ms: number): string {
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const totalHours = Math.floor(totalMinutes / 60)
  if (totalHours < 24) return `${totalHours}h ${totalMinutes % 60}m`
  const totalDays = Math.floor(totalHours / 24)
  return `${totalDays}d ${totalHours % 24}h`
}

/**
 * Whether the Purge button should be disabled for this row, and why (tooltip).
 * - Base branch: never purgeable — the server already 400s this (UX
 *   consistency, not a new rail); see purgeBranchDirHandler in
 *   api/admin-branch-health.ts.
 * - Fresh provisioning lock ([H1] freshness rail): provisioning may
 *   genuinely be in progress, for either row kind.
 * - Orphan-only youth rail: a directory younger than
 *   ORPHAN_YOUTH_THRESHOLD_MS may still be mid-clone, before branch.json is
 *   written. Corrupt-metadata dirs are exempt server-side too (a
 *   parseable-then-corrupted file isn't a mid-clone signature).
 */
function purgeGateFor(entry: BranchHealthEntry): { disabled: boolean; tooltip?: string } {
  if (entry.isBaseBranch) {
    return { disabled: true, tooltip: 'The base branch can never be purged.' }
  }
  const lockFresh =
    !!entry.provisioningLock && entry.provisioningLock.ageMs < PROVISIONING_LOCK_FRESH_MS
  if (entry.kind === 'orphan') {
    const tooYoung = (entry.ageMs ?? 0) < ORPHAN_YOUTH_THRESHOLD_MS
    const disabled = lockFresh || tooYoung
    return {
      disabled,
      tooltip: disabled
        ? 'This may be a clone in progress. Try again in a few minutes.'
        : undefined,
    }
  }
  return {
    disabled: lockFresh,
    tooltip: lockFresh
      ? 'Provisioning, or the worker syncing this branch, may be in progress. Try again in a few minutes.'
      : undefined,
  }
}

/** Purge stays focusable while gated (`aria-disabled`), so its reason opens on focus and touch. */
function PurgeButton({
  entry,
  gate,
  onPurge,
}: {
  entry: BranchHealthEntry
  gate: { disabled: boolean; tooltip?: string }
  onPurge: (dirName: string) => void
}) {
  return (
    <Tooltip label={gate.tooltip} disabled={!gate.disabled}>
      <Button
        variant="light"
        color="red"
        data-disabled={gate.disabled ? true : undefined}
        aria-disabled={gate.disabled ? true : undefined}
        data-testid={`purge-dir-${entry.dirName}`}
        onClick={() => {
          if (!gate.disabled) onPurge(entry.dirName)
        }}
      >
        Purge
      </Button>
    </Tooltip>
  )
}

function workerLivenessBadge(
  worker: WorkerLiveness,
  mode: OperatingMode,
): { color: string; label: string } {
  if (mode === 'dev') {
    return { color: 'gray', label: `Worker: ${worker.state}` }
  }
  switch (worker.state) {
    case 'alive':
      return { color: 'green', label: 'Worker: alive' }
    case 'stale':
      return { color: 'yellow', label: 'Worker: stale (possible crash)' }
    case 'absent':
    default:
      return { color: 'red', label: 'Worker: absent' }
  }
}

const BASE_REFRESH_LABELS: Record<BaseRefreshReport['outcome'], string> = {
  refreshed: 'fast-forwarded',
  'up-to-date': 'up to date',
  'skipped-dirty': 'refresh skipped (uncommitted changes)',
  'skipped-locked': 'refresh skipped (workspace busy: provisioning or an admin action)',
  'skipped-not-provisioned': 'not yet provisioned',
  failed: 'refresh failed',
}

/**
 * A failed sync's detail, with the advice to retry only when a retry can help. The worker refuses
 * every push while a rewrite stands, an archived branch has nothing left to finish, and a submit
 * that was never queued has no task.
 */
function syncFailedDetail(reason = 'GitHub sync failed.', retryable: boolean): string {
  return retryable ? `${endSentence(reason)}\nRetry it from the "Tasks" tab.` : reason
}

/**
 * The worker holding the base branch for an editor deploy, or the cycle it stopped waiting.
 * The rule and its bound live in worker/schema-gate.ts.
 */
function BaseHoldAlert({ hold }: { hold: BaseSchemaHold }) {
  const names = hold.missingSchemas.map((name, i) => (
    <span key={name}>
      {i > 0 && ', '}
      <Code>{name}</Code>
    </span>
  ))
  const editor = hold.editorBuild.sourceRevision ? (
    <>
      the running editor (built from <Code>{hold.editorBuild.sourceRevision.slice(0, 12)}</Code>)
    </>
  ) : (
    'the running editor'
  )
  return (
    <Alert
      color={hold.expired ? 'orange' : 'blue'}
      icon={<IconAlertTriangle size={16} />}
      title={hold.expired ? 'Stopped waiting for the editor deploy' : 'Waiting for editor deploy'}
      data-testid="base-hold-alert"
    >
      <Text size="sm">
        Newly merged content names {names}, which {editor} does not define.{' '}
        {hold.expired
          ? 'The worker updated the base branch anyway; content types using them are unavailable until an editor image defining them is deployed.'
          : 'The worker keeps the base branch at its current version until an editor image defining them handles a request.'}
      </Text>
      <Text size="xs" c="dimmed" mt={4}>
        Held since {hold.since} · {hold.files.join(', ')}
        {hold.fileCount > hold.files.length && ` and ${hold.fileCount - hold.files.length} more`}
      </Text>
    </Alert>
  )
}

/**
 * Branches the worker left diverged from GitHub because this deployment's copy holds editor work
 * (worker/git-sync.ts's `reconcileTrackedBranches`). A copy holding none is moved to GitHub's tip
 * and never listed. Names come from GitHub and are attacker-chosen, so each is shown escaped.
 */
function DivergedBranchesAlert({ names }: { names: readonly string[] }) {
  return (
    <Alert
      color="orange"
      icon={<IconAlertTriangle size={16} />}
      title={`${plural(names.length, 'branch')} diverged from GitHub`}
      data-testid="diverged-branches-alert"
    >
      <Stack gap={4}>
        <Text size="sm">
          This deployment&apos;s copy of each branch below holds editor work that conflicts with the
          branch on GitHub, usually because the GitHub branch was rebased or force-pushed, or
          because another CanopyCMS deployment sharing this repository uses the same branch name.
          Neither copy has been changed, and publishing the branch fails until they agree. A branch
          that only gained commits on GitHub clears on its own at the next sync.
        </Text>
        <Text size="sm">
          A developer decides which version to keep. To keep GitHub&apos;s, first push it to a new
          branch name on GitHub, because &quot;Delete branch&quot; in the editor also deletes a
          published branch on GitHub; then delete this branch in the editor (withdraw it from review
          first if it is in review). The editor&apos;s changes cannot be copied to another branch:
          to keep them, leave this branch as it is, or re-enter them by hand in a new branch. For
          the base branch or a settings branch, ask a developer to check what changed on GitHub.
        </Text>
        <Group gap={4}>
          {names.map((name) => (
            <Code key={name} style={{ overflowWrap: 'anywhere' }}>
              {escapeForLog(name)}
            </Code>
          ))}
        </Group>
      </Stack>
    </Alert>
  )
}

/**
 * The branch namespace the CMS creates branches in, against the one the GitHub gateway writes. A
 * mismatch leaves every new branch unpublishable, so it is shown before anything else needs it.
 */
function BranchNamespaceAlert({
  own,
  gateway,
}: {
  own: AdminStatusData['branchNamespace']
  gateway: string | undefined
}) {
  if (own === undefined) return null
  if (!own.ok) {
    return (
      <Alert
        color="red"
        icon={<IconAlertTriangle size={16} />}
        title="The branch namespace is not valid"
        data-testid="branch-namespace-alert"
      >
        <Text size="sm">{own.error}</Text>
      </Alert>
    )
  }
  if (gateway === undefined || gateway === own.namespace) return null
  return (
    <Alert
      color="red"
      icon={<IconAlertTriangle size={16} />}
      title="New branches cannot be published"
      data-testid="branch-namespace-alert"
    >
      <Text size="sm">
        The CMS creates branches starting <Code>{escapeForLog(own.namespace)}</Code>, but the GitHub
        gateway writes only branches starting <Code>{escapeForLog(gateway)}</Code>. A developer sets
        branchNamespace, or CANOPYCMS_BRANCH_NAMESPACE, to the same value for both.
      </Text>
    </Alert>
  )
}

/** Branch refs from metadata the CMS Lambda can write, so each is shown escaped. */
function BranchRefs({ branches }: { branches: UnpublishableBranch[] }) {
  return (
    <Group gap={4}>
      {branches.map((branch, i) => (
        <Code key={i} style={{ overflowWrap: 'anywhere' }}>
          {escapeForLog(branch.name)}
        </Code>
      ))}
    </Group>
  )
}

/**
 * Editor branches the GitHub gateway will not publish, by ref, which is what a developer lists
 * (worker/unpublishable-branches.ts), grouped by what would publish each.
 */
function UnpublishableBranchesAlert({
  report,
  namespace,
}: {
  report: UnpublishableBranchesReport
  namespace: string | undefined
}) {
  const unlisted = report.count - report.branches.length
  const listable = report.branches.filter((b) => b.reason === undefined)
  const blocking = report.branches.filter((b) => b.reason === 'blocks-namespace')
  const unlistable = report.branches.filter((b) => b.reason === 'unlistable')
  return (
    <Alert
      color="orange"
      icon={<IconAlertTriangle size={16} />}
      title={`${plural(report.count, 'branch')} cannot be published`}
      data-testid="unpublishable-branches-alert"
    >
      <Stack gap={4}>
        <Text size="sm">
          The GitHub gateway refuses to push each branch below, so submitting it for review fails.
          Either it is outside the branch namespace
          {namespace !== undefined && (
            <>
              {' '}
              <Code>{escapeForLog(namespace)}</Code>
            </>
          )}{' '}
          and legacyBranches does not list it, or it is protected: the base branch, GitHub&apos;s
          default branch, or a match for an entry in protectedBranches.
        </Text>
        {listable.length > 0 && (
          <>
            <Text size="sm" data-testid="unpublishable-listable">
              A developer lists each branch from outside the namespace in legacyBranches
              (CANOPYCMS_LEGACY_BRANCHES on the GitHub gateway), and takes a protected one out of
              protectedBranches, or makes another branch GitHub&apos;s default. Otherwise, an editor
              re-enters its changes by hand in a new branch, which is created inside the namespace.
              A branch named like one inside the namespace with dashes for its slashes needs
              neither: an older worker renamed it, and the next git sync restores its name.
            </Text>
            <BranchRefs branches={listable} />
          </>
        )}
        {blocking.length > 0 && (
          <>
            <Text size="sm" data-testid="unpublishable-blocking">
              Delete each of these branches in the CMS, and by hand on GitHub too if it is there.
              One in review needs {EDITOR_ACTIONS.withdrawFromReview} first. While one exists, no
              branch in the namespace can be created or published.
            </Text>
            <BranchRefs branches={blocking} />
          </>
        )}
        {unlistable.length > 0 && (
          <>
            <Text size="sm" data-testid="unpublishable-unlistable">
              legacyBranches cannot hold these names, so an editor re-enters each branch&apos;s
              changes by hand in a new branch, which is created inside the namespace.
            </Text>
            <BranchRefs branches={unlistable} />
          </>
        )}
        {unlisted > 0 && <Text size="sm">And {unlisted} more.</Text>}
        <Text size="xs" c="dimmed">
          As of{' '}
          <TooltipDetail detail={absoluteTime(report.at)}>
            {formatRelativeTime(report.at)}
          </TooltipDetail>
        </Text>
      </Stack>
    </Alert>
  )
}

/**
 * Why the base branch needs an operator, or null when its last refresh needs
 * nothing. Shared by the overview and the base row's warning tooltip.
 */
function baseRefreshWarning(report: BaseRefreshReport | undefined): string | null {
  if (!report) return null
  const lines: string[] = []
  if (report.outcome === 'skipped-dirty' || report.outcome === 'failed') {
    lines.push(
      `Base branch ${BASE_REFRESH_LABELS[report.outcome]}${report.message ? `: ${report.message}` : ''}`,
    )
    if (report.dirtyFiles?.length) lines.push(`Uncommitted: ${report.dirtyFiles.join(', ')}`)
  }
  if (report.trackedCanopyMeta?.length) {
    lines.push(
      `The site repo tracks canopycms state (${report.trackedCanopyMeta.join(', ')}). ` +
        'Untrack it with `git rm -r --cached .canopy-meta`, add `.canopy-meta/` to .gitignore, and commit.',
    )
  }
  return lines.length > 0 ? lines.join('\n') : null
}

const TASK_STATUS_OPTIONS: { label: string; value: AdminTaskStatus }[] = [
  { label: 'Pending', value: 'pending' },
  { label: 'Processing', value: 'processing' },
  { label: 'Completed', value: 'completed' },
  { label: 'Failed', value: 'failed' },
  { label: 'Corrupt', value: 'corrupt' },
]
const TASK_STATUS_VALUES: readonly AdminTaskStatus[] = TASK_STATUS_OPTIONS.map((o) => o.value)
function isAdminTaskStatus(value: string): value is AdminTaskStatus {
  return (TASK_STATUS_VALUES as readonly string[]).includes(value)
}

// Confirm-modal copy (races/limitations these actions accept -- see
// api/admin.ts and api/admin-branch-health.ts's handler docstrings)

const RETRY_CONFIRM_TEXT =
  'Retrying may duplicate work if the task also runs another way; task actions are safe to run twice.'

function deleteConfirmText(status: AdminTaskStatus): string {
  if (status === 'pending') {
    return 'The worker may already have picked this task up — deleting now does not guarantee it never runs, and in rare cases it can still run after the next worker restart.'
  }
  return 'This permanently deletes the task file. This cannot be undone.'
}

const MARK_MERGED_CONFIRM_TEXT =
  'In production the server cannot verify the PR actually merged (no GitHub access from the API) — confirm the PR is merged on GitHub first.'

const REPAIR_CONFIRM_PARAGRAPHS = [
  "Rebuilds the branch's metadata from what the corrupt file still holds, field by field, and archives the file alongside.",
  "A field that can be read is kept, except that the branch's name comes from its clone, an empty creator or base branch counts as unreadable, its merge record is set to hold its delete for an admin when its status is unknown beside a record of a rewrite on GitHub, and of access that can't be read whole only the lockdown, who may add people, and the removals are kept.",
  "A status that can't be read or is missing becomes archived when the file records an archive or merge time, and otherwise submitted, which Withdraw undoes. A creator that can't be read or is missing becomes unknown, so only an admin can share the branch. If the access can't be read, or the file isn't JSON, only admins and reviewers can open the branch, unless it is one of the two below. Removals that can be read are kept entry by entry, a malformed entry as an admin's, and removals that can't be read leave re-adding people to admins. A lockdown is kept, or turned on when it can't be read.",
  "The base branch takes no access list, so it stays open to anyone who can sign in when its file isn't JSON, when it has no access, and when its access can't be read but nothing in the file may have limited it; if something may have, it is locked to admins and reviewers. In development, the active branch is kept open the same way while its creator reads as CanopyCMS's own, as it is the branch the development server edits.",
  "Nothing that decides who can open, edit or delete the branch widens. Review and merge rights can: an unfinished submit or a closed pull request it can't read no longer holds back Approve, that closed pull request no longer holds back Request changes and Mark merged, a sync state it can't read no longer flags a later merge, and reviewers can act on a status taken as submitted because it couldn't be read or was missing. GitHub sync records it can't read are dropped, except the record of a rewrite, which is kept as one naming no commit. A file that isn't JSON leaves nothing to go on: its creator is unknown, so only admins and reviewers can withdraw, share or delete the branch.",
]

const DUPLICATE_REPAIR_CONFIRM_TEXT =
  'These files share a content ID, so the editor uses only the one marked Keep. Archiving renames each other file to a hidden name in the same folder. Nothing is deleted.'

const DUPLICATE_REPAIR_EDITOR_NOTE =
  'This changes files on the branch, and adds you as one of its editors.'

/**
 * Why a healthy row's duplicate-ID state is unknown. `null` is a row the last
 * scan did not include.
 */
function duplicateUncheckedReason(scan: DuplicateIdScan | null): string {
  if (scan?.state === 'unknown' && scan.reason === 'failed') {
    return 'The duplicate ID check failed on this branch.'
  }
  if (scan?.state === 'unknown') {
    return 'The duplicate ID check ran out of time before reaching this branch.'
  }
  return 'This branch was added after the last duplicate ID check.'
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : word.endsWith('h') ? 'es' : 's'}`
}

/**
 * One line for the whole Branches tab, so a scan that did not finish never
 * reads as a clean one: rows without a badge are clean only when this says so.
 */
function duplicateScanSummary(
  health: Pick<
    UseSystemHealthReturn,
    'duplicateIdScan' | 'duplicateIdScanLoading' | 'duplicateIdScanError'
  >,
  healthyDirNames: string[],
): { text: string; color: string } {
  const { duplicateIdScan: scan, duplicateIdScanLoading, duplicateIdScanError } = health
  if (duplicateIdScanLoading && !scan) {
    return { text: 'Checking for duplicate content IDs…', color: 'dimmed' }
  }
  if (duplicateIdScanError) {
    return {
      text: `Could not check for duplicate content IDs: ${duplicateIdScanError}`,
      color: 'orange',
    }
  }
  if (!scan) return { text: 'Duplicate content IDs not checked yet.', color: 'orange' }

  let found = 0
  let unchecked = 0
  for (const dirName of healthyDirNames) {
    const state = scan.byDir[dirName]?.state
    if (state === 'found') found++
    else if (state !== 'none') unchecked++
  }
  const parts: string[] = []
  if (found > 0) parts.push(`Duplicate content IDs found on ${plural(found, 'branch')}.`)
  if (unchecked > 0) parts.push(`Could not check ${plural(unchecked, 'branch')}.`)
  if (parts.length === 0) return { text: 'No duplicate content IDs found.', color: 'dimmed' }
  return { text: parts.join(' '), color: 'orange' }
}

const DEFAULT_CLEANUP_DAYS = 90

const PURGE_CONFIRM_TEXT =
  'The directory is moved to a hidden trash name and kept for 30 days, then deleted. Any git work inside was never pushed and will be lost when the trash is swept.'

export interface SystemHealthPanelProps {
  opened: boolean
  onClose: () => void
  returnFocusTo?: () => HTMLElement | null
}

export function SystemHealthPanel({ opened, onClose, returnFocusTo }: SystemHealthPanelProps) {
  const health = useSystemHealth({ isOpen: opened })
  const overviewTabRef = useRef<HTMLButtonElement>(null)

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="System health"
      size="xl"
      {...focusReturnProps(returnFocusTo)}
    >
      <Tabs defaultValue="overview">
        <Tabs.List>
          <Tabs.Tab ref={overviewTabRef} value="overview">
            Overview
          </Tabs.Tab>
          <Tabs.Tab value="tasks">Tasks</Tabs.Tab>
          <Tabs.Tab value="branches">Branches</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="overview" pt="md">
          <OverviewTab health={health} overviewTabRef={overviewTabRef} />
        </Tabs.Panel>
        <Tabs.Panel value="tasks" pt="md">
          <TasksTab health={health} />
        </Tabs.Panel>
        <Tabs.Panel value="branches" pt="md">
          <BranchesTab health={health} />
        </Tabs.Panel>
      </Tabs>
    </Modal>
  )
}

function OverviewTab({
  health,
  overviewTabRef,
}: {
  health: UseSystemHealthReturn
  overviewTabRef: RefObject<HTMLButtonElement | null>
}) {
  const { status, statusLoading, isRecentFatalError, error, refresh } = health
  const unpublished = (health.branchHealth?.entries ?? []).flatMap((entry) =>
    entry.kind === 'healthy' && entry.branch?.unpublishedAtMerge
      ? [
          {
            dirName: entry.dirName,
            name: entry.branch.name,
            pullRequestUrl: entry.branch.pullRequestUrl,
          },
        ]
      : [],
  )

  // The row goes with the dismissal, so focus moves to the next one, else to the tab.
  const overviewRef = useRef<HTMLDivElement>(null)
  const handleDismissUnpublished = async (dirName: string) => {
    await health.dismissUnpublished(dirName)
    setTimeout(() => {
      const overview = overviewRef.current
      if (!overview || overview.contains(document.activeElement)) return
      const next = overview.querySelector<HTMLElement>(`[${DISMISS_UNPUBLISHED_ATTRIBUTE}]`)
      ;(next ?? overviewTabRef.current)?.focus()
    })
  }

  if (!status && statusLoading) {
    return (
      <Group justify="center" py="xl">
        <Loader size="md" />
        <Text size="sm" c="dimmed">
          Loading status...
        </Text>
      </Group>
    )
  }

  if (!status) {
    return (
      <Stack align="center" py="xl" gap="sm">
        <Text size="sm" c="dimmed">
          No status available.
        </Text>
        <Button variant="light" onClick={() => refresh()}>
          Refresh
        </Button>
      </Stack>
    )
  }

  const liveness = workerLivenessBadge(status.worker, status.mode)
  const lastFatalError = status.workerStatus?.lastFatalError
  const lastGitSync = status.workerStatus?.lastGitSync
  const baseWarning = baseRefreshWarning(lastGitSync?.baseRefresh)
  const { build } = status
  // Absent for a worker that predates the field, which is not evidence of skew;
  // nor is a stale or absent worker's leftover status file, which names no running build.
  const workerVersion = status.workerStatus?.workerVersion || undefined
  const lastShutdown = status.workerStatus?.lastShutdown
  const versionSkew =
    status.worker.state === 'alive' &&
    workerVersion !== undefined &&
    workerVersion !== build.canopycmsVersion

  return (
    <Stack ref={overviewRef} gap="md">
      {error && (
        <Alert color="red" icon={<IconAlertCircle size={16} />} variant="light">
          {error}
        </Alert>
      )}

      <Group gap="sm">
        <Badge color={liveness.color} variant="light" size="lg">
          {liveness.label}
        </Badge>
        {status.mode === 'dev' && (
          <Text size="xs" c="dimmed">
            No worker runs in dev mode
          </Text>
        )}
      </Group>

      {isRecentFatalError && lastFatalError && (
        <Alert
          color="red"
          icon={<IconAlertCircle size={16} />}
          title={
            lastFatalError.phase === 'startup'
              ? 'The worker failed to start'
              : 'The worker stopped while running'
          }
        >
          <Text size="sm">{lastFatalError.message}</Text>
          <Text size="xs" c="dimmed" mt={4}>
            at {lastFatalError.at}
          </Text>
        </Alert>
      )}

      {status.settingsWorkspaceError && (
        <Alert
          color="red"
          icon={<IconAlertCircle size={16} />}
          title="Settings workspace unavailable: groups and path rules are not loading"
        >
          <Text size="sm">{status.settingsWorkspaceError}</Text>
        </Alert>
      )}

      {status.schemaIssues && status.schemaIssues.length > 0 && (
        <Alert
          color="yellow"
          icon={<IconAlertTriangle size={16} />}
          title="Content types this editor version doesn't know"
          data-testid="schema-issues-alert"
        >
          <Stack gap={4}>
            {status.schemaIssues.map((issue) => (
              <Text size="sm" key={`${issue.kind}:${issue.message}`}>
                {issue.kind === 'unknown-schema' ? (
                  <>
                    <Code>{issue.metaFile}</Code> names <Code>{issue.schemaRef}</Code>, so entry
                    type <Code>{issue.entryType}</Code> is unavailable
                  </>
                ) : (
                  issue.message
                )}
              </Text>
            ))}
          </Stack>
        </Alert>
      )}

      <BranchNamespaceAlert
        own={status.branchNamespace}
        gateway={status.workerStatus?.gatewayBranchNamespace}
      />

      {status.workerStatus?.baseHold && <BaseHoldAlert hold={status.workerStatus.baseHold} />}

      {unpublished.length > 0 && (
        <UnpublishedAtMergeAlert branches={unpublished} onDismiss={handleDismissUnpublished} />
      )}

      {status.statusReadError && (
        <Text size="xs" c="orange">
          Warning: could not read worker status ({status.statusReadError})
        </Text>
      )}

      {lastGitSync?.tracked && lastGitSync.tracked.diverged.length > 0 && (
        <DivergedBranchesAlert names={lastGitSync.tracked.diverged} />
      )}

      {status.workerStatus?.unpublishableBranches && (
        <UnpublishableBranchesAlert
          report={status.workerStatus.unpublishableBranches}
          namespace={status.workerStatus.gatewayBranchNamespace}
        />
      )}

      {status.workerStatus?.conflictsStatusFailure && (
        <ConflictsStatusAlert failure={status.workerStatus.conflictsStatusFailure} />
      )}

      {status.workerStatus?.lastGitSyncError && (
        <Alert color="orange" icon={<IconAlertCircle size={16} />} title="Last git sync failed">
          <Text size="sm">{status.workerStatus.lastGitSyncError.message}</Text>
          <Text size="xs" c="dimmed" mt={4}>
            at {status.workerStatus.lastGitSyncError.at}
          </Text>
        </Alert>
      )}

      {versionSkew && (
        <Alert
          color="orange"
          icon={<IconAlertCircle size={16} />}
          title="API and worker versions differ"
          data-testid="version-skew-warning"
        >
          <Text size="sm">
            The API runs canopycms {build.canopycmsVersion} but the worker runs canopycms{' '}
            {workerVersion}. They were deployed from different builds.
          </Text>
        </Alert>
      )}

      <Paper withBorder p="sm">
        <Text size="sm" fw={600}>
          Build
        </Text>
        <Text size="xs" c="dimmed" data-testid="build-api-version">
          API: canopycms {build.canopycmsVersion}
        </Text>
        <Text size="xs" c="dimmed" data-testid="build-source-revision">
          Source revision:{' '}
          {build.sourceRevision ? (
            <Tooltip label={build.sourceRevision}>
              <Code>{build.sourceRevision.slice(0, 12)}</Code>
            </Tooltip>
          ) : (
            'not set (pass the CANOPY_SOURCE_SHA build arg to the image build)'
          )}
        </Text>
        <Text size="xs" c="dimmed" data-testid="build-worker-version">
          Worker version: {workerVersion ? `canopycms ${workerVersion}` : 'unknown'}
        </Text>
        {lastShutdown && (
          <Text
            size="xs"
            c={lastShutdown.outcome === 'drained' ? 'dimmed' : 'orange'}
            data-testid="build-last-shutdown"
          >
            Last worker shutdown: {lastShutdown.reason} at {lastShutdown.at}
            {lastShutdown.outcome === 'deadline' &&
              ` · drain deadline hit, aborted ${lastShutdown.abandoned?.join(', ') ?? 'in-flight work'}`}
            {lastShutdown.outcome === 'drained' &&
              lastShutdown.drainMs !== undefined &&
              ` · drained in ${(lastShutdown.drainMs / 1000).toFixed(1)}s`}
            {lastShutdown.outcome === 'not-drained' && ' (a crash or a forced stop)'}
          </Text>
        )}
        {lastFatalError?.phase === 'startup' && (
          <Text size="xs" c="orange" data-testid="build-failed-start">
            Last start failed at {lastFatalError.at}
          </Text>
        )}
        <Text size="xs" c="dimmed" data-testid="build-media">
          Media storage:{' '}
          {status.assetStore.configured ? 'configured' : 'not configured — uploads are disabled'}
        </Text>
        <Text
          size="xs"
          c={status.imageProcessing.available ? 'dimmed' : 'orange'}
          data-testid="build-image-processing"
        >
          Image processing:{' '}
          {status.imageProcessing.available
            ? 'available'
            : `unavailable — new editor image sizes and crops fail, and uploads skip decode validation${
                status.imageProcessing.error ? ` (${status.imageProcessing.error})` : ''
              }`}
        </Text>
      </Paper>

      {lastGitSync && (
        <Paper withBorder p="sm">
          <Text size="sm" fw={600}>
            Last git sync
          </Text>
          <Text size="xs" c="dimmed">
            {status.workerStatus?.lastGitSyncAt ?? 'unknown time'} · {lastGitSync.durationMs}ms ·{' '}
            {lastGitSync.rebased.length} rebased · {lastGitSync.skippedDirty.length} skipped (dirty)
            {/* Optional: a worker predating the field writes none, so only
                render it when present. */}
            {lastGitSync.skippedLocked && lastGitSync.skippedLocked.length > 0
              ? ` · ${lastGitSync.skippedLocked.length} skipped (busy: a content write, provisioning or purge)`
              : ''}
          </Text>
          {/* Optional: a worker predating the base-refresh report writes none. */}
          {lastGitSync.baseRefresh && (
            <Text size="xs" c="dimmed" data-testid="base-refresh-outcome">
              Base branch: {BASE_REFRESH_LABELS[lastGitSync.baseRefresh.outcome]}
            </Text>
          )}
          {baseWarning && (
            <Text
              size="xs"
              c="orange"
              style={{ whiteSpace: 'pre-line' }}
              data-testid="base-refresh-warning"
            >
              {baseWarning}
            </Text>
          )}
          {lastGitSync.failed.length > 0 && (
            <Spoiler
              maxHeight={0}
              showLabel={`${lastGitSync.failed.length} failed — show details`}
              hideLabel="Hide"
            >
              <Stack gap={4} mt={4}>
                {lastGitSync.failed.map((f) => (
                  <Text size="xs" c="var(--canopy-danger-text)" key={f.branch}>
                    {f.branch}: {f.error}
                  </Text>
                ))}
              </Stack>
            </Spoiler>
          )}
        </Paper>
      )}

      <SimpleGrid cols={5} spacing="xs">
        {(['pending', 'processing', 'completed', 'failed', 'corrupt'] as const).map((key) => (
          <Paper key={key} withBorder p="xs" ta="center">
            <Text size="xs" c="dimmed" tt="capitalize">
              {key}
            </Text>
            <Text
              size="lg"
              fw={700}
              c={
                (key === 'failed' || key === 'corrupt') && status.queue[key] > 0
                  ? 'var(--canopy-danger-text)'
                  : undefined
              }
            >
              {status.queue[key]}
            </Text>
          </Paper>
        ))}
      </SimpleGrid>
      {status.queue.oldestPendingAgeMs !== undefined && (
        <Text size="xs" c="dimmed">
          Oldest pending task: {formatAgeMs(status.queue.oldestPendingAgeMs)} old
        </Text>
      )}

      <Group justify="space-between" align="center">
        <Text size="xs" c="dimmed">
          Generated at {status.generatedAt}
        </Text>
        <Button variant="light" onClick={() => refresh()} loading={statusLoading}>
          Refresh
        </Button>
      </Group>
      <Text size="xs" c="dimmed">
        Data may lag up to ~60s (shared-filesystem caching)
      </Text>
    </Stack>
  )
}

function TasksTab({ health }: { health: UseSystemHealthReturn }) {
  const { taskStatus, setTaskStatus, tasks, tasksLoading } = health
  const isCorrupt = taskStatus === 'corrupt'
  const taskRows: Task[] = tasks?.tasks ?? []
  const corruptRows: CorruptTaskFile[] = tasks?.corruptFiles ?? []
  const isEmpty = isCorrupt ? corruptRows.length === 0 : taskRows.length === 0
  const canDelete = taskStatus === 'pending' || taskStatus === 'failed' || taskStatus === 'corrupt'

  const handleRetryClick = (task: Task) => {
    openConfirm({
      title: 'Retry task',
      children: <Text size="sm">{RETRY_CONFIRM_TEXT}</Text>,
      labels: { confirm: 'Retry', cancel: 'Cancel' },
      confirmProps: { color: 'brand' },
      onConfirm: () => health.retryTask(task.id),
    })
  }

  const handleDeleteClick = (status: DeletableTaskStatus, fileName: string) => {
    openConfirm({
      title: 'Delete task file',
      children: <Text size="sm">{deleteConfirmText(status)}</Text>,
      labels: { confirm: 'Delete', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => health.deleteTask(status, fileName),
    })
  }

  return (
    <Stack gap="md">
      <SegmentedControl
        data={TASK_STATUS_OPTIONS}
        value={taskStatus}
        onChange={(value) => {
          if (isAdminTaskStatus(value)) setTaskStatus(value)
        }}
      />

      {tasksLoading && taskRows.length === 0 && corruptRows.length === 0 ? (
        <Group justify="center" py="xl">
          <Loader size="sm" />
          <Text size="sm" c="dimmed">
            Loading tasks...
          </Text>
        </Group>
      ) : isEmpty ? (
        <Text size="sm" c="dimmed" py="md">
          No {taskStatus} tasks.
        </Text>
      ) : (
        <Table.ScrollContainer minWidth={600}>
          <Table>
            <Table.Thead>
              <Table.Tr>
                {isCorrupt ? (
                  <>
                    <Table.Th>File</Table.Th>
                    <Table.Th>Size</Table.Th>
                    <Table.Th>Modified</Table.Th>
                    <Table.Th>Raw snippet</Table.Th>
                    <Table.Th>Actions</Table.Th>
                  </>
                ) : (
                  <>
                    <Table.Th>ID</Table.Th>
                    <Table.Th>Action</Table.Th>
                    <Table.Th>Created</Table.Th>
                    <Table.Th>Retries</Table.Th>
                    <Table.Th>Error</Table.Th>
                    <Table.Th>Actions</Table.Th>
                  </>
                )}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {isCorrupt
                ? corruptRows.map((file) => (
                    <Table.Tr key={file.fileName}>
                      <Table.Td>
                        <span title={file.fileName}>{truncate(file.fileName, 30)}</span>
                      </Table.Td>
                      <Table.Td>{file.size} bytes</Table.Td>
                      <Table.Td>{file.mtime}</Table.Td>
                      <Table.Td>
                        <Code block style={{ maxWidth: 320, whiteSpace: 'pre-wrap' }}>
                          {file.rawSnippet}
                        </Code>
                      </Table.Td>
                      <Table.Td>
                        <Button
                          variant="light"
                          color="red"
                          data-testid={`delete-task-${file.fileName}`}
                          onClick={() => handleDeleteClick('corrupt', file.fileName)}
                        >
                          Delete
                        </Button>
                      </Table.Td>
                    </Table.Tr>
                  ))
                : taskRows.map((task) => (
                    <Table.Tr key={task.id}>
                      <Table.Td>
                        <span title={task.id}>{truncate(task.id, 12)}</span>
                      </Table.Td>
                      <Table.Td>{task.action}</Table.Td>
                      <Table.Td>{task.createdAt}</Table.Td>
                      <Table.Td>{task.retryCount ?? 0}</Table.Td>
                      <Table.Td>
                        {task.error ? (
                          <Tooltip label={task.error} multiline maw={400}>
                            <Text size="xs" style={{ cursor: 'help' }}>
                              {truncate(task.error, 50)}
                            </Text>
                          </Tooltip>
                        ) : (
                          <Text size="xs" c="dimmed">
                            —
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Group gap="xs">
                          {taskStatus === 'failed' && (
                            <Button
                              variant="light"
                              data-testid={`retry-task-${task.id}`}
                              onClick={() => handleRetryClick(task)}
                            >
                              Retry
                            </Button>
                          )}
                          {canDelete && (
                            <Button
                              variant="light"
                              color="red"
                              data-testid={`delete-task-${task.id}`}
                              onClick={() =>
                                handleDeleteClick(
                                  taskStatus as DeletableTaskStatus,
                                  `${task.id}.json`,
                                )
                              }
                            >
                              Delete
                            </Button>
                          )}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Stack>
  )
}

/** What `lastGitSync.archivedSweep` left undone, or nothing when it finished clean. */
const sweepTrouble = ({ failed = [], warnings = [] }: Partial<ArchivedSweepReport> = {}): string =>
  [
    failed.length === 0
      ? ''
      : ` The last sweep could not delete ${failed.map((f) => f.branch).join(', ')} and tries again next sync.`,
    ...warnings.map((warning) => ` ${endSentence(warning)}`),
  ].join('')

const dayCount = (days: number): string => `${days} ${days === 1 ? 'day' : 'days'}`

/** The deployment's retention, and the admin's own delete by the same rule. */
function ArchivedBranchesCleanup({ health }: { health: UseSystemHealthReturn }) {
  const [days, setDays] = useState<string | number>(DEFAULT_CLEANUP_DAYS)
  const workerStatus = health.status?.workerStatus
  const generatedAt = health.branchHealth?.generatedAt
  const olderThanDays = typeof days === 'number' && Number.isInteger(days) && days > 0 ? days : null
  // The scan's own clock, which keeps this render pure and matches the listing it counts.
  const cutoff =
    olderThanDays !== null && generatedAt
      ? archivedCutoff(olderThanDays, Date.parse(generatedAt))
      : null
  const candidates = (health.branchHealth?.entries ?? []).filter((e) => !e.isBaseBranch)
  const branchesMatching = (matches: (branch: BranchMetadata, cutoff: number) => boolean) =>
    cutoff === null
      ? []
      : candidates.flatMap((e) => (e.branch && matches(e.branch, cutoff) ? [e.branch] : []))
  const due = branchesMatching(deletableByAge)
  const old = branchesMatching(archivedBefore)
  const heldFor = (hold: AgeDeletionHold) =>
    old.filter((branch) => ageDeletionHold(branch) === hold).map((branch) => branch.name)
  const notMerged = heldFor('not-merged')
  const unpublished = heldFor('unpublished')
  const anyDeletable = candidates.some(
    (e) => e.branch && deletableByAge(e.branch, Number.POSITIVE_INFINITY),
  )
  const dueLabel = `${due.length} archived ${due.length === 1 ? 'branch' : 'branches'}`

  const blockedReason =
    olderThanDays === null
      ? 'Enter a whole number of days.'
      : due.length === 0
        ? `No merged archived branches are older than ${dayCount(olderThanDays)}.${olderThanDays > 1 && anyDeletable ? ' Lower the number of days to include newer ones.' : ''}${old.length > 0 ? ' Older branches kept from this delete go one at a time, from the "Branches" drawer.' : ''}`
        : undefined

  const handleDeleteClick = () => {
    if (blockedReason || olderThanDays === null) return
    openConfirm({
      title: 'Delete archived branches',
      children: (
        <Stack gap="xs">
          <Text size="sm">
            Delete {dueLabel} and their comments from the editor? Their GitHub branches stay. This
            cannot be undone.
          </Text>
          <Text size="xs" data-testid="delete-archived-names">
            {due.map((branch) => branch.name).join(', ')}
          </Text>
          {notMerged.length > 0 && (
            <Text size="xs" data-testid="delete-archived-not-merged">
              Kept, as they were not merged: {notMerged.join(', ')}.
            </Text>
          )}
          {unpublished.length > 0 && (
            <Text size="xs" data-testid="delete-archived-unpublished">
              Kept, as they may hold changes missing from GitHub: {unpublished.join(', ')}.
            </Text>
          )}
        </Stack>
      ),
      labels: { confirm: 'Delete branches', cancel: 'Cancel' },
      confirmProps: { color: 'red', 'data-testid': 'confirm-delete-archived' },
      onConfirm: () =>
        health.deleteArchivedBranches(
          olderThanDays,
          due.map((branch) => branch.name),
        ),
    })
  }

  return (
    <Stack gap={4} mb="sm" data-testid="archived-branches-cleanup">
      <Text size="sm" fw={600}>
        Archived branches
      </Text>
      <Group align="flex-end" gap="xs">
        <NumberInput
          label="Delete merged archived branches older than"
          suffix={days === 1 ? ' day' : ' days'}
          size="xs"
          w={280}
          min={1}
          allowDecimal={false}
          allowNegative={false}
          value={days}
          onChange={setDays}
          data-testid="archived-days-input"
        />
        <Tooltip
          label={blockedReason}
          disabled={!blockedReason}
          multiline
          maw={280}
          position="top-end"
        >
          <Button
            size="xs"
            variant="light"
            color="red"
            onClick={handleDeleteClick}
            loading={health.deletingArchivedBranches}
            data-disabled={blockedReason ? true : undefined}
            aria-disabled={blockedReason ? true : undefined}
            data-testid="delete-archived-button"
          >
            Delete {blockedReason ? 'archived branches' : dueLabel}
          </Button>
        </Tooltip>
      </Group>
      {/* A record with no sync can be a failed boot's, which doesn't know the setting. */}
      {workerStatus?.lastGitSync && (
        <Text size="xs" c="dimmed" data-testid="archived-retention-note">
          {workerStatus.archivedBranchRetentionDays === undefined
            ? 'This deployment keeps archived branches until someone deletes them.'
            : `This deployment deletes merged branches ${dayCount(workerStatus.archivedBranchRetentionDays)} after archiving.`}
          {sweepTrouble(workerStatus.lastGitSync?.archivedSweep)}
        </Text>
      )}
    </Stack>
  )
}

function BranchesTab({ health }: { health: UseSystemHealthReturn }) {
  const { branchHealth, branchHealthLoading } = health
  const entries = branchHealth?.entries ?? []
  const baseWarning = baseRefreshWarning(health.status?.workerStatus?.lastGitSync?.baseRefresh)

  const handleMarkMergedClick = (branchName: string) => {
    openConfirm({
      title: 'Mark branch as merged',
      children: <Text size="sm">{MARK_MERGED_CONFIRM_TEXT}</Text>,
      labels: { confirm: 'Mark merged', cancel: 'Cancel' },
      confirmProps: { color: 'brand' },
      onConfirm: () => health.markMerged(branchName),
    })
  }

  const handleRepairClick = (dirName: string) => {
    openConfirm({
      title: 'Repair metadata',
      children: (
        <Stack gap="xs">
          {REPAIR_CONFIRM_PARAGRAPHS.map((paragraph) => (
            <Text key={paragraph} size="sm">
              {paragraph}
            </Text>
          ))}
        </Stack>
      ),
      labels: { confirm: 'Repair', cancel: 'Cancel' },
      confirmProps: { color: 'brand' },
      onConfirm: () => health.repairDir(dirName),
    })
  }

  const handlePurgeClick = (dirName: string) => {
    openConfirm({
      title: 'Purge directory',
      children: <Text size="sm">{PURGE_CONFIRM_TEXT}</Text>,
      labels: { confirm: 'Purge', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => health.purgeDir(dirName),
    })
  }

  // Its own dialog, reachable only from the duplicate badge, whose confirm
  // calls only the duplicate repair: Purge sits on neighbouring rows and
  // trashes a whole branch directory.
  const handleDuplicateIdsClick = (dirName: string, duplicates: DuplicateContentId[]) => {
    openConfirm({
      title: 'Fix duplicate content IDs',
      children: <DuplicateRepairDetails dirName={dirName} duplicates={duplicates} />,
      labels: { confirm: 'Archive duplicates', cancel: 'Cancel' },
      confirmProps: { color: 'orange' },
      onConfirm: () => health.repairDuplicateIds(dirName),
    })
  }

  const healthyDirNames = entries.filter((e) => e.kind === 'healthy').map((e) => e.dirName)
  const duplicateSummary = duplicateScanSummary(health, healthyDirNames)

  if (branchHealthLoading && entries.length === 0) {
    return (
      <Group justify="center" py="xl">
        <Loader size="sm" />
        <Text size="sm" c="dimmed">
          Loading branch health...
        </Text>
      </Group>
    )
  }

  if (entries.length === 0) {
    return (
      <Text size="sm" c="dimmed" py="md">
        No branch directories found.
      </Text>
    )
  }

  return (
    <Stack gap="xs">
      <ArchivedBranchesCleanup health={health} />
      <Group justify="space-between" align="center" wrap="nowrap">
        <Text size="xs" c={duplicateSummary.color} data-testid="duplicate-id-summary">
          {duplicateSummary.text}
        </Text>
        <Button
          size="compact-xs"
          variant="subtle"
          loading={health.duplicateIdScanLoading}
          onClick={() => health.checkDuplicateIds()}
        >
          Check again
        </Button>
      </Group>
      <Table.ScrollContainer minWidth={700}>
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>PR</Table.Th>
              <Table.Th>Sync</Table.Th>
              <Table.Th>Warnings</Table.Th>
              <Table.Th>Updated</Table.Th>
              <Table.Th>Actions</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {entries.map((entry) => (
              <BranchHealthRow
                key={entry.dirName}
                entry={entry}
                baseWarning={entry.isBaseBranch ? baseWarning : null}
                duplicateIdScan={
                  health.duplicateIdScan
                    ? (health.duplicateIdScan.byDir[entry.dirName] ?? null)
                    : undefined
                }
                onMarkMerged={handleMarkMergedClick}
                onRepair={handleRepairClick}
                onPurge={handlePurgeClick}
                onDuplicateIds={handleDuplicateIdsClick}
              />
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Stack>
  )
}

function DuplicateRepairDetails({
  dirName,
  duplicates,
}: {
  dirName: string
  duplicates: DuplicateContentId[]
}) {
  return (
    <Stack gap="sm">
      <Text size="sm">
        Branch <Code>{dirName}</Code>
      </Text>
      <Text size="sm">{DUPLICATE_REPAIR_CONFIRM_TEXT}</Text>
      {duplicates.map((d) => (
        <Paper key={d.id} withBorder p="xs" radius="sm" data-testid={`duplicate-id-${d.id}`}>
          <Text size="xs" fw={600}>
            Content ID <Code>{d.id}</Code>
          </Text>
          <Text size="xs">
            Keep: <Code>{d.keptPath}</Code>
          </Text>
          {d.droppedPaths.map((p) => (
            <Text size="xs" key={p}>
              Archive: <Code>{p}</Code>
            </Text>
          ))}
        </Paper>
      ))}
      <Text size="xs" c="dimmed">
        {DUPLICATE_REPAIR_EDITOR_NOTE}
      </Text>
    </Stack>
  )
}

/** The absolute time a relative one's tooltip shows, or `iso` when it does not parse. */
const absoluteTime = (iso: string): string => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

/** "2d ago, 1/1/2026, 9:00:00 AM": inside a tooltip, so the absolute date sits beside it. */
const firstFailed = (iso: string): string => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : `${formatRelativeTime(iso)}, ${date.toLocaleString()}`
}

function BranchHealthRow({
  entry,
  baseWarning,
  duplicateIdScan,
  onMarkMerged,
  onRepair,
  onPurge,
  onDuplicateIds,
}: {
  entry: BranchHealthEntry
  /** The base branch's last refresh problem, from worker status; null on other rows. */
  baseWarning: string | null
  /**
   * This row's result from the last duplicate-ID scan: `undefined` when there
   * is no scan result (none yet, or the last request failed; the tab summary
   * says which), `null` when the scan did not include this row.
   */
  duplicateIdScan: DuplicateIdScan | null | undefined
  onMarkMerged: (branchName: string) => void
  onRepair: (dirName: string) => void
  onPurge: (dirName: string) => void
  onDuplicateIds: (dirName: string, duplicates: DuplicateContentId[]) => void
}) {
  if (entry.kind === 'healthy' && entry.branch) {
    const b = entry.branch
    // The worker looks at every branch but 'archived' (finished): one in review is not
    // rebased, but commits from GitHub are still brought into it. An exclusion, not a list of
    // statuses, so a status added later still shows its failures by default. An unfinished
    // rebase is undone in every status, so its failure shows in every one.
    const showRebaseFailure =
      !!b.rebaseFailure && (b.status !== 'archived' || entry.rebaseInProgress === true)
    const inReview = b.status === 'submitted' || b.status === 'approved'
    const hold: BranchHold | undefined =
      b.rewrittenOnGitHub !== undefined && b.status !== 'archived'
        ? { kind: 'rewritten' }
        : !inReview
          ? b.unpublishedAtMerge
            ? { kind: 'unpublished-at-merge' }
            : b.status === 'archived' && b.rewrittenOnGitHub !== undefined
              ? { kind: 'rewritten-at-merge', commit: b.rewrittenOnGitHub }
              : undefined
          : b.submitUnfinished
            ? {
                kind: 'submit-unfinished',
                opened: b.pullRequestNumber !== undefined,
                notQueued: b.submitNotQueued,
              }
            : b.pullRequestHold
    const canMarkMerged =
      (b.status === 'submitted' || b.status === 'approved') &&
      !!b.pullRequestNumber &&
      b.pullRequestState !== 'closed'

    return (
      <Table.Tr>
        <Table.Td>
          <Group gap={4} wrap="nowrap">
            {/* The workspace directory, from the full ref: diagnosis keeps it, as it does the ref itself. */}
            <Text size="sm">{entry.dirName}</Text>
            {entry.isBaseBranch && (
              <Badge size="xs" color="gray" variant="outline">
                Base
              </Badge>
            )}
          </Group>
        </Table.Td>
        <Table.Td>
          <Badge color={branchStatusPresentation(b.status)?.color ?? 'neutral'} variant="light">
            {branchStatusPresentation(b.status)?.label}
          </Badge>
        </Table.Td>
        <Table.Td>
          {b.pullRequestNumber ? (
            <Text
              size="xs"
              c="blue"
              component="a"
              href={b.pullRequestUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ textDecoration: 'underline' }}
            >
              PR #{b.pullRequestNumber}
              {b.pullRequestState ? ` (${b.pullRequestState})` : ''}
            </Text>
          ) : (
            <Text size="xs" c="dimmed">
              —
            </Text>
          )}
        </Table.Td>
        <Table.Td>
          {b.syncStatus === 'sync-failed' ? (
            <TooltipDetail
              preLine
              detail={syncFailedDetail(
                b.syncFailureReason,
                hold?.kind !== 'rewritten' &&
                  b.status !== 'archived' &&
                  !(b.submitUnfinished && b.submitNotQueued),
              )}
            >
              <Badge color="red" variant="light">
                Sync failed
              </Badge>
            </TooltipDetail>
          ) : b.syncStatus === 'pending-sync' ? (
            <Badge color="gray" variant="light">
              Pending sync
            </Badge>
          ) : null}
        </Table.Td>
        <Table.Td>
          <Group gap={6}>
            {!!b.conflictFiles?.length && (
              <Badge color="orange" variant="light">
                {b.conflictFiles.length} conflict{b.conflictFiles.length === 1 ? '' : 's'}
              </Badge>
            )}
            {hold && (
              <TooltipDetail
                detail={branchHoldMessage(hold, {
                  role: 'none',
                  isAdmin: true,
                  inSystemHealth: true,
                })}
              >
                <Badge
                  color={HOLD_BADGE.color}
                  variant="light"
                  data-testid={`held-pr-${entry.dirName}`}
                >
                  {HOLD_BADGE.label}
                </Badge>
              </TooltipDetail>
            )}
            {showRebaseFailure && b.rebaseFailure && (
              <TooltipDetail
                name="Rebase failing"
                detail={`${b.rebaseFailure.message} (first failed ${firstFailed(b.rebaseFailure.firstAt)})`}
              >
                <ThemeIcon
                  color="yellow"
                  variant="light"
                  size="sm"
                  radius="xl"
                  data-testid={`rebase-failure-${entry.dirName}`}
                >
                  <IconAlertTriangle size={12} />
                </ThemeIcon>
              </TooltipDetail>
            )}
            {baseWarning && (
              <TooltipDetail
                name="Base branch refresh failing"
                detail={baseWarning}
                maw={420}
                preLine
              >
                <ThemeIcon
                  color="yellow"
                  variant="light"
                  size="sm"
                  radius="xl"
                  data-testid={`base-refresh-warning-${entry.dirName}`}
                >
                  <IconAlertTriangle size={12} />
                </ThemeIcon>
              </TooltipDetail>
            )}
            {duplicateIdScan?.state === 'found' && (
              <Tooltip label="Review and fix">
                <Badge
                  component="button"
                  type="button"
                  color="orange"
                  variant="light"
                  style={{ cursor: 'pointer' }}
                  data-testid={`duplicate-content-ids-${entry.dirName}`}
                  onClick={() => onDuplicateIds(entry.dirName, duplicateIdScan.duplicates)}
                >
                  {plural(duplicateIdScan.duplicates.length, 'duplicate ID')}
                </Badge>
              </Tooltip>
            )}
            {duplicateIdScan !== undefined &&
              duplicateIdScan?.state !== 'found' &&
              duplicateIdScan?.state !== 'none' && (
                <Tooltip label={duplicateUncheckedReason(duplicateIdScan)} multiline maw={320}>
                  <Badge
                    color="gray"
                    variant="outline"
                    data-testid={`duplicate-ids-unchecked-${entry.dirName}`}
                  >
                    IDs not checked
                  </Badge>
                </Tooltip>
              )}
          </Group>
        </Table.Td>
        <Table.Td>
          <Text size="xs" c="dimmed">
            {b.updatedAt}
          </Text>
        </Table.Td>
        <Table.Td>
          {canMarkMerged && (
            <Button
              variant="light"
              data-testid={`mark-merged-${b.name}`}
              onClick={() => onMarkMerged(b.name)}
            >
              Mark merged
            </Button>
          )}
        </Table.Td>
      </Table.Tr>
    )
  }

  if (entry.kind === 'corrupt-metadata') {
    const purgeGate = purgeGateFor(entry)
    return (
      <Table.Tr style={{ backgroundColor: 'var(--mantine-color-red-light)' }}>
        <Table.Td>{entry.dirName}</Table.Td>
        <Table.Td>
          <Badge color="red" variant="light">
            Corrupt metadata
          </Badge>
        </Table.Td>
        <Table.Td colSpan={3}>
          <Tooltip label={entry.parseError} multiline maw={400}>
            <Text size="xs" c="var(--canopy-danger-text)">
              {truncate(entry.parseError ?? 'Unknown parse error', 60)}
            </Text>
          </Tooltip>
        </Table.Td>
        <Table.Td>
          <Text size="xs" c="dimmed">
            {entry.metaMtime ?? '—'}
          </Text>
        </Table.Td>
        <Table.Td>
          <Group gap="xs" wrap="nowrap">
            <Button
              variant="light"
              data-testid={`repair-dir-${entry.dirName}`}
              onClick={() => onRepair(entry.dirName)}
            >
              Repair
            </Button>
            <PurgeButton entry={entry} gate={purgeGate} onPurge={onPurge} />
          </Group>
        </Table.Td>
      </Table.Tr>
    )
  }

  // orphan
  const purgeGate = purgeGateFor(entry)

  return (
    <Table.Tr style={{ opacity: 0.65 }}>
      <Table.Td>{entry.dirName}</Table.Td>
      <Table.Td>
        <Badge color="gray" variant="outline">
          Orphan
        </Badge>
      </Table.Td>
      <Table.Td colSpan={3}>
        <Text size="xs" c="dimmed">
          {entry.ageMs !== undefined ? `${formatAgeMs(entry.ageMs)} old` : 'unknown age'} ·{' '}
          {entry.hasGitDir ? 'has .git' : 'no .git'}
        </Text>
      </Table.Td>
      <Table.Td>
        <Text size="xs" c="dimmed">
          {entry.dirMtime ?? '—'}
        </Text>
      </Table.Td>
      <Table.Td>
        <PurgeButton entry={entry} gate={purgeGate} onPurge={onPurge} />
      </Table.Td>
    </Table.Tr>
  )
}
