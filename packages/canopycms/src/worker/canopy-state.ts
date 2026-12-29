import type { FileStatusResult, SimpleGit, StatusResult } from 'simple-git'

import { BranchMetadataCorruptError } from '../branch-metadata-error'
import { SCHEMA_CACHE_FILE } from '../branch-schema-cache'
import { getErrorMessage, redactCredentials } from '../utils/error'
import { escapeForLog } from '../utils/escape-text'
import { CANOPY_META_DIR, isCanopyInternalPath } from '../utils/git'

/**
 * How the sync loop treats canopycms's own state (`.canopy-meta/`) in a branch clone. It is
 * never content, so untracked state never makes a clone "dirty" for sync, but git refuses some
 * operations over it while the adopter's repo tracks it. Only the adopter can stop that; once
 * they have, the base clone follows on its next fast-forward ({@link untrackInIndex}), and a
 * branch clone with modified tracked state needs an operator.
 */

/** The fix an operator applies when an adopter repo tracks `.canopy-meta/`. */
export const TRACKED_CANOPY_STATE_FIX =
  'run `git rm -r --cached .canopy-meta` in the site repo, add `.canopy-meta/` to its .gitignore, and commit'

/** Paths listed in worker-status.json per category; the admin panel shows them in a tooltip. */
export const MAX_REPORTED_PATHS = 10

/** The schema cache's location in a clone before it moved under `.git/` (branch-schema-cache.ts). */
export const RETIRED_SCHEMA_CACHE_PATH = `${CANOPY_META_DIR}/${SCHEMA_CACHE_FILE}`

/** As much of one path as a message lists. */
const MAX_LISTED_PATH_LENGTH = 200

/** A short, one-line list of paths from a commit, safe in a log line and on branch metadata. */
export function listPaths(paths: readonly string[]): string {
  return paths
    .slice(0, MAX_REPORTED_PATHS)
    .map((file) => escapeForLog(file).slice(0, MAX_LISTED_PATH_LENGTH))
    .join(', ')
}

/**
 * [REDACT] What went wrong with a branch, for worker-status.json and `rebaseFailure`, which the
 * browser reads. A corrupt branch.json's own message names the workspace's path; its cause does not.
 */
export function describeForStatus(err: unknown): string {
  return redactCredentials(
    err instanceof BranchMetadataCorruptError
      ? `Corrupt branch metadata: ${err.parseCause}`
      : getErrorMessage(err),
  )
}

export function isUntracked(file: FileStatusResult): boolean {
  return file.index === '?' && file.working_dir === '?'
}

/** NUL-separated git output, which is never quoted, unlike `core.quotePath` line output. */
function splitNul(out: string): string[] {
  return out.split('\0').filter((entry) => entry.length > 0)
}

/** `git diff-tree -z --name-status` output as status and path pairs. */
function splitNulFields(out: string): [status: string, file: string][] {
  const fields = splitNul(out)
  const pairs: [string, string][] = []
  for (let i = 0; i + 1 < fields.length; i += 2) pairs.push([fields[i], fields[i + 1]])
  return pairs
}

/** Files under `.canopy-meta/` that the clone's index tracks. */
export async function listTrackedCanopyState(git: SimpleGit): Promise<string[]> {
  return splitNul(await git.raw(['ls-files', '-z', '--', CANOPY_META_DIR]))
}

/**
 * Discard local changes to the schema cache's retired in-tree copy, so a clone of a repo that
 * committed it can sync again. Nothing reads or writes that path in a clone any more, so its
 * content is dead; but while it differs from HEAD, `git rebase` refuses to start and a
 * fast-forward that touches it (including the adopter's own commit untracking it) refuses too.
 * An untracked copy blocks neither and a newly staged one has nothing in HEAD to restore, so
 * both are left alone. Returns whether it restored anything; the caller re-reads status if so.
 */
export async function restoreRetiredSchemaCache(
  git: SimpleGit,
  status: StatusResult,
): Promise<boolean> {
  const entry = status.files.find((f) => f.path === RETIRED_SCHEMA_CACHE_PATH)
  if (!entry || entry.index === '?' || entry.index === 'A') return false
  await git.raw(['checkout', 'HEAD', '--', RETIRED_SCHEMA_CACHE_PATH])
  return true
}

/** What moving a clone from one commit to another would do to canopycms's own state in it. */
interface IncomingCanopyState {
  /** Paths the move writes: a file or a link at `.canopy-meta` itself, or anything under it. */
  written: string[]
  /** Paths the move stops tracking, so deletes. */
  deleted: string[]
}

/**
 * What moving the clone `git` runs in from `from` to `to` would do to `.canopy-meta`.
 * `.git/info/exclude` hides that state, and git overwrites an ignored file without asking, so every
 * way of taking commits into a clone checks this first, under the locks it holds for the move.
 */
export async function readIncomingCanopyState(
  git: SimpleGit,
  from: string,
  to: string,
): Promise<IncomingCanopyState> {
  const fields = splitNulFields(
    await git.raw([
      'diff-tree',
      '-r',
      '-z',
      '--name-status',
      '--no-renames',
      '--end-of-options',
      from,
      to,
    ]),
  )
  const incoming: IncomingCanopyState = { written: [], deleted: [] }
  for (const [status, file] of fields) {
    if (!isCanopyInternalPath(file)) continue
    if (status === 'D') incoming.deleted.push(file)
    else incoming.written.push(file)
  }
  return incoming
}

/** `written` paths (see {@link readIncomingCanopyState}) as a refusal an operator can act on. */
export function writtenCanopyStateReason(written: readonly string[]): string {
  return (
    `Commits coming into this branch change canopycms's own state, which must not be committed ` +
    `(${listPaths(written)}). Nothing was brought in. To fix, ${TRACKED_CANOPY_STATE_FIX}.`
  )
}

/**
 * The refusal for a rebase or a base fast-forward, or null when it may go ahead. Deletions pass:
 * the base refresh untracks those paths first, and a rebase refuses to start over a changed one.
 * So does the retired schema cache, which nothing reads.
 */
export async function refuseIncomingCanopyState(
  git: SimpleGit,
  from: string,
  to: string,
): Promise<string | null> {
  const { written } = await readIncomingCanopyState(git, from, to)
  const refused = written.filter((file) => file !== RETIRED_SCHEMA_CACHE_PATH)
  return refused.length > 0 ? writtenCanopyStateReason(refused) : null
}

/**
 * The changed tracked `.canopy-meta/` files in `status`: what git refuses to rebase over, and
 * what a fast-forward refuses to overwrite where it touches them.
 */
export function trackedCanopyStateChanges(status: StatusResult): string[] {
  return status.files
    .filter((f) => isCanopyInternalPath(f.path) && !isUntracked(f))
    .map((f) => f.path)
}

/**
 * Split `paths` by whether the commit `tip` still tracks them. Those it no longer tracks, the
 * adopter has untracked upstream, so a fast-forward onto `tip` would delete them from disk unless
 * {@link untrackInIndex} takes them out of the index first.
 */
export async function splitByUpstreamTracking(
  git: SimpleGit,
  paths: string[],
  tip: string,
): Promise<{ droppedUpstream: string[]; stillTracked: string[] }> {
  if (paths.length === 0) return { droppedUpstream: [], stillTracked: [] }
  const tracked = new Set(
    splitNul(await git.raw(['ls-tree', '-r', '-z', '--name-only', tip, '--', CANOPY_META_DIR])),
  )
  return {
    droppedUpstream: paths.filter((p) => !tracked.has(p)),
    stillTracked: paths.filter((p) => tracked.has(p)),
  }
}

/**
 * Remove `paths` from this clone's index, leaving them on disk as untracked, excluded state.
 * Index-only, so a concurrent write to them (branch metadata, comments) is not lost. Only for a
 * clone with no commits of its own: a rebase that replays a commit touching these paths writes
 * that commit's bytes over them. Paths already out of the index are ignored.
 */
export async function untrackInIndex(git: SimpleGit, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  await git.raw(['rm', '--cached', '--ignore-unmatch', '-q', '--', ...paths])
}
