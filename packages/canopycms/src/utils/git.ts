import fs from 'node:fs/promises'
import path from 'node:path'
import type { Stats } from 'node:fs'
import { simpleGit, type SimpleGit } from 'simple-git'

import type { OperatingMode } from '../operating-mode'
import { BaseBranchUnresolvedError } from './base-branch'
import { getErrorMessage, isNodeError } from './error'

const NETWORK_SCHEME_PATTERN = /^(https?|ssh|git):\/\//i
// git's "transport helper" syntax (`ext::sh -c ...`, `fd::7`): any `scheme::` prefix hands the
// URL to `git-remote-<scheme>`, which can run arbitrary commands — always network/untrusted.
const TRANSPORT_HELPER_PATTERN = /^[a-z][a-z0-9+.-]*::/i
// A leading `-` makes git parse the "URL" as a command-line option (`--upload-pack=/evil`) —
// argument injection, not a real remote.
const LEADING_OPTION_PATTERN = /^-/
// Windows drive paths (`C:\...`, `C:/...`) are the one local form carrying a colon before any
// slash; everything else with a colon before the first slash is scp-like remote syntax
// (`git@github.com:owner/repo.git`, or bare `github.com:owner/repo.git` — git treats `host:path`
// as ssh with no `@` required).
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/
const COLON_BEFORE_SLASH_PATTERN = /^[^/\\\s]+:/

/**
 * Whether a git remote URL points at a network location rather than a local filesystem path. Only
 * `file://` URLs, plain filesystem paths and Windows drive paths are LOCAL; the patterns above
 * enumerate the network forms.
 *
 * The distinction GitManager's prod-mode network-remote guard relies on (see `resolveRemoteUrl`):
 * the intended prod topology only ever resolves a local path (an auto-detected/auto-initialized
 * `remote.git`), so anything network arriving via an explicit param, config, or env var is almost
 * always a prod misconfiguration. Catching that is the job, not being a strict URL parser, so
 * anything git could read as a network transport, a transport helper, or a command-line option
 * counts as "network".
 */
export function isNetworkRemoteUrl(url: string): boolean {
  if (/^file:\/\//i.test(url)) return false
  if (NETWORK_SCHEME_PATTERN.test(url)) return true
  if (TRANSPORT_HELPER_PATTERN.test(url)) return true
  if (LEADING_OPTION_PATTERN.test(url)) return true
  if (WINDOWS_DRIVE_PATTERN.test(url)) return false
  return COLON_BEFORE_SLASH_PATTERN.test(url)
}

// git's per-ref push-status summary marking a ref as rejected. Present verbatim in BOTH output
// shapes CanopyCMS's push sites produce -- the plain CLI form and the `--porcelain` form
// simple-git's `.push()` requests -- because `--porcelain` changes only the summary's leading
// fields, not this trailing bracket text.
const REJECTED_MARKER = '[rejected]'
// git's two names for the SAME condition: `non-fast-forward` when the pusher's remote-tracking ref
// is present but stale, `fetch first` when no local knowledge of the remote ref exists at all.
// Both mean the remote has commits this side does not, so the identical push can never succeed
// until the caller fetches and integrates (or picks a different branch name).
const NON_FAST_FORWARD_REASONS = ['non-fast-forward', 'fetch first']
// git prints this stderr hint immediately after a rejected push, `--porcelain` or not -- a second,
// independent signal for the same condition.
const REJECTION_HINT = 'Updates were rejected because'

/**
 * Whether a git push failure message is git's non-fast-forward rejection -- the remote has
 * diverged, so retrying the IDENTICAL push can never succeed. In CanopyCMS that means two
 * deployments sharing one GitHub repo and picking the same content-branch name, or someone pushing
 * directly to GitHub.
 *
 * Deliberately narrow: ordinary transient push failures -- network drops, auth/permission denial,
 * lock contention -- must keep retrying with backoff (worker/task-runner.ts's
 * `isPermanentTaskFailure` treats git failures as transient precisely so they do). Only this
 * structurally-unretryable shape fails fast (worker) or returns 409 (API).
 *
 * Matches git's literal English rejection text, which is gettext-translated: callers MUST run the
 * git command with a locale-pinning env (`gitChildEnv` in `../git-manager.ts`), or an ambient
 * LANG/LC_ALL silently turns this into a permanent no-op.
 */
export function isNonFastForwardRejection(message: string): boolean {
  const hasNonFastForwardRejection =
    message.includes(REJECTED_MARKER) &&
    NON_FAST_FORWARD_REASONS.some((reason) => message.includes(reason))
  return hasNonFastForwardRejection || message.includes(REJECTION_HINT)
}

// git's reason text when a `--force-with-lease=<ref>:<sha>` push is refused because the remote is
// not at `<sha>`.
const STALE_LEASE_REASON = 'stale info'

/**
 * Whether a git push failure message is a refused `--force-with-lease` -- the remote ref is NOT at
 * the commit the pusher expected, so the forced update was declined and nothing overwritten.
 *
 * A SEPARATE predicate from `isNonFastForwardRejection` because git's output for the two is
 * disjoint: a refused lease prints `(stale info)` and emits NEITHER `non-fast-forward`/`fetch
 * first` NOR the `Updates were rejected because` hint. Without it every lease refusal is
 * classified transient and retried -- identical, guaranteed-to-fail force attempts -- instead of
 * surfacing as the permanent, human-actionable state it is. Same locale caveat as above.
 */
export function isStaleLeaseRejection(message: string): boolean {
  return message.includes(REJECTED_MARKER) && message.includes(STALE_LEASE_REASON)
}

// GitHub's reason text when a push would introduce workflow content the credential may not write:
// `refusing to allow <credential kind> to create or update workflow `<file>``, where the kind
// ("a GitHub App", "an OAuth App", ...) holds no backquote and the file is the next quoted span.
const WORKFLOW_REFUSAL_LEADS = ['refusing to allow a ', 'refusing to allow an ']
const WORKFLOW_REFUSAL_TAIL = ' to create or update workflow '

/**
 * The workflow file named by GitHub's refusal of a push that would add workflow content the
 * credential lacks the workflows permission for, or null if the message is not that refusal.
 *
 * GitHub refuses only content it does not already hold: carrying a base-branch workflow change by
 * rebase, merge or fast-forward is accepted. Retrying the identical push can never succeed, so the
 * worker fails it fast. The text is GitHub's own, not git's, so no locale pinning is needed.
 *
 * A scan of each line's backquote-delimited spans, linear in the message, which is git's output of
 * any length: this rule as a regex, with its run between lead and tail, is quadratic on a line
 * that repeats the lead without the tail.
 */
export function workflowPushRefusalFile(message: string): string | null {
  for (const line of message.split('\n')) {
    const spans = line.split('`')
    // The last span is closed by no backquote, so the file can be at most the one before it.
    for (let i = 0; i + 2 < spans.length; i++) {
      const span = spans[i]
      const file = spans[i + 1]
      if (file === '' || !span.endsWith(WORKFLOW_REFUSAL_TAIL)) continue
      const head = span.slice(0, -WORKFLOW_REFUSAL_TAIL.length)
      const named = WORKFLOW_REFUSAL_LEADS.some((lead) => {
        const at = head.indexOf(lead)
        return at !== -1 && at + lead.length < head.length
      })
      if (named) return file
    }
  }
  return null
}

// git's message when `git fetch <remote> <branch>` names a ref the remote does not have. Both
// spellings occur: modern git prints the lowercase form, older versions and some transports
// capitalize it.
const MISSING_REMOTE_REF_REASONS = ["couldn't find remote ref", "Couldn't find remote ref"]

/**
 * Whether a `git fetch <remote> <branch>` failure is specifically "that ref doesn't exist on the
 * remote" -- the ONLY benign fetch outcome, meaning the branch has never been pushed.
 *
 * Narrow on purpose, and the narrowness is the point: a bare `catch` around the fetch classifies
 * EVERY failure -- unreachable remote, auth denial, permission error on the workspace, corrupt
 * object store -- as "nothing to pull", which callers then log as normal and proceed past.
 * Anything this does not recognize must reach the caller as the genuine error it is. Same locale
 * caveat as the predicates above.
 */
export function isMissingRemoteRefFailure(message: string): boolean {
  return MISSING_REMOTE_REF_REASONS.some((reason) => message.includes(reason))
}

/**
 * Resolve a repository's git directory from its working-tree root, handling both layouts: a real
 * `.git` directory, and a `.git` FILE holding a `gitdir: <path>` pointer (linked worktrees,
 * submodules). Deliberately fs-only rather than `git rev-parse --git-dir`: the callers are a
 * per-branch sync loop and an admin-facing health scan that already walk every branch directory,
 * and neither should pay a subprocess per branch just to find a path.
 */
async function resolveGitDir(repoPath: string): Promise<string | null> {
  const dotGit = path.join(repoPath, '.git')
  let stat: Stats
  try {
    stat = await fs.stat(dotGit)
  } catch {
    return null
  }
  if (stat.isDirectory()) return dotGit
  try {
    const pointer = await fs.readFile(dotGit, 'utf-8')
    const match = /^gitdir:\s*(.+)$/m.exec(pointer)
    if (!match) return null
    const target = match[1].trim()
    return path.isAbsolute(target) ? target : path.resolve(repoPath, target)
  } catch {
    return null
  }
}

/**
 * The directory, at every workspace root, holding canopycms's own per-workspace state: branch
 * metadata, comments, generation markers and lock markers. None of it is content, so it never
 * belongs in a commit.
 */
export const CANOPY_META_DIR = '.canopy-meta'

/**
 * Whether a repo-relative path from `git status` / `git ls-files` is {@link CANOPY_META_DIR}
 * or lies under it, in any case: a case-insensitive filesystem keeps them all in one directory.
 */
export function isCanopyInternalPath(repoRelativePath: string): boolean {
  const lowered = repoRelativePath.toLowerCase()
  return lowered === CANOPY_META_DIR || lowered.startsWith(`${CANOPY_META_DIR}/`)
}

/**
 * Stage every working-tree change (additions, edits, deletions) except anything under
 * {@link CANOPY_META_DIR}, including files an adopter committed there by mistake. Stage-all then
 * unstage, because git rejects `:(exclude)` pathspecs (six spellings tried) with "paths are ignored" when
 * the excluded directory is itself ignored, which `.git/info/exclude` makes it in every clone.
 *
 * `--sparse`: in a sparse clone a plain `add -A` fails on any file present outside the cone.
 * With it, such a file is staged like any other, and a tracked file absent only because it is
 * outside the cone is still not staged as a deletion. A no-op in a full clone.
 */
export async function stageAllExceptCanopyState(git: SimpleGit): Promise<void> {
  await git.raw(['add', '-A', '--sparse'])
  await git.raw(['reset', '-q', '--', CANOPY_META_DIR])
}

/** The worker's own record of a rebase, in `.git` (worker/rebase-recovery.ts). */
export const REBASE_MARKER = 'canopy-rebase'

/**
 * Whether a repository has an UNFINISHED rebase on disk: the `rebase-merge` (merge backend) or
 * `rebase-apply` (am backend) state directory git keeps until a rebase ends, and leaves when it
 * stops for conflicts or its process dies, or {@link REBASE_MARKER}, which outlasts them until the
 * worker has recorded what the rebase did.
 *
 * Throws when it cannot tell, for callers that change the tree on the answer: only a missing path
 * means there is none. Read by opening, the git directory first, since on NFS an open checks with
 * the server what a path `stat` may answer from this host's cache.
 */
export async function readRebaseState(repoPath: string): Promise<boolean> {
  const dotGit = path.join(repoPath, '.git')
  const stat = await statByOpening(dotGit)
  if (stat === null) return false
  let gitDir = dotGit
  if (!stat.isDirectory()) {
    const pointed = await resolveGitDir(repoPath)
    if (pointed === null) throw new Error(`${dotGit} does not name a git directory`)
    if ((await statByOpening(pointed)) === null) return false
    gitDir = pointed
  }
  for (const name of ['rebase-merge', 'rebase-apply', REBASE_MARKER]) {
    if ((await statByOpening(path.join(gitDir, name))) !== null) return true
  }
  return false
}

/** {@link readRebaseState} for a report or a lock-free read: an unreadable repo is "no rebase". */
export async function isRebaseInProgress(repoPath: string): Promise<boolean> {
  return readRebaseState(repoPath).catch(() => false)
}

/** A path's `stat` from an open handle, or null when nothing is there. */
async function statByOpening(target: string): Promise<Stats | null> {
  try {
    const handle = await fs.open(target, 'r')
    try {
      return await handle.stat()
    } finally {
      await handle.close()
    }
  } catch (err: unknown) {
    if (!isNodeError(err)) throw err
    if (err.code === 'ENOENT') return null
    // A platform that cannot open a directory.
    if (process.platform === 'win32') return fs.stat(target)
    throw err
  }
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * The commit HEAD names, read from the files: a detached HEAD's sha, or the branch's loose ref,
 * else its line in `packed-refs`. Null for any other layout, a reftable store among them, which
 * the caller reads with git instead. Files only, as {@link resolveGitDir} is, for the branch
 * listing that reads every clone in review (api/branch.ts).
 */
export async function readHeadCommitFromFiles(repoPath: string): Promise<string | null> {
  const gitDir = await resolveGitDir(repoPath)
  if (!gitDir) return null
  try {
    const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf-8')).trim()
    if (FULL_SHA.test(head)) return head
    const ref = /^ref: (refs\/heads\/\S+)$/.exec(head)?.[1]
    if (!ref || ref.split('/').includes('..')) return null
    const commonFile = await fs.readFile(path.join(gitDir, 'commondir'), 'utf-8').catch(() => null)
    const refsDir = commonFile ? path.resolve(gitDir, commonFile.trim()) : gitDir
    const loose = await fs.readFile(path.join(refsDir, ref), 'utf-8').catch(() => null)
    if (loose !== null) return FULL_SHA.test(loose.trim()) ? loose.trim() : null
    const packed = await fs.readFile(path.join(refsDir, 'packed-refs'), 'utf-8').catch(() => '')
    for (const line of packed.split('\n')) {
      const [sha, name] = line.split(' ')
      if (name === ref && FULL_SHA.test(sha)) return sha
    }
    return null
  } catch {
    return null
  }
}

/**
 * The repository's current HEAD branch name, or `fallback` when detection fails or HEAD is
 * detached.
 */
export async function detectHeadBranch(
  repoRoot: string,
  fallback: string = 'main',
): Promise<string> {
  try {
    const git = simpleGit({ baseDir: repoRoot })
    const head = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim()
    return head && head !== 'HEAD' ? head : fallback
  } catch {
    return fallback
  }
}

/**
 * The branch the HEAD of the repository at `gitDir` names; for a bare repo, its default branch.
 * Throws when HEAD is detached, unreadable, or names a branch with no commit.
 *
 * `--git-dir` rather than cwd discovery, which `safe.bareRepository=explicit` refuses for bare
 * repos. `git` is how the worker passes the instance it runs a shared repository with.
 */
export async function readHeadBranch(
  gitDir: string,
  git: SimpleGit = simpleGit(),
): Promise<string> {
  const ref = (await git.raw(['--git-dir', gitDir, 'symbolic-ref', 'HEAD'])).trim()
  if (!ref.startsWith('refs/heads/')) {
    throw new Error(`its HEAD does not name a branch (${ref || 'empty'})`)
  }
  // No `--quiet`: simple-git rejects only on a non-zero exit WITH stderr output.
  await git.raw(['--git-dir', gitDir, 'rev-parse', '--verify', `${ref}^{commit}`])
  return ref.slice('refs/heads/'.length)
}

/**
 * Resolve the base branch — the fork point for CMS editing branches and the branch workspace
 * clones are seeded from. The single definition of base-branch behavior (see ARCHITECTURE.md
 * "Branch Identity"): a configured `defaultBaseBranch` always wins in both modes; dev mode
 * otherwise detects the current git HEAD, so workspaces fork from the developer's checked-out
 * branch, falling back to 'main'; prod otherwise reads the HEAD of `remoteGitDir`, the bare repo
 * the workspaces clone from, and throws when it is not given one or cannot read it. Prod never
 * assumes 'main'.
 *
 * Static deployments never reach git operations, so callers on static paths must short-circuit
 * before calling this (see createCanopyServices).
 */
export async function resolveBaseBranch(options: {
  defaultBaseBranch?: string
  mode: OperatingMode
  /** Repo root used for dev-mode HEAD detection. Defaults to process.cwd(). */
  detectFrom?: string
  /** Prod: the local bare remote whose HEAD names the base branch (GitManager.detectBaseBranch). */
  remoteGitDir?: string
}): Promise<string> {
  if (options.defaultBaseBranch) return options.defaultBaseBranch
  if (options.mode === 'dev') {
    return detectHeadBranch(options.detectFrom ?? process.cwd())
  }
  if (!options.remoteGitDir) {
    throw new BaseBranchUnresolvedError(
      'defaultBaseBranch is not set, and no remote was given to read the base branch from.',
    )
  }
  try {
    return await readHeadBranch(options.remoteGitDir)
  } catch (err) {
    throw new BaseBranchUnresolvedError(
      `defaultBaseBranch is not set, and the base branch could not be read from ` +
        `${options.remoteGitDir}: ${getErrorMessage(err)}.`,
    )
  }
}
