import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { callbackify } from 'node:util'

import lockfile from 'proper-lockfile'
import type { LockOptions } from 'proper-lockfile'

import { getErrorMessage, isNodeError } from './error'
import { canopyLogWarn } from './logger'

/**
 * Called when proper-lockfile reports the lock was lost mid-hold (its directory vanished, or a
 * refresh failed and another holder may have taken over).
 *
 * A parameter rather than a fixed policy because every call site must decide what that means for
 * ITS critical section: a compromise during idempotent provisioning is survivable, one during
 * the worker's rebase means a second writer may be live and the next destructive git step must
 * not run. What is NOT negotiable is that it must not throw -- proper-lockfile invokes it from
 * inside the refresh timer, so a throw is an uncaught exception that kills the process.
 */
export type OnLockCompromised = (err: Error) => void

/**
 * Wrap a compromise handler for proper-lockfile's `onCompromised`, which it invokes from inside
 * its refresh timer: ANY throw escaping there is an uncaught exception that kills the process.
 * Call sites are told not to throw (see {@link OnLockCompromised}); this makes it structural
 * rather than a convention, and also covers the LOGGER throwing -- under `CI=true`, vitest's
 * `onConsoleLog` turns a console write into a throw.
 *
 * Handlers report through an always-on logger (`canopyLogWarn`), never the debug logger: "two
 * holders may now be live" must be visible without CANOPYCMS_DEBUG.
 */
export function guardOnCompromised(
  handler: OnLockCompromised,
  lockPath: string,
): OnLockCompromised {
  return (err) => {
    try {
      handler(err)
    } catch {
      // Last resort: a raw stderr write goes around both a replaced logger and vitest's console
      // interception, so the compromise still leaves a trace. Guarded in turn, because nothing
      // here is allowed to throw out of a refresh timer.
      try {
        process.stderr.write(
          `[canopy] lock compromised for ${lockPath}; its handler or logger threw\n`,
        )
      } catch {
        // Nothing further is safe to attempt.
      }
    }
  }
}

/**
 * A lock marker's `stat`, answered by the server: opening revalidates attributes that a path `stat`
 * on EFS serves from this host's cache for up to 60s, in which a live holder's refreshes look late.
 */
async function markerStat(marker: string): Promise<nodeFs.Stats> {
  let handle: fs.FileHandle
  try {
    handle = await fs.open(marker, 'r')
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') throw err
    // A platform that cannot open a directory.
    return fs.stat(marker)
  }
  try {
    return await handle.stat()
  } finally {
    await handle.close()
  }
}

/** One lock's view of its marker. */
export interface LockMarker {
  /** The `fs` option for proper-lockfile. */
  readonly fs: Record<string, unknown>
  /** Whether the marker on disk is the one this lock last wrote. */
  isOurs(): Promise<boolean>
  /**
   * `err`, from an acquire, as `ELOCKED` when another acquirer that judged the same marker stale
   * replaced the one just made here: contention, which a waiter waits out. Any other as it is.
   */
  acquireError(err: unknown): Promise<unknown>
}

/**
 * The file system one proper-lockfile lock runs on. It judges staleness by {@link markerStat}, and
 * removes the marker only while it is this lock's own: the library removes whatever is there, on
 * release and on process exit, which after a takeover is the next holder's. A release that finds
 * another's reports it to `onCompromised`.
 *
 * What tells two markers apart is the mtime, which the holder writes: the first carries a random
 * fraction, since two processes racing for one stale marker can both write within a millisecond.
 */
export function lockMarker(markerPath: string, onCompromised: OnLockCompromised): LockMarker {
  // In ms: the mtime last written, and one whose write has not succeeded yet, which may have landed.
  // The first follows the `mkdir` that acquires, so an `rmdir` before any is a takeover of a stale
  // marker.
  let current: number | undefined
  let pending: number | undefined
  let acquired = false
  const wrote = ({ mtimeMs }: { mtimeMs: number }): boolean =>
    [current, pending].some(
      (at) =>
        at !== undefined &&
        // Some file systems keep whole seconds or milliseconds.
        Math.abs(mtimeMs - at) < (mtimeMs % 1000 === 0 ? 1000 : mtimeMs % 1 === 0 ? 1 : 0.01),
    )
  return {
    isOurs: async () => {
      try {
        return wrote(await markerStat(markerPath))
      } catch (err: unknown) {
        if (isNodeError(err) && (err.code === 'ENOENT' || err.code === 'ESTALE')) return false
        throw err
      }
    },
    acquireError: async (err) => {
      const vanished = isNodeError(err) && ['ENOENT', 'ESTALE', 'EINVAL'].includes(err.code ?? '')
      if (!vanished || (current ?? pending) === undefined) return err
      if (!(await directoryExists(path.dirname(markerPath)))) return err
      return Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' })
    },
    fs: {
      ...nodeFs,
      // Once this lock has written its marker, any other reads as missing. The library takes a
      // marker's mtime on trust when it acquires, so one swapped in just then would pass for this
      // lock's, and its timer would keep that marker fresh for as long as this process lives.
      stat: callbackify(async (marker: string) => {
        const stats = await markerStat(marker)
        if ((current ?? pending) === undefined) return stats
        if (wrote(stats)) {
          acquired = true
          return stats
        }
        throw Object.assign(new Error('the lock marker was replaced'), { code: 'ENOENT' })
      }),
      // Only an attempt to acquire makes one, and a patient acquirer attempts many times.
      mkdir(marker: string, done: nodeFs.NoParamCallback) {
        current = pending = undefined
        acquired = false
        nodeFs.mkdir(marker, done)
      },
      utimes(marker: string, atime: Date, mtime: Date, done: nodeFs.NoParamCallback) {
        const at = current === undefined ? Date.now() + Math.random() : mtime.getTime()
        pending = at
        nodeFs.utimes(marker, atime, at / 1000, (err) => {
          if (!err) {
            current = at
            pending = undefined
          }
          done(err)
        })
      },
      rmdir(marker: string, done: nodeFs.NoParamCallback) {
        if (current === undefined && pending === undefined) return nodeFs.rmdir(marker, done)
        callbackify(markerStat)(marker, (err, stats) => {
          if (err) return done(err)
          if (wrote(stats)) return nodeFs.rmdir(marker, done)
          if (acquired) onCompromised(new Error('another process took the lock over'))
          done(null)
        })
      },
      // proper-lockfile's exit hook.
      rmdirSync(marker: string) {
        if (wrote(nodeFs.statSync(marker))) nodeFs.rmdirSync(marker)
      },
    },
  }
}

/**
 * When an acquirer may take a provisioning marker over. Above the 60s for which a path `stat` on EFS
 * can be out of date, since the freshness checks that only read a marker (branch-health.ts,
 * branch-workspace.ts) use one; an acquirer reads by {@link markerStat}.
 */
export const PROVISIONING_LOCK_STALE_MS = 90_000

/**
 * Shared option set for both provisioning-lock variants.
 *
 * **The lock is anchored on the lock file's own path, not its directory.** proper-lockfile keys
 * its module-level `locks{}` bookkeeping (refresh timer, release fn) by the TARGET path passed
 * to `lock()`, not by `lockfilePath`, so passing a shared parent makes every branch under one
 * root alias a single registry entry: releasing one tears down the other's refresh timer, fails
 * its release with `ERELEASED`, leaks its lock directory until `stale` expires, and leaves an
 * orphaned timer to `stat` a deleted path and raise `ECOMPROMISED`. Anchoring on the marker
 * makes the registry key identical to the on-disk lock identity, so two live locks can never
 * share one. `realpath: false` because that anchor path does not exist before we create it
 * (realpath would ENOENT). See docs/concurrency.md ("Anchor path matters").
 */
function provisioningLockOptions(
  lockPath: string,
  retries: LockOptions['retries'],
  onCompromised: OnLockCompromised | undefined,
  staleMs: number,
): { options: LockOptions; marker: LockMarker } {
  const compromised = guardOnCompromised(
    onCompromised ??
      ((err) =>
        // Default: log and let the holder finish. proper-lockfile's own default rethrows from
        // the refresh timer, which protects nothing -- by the time a compromise is reported the
        // mutual exclusion is already gone.
        canopyLogWarn(
          `[canopy] Provisioning lock compromised mid-hold for ${lockPath}:`,
          getErrorMessage(err),
        )),
    lockPath,
  )
  const marker = lockMarker(lockPath, compromised)
  return {
    marker,
    options: {
      lockfilePath: lockPath,
      realpath: false,
      retries,
      stale: staleMs,
      // Fixed, not stale/2: every holder refreshes at 15s whatever threshold it judges others by.
      update: 15_000,
      fs: marker.fs,
      onCompromised: compromised,
    },
  }
}

/**
 * proper-lockfile's release rejects with `ERELEASED` once the lock has been marked compromised
 * (`setLockAsCompromised` sets `released = true` before the caller gets to release). Callers hold
 * this in a `finally`, so letting it escape converts a COMPLETED operation into a spurious
 * failure. Nothing is left to release in that state, so swallow just that code and let every
 * other release error propagate.
 */
function releaseIgnoringAlreadyReleased(
  release: () => Promise<void>,
  lockPath: string,
): () => Promise<void> {
  return async () => {
    try {
      await release()
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === 'ERELEASED') {
        // Deliberately does not name a cause: ERELEASED is raised both by a lock compromised
        // mid-hold and by a plain double-release bug, indistinguishable from here.
        canopyLogWarn(
          `[canopy] Lock at ${lockPath} was already released (compromised mid-hold, or released twice); nothing to release`,
        )
        return
      }
      throw err
    }
  }
}

/**
 * The provisioning lock's name for the branch workspace directory `dirName`, held in that
 * directory's parent. Every party to a branch workspace's provisioning names it through this:
 * the Lambda while it clones, the admin purge, branch-health's freshness rail, and the worker
 * while it refreshes or rebases.
 */
export function branchProvisioningLockName(dirName: string): string {
  return `.${dirName}.init.lock`
}

/**
 * Acquire a cross-process filesystem lock for content provisioning. Returns a release function —
 * always call it in a `finally`.
 *
 * In-memory locks serialize only within one process, but build tools such as Next.js static
 * generation provision content from parallel worker *processes*, which then race while creating
 * the same git workspace ("cannot mkdir remote.git: File exists", "destination path already
 * exists"). proper-lockfile's atomic on-disk lock holds across processes, so one provisions while
 * the others wait and then find it already done.
 *
 * @param onCompromised see {@link OnLockCompromised}; defaults to log-and-continue
 */
export async function acquireProvisioningLock(
  lockTargetDir: string,
  lockName: string,
  onCompromised?: OnLockCompromised,
): Promise<() => Promise<void>> {
  await fs.mkdir(lockTargetDir, { recursive: true })
  const lockPath = path.join(lockTargetDir, lockName)

  // Generous, jittered retries: several processes may contend for one workspace (Lambda
  // containers cold-starting together against one EFS root), and the holder can take seconds to
  // init plus clone/push. `randomize` de-syncs the herd so a waiter is not perpetually colliding
  // on the same tick. A live holder's lock never goes stale, because proper-lockfile refreshes it;
  // it expires only when a process actually dies.
  const release = await lockfile.lock(
    lockPath,
    provisioningLockOptions(
      lockPath,
      { retries: 600, factor: 1, minTimeout: 300, maxTimeout: 800, randomize: true },
      onCompromised,
      PROVISIONING_LOCK_STALE_MS,
    ).options,
  )
  return releaseIgnoringAlreadyReleased(release, lockPath)
}

/** Releases the lock when called. */
export type MarkerRelease = (() => Promise<void>) & Pick<LockMarker, 'isOurs'>

/**
 * Zero-retry variant of {@link acquireProvisioningLock}, for admin actions inside a synchronous
 * request/response cycle (a Lambda-backed API handler). `acquireProvisioningLock`'s ~600-retry
 * budget waits minutes for a live provisioner; an admin request must fail fast instead.
 *
 * Staleness recovery is unchanged from the patient variant: a genuinely stale lock is still taken
 * over normally. Only the RETRY loop for live contention is removed, not the staleness recovery a
 * caller depends on -- see branch-health.ts's [H1] freshness rail, which reads this lock's mtime
 * before an admin purge/repair proceeds.
 *
 * Throws with `err.code === 'ELOCKED'` on contention (a live, non-stale holder) -- callers
 * translate that into a 409.
 *
 * @param staleMs how old the marker must look before this caller takes it over; defaults to
 *   {@link PROVISIONING_LOCK_STALE_MS}
 * @param createParents whether a missing parent of `lockTargetDir` is created. A lock inside a
 *   branch passes false: a waiter must never recreate a branch root a delete removed, so a missing
 *   parent fails with ENOENT instead.
 */
export async function tryAcquireProvisioningLock(
  lockTargetDir: string,
  lockName: string,
  onCompromised?: OnLockCompromised,
  staleMs: number = PROVISIONING_LOCK_STALE_MS,
  createParents = true,
): Promise<MarkerRelease> {
  if (createParents) {
    await fs.mkdir(lockTargetDir, { recursive: true })
  } else {
    await fs.mkdir(lockTargetDir).catch((err: unknown) => {
      if (!isNodeError(err) || err.code !== 'EEXIST') throw err
    })
  }
  const lockPath = path.join(lockTargetDir, lockName)

  const { options, marker } = provisioningLockOptions(lockPath, 0, onCompromised, staleMs)
  let release: () => Promise<void>
  try {
    release = await lockfile.lock(lockPath, options)
  } catch (err: unknown) {
    throw await marker.acquireError(err)
  }
  return Object.assign(releaseIgnoringAlreadyReleased(release, lockPath), {
    isOurs: marker.isOurs,
  })
}

const directoryExists = (dir: string): Promise<boolean> =>
  fs.stat(dir).then(
    () => true,
    () => false,
  )

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * {@link tryAcquireProvisioningLock} retried for at most `waitMs`, for a caller whose own hold is
 * milliseconds long (publishing a staged branch workspace). A dead holder's marker stays live for
 * {@link PROVISIONING_LOCK_STALE_MS}, so waiting it out from a request would spend the request's
 * whole timeout; this gives up instead.
 *
 * Retries only on `ELOCKED`, like the content-write lock's bounded wait.
 *
 * @throws the last `ELOCKED` error once the budget is spent
 */
export async function acquireProvisioningLockWithin(
  lockTargetDir: string,
  lockName: string,
  waitMs: number,
  onCompromised?: OnLockCompromised,
): Promise<() => Promise<void>> {
  const startedAt = Date.now()
  for (let attempt = 0; ; attempt++) {
    try {
      return await tryAcquireProvisioningLock(lockTargetDir, lockName, onCompromised)
    } catch (err: unknown) {
      if (!isNodeError(err) || err.code !== 'ELOCKED') throw err
      const remaining = waitMs - (Date.now() - startedAt)
      if (remaining <= 0) throw err
      const base = Math.min(50 * 2 ** attempt, 500)
      await sleep(Math.min(base * (0.5 + Math.random()), remaining))
    }
  }
}
