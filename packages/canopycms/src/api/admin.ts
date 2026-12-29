/**
 * Admin observability endpoints: task queue stats/listing and worker
 * liveness (PR-A1), plus task recovery actions — retry a failed task or
 * delete a stuck/corrupt task file (PR-A2) — for an admin-only dashboard.
 * Branch-health scan + purge/repair actions (PR-A3) live in
 * admin-branch-health.ts and are merged into ADMIN_ROUTES below.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import * as z from 'zod'

import type { ApiContext, ApiRequest, ApiResponse } from './types'
import type { Task, QueueStats, CorruptTaskFile } from '../task-queue/cms-task-queue'
import {
  getQueueStats,
  listTasks,
  listCorruptTaskFiles,
  requeueFailedTask,
} from '../task-queue/cms-task-queue'
import { getTaskQueueDir } from '../task-queue/task-queue-config'
import { readWorkerStatus } from '../task-queue/worker-status'
import type { BuildIdentity, WorkerStatusReport } from '../types'
import { operatingStrategy, type OperatingMode } from '../operating-mode'
import type { SchemaIssue } from '../schema/types'
import { defineEndpoint } from './route-builder'
import { getErrorMessage, isNotFoundError, redactCredentials } from '../utils/error'
import { getBuildIdentity } from '../build-identity'
import { loadSharp } from '../assets/sharp-loader'
import { ADMIN_BRANCH_HEALTH_ROUTES } from './admin-branch-health'
import { ADMIN_ARCHIVED_BRANCH_ROUTES } from './archived-branches'
import { baseBranchOf } from '../utils/base-branch'
// generate-client.ts resolves a route's response/body type module purely
// from its `namespace` field (see typeNameToModule/namespaceToModule in
// scripts/generate-client.ts) -- it has no way to know these four types
// actually live in admin-branch-health.ts, so client.ts's generated import
// expects them here. Re-export rather than teaching the generator a second
// file per namespace.
export type {
  DeleteArchivedBranchesBody,
  DeleteArchivedBranchesResponse,
} from './archived-branches'
export type {
  BranchHealthResponse,
  DismissUnpublishedResponse,
  PurgeBranchDirResponse,
  RepairBranchDirResponse,
  RepairContentDuplicatesResponse,
} from './admin-branch-health'

/**
 * 60_000 = DEFAULT_LOCK_STALE_MS in worker/cms-worker.ts, hardcoded rather
 * than threaded through config: an adopter who overrides `lockStaleMs` skews
 * this classification (the endpoint doesn't know the worker's actual
 * config). +90_000 absorbs the EFS/NFS attribute-cache staleness window (see
 * docs/concurrency.md's "Residual staleness windows" (A)), large enough that
 * a freshly-refreshed heartbeat won't misreport as stale to a reader on a
 * different host.
 */
const LIVENESS_THRESHOLD_MS = 60_000 + 90_000

const DEFAULT_ADMIN_TASKS_LIMIT = 50
const MAX_ADMIN_TASKS_LIMIT = 200

type WorkerLivenessState = 'alive' | 'stale' | 'absent'

export interface WorkerLiveness {
  /**
   * 'absent' — the lock dir is removed on clean release, so this also covers
   * "never started". 'alive' — heartbeat fresher than the threshold. 'stale'
   * — heartbeat older than the threshold (the holder likely crashed).
   */
  state: WorkerLivenessState
  lockMtime?: string
  lockAgeMs?: number
}

/** Classify worker liveness from the `.worker-lock` directory's mtime. */
async function classifyWorkerLiveness(taskDir: string): Promise<WorkerLiveness> {
  const lockPath = path.join(taskDir, '.worker-lock')
  let stat
  try {
    stat = await fs.stat(lockPath)
  } catch (err) {
    if (isNotFoundError(err)) return { state: 'absent' }
    throw err
  }

  // Clamped like getOldestPendingAgeMs below: filesystem mtime precision/
  // rounding (observed on APFS) can put mtimeMs a fraction of a millisecond
  // ahead of a Date.now() sampled immediately afterward, which would
  // otherwise report a nonsensical negative age.
  const lockAgeMs = Math.max(0, Date.now() - stat.mtimeMs)
  return {
    state: lockAgeMs < LIVENESS_THRESHOLD_MS ? 'alive' : 'stale',
    lockMtime: stat.mtime.toISOString(),
    lockAgeMs,
  }
}

async function readSettingsWorkspaceError(ctx: ApiContext): Promise<string | undefined> {
  try {
    await ctx.services.getSettingsBranchRoot()
    return undefined
  } catch (err) {
    return redactCredentials(getErrorMessage(err))
  }
}

/**
 * What the base branch's schema leaves out under this process's registry (see
 * `BranchSchemaCache`). Empty when the probe cannot resolve it: that failure reaches the
 * editor through every schema-guarded route anyway.
 */
async function readBaseSchemaIssues(ctx: ApiContext): Promise<SchemaIssue[]> {
  try {
    const { config, branchSchemaCache, entrySchemaRegistry } = ctx.services
    const base = await ctx.getBranchContext(baseBranchOf(config))
    if (!base) return []
    const { issues } = await branchSchemaCache.getSchema(
      base.branchRoot,
      entrySchemaRegistry,
      config.contentRoot || 'content',
    )
    return issues
  } catch {
    return []
  }
}

/** Age (ms) of the oldest file in pending/, or undefined if empty/missing. */
async function getOldestPendingAgeMs(taskDir: string): Promise<number | undefined> {
  const pendingDir = path.join(taskDir, 'pending')
  let files: string[]
  try {
    files = await fs.readdir(pendingDir)
  } catch (err) {
    if (isNotFoundError(err)) return undefined
    throw err
  }

  let oldestMtimeMs: number | undefined
  for (const fileName of files.filter((f) => f.endsWith('.json'))) {
    try {
      const stat = await fs.stat(path.join(pendingDir, fileName))
      if (oldestMtimeMs === undefined || stat.mtimeMs < oldestMtimeMs) {
        oldestMtimeMs = stat.mtimeMs
      }
    } catch (err) {
      if (isNotFoundError(err)) continue
      throw err
    }
  }

  return oldestMtimeMs === undefined ? undefined : Math.max(0, Date.now() - oldestMtimeMs)
}

export interface AdminStatusData {
  generatedAt: string
  mode: OperatingMode
  queue: QueueStats & { oldestPendingAgeMs?: number }
  worker: WorkerLiveness
  workerStatus: WorkerStatusReport | null
  statusReadError?: string
  /**
   * Why this process cannot provision the settings workspace (groups and path rules), when it
   * cannot. Its requests that resolve a user answer 503 meanwhile; bootstrap admins still reach
   * /admin.
   */
  settingsWorkspaceError?: string
  /** What the base branch's schema leaves out under this process's code; absent when nothing. */
  schemaIssues?: SchemaIssue[]
  /**
   * The branch namespace this process resolves for the branches it creates, or why it cannot.
   * System health compares it with the GitHub gateway's (`workerStatus.gatewayBranchNamespace`).
   * Optional on the wire, so an editor reading an older API shows nothing rather than failing.
   */
  branchNamespace?: { ok: true; namespace: string } | { ok: false; error: string }
  /** Build of the API process answering this request. */
  build: BuildIdentity
  /** Whether `media` is configured; without it every upload returns 501. */
  assetStore: { configured: boolean }
  /**
   * Whether THIS API process can load sharp. When false, any editor image not yet stored (a new
   * crop, thumbnail or preview size, transformed on demand here) fails, and raster uploads are
   * accepted without decode validation. Speaks only for the process that answers the request.
   */
  imageProcessing: { available: boolean; error?: string }
}

/** Response type for GET /admin/status */
export type AdminStatusResponse = ApiResponse<AdminStatusData>

export interface AdminTasksData {
  tasks?: Task[]
  corruptFiles?: CorruptTaskFile[]
}

/** Response type for GET /admin/tasks/:status */
export type AdminTasksResponse = ApiResponse<AdminTasksData>

interface AdminRetryTaskData {
  newTaskId: string
}

/** Response type for POST /admin/tasks/:taskId/retry */
export type AdminRetryTaskResponse = ApiResponse<AdminRetryTaskData>

interface AdminDeleteTaskData {
  deleted: true
}

/** Response type for DELETE /admin/tasks/:status/:fileName */
export type AdminDeleteTaskResponse = ApiResponse<AdminDeleteTaskData>

const adminTaskStatusSchema = z.enum(['pending', 'processing', 'completed', 'failed', 'corrupt'])

const listAdminTasksParamsSchema = z.object({
  status: adminTaskStatusSchema,
  // GET query params arrive as strings — coerce instead of rejecting them
  // (consistent with api/entries.ts's listEntriesParamsSchema).
  limit: z.coerce.number().int().min(1).max(MAX_ADMIN_TASKS_LIMIT).optional(),
})
export type ListAdminTasksParams = z.infer<typeof listAdminTasksParamsSchema>

// Task ids are crypto.randomUUID() output — keep the regex conservative (no
// dots/slashes) rather than trying to validate exact UUID shape.
const retryTaskParamsSchema = z.object({
  taskId: z.string().regex(/^[A-Za-z0-9-]{1,80}$/),
})
type RetryTaskParams = z.infer<typeof retryTaskParamsSchema>

// processing/ and completed/ are deliberately excluded: processing/ is
// worker-owned (deleting there races completeTask's read-then-unlink), and
// completed/ is retained history, not a recovery target.
const deletableTaskStatusSchema = z.enum(['pending', 'failed', 'corrupt'])

const deleteTaskParamsSchema = z.object({
  status: deletableTaskStatusSchema,
  fileName: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,120}\.json$/)
    .refine((v) => !v.includes('..'), { message: 'fileName must not contain ..' }),
})
export type DeleteTaskParams = z.infer<typeof deleteTaskParamsSchema>

/** Loads sharp in this process; a failure is reported, never thrown. */
async function probeImageProcessing(): Promise<AdminStatusData['imageProcessing']> {
  try {
    await loadSharp()
    return { available: true }
  } catch (err) {
    return { available: false, error: getErrorMessage(err) }
  }
}

const getAdminStatusHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
): Promise<AdminStatusResponse> => {
  const taskDir = getTaskQueueDir(ctx.services.config)

  try {
    const [
      queueStats,
      oldestPendingAgeMs,
      worker,
      { workerStatus, statusReadError },
      settingsWorkspaceError,
      imageProcessing,
      schemaIssues,
    ] = await Promise.all([
      getQueueStats(taskDir),
      getOldestPendingAgeMs(taskDir),
      classifyWorkerLiveness(taskDir),
      readWorkerStatus(taskDir),
      readSettingsWorkspaceError(ctx),
      probeImageProcessing(),
      readBaseSchemaIssues(ctx),
    ])

    return {
      ok: true,
      status: 200,
      data: {
        generatedAt: new Date().toISOString(),
        mode: ctx.services.config.mode,
        queue: {
          ...queueStats,
          ...(oldestPendingAgeMs !== undefined ? { oldestPendingAgeMs } : {}),
        },
        worker,
        workerStatus,
        ...(statusReadError ? { statusReadError } : {}),
        ...(settingsWorkspaceError ? { settingsWorkspaceError } : {}),
        ...(schemaIssues.length > 0 ? { schemaIssues } : {}),
        branchNamespace: resolveOwnBranchNamespace(ctx),
        build: getBuildIdentity(),
        assetStore: { configured: !!ctx.assetStore },
        imageProcessing,
      },
    }
  } catch (err) {
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }
}

/** This process's branch namespace, as an answer rather than a throw. */
function resolveOwnBranchNamespace(ctx: ApiContext): AdminStatusData['branchNamespace'] {
  try {
    const { config } = ctx.services
    return { ok: true, namespace: operatingStrategy(config.mode).getBranchNamespace(config) }
  } catch (err) {
    return { ok: false, error: getErrorMessage(err) }
  }
}

const listAdminTasksHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: ListAdminTasksParams,
): Promise<AdminTasksResponse> => {
  const taskDir = getTaskQueueDir(ctx.services.config)
  const limit = params.limit ?? DEFAULT_ADMIN_TASKS_LIMIT

  try {
    if (params.status === 'corrupt') {
      return {
        ok: true,
        status: 200,
        data: { corruptFiles: await listCorruptTaskFiles(taskDir, limit) },
      }
    }

    return {
      ok: true,
      status: 200,
      data: { tasks: await listTasks(taskDir, params.status, limit) },
    }
  } catch (err) {
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }
}

/**
 * Requeue a permanently-failed task as a brand-new pending task (see
 * `requeueFailedTask` for why the ID must be fresh, not reused).
 *
 * Accepted races (surfaced in the admin UI's confirm modal): retrying may
 * duplicate work if two admins race each other on the same failed task —
 * task actions are idempotent-or-benign by design, so a duplicate run is
 * expected to be harmless rather than prevented.
 */
const retryTaskHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: RetryTaskParams,
): Promise<AdminRetryTaskResponse> => {
  const taskDir = getTaskQueueDir(ctx.services.config)

  try {
    const result = await requeueFailedTask(taskDir, params.taskId)
    if ('error' in result) {
      if (result.error === 'not-found') {
        return { ok: false, status: 404, error: 'Task not found in failed/' }
      }
      return {
        ok: false,
        status: 409,
        error: 'Failed task file is unparseable; delete it instead of retrying',
      }
    }
    return { ok: true, status: 200, data: { newTaskId: result.newTaskId } }
  } catch (err) {
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }
}

/**
 * Delete a task file from pending/, failed/, or corrupt/. processing/ and
 * completed/ are not reachable here (see `deletableTaskStatusSchema`).
 *
 * Accepted races (surfaced in the admin UI's confirm modal): deleting from
 * pending/ does not guarantee the task never runs — the worker may have
 * already dequeued it, and if this unlink lands mid-dequeue (after the
 * worker's processing/ copy is written but before it unlinks the pending
 * source) the pending file is simply gone and the processing/ copy proceeds
 * normally; if instead the unlink races a copy that gets orphaned, that
 * orphan resurrects as a fresh pending task at the next worker restart via
 * `recoverOrphanedTasks`. Task actions are idempotent-or-benign by design,
 * so a task that ends up running anyway is not a correctness problem.
 */
const deleteTaskHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: DeleteTaskParams,
): Promise<AdminDeleteTaskResponse> => {
  const taskDir = getTaskQueueDir(ctx.services.config)
  const dir = path.join(taskDir, params.status)
  const resolvedDir = path.resolve(dir)
  const filePath = path.resolve(dir, params.fileName)
  const dirWithSep = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep

  // Belt-and-suspenders on top of the regex: guards against the resolved
  // path escaping the status directory (matches LocalAssetStore.resolveKey's
  // pattern in assets/store-local.ts).
  if (!filePath.startsWith(dirWithSep)) {
    return { ok: false, status: 400, error: 'Invalid task file name' }
  }

  try {
    await fs.unlink(filePath)
    return { ok: true, status: 200, data: { deleted: true } }
  } catch (err) {
    if (isNotFoundError(err)) {
      return { ok: false, status: 404, error: 'Task file not found' }
    }
    return { ok: false, status: 500, error: getErrorMessage(err) }
  }
}

/** Response type for DELETE /admin/people/:userId/seen */
export type AdminRemoveSeenResponse = ApiResponse<{ removed: boolean }>

const removeSeenParamsSchema = z.object({ userId: z.string().min(1).max(256) })

/**
 * Takes someone out of the people who have opened the editor (people-store.ts), so that no longer
 * makes them a CMS user; other grounds still do (`collectCmsUserIds`). `removed` is false when they
 * were not recorded.
 */
const removeSeenHandler = async (
  _gc: Record<string, never>,
  ctx: ApiContext,
  _req: ApiRequest,
  params: z.infer<typeof removeSeenParamsSchema>,
): Promise<AdminRemoveSeenResponse> => {
  const store = ctx.services.peopleStore
  const removed = store ? await store.removeSeen(params.userId) : false
  return { ok: true, status: 200, data: { removed } }
}

/**
 * Task queue stats + worker liveness snapshot
 */
const getAdminStatus = defineEndpoint({
  namespace: 'admin',
  name: 'status',
  method: 'GET',
  path: '/admin/status',
  responseType: 'AdminStatusResponse',
  response: {} as AdminStatusResponse,
  defaultMockData: {
    generatedAt: '2024-01-01T00:00:00.000Z',
    mode: 'prod',
    queue: { pending: 0, processing: 0, completed: 0, failed: 0, corrupt: 0 },
    worker: { state: 'absent' },
    workerStatus: null,
    build: { canopycmsVersion: '0.0.0' },
    assetStore: { configured: false },
    imageProcessing: { available: true },
    branchNamespace: { ok: true, namespace: 'canopycms/prod/' },
  },
  guards: ['admin'] as const,
  handler: getAdminStatusHandler,
})

/**
 * List task files for a given status (or quarantined corrupt/ files)
 */
const listAdminTasks = defineEndpoint({
  namespace: 'admin',
  name: 'listTasks',
  method: 'GET',
  path: '/admin/tasks/:status',
  params: listAdminTasksParamsSchema,
  responseType: 'AdminTasksResponse',
  response: {} as AdminTasksResponse,
  defaultMockData: { tasks: [] },
  guards: ['admin'] as const,
  handler: listAdminTasksHandler,
})

/**
 * Requeue a failed task as a fresh pending task
 */
const retryTask = defineEndpoint({
  namespace: 'admin',
  name: 'retryTask',
  method: 'POST',
  path: '/admin/tasks/:taskId/retry',
  params: retryTaskParamsSchema,
  responseType: 'AdminRetryTaskResponse',
  response: {} as AdminRetryTaskResponse,
  defaultMockData: { newTaskId: '00000000-0000-0000-0000-000000000000' },
  guards: ['admin'] as const,
  handler: retryTaskHandler,
})

/**
 * Delete a task file from pending/, failed/, or corrupt/
 */
const deleteTask = defineEndpoint({
  namespace: 'admin',
  name: 'deleteTask',
  method: 'DELETE',
  path: '/admin/tasks/:status/:fileName',
  params: deleteTaskParamsSchema,
  responseType: 'AdminDeleteTaskResponse',
  response: {} as AdminDeleteTaskResponse,
  defaultMockData: { deleted: true },
  guards: ['admin'] as const,
  handler: deleteTaskHandler,
})

/**
 * They are recorded again on a later visit, while they still hold a qualifying group, to this
 * process or one that has not recorded them since it started (api/people.ts `enrolSeenUser`).
 */
const removeSeen = defineEndpoint({
  namespace: 'admin',
  name: 'removeSeen',
  method: 'DELETE',
  path: '/admin/people/:userId/seen',
  params: removeSeenParamsSchema,
  responseType: 'AdminRemoveSeenResponse',
  response: {} as AdminRemoveSeenResponse,
  defaultMockData: { removed: true },
  guards: ['admin'] as const,
  handler: removeSeenHandler,
})

/**
 * Exported routes for router registration.
 *
 * Branch-health scan + purge/repair (PR-A3) live in admin-branch-health.ts
 * (kept out of this file to stay under its size budget) and are merged in
 * here so the router (http/router.ts) and generate-client.ts keep a single
 * `ADMIN_ROUTES` import.
 */
export const ADMIN_ROUTES = {
  status: getAdminStatus,
  listTasks: listAdminTasks,
  retryTask,
  deleteTask,
  removeSeen,
  ...ADMIN_BRANCH_HEALTH_ROUTES,
  ...ADMIN_ARCHIVED_BRANCH_ROUTES,
} as const
