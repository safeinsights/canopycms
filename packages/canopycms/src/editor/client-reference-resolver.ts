import type { EntrySchema, ReferenceFieldConfig } from '../config'
import { createApiClient } from '../api/client'
import type { ApiClient } from './context'
import { flattenGroupFields } from '../utils/flatten-group-fields'
import { isValidContentId } from '../paths/validation'
import { MAX_ENTRY_REFERENCE_COST, referenceCost } from '../utils/reference-budget'
import { referenceValueId, traverseFields } from '../validation/field-traversal'

/**
 * Resolves the reference fields of a draft for live preview, at every position the server's
 * `ContentStore.resolveReferencesInData` resolves them: top level, inline groups, objects,
 * object lists and blocks, nested to any depth. `useReferenceResolution` drives it.
 */

type FormValue = Record<string, unknown>
type DataPath = readonly (string | number)[]
type Container = Record<string | number, unknown>

/** The resolve-references endpoint's per-request id cap (`MAX_RESOLVE_REFERENCE_IDS`). */
const MAX_IDS_PER_REQUEST = 100

/**
 * How long a `MissingReference`, or an id the endpoint omitted (its lookup threw), stays cached.
 * The target can appear or the lookup succeed later, so the first edit after this asks again.
 * @internal Exported for tests.
 */
export const MISSING_REFERENCE_TTL_MS = 10_000

interface ReferenceCacheEntry {
  /** What the endpoint returned for the id, or `null` when it omitted the id. */
  value: unknown
  /** What each use of it counts towards the limit (`referenceCost`). */
  cost: number
  /** From then on the id is fetched again; set on storing `null`, and by `expireReferences`. */
  expiresAt?: number
}

/** Resolved targets keyed by `${branch}:${id}`. */
export type ReferenceCache = Map<string, ReferenceCacheEntry>

/** What {@link fetchReferences} gives for an id the endpoint left out for its size. */
const TOO_LARGE = Symbol('too large')

interface ReferenceSlot {
  path: DataPath
  value: unknown
  list: boolean
}

function isMissingReference(value: unknown): boolean {
  return isContainer(value) && value.unavailable === true && value.reason === 'missing'
}

function cacheKey(branch: string, id: string): string {
  return `${branch}:${id}`
}

function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null
}

function referenceSlots(fields: EntrySchema, value: FormValue): ReferenceSlot[] {
  return traverseFields<ReferenceSlot>(
    fields,
    value,
    () => [],
    '',
    ({ fields: containerFields, data, dataPath }) =>
      flattenGroupFields(containerFields)
        .filter((field): field is ReferenceFieldConfig => field.type === 'reference')
        .map((field) => ({
          path: [...dataPath, field.name],
          value: data[field.name],
          list: field.list === true,
        })),
  )
}

/** A slot's ids, by the server's rule; never a malformed one, which fails the whole request. */
function slotIds(slot: ReferenceSlot): string[] {
  const ids =
    typeof slot.value === 'string'
      ? [slot.value]
      : slot.list && Array.isArray(slot.value)
        ? slot.value.filter((id): id is string => typeof id === 'string')
        : []
  return ids.filter(isValidContentId)
}

const isExpired = ({ expiresAt }: ReferenceCacheEntry, now?: number): boolean =>
  now !== undefined && expiresAt !== undefined && expiresAt <= now

/**
 * Whether the draft's ids resolve to more than the server would for one entry, each target counted
 * at every place that uses it. Such a draft gets no targets: the preview would hold them all.
 * With `now`, an expired target counts as an unknown one, since it may have changed.
 */
function isOverLimit(
  slots: readonly ReferenceSlot[],
  branch: string,
  cache: ReferenceCache,
  now?: number,
): boolean {
  const uncached = referenceCost(undefined)
  let total = 0
  for (const id of slots.flatMap(slotIds)) {
    const entry = cache.get(cacheKey(branch, id))
    total += entry && !isExpired(entry, now) ? entry.cost : uncached
  }
  return total > MAX_ENTRY_REFERENCE_COST
}

/**
 * The ids in the draft with no fresh cache entry: never fetched, or expired. None when what is
 * cached, and how many there are, put the draft over the limit.
 */
export function idsToFetch(
  fields: EntrySchema,
  value: FormValue,
  branch: string,
  cache: ReferenceCache,
  now: number,
): string[] {
  const ids = new Set<string>()
  const slots = referenceSlots(fields, value)
  if (isOverLimit(slots, branch, cache, now)) return []
  for (const slot of slots) {
    for (const id of slotIds(slot)) {
      const entry = cache.get(cacheKey(branch, id))
      if (!entry || isExpired(entry, now)) ids.add(id)
    }
  }
  return [...ids]
}

/**
 * Resolve `ids` in batches of the endpoint's cap, one at a time, stopping once they hold more than
 * one entry may: cached, those put the draft over the limit. Otherwise every requested id is in the
 * result: the endpoint's value, or `null` for an id it omitted, or `TOO_LARGE`. Throws when any
 * batch fails, so a transient error caches nothing and the ids stay pending.
 */
export async function fetchReferences(
  ids: readonly string[],
  branch: string,
  apiClient?: ApiClient,
): Promise<Map<string, unknown>> {
  const client = apiClient ?? createApiClient()
  const found = new Map<string, unknown>()
  let total = 0
  for (let i = 0; i < ids.length && total <= MAX_ENTRY_REFERENCE_COST; i += MAX_IDS_PER_REQUEST) {
    const batch = ids.slice(i, i + MAX_IDS_PER_REQUEST)
    const response = await client.content.resolveReferences({ branch }, { ids: batch })
    if (!response.ok || !response.data) {
      throw new Error(`Resolving references failed with status ${response.status}`)
    }
    const { resolved, overLimit } = response.data
    for (const id of batch) {
      const value = Object.prototype.hasOwnProperty.call(resolved, id) ? resolved[id] : null
      total += referenceCost(value)
      found.set(id, value)
    }
    for (const id of overLimit ?? []) {
      total = Infinity
      found.set(id, TOO_LARGE)
    }
  }
  return found
}

/**
 * Cache what {@link fetchReferences} returned. A missing or omitted id expires after the TTL, and one
 * left out for its size at once.
 */
export function storeReferences(
  cache: ReferenceCache,
  branch: string,
  found: Map<string, unknown>,
  now: number,
): void {
  for (const [id, value] of found) {
    if (value === TOO_LARGE) {
      // Expired at once: it may fit after the next edit, which changes what it is asked for with.
      cache.set(cacheKey(branch, id), { value: null, cost: Infinity, expiresAt: now })
      continue
    }
    const cost = referenceCost(value)
    cache.set(
      cacheKey(branch, id),
      value === null || isMissingReference(value)
        ? { value, cost, expiresAt: now + MISSING_REFERENCE_TTL_MS }
        : { value, cost },
    )
  }
}

/**
 * Mark every entry expired, so each id is fetched again while its cached value keeps showing.
 * Used when the open entry changes, since a target may have been edited in the meantime.
 */
export function expireReferences(cache: ReferenceCache): void {
  for (const entry of cache.values()) entry.expiresAt = 0
}

/**
 * Write `leaf` at `path`, copying each container on the way the first time it is touched, so
 * the input is never mutated and untouched subtrees keep their identity.
 */
function setCopied(
  root: FormValue,
  path: DataPath,
  leaf: unknown,
  copies: WeakSet<object>,
): FormValue {
  const copy = (node: Container): Container => {
    if (copies.has(node)) return node
    const next = (Array.isArray(node) ? [...node] : { ...node }) as Container
    copies.add(next)
    return next
  }
  const nextRoot = copy(root)
  let node = nextRoot
  for (const key of path.slice(0, -1)) {
    const child = node[key]
    if (!isContainer(child)) return nextRoot
    const next = copy(child)
    node[key] = next
    node = next
  }
  node[path[path.length - 1]] = leaf
  return nextRoot as FormValue
}

/**
 * Write `leaf` at `path` in a fresh tree, creating each missing level. An array is created as
 * long as `source`'s array at that path, with an empty object per item, so it has no holes.
 */
function setCreating(root: FormValue, path: DataPath, leaf: unknown, source: FormValue): void {
  let node: Container = root
  let from: unknown = source
  path.slice(0, -1).forEach((key) => {
    from = isContainer(from) ? from[key] : undefined
    let child = node[key]
    if (!isContainer(child)) {
      child = Array.isArray(from) ? Array.from(from, () => ({})) : {}
      node[key] = child
    }
    node = child as Container
  })
  node[path[path.length - 1]] = leaf
}

/**
 * The draft as the preview sees it, computed synchronously from the cache.
 *
 * Each id becomes its cached value (the target, or an `unavailable` reference), or `null` while it
 * has none (still resolving, a failed lookup, a malformed id, or a draft over the limit). A reference the form holds as an
 * object is the target the entry's read resolved, and passes through as it is, alone or in a list.
 * A list field's array maps element by element, any other non-string element to `null`; anything
 * else is left as the form holds it, as on the server.
 * `loadingState` holds a boolean only at reference positions, `true` while resolving, at the
 * reference's own path (`boolean[]` for a list).
 */
export function applyReferenceCache(
  fields: EntrySchema,
  value: FormValue,
  branch: string,
  cache: ReferenceCache,
): { resolvedValue: FormValue; loadingState: FormValue } {
  let resolvedValue = value
  const loadingState: FormValue = {}
  const copies = new WeakSet<object>()
  const slots = referenceSlots(fields, value)
  const overLimit = isOverLimit(slots, branch, cache)

  const lookup = (id: unknown): { value: unknown; loading: boolean } => {
    if (typeof id !== 'string') {
      return { value: referenceValueId(id) === undefined ? null : id, loading: false }
    }
    if (overLimit || !isValidContentId(id)) return { value: null, loading: false }
    const entry = cache.get(cacheKey(branch, id))
    return entry ? { value: entry.value, loading: false } : { value: null, loading: true }
  }

  for (const slot of slots) {
    if (typeof slot.value === 'string' && slot.value) {
      const { value: target, loading } = lookup(slot.value)
      resolvedValue = setCopied(resolvedValue, slot.path, target, copies)
      setCreating(loadingState, slot.path, loading, value)
    } else if (slot.list && Array.isArray(slot.value)) {
      const items = slot.value.map(lookup)
      if (slot.value.length > 0) {
        resolvedValue = setCopied(
          resolvedValue,
          slot.path,
          items.map((item) => item.value),
          copies,
        )
      }
      setCreating(
        loadingState,
        slot.path,
        items.map((item) => item.loading),
        value,
      )
    } else {
      setCreating(loadingState, slot.path, false, value)
    }
  }

  return { resolvedValue, loadingState }
}
