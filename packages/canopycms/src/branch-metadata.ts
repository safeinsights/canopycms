import fs from 'node:fs/promises'
import path from 'node:path'

import type {
  BranchContext,
  BranchMetadata,
  BranchPaths,
  BranchStatus,
  CanopyUserId,
} from './types'
import type { CanopyUser } from './user'
import { BranchRegistry } from './branch-registry'
import {
  BRANCH_META_DIR,
  BRANCH_META_FILE,
  BranchMetadataCorruptError,
  assertUnlinkedMetadata,
  readBranchMetadataFile,
  type BranchMetadataFile,
} from './branch-metadata-file'
import { resolveBranchPath } from './paths'
import { type OperatingMode } from './operating-mode'
import { getErrorMessage, isNotFoundError } from './utils/error'
import { canopyLogWarn } from './utils/logger'
import { withLock } from './utils/async-mutex'
import {
  writeOccJsonFile,
  withOccRetry,
  withOccFileLock,
  OccWriteConflictError,
} from './utils/occ-json-write'

// The file format lives in the leaf so branch-registry.ts can read branch.json
// without importing this module, which imports it back. Re-exported here so
// importers of these names do not have to move.
export { BranchMetadataCorruptError, type BranchMetadataFile }

const CURRENT_SCHEMA_VERSION = 1

/** @internal Exported for tests. */
export class BranchMetadataConflictError extends Error {
  constructor(message = 'Concurrent modification detected in branch metadata') {
    super(message)
    this.name = 'BranchMetadataConflictError'
  }
}

/**
 * Manages branch.json — branch status and access ACLs, both security-adjacent
 * state — under `.canopy-meta/` in a branch workspace.
 *
 * save() runs under the same three-layer stack as {@link CommentStore}'s
 * withMutation — see comment-store.ts, and `utils/occ-json-write.ts` for the
 * guarantees of layers 2-3.
 *
 * Layer 2's server-enforced lock is the load-bearing one here. Rename-based OCC
 * alone verifies by a read-back that can come from the writer's own NFS
 * attribute cache, so for that cache's window (docs/concurrency.md) a foreign
 * writer's rename stays invisible and both writers conclude they won; no settle
 * delay closes it, since the window dwarfs any sleep worth paying. And because
 * branch.json carries status and ACLs, a silently lost update is a
 * correctness/security issue, not a UX glitch.
 */
export class BranchMetadataFileManager {
  private readonly branchRoot: string
  private readonly filePath: string
  private readonly baseRoot: string
  private readonly settleMs: number | undefined

  private constructor(branchRoot: string, baseRoot: string, options?: { settleMs?: number }) {
    this.branchRoot = path.resolve(branchRoot)
    this.filePath = path.join(this.branchRoot, BRANCH_META_DIR, BRANCH_META_FILE)
    this.baseRoot = baseRoot
    this.settleMs = options?.settleMs
  }

  /** Read-only load, needing no baseRoot: registry scanning, loadBranchContext. */
  static async loadOnly(branchRoot: string): Promise<BranchMetadataFile | null> {
    return readBranchMetadataFile(branchRoot)
  }

  /**
   * An instance wired for registry invalidation. API handlers use this, so the
   * registry cache is invalidated on update.
   */
  static get(
    branchRoot: string,
    baseRoot: string,
    options?: { settleMs?: number },
  ): BranchMetadataFileManager {
    return new BranchMetadataFileManager(branchRoot, baseRoot, options)
  }

  /**
   * The file the save cycle merges over. A corrupt one throws
   * {@link BranchMetadataCorruptError} rather than reading as absent, so a save
   * never lays defaults (status 'editing', no ACL) over a branch whose real
   * state is unknown; repair-metadata archives the file before it saves.
   */
  private async load(): Promise<{ meta: BranchMetadataFile | null; version: number | null }> {
    const meta = await readBranchMetadataFile(this.branchRoot)
    return { meta, version: meta?.version ?? null }
  }

  /**
   * Write branch.json via the shared OCC helper, applying the schemaVersion
   * default here since payload shaping is branch-metadata's concern.
   *
   * Throws the helper's raw {@link OccWriteConflictError}, which is what the
   * surrounding {@link withOccRetry} in save() recognizes and retries;
   * translating to the public `BranchMetadataConflictError` earlier than the
   * save() boundary would make withOccRetry's predicate miss it.
   *
   * branch.json is written WITH a trailing newline (`trailingNewline: true`),
   * unlike comments.json.
   */
  private async write(
    meta: BranchMetadataFile,
    expectedVersion: number | null,
  ): Promise<{ version: number; writeId: string }> {
    const payload = {
      ...meta,
      schemaVersion: meta.schemaVersion ?? CURRENT_SCHEMA_VERSION,
    }
    return writeOccJsonFile(this.filePath, payload, {
      expectedVersion,
      settleMs: this.settleMs,
      trailingNewline: true,
    })
  }

  /**
   * Run a save cycle under the full lock + OCC-retry stack (class doc). A
   * conflict surviving every retry surfaces as `BranchMetadataConflictError`.
   *
   * The stat guards a phantom-resurrection race with branch deletion: a
   * caller's branchContext can resolve BEFORE a concurrent deleteBranchHandler
   * removes the branch directory, while the save reaches here after it, and
   * write()'s `mkdir({recursive:true})` would then recreate `.canopy-meta/` and
   * branch.json from defaults inside a tree nothing else refers to — a registry
   * entry with no clone behind it. It runs BEFORE the lock stack so a doomed
   * save fails fast instead of paying for a lock.
   *
   * A save that passes the check just before a delete still cannot write: the
   * delete renames the tree away under the same lockfile, and that lockfile
   * creates only its own directory (`withOccFileLock`), so the save fails there.
   */
  async save(incoming: BranchMetadataUpdate): Promise<BranchMetadataFile> {
    const saved = await this.saveIf(incoming, () => true)
    if (saved === null) throw new Error('unreachable: an unconditional save was skipped')
    return saved
  }

  /**
   * {@link save}, applied only when `onlyIf` accepts the metadata on disk; resolves null when it
   * does not, having written nothing. `onlyIf` runs inside the lock stack against the version
   * the write is checked against, so the decision and the write are one compare-and-set.
   */
  async saveIf(
    incoming: BranchMetadataUpdate,
    onlyIf: (existing: BranchMetadataFile | null) => boolean,
  ): Promise<BranchMetadataFile | null> {
    return this.update((existing) => (onlyIf(existing) ? incoming : null))
  }

  /**
   * A save whose update `compute` derives from the metadata on disk, inside the lock stack, so
   * an update built from the existing value (adding to a list) cannot lose a concurrent one.
   * `compute` returning null writes nothing and resolves null. `keepUpdatedAt` leaves
   * `updatedAt` as it was, for bookkeeping writes that are not a change to the branch.
   */
  async update(
    compute: (existing: BranchMetadataFile | null) => BranchMetadataUpdate | null,
    options: { keepUpdatedAt?: boolean } = {},
  ): Promise<BranchMetadataFile | null> {
    try {
      await fs.stat(this.branchRoot)
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        throw new BranchMetadataConflictError('Branch no longer exists')
      }
      throw err
    }
    // Before the lock below, which creates files in the metadata directory.
    await assertUnlinkedMetadata(this.branchRoot)

    let saved: BranchMetadataFile | null
    try {
      saved = await withLock(this.filePath, () =>
        withOccFileLock(this.filePath, () =>
          withOccRetry(async () => {
            const { meta: existing, version } = await this.load()
            const incoming = compute(existing)
            if (incoming === null) return null
            const merged = mergeBranchMetadata(existing, version, incoming)
            if (options.keepUpdatedAt && existing)
              merged.branch.updatedAt = existing.branch.updatedAt
            const written = await this.write(merged, version)
            merged.version = written.version
            merged.writeId = written.writeId
            return merged
          }),
        ),
      )
    } catch (err) {
      if (err instanceof OccWriteConflictError) {
        throw new BranchMetadataConflictError()
      }
      throw err
    }
    // Registry invalidation AFTER releasing the lockfile. The protocol only
    // requires the bump to land strictly after the branch.json write, which it
    // does, and the registry's eager regeneration is O(branch count) fs reads
    // on EFS — holding the lock through it would stretch every save's critical
    // section for no correctness gain.
    if (saved !== null) await this.invalidateRegistry()
    return saved
  }

  /**
   * Adds `userId` to `editors` and `uncommittedEditors`. A lock-free read skips the write when
   * both already hold it, so only a user's first save since the last submit commit pays for the lock.
   * Never creates branch.json.
   */
  async recordEditor(userId: CanopyUserId): Promise<void> {
    const current = await readBranchMetadataFile(this.branchRoot)
    if (!current || isRecordedEditor(current.branch, userId)) return
    await this.update(
      (existing) =>
        existing && !isRecordedEditor(existing.branch, userId)
          ? {
              branch: {
                editors: withMember(existing.branch.editors, userId),
                uncommittedEditors: withMember(existing.branch.uncommittedEditors, userId),
              },
            }
          : null,
      { keepUpdatedAt: true },
    )
  }

  /**
   * Removes `userIds` from `uncommittedEditors` once a submit commit's trailers name them. Ids
   * recorded after the commit read them stay, so the next commit names them.
   */
  async markEditorsCommitted(userIds: readonly CanopyUserId[]): Promise<void> {
    const committed = new Set(userIds)
    if (committed.size === 0) return
    await this.update(
      (existing) => {
        const pending = existing?.branch.uncommittedEditors ?? []
        const remaining = pending.filter((id) => !committed.has(id))
        if (remaining.length === pending.length) return null
        return { branch: { uncommittedEditors: remaining.length > 0 ? remaining : undefined } }
      },
      { keepUpdatedAt: true },
    )
  }

  /** Invalidate the registry cache so the next list() regenerates. */
  private async invalidateRegistry(): Promise<void> {
    const registry = new BranchRegistry(this.baseRoot)
    await registry.invalidate()
  }
}

function isRecordedEditor(branch: BranchMetadata, userId: CanopyUserId): boolean {
  return (
    (branch.editors?.includes(userId) ?? false) &&
    (branch.uncommittedEditors?.includes(userId) ?? false)
  )
}

function withMember(list: readonly CanopyUserId[] | undefined, id: CanopyUserId): CanopyUserId[] {
  return list?.includes(id) ? [...list] : [...(list ?? []), id]
}

/**
 * Records `user` as an editor of the branch, for the submit's trailers and PR body. Called once a
 * change to the branch's working tree has succeeded, so a failure here is logged and never fails
 * that change. Anonymous users are not recorded.
 */
export async function recordBranchEditor(context: BranchPaths, user: CanopyUser): Promise<void> {
  if (user.type !== 'authenticated') return
  try {
    await getBranchMetadataFileManager(context.branchRoot, context.baseRoot).recordEditor(
      user.userId,
    )
  } catch (err: unknown) {
    canopyLogWarn(
      `CanopyCMS: Could not record an editor of ${path.basename(context.branchRoot)}; the next submit will not credit them:`,
      getErrorMessage(err),
    )
  }
}

/**
 * The branch.json that {@link BranchMetadataFileManager.save} writes for `incoming` over
 * `existing`. Pure, so a staged workspace's first branch.json (branch-provisioning.ts) is built by
 * the same rules as a save and the two cannot drift.
 */
function mergeBranchMetadata(
  existing: BranchMetadataFile | null,
  version: number | null,
  incoming: BranchMetadataUpdate,
  now: string = new Date().toISOString(),
): BranchMetadataFile {
  const defaults: BranchMetadata = {
    name: 'unknown',
    status: 'editing' as BranchStatus,
    access: {},
    createdBy: 'unknown',
    createdAt: now,
    updatedAt: now,
  }

  return {
    // Envelope keys this code does not know survive, as unknown branch keys do below.
    ...existing,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    version: version ?? 0,
    branch: {
      ...defaults,
      ...existing?.branch,
      ...incoming.branch,
      access: {
        ...existing?.branch?.access,
        ...incoming.branch?.access,
      },
      // Immutable after creation
      createdBy: existing?.branch.createdBy ?? incoming.branch?.createdBy ?? defaults.createdBy,
      createdAt: existing?.branch.createdAt ?? incoming.createdAt ?? defaults.createdAt,
      // Fork point is recorded once at creation; later saves must not move it
      baseBranch: existing?.branch.baseBranch ?? incoming.branch?.baseBranch,
      // Always stamped fresh; the spreads above would otherwise let the creation-time value win
      // forever, freezing the timestamp the editor's Branches panel sorts and displays by
      updatedAt: now,
    },
  }
}

/** The branch.json a brand-new branch starts with: {@link mergeBranchMetadata} over nothing. */
export function buildInitialBranchMetadata(
  incoming: BranchMetadataUpdate,
  now?: string,
): BranchMetadataFile {
  return mergeBranchMetadata(null, null, incoming, now)
}

/**
 * Fields save() accepts. `createdBy` and `createdAt` apply on creation only and are ignored once
 * metadata exists; `createdAt` defaults to now, and only a repair rebuilding a branch passes it.
 * `updatedAt` is managed here, never by callers.
 */
export interface BranchMetadataUpdate {
  branch?: Partial<Omit<BranchMetadata, 'createdAt' | 'updatedAt'>>
  createdAt?: string
}

/** A failed submit whose pull request step hasn't run; no other task's success clears its failure. */
export const awaitsSubmitRetry = ({ submitUnfinished, status }: BranchMetadata): boolean =>
  submitUnfinished === true && (status === 'submitted' || status === 'approved')

/** Only a submit writes `pending-sync` to branch.json, so that too is a submit not yet finished. */
const owesSubmit = (branch: BranchMetadata): boolean =>
  awaitsSubmitRetry(branch) ||
  (branch.syncStatus === 'pending-sync' &&
    (branch.status === 'submitted' || branch.status === 'approved'))

/**
 * The metadata update for archiving `branch`, whose PR merged. Shared by the
 * worker's merge-poll (CmsWorker.pollMergeState) and the manual markAsMerged
 * API (api/branch-merge.ts), so both produce identical metadata.
 *
 * Deliberately omits `name` and pullRequestNumber/pullRequestUrl: save() keeps
 * existing values for fields the incoming update omits, so the branch's ref and
 * its recorded PR number and URL survive untouched.
 */
export function buildMergedBranchUpdate(
  branch: BranchMetadata,
  mergedAt: Date = new Date(),
): NonNullable<BranchMetadataUpdate['branch']> {
  return {
    status: 'archived',
    pullRequestState: 'merged',
    mergedAt: mergedAt.toISOString(),
    // Now, not the merge: retention's clock must not start before a worker outage that hid it.
    archivedAt: new Date().toISOString(),
    // The merge settled every conflict the record named.
    conflictStatus: 'clean',
    conflictFiles: [],
    submitUnfinished: undefined,
    ...(owesSubmit(branch) ? { unpublishedAtMerge: true } : {}),
  }
}

/**
 * The metadata update for archiving a branch whose PR closed without merging. Records no merge:
 * `mergedAt` is what tells the two apart, and `pullRequestState` stays `closed`.
 */
export function buildUnmergedArchiveUpdate(): NonNullable<BranchMetadataUpdate['branch']> {
  return {
    status: 'archived',
    archivedAt: new Date().toISOString(),
    submitUnfinished: undefined,
  }
}

/** {@link BranchMetadataFileManager.get} as a function. */
export const getBranchMetadataFileManager = (
  branchRoot: string,
  baseRoot: string,
  options?: { settleMs?: number },
): BranchMetadataFileManager => {
  return BranchMetadataFileManager.get(branchRoot, baseRoot, options)
}

/** Branch context from the metadata file, the source of truth. Null if absent. */
export const loadBranchContext = async (options: {
  branchName: string
  mode: OperatingMode
  basePathOverride?: string
}): Promise<BranchContext | null> => {
  const { branchRoot, baseRoot } = resolveBranchPath({
    branchName: options.branchName,
    mode: options.mode,
    basePathOverride: options.basePathOverride,
  })

  const meta = await BranchMetadataFileManager.loadOnly(branchRoot)
  if (!meta) {
    return null
  }

  return {
    branch: meta.branch,
    branchRoot,
    baseRoot,
  }
}
