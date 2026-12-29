/**
 * [SYNC-C1] Cross-host mutual exclusion between the worker's rebase loop and content writes
 * against the same branch working tree. docs/concurrency.md has the layering.
 *
 * Production runs a Lambda (API) and an EC2 worker over one EFS filesystem, so `ContentStore`'s
 * in-process mutex (`utils/async-mutex`) does not cover the worker's rebase (`rebaseOneBranch` in
 * worker/rebase.ts) rewriting the same tree. A write landing after `git rebase` started makes the
 * next replayed commit fail, and the `git rebase --abort` that follows hard-resets the tree,
 * discarding it -- and the editor already got its 200.
 *
 * **Asymmetric by design.** The worker retries every branch on its next sync cycle (~5 minutes)
 * while the editor is a person waiting on a save, so the worker yields and the writer waits:
 *
 * - Worker: {@link tryAcquireContentWriteLock} -- zero retries, skips the branch this cycle.
 * - Writers: {@link withContentWriteLock} -- a short bounded wait, then
 *   {@link ContentWriteLockBusyError}, which `ContentStore` maps to `BranchSyncingError` and the
 *   API to a 409.
 *
 * **Reads never take this lock.** An extra EFS round-trip on every read is not an acceptable
 * price, and a read racing a rebase gets an older or newer file, never a destroyed one.
 *
 * The marker lives under `{branchRoot}/.canopy-meta` and the lock anchors on that marker path like
 * every other lock (see provisioning-lock.ts), so it can never alias the branch's provisioning
 * lock. The worker's rebase and base-branch refresh hold both, provisioning outside this one, and
 * take each try-only; the global order is docs/concurrency.md's "Lock acquisition order".
 * `.canopy-meta/` is git-excluded in every branch clone
 * (`ensureGitExclude`), so the lock directory cannot dirty the tree or be staged.
 *
 * **A holder can still lose the marker**: one whose thread is blocked, or whose host is suspended,
 * past the stale window cannot refresh it. So holding is a lease ({@link ContentWriteLease}), which a takeover
 * revokes, and which every write under the lock goes through: a holder that lost the lock writes
 * nothing.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { assertUnlinkedState } from './contained-file'
import { getErrorMessage, isNodeError } from './error'
import { canopyLogWarn } from './logger'
import { readRebaseState } from './git'
import {
  tryAcquireProvisioningLock,
  type MarkerRelease,
  type OnLockCompromised,
} from './provisioning-lock'

/** Directory the lock marker lives in, relative to the branch root. */
const META_DIR = '.canopy-meta'

/** On-disk name of the lock marker (a directory, created by mkdir). */
const CONTENT_WRITE_LOCK_NAME = 'content-write.lock'

/**
 * Default bounded wait for a content write.
 *
 * Deliberately short. A rebase holds this lock for a fetch, a replay and N conflict rounds of git
 * subprocesses on EFS -- longer than an interactive save can absorb -- so the wait is not sized to
 * outlast one. It absorbs lock handoff and other writers' short holds, and turns everything longer
 * into a fast, explicit "retry" rather than a request hanging toward the Lambda timeout.
 *
 * It is ALSO the writer-vs-writer budget: the lock is per-branch-root, so every write to one
 * branch serializes behind it -- bounded on Lambda (one invocation per container), but real under
 * `next dev` and build-time provisioning across worker processes. The case to watch is a write
 * whose in-lock path triggers a full `idIndex()` rescan of a large tree over EFS, which can exceed
 * this budget and start 409ing unrelated saves. Making it configurable is tracked in
 * safeinsights/canopycms#640.
 */
export const DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS = 2000

/**
 * Why `what` was refused while a rebase is unfinished. The wait is the worker's next sync cycle, or
 * a later one while git's own lock file is fresh (worker/rebase-recovery.ts), so the advice given
 * for a busy lock, to try again in a moment, would not be true. An `err` with instructions of its own
 * speaks for itself.
 */
export const stillBeingUpdated = (what: string, err?: UnfinishedRebaseError): string =>
  err?.instructions ??
  `This branch is still being updated, so ${what}. This can take a few minutes; then try again.`

/**
 * Thrown when the bounded wait expires with the branch's content lock still held, or at once for
 * an unfinished rebase ({@link UnfinishedRebaseError}). Retriable -- callers translate it into a
 * 409 with a message that says so.
 *
 * The message says "syncing OR another save" because BOTH produce it: the lock is taken by every
 * working-tree mutator (docs/concurrency.md, "Who takes it") as well as by the worker's rebase,
 * so naming only the rebase would claim more than is known. `api/content.ts`
 * routes this error ahead of the generic conflict so the editor sees this wording, making it
 * load-bearing rather than cosmetic.
 */
export class ContentWriteLockBusyError extends Error {
  constructor(
    message = 'This branch is busy syncing or saving another change, so your change was not saved. Try again in a moment.',
    /**
     * `'not-run'`: the lock was never acquired, so nothing happened. `'unknown'`: the work ran
     * but the lock was lost during it (see {@link withContentWriteLock}).
     */
    readonly outcome: 'not-run' | 'unknown' = 'not-run',
  ) {
    super(message)
    this.name = 'ContentWriteLockBusyError'
  }
}

/** Refused because a rebase of the branch is unfinished; a caller words it with {@link stillBeingUpdated}. */
export class UnfinishedRebaseError extends ContentWriteLockBusyError {
  /** `instructions` say what a person must do, for a rebase no process of ours will undo. */
  constructor(readonly instructions?: string) {
    super(instructions ?? stillBeingUpdated('your change was not saved, and nothing was lost'))
  }
}

/** For a rebase of `branchRoot` that a person runs there, which only that person may end. */
export const personsRebase = (branchRoot: string): UnfinishedRebaseError =>
  new UnfinishedRebaseError(
    `A git rebase is in progress in ${branchRoot}, so this branch takes no changes. ` +
      `There, finish it with "git rebase --continue" or undo it with "git rebase --abort", then try again.`,
  )

/** Directory the lock marker is created in. proper-lockfile anchors on the
 * marker path itself (see provisioning-lock.ts), not on this directory. */
function lockTargetDir(branchRoot: string): string {
  return path.join(path.resolve(branchRoot), META_DIR)
}

/** Where each holder's lease directory lives, under {@link META_DIR}; it stays, empty. */
export const LEASES_DIR = 'content-write.leases'

/** Raised by a write under the lock once the lock is another's, or by a hold that ends lost. */
function lockLostError(changed: boolean): ContentWriteLockBusyError {
  if (!changed) return new ContentWriteLockBusyError()
  // "Reload, then decide" rather than "retry", which would resend a now-stale expectedVersion and
  // bounce off the caller's own landed write as a phantom editor collision. The API marks this
  // case `WRITE_OUTCOME_UNKNOWN` so the editor holds further saves of the entry until it is re-read.
  return new ContentWriteLockBusyError(
    "We couldn't confirm your change was saved because the branch was syncing at the same time. Reload to check before saving again (your unsaved edits will be lost).",
    'unknown',
  )
}

/**
 * One hold of a branch's content-write lock.
 *
 * The holder owns a directory of its own name under `.canopy-meta/content-write.leases`, and an
 * acquirer, once it has the marker, creates its own and then removes every other. Of two that raced
 * for the marker, whichever cleared last therefore holds the only lease. A lease is never
 * re-created, and all of this is `mkdir`, `rmdir` and `rename`, which the file server decides, so no
 * host's cache can show a revoked lease as live.
 */
export class ContentWriteLease {
  private lost = false
  /** Something under this hold may have changed the tree, so losing it leaves the outcome unknown. */
  private changed = false
  private staged = 0

  private constructor(
    private readonly dir: string,
    private readonly marker: MarkerRelease,
  ) {}

  static async acquire(
    branchRoot: string,
    onCompromised?: OnLockCompromised,
  ): Promise<ContentWriteLease> {
    const root = path.resolve(branchRoot)
    const leases = path.join(root, META_DIR, LEASES_DIR)
    await assertUnlinkedState(root, path.join(root, META_DIR, CONTENT_WRITE_LOCK_NAME))
    await assertUnlinkedState(root, leases)
    let lease: ContentWriteLease | undefined
    let lost = false
    const marker = await tryAcquireProvisioningLock(
      lockTargetDir(branchRoot),
      CONTENT_WRITE_LOCK_NAME,
      (err) => {
        lost = true
        if (lease) lease.lost = true
        onCompromised?.(err)
      },
      CONTENT_WRITE_LOCK_STALE_MS,
      false,
    )
    try {
      const own = randomUUID()
      await fs.mkdir(leases).catch((err: unknown) => {
        if (!isNodeError(err) || err.code !== 'EEXIST') throw err
      })
      await fs.mkdir(path.join(leases, own))
      lease = new ContentWriteLease(path.join(leases, own), marker)
      // One held up since it made its marker may have been taken over already, and must not then
      // revoke the live holder's lease. A suspension between here and the next step still can.
      if (lost || !(await marker.isOurs())) {
        throw Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' })
      }
      // Before anything else: until these are gone, a writer this one took over from can publish.
      for (const other of await fs.readdir(leases)) {
        if (other === own) continue
        await fs.rm(path.join(leases, other), { recursive: true, force: true, maxRetries: 3 })
      }
      return lease
    } catch (err: unknown) {
      await (lease ? lease.release() : marker())
      throw err
    }
  }

  /** Whether this is still the branch's one writer. */
  async isHeld(): Promise<boolean> {
    if (this.lost) return false
    try {
      // A write, because the server answers it; a `stat` can be answered from this host's cache.
      const now = new Date()
      await fs.utimes(this.dir, now, now)
    } catch (err: unknown) {
      if (!isGone(err)) throw err
      this.lost = true
    }
    return !this.lost
  }

  /** Call right before changing the tree other than through {@link writeFile}. */
  async assertHeld(): Promise<void> {
    if (!(await this.isHeld())) throw lockLostError(this.changed)
    this.changed = true
  }

  /**
   * Atomically replace `filePath`, or change nothing and throw when the lock is no longer held.
   * The new text is staged inside the lease and renamed out of it, so a takeover, which deletes the
   * lease, makes the rename fail however late it runs.
   */
  async writeFile(filePath: string, content: string): Promise<void> {
    if (this.lost) throw lockLostError(this.changed)
    const staged = path.join(this.dir, String(this.staged++))
    try {
      await fs.writeFile(staged, content, 'utf-8')
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.rename(staged, filePath)
    } catch (err: unknown) {
      if (isGone(err) && !(await this.isHeld())) throw lockLostError(this.changed)
      await fs.rm(staged, { force: true }).catch(() => {})
      throw err
    }
    this.changed = true
  }

  /** Release the lock. Afterwards {@link isLost} says whether it was held to the end. */
  async release(): Promise<void> {
    try {
      await fs.rmdir(this.dir)
    } catch (err: unknown) {
      if (isGone(err)) this.lost = true
      else await fs.rm(this.dir, { recursive: true, force: true })
    } finally {
      // Gone, or another's: a process that knows nothing of leases can still take the marker. It is
      // then left to the refresh timer to let go of, since proper-lockfile releases by path, which
      // in one process is by now the next holder's record. On an error, releasing at least stops
      // the timer, so the marker goes stale.
      if (await this.marker.isOurs().catch(() => true)) await this.marker()
      else this.lost = true
    }
  }

  get isLost(): boolean {
    return this.lost
  }

  /** What a hold that ran to its end throws when it {@link isLost}. */
  get lossError(): ContentWriteLockBusyError {
    return lockLostError(true)
  }
}

/** The path no longer exists; NFS says ESTALE for a directory removed while this host had it. */
const isGone = (err: unknown): boolean =>
  isNodeError(err) && (err.code === 'ENOENT' || err.code === 'ESTALE')

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * Below provisioning's, so a crashed holder's lock blocks saves for at most 30s (docs/concurrency.md).
 * A rebase it left unfinished blocks them until the worker undoes it.
 */
const CONTENT_WRITE_LOCK_STALE_MS = 30_000

/** Releases the lock when called. */
export interface ContentWriteLockRelease {
  (): Promise<void>
  /** Whether it is still held. Ask before each step that must not run beside another writer. */
  isHeld(): Promise<boolean>
}

/**
 * Acquire the branch's content-write lock WITHOUT waiting, for the worker's rebase loop, which
 * skips the branch and retries next cycle. Throws with `code === 'ELOCKED'` on a live holder.
 */
export async function tryAcquireContentWriteLock(
  branchRoot: string,
  onCompromised?: OnLockCompromised,
): Promise<ContentWriteLockRelease> {
  const lease = await ContentWriteLease.acquire(branchRoot, onCompromised)
  return Object.assign(() => lease.release(), { isHeld: () => lease.isHeld() })
}

/**
 * Acquire the branch's content-write lock with a short bounded wait.
 *
 * Retries ONLY on genuine contention (`ELOCKED`), the same discipline `withOccFileLock` uses:
 * proper-lockfile's own retry loop retries blindly on any error, burning the whole budget
 * re-hitting e.g. ENOENT after the branch directory was deleted under the caller.
 *
 * @throws ContentWriteLockBusyError when the budget expires under contention.
 */
async function acquireContentWriteLock(
  branchRoot: string,
  waitMs: number = DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS,
  onCompromised?: OnLockCompromised,
): Promise<ContentWriteLease> {
  const startedAt = Date.now()
  for (let attempt = 0; ; attempt++) {
    try {
      return await ContentWriteLease.acquire(branchRoot, onCompromised)
    } catch (err: unknown) {
      if (!isNodeError(err) || err.code !== 'ELOCKED') throw err
      const remaining = waitMs - (Date.now() - startedAt)
      if (remaining <= 0) throw new ContentWriteLockBusyError()
      // Exponential backoff with jitter, capped so a long budget still polls often enough to
      // pick the lock up promptly when the holder releases.
      const base = Math.min(40 * 2 ** attempt, 250)
      await sleep(Math.min(base * (0.5 + Math.random()), remaining))
    }
  }
}

/** The lease of each branch root whose content-write lock the current async call chain holds. */
const heldLeases = new AsyncLocalStorage<ReadonlyMap<string, ContentWriteLease>>()

/**
 * The calling async chain's {@link ContentWriteLease} on `branchRoot`, for code that writes under a lock its
 * caller took. Throws outside {@link withContentWriteLock}.
 */
export function heldContentWriteLease(branchRoot: string): ContentWriteLease {
  const lease = heldLeases.getStore()?.get(path.resolve(branchRoot))
  if (lease) return lease
  throw new Error(`The content-write lock for ${branchRoot} is not held by this call`)
}

async function refuseMidRebase(branchRoot: string): Promise<void> {
  let unfinished: boolean
  try {
    unfinished = await readRebaseState(branchRoot)
  } catch (err: unknown) {
    canopyLogWarn(
      `[canopy] Refused a write: could not tell whether ${branchRoot} is mid-rebase:`,
      getErrorMessage(err),
    )
    throw new ContentWriteLockBusyError()
  }
  if (unfinished) throw new UnfinishedRebaseError()
}

/**
 * Run `fn` holding the branch's content-write lock, releasing in a `finally` so a throw cannot
 * strand it. `fn` changes the tree only through its lease, or right after `lease.assertHeld()`.
 *
 * Refused while a rebase is in progress, whoever has the lock, and while that cannot be read: the
 * tree is part base and part branch, HEAD is off the branch, and the undoing moves both back.
 *
 * @throws ContentWriteLockBusyError on contention, for a rebase, or when the lock was lost during the hold: the
 *   work may then not have been exclusive, so it is never reported as a success.
 */
export async function withContentWriteLock<T>(
  branchRoot: string,
  fn: (lease: ContentWriteLease) => Promise<T>,
  waitMs: number = DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS,
): Promise<T> {
  const lease = await acquireContentWriteLock(branchRoot, waitMs, (err) =>
    canopyLogWarn(
      `[canopy] Content-write lock compromised mid-hold for ${branchRoot}:`,
      getErrorMessage(err),
    ),
  )
  let result: T
  try {
    await refuseMidRebase(branchRoot)
    const held = new Map(heldLeases.getStore()).set(path.resolve(branchRoot), lease)
    result = await heldLeases.run(held, () => fn(lease))
  } finally {
    await lease.release()
  }
  if (lease.isLost) throw lease.lossError
  return result
}
