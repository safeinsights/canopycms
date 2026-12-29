/**
 * "Undo change" in the "Show changes" drawer: one saved change of an entry set back, in its form
 * value, to how `source` has it: the base's version to undo it, the branch's saved one to redo it.
 * Pure; the editor puts the result in the entry's draft, so an undo is an unsaved edit until saved.
 * List and block items are found by item key, so an undo lands on the item the change named
 * wherever it now sits, and an item put back keeps its key, which its comment threads are anchored
 * by (`resolveThreadPath` in item-keys.ts).
 */

import type { EntryChangeSide } from '../api/branch-entry-changes'
import equal from 'fast-deep-equal'

import { ITEM_KEY } from '../item-keys'
import { isPlainRecord } from '../validation/field-traversal'
import type { CanopyPathSegment } from './canopy-path'
import type { DataPathSegment, EntryChange } from './entry-diff'

type FormValue = Record<string, unknown>

/** The form key of a side's md/mdx body: the schema's body field, by which the diff names it too. */
const bodyKeyOf = (side: EntryChangeSide): string => side.bodyFieldName ?? 'body'

/** A side as the editor's form holds it (`normalizeContentPayload`). */
export const formValueOfSide = (side: EntryChangeSide): FormValue =>
  side.body === undefined ? { ...side.data } : { ...side.data, [bodyKeyOf(side)]: side.body }

/** A form value as a side shaped like `like`, for comparing it with the base. */
export const sideOfFormValue = (value: FormValue, like: EntryChangeSide): EntryChangeSide => {
  if (like.body === undefined) return { ...like, data: value }
  const { [bodyKeyOf(like)]: body, ...data } = value
  return { ...like, data, body: typeof body === 'string' ? body : '' }
}

const indexOfKey = (list: readonly unknown[], key: string): number =>
  list.findIndex((item) => isPlainRecord(item) && item[ITEM_KEY] === key)

/** A change's path in the form value, which keys every field as the diff does. */
const pathOf = (change: Pick<EntryChange, 'dataPath'>): readonly DataPathSegment[] =>
  change.dataPath ?? []

const step = (value: unknown, segment: DataPathSegment): unknown => {
  if ('field' in segment) return isPlainRecord(value) ? value[segment.field] : undefined
  if ('item' in segment) {
    if (!Array.isArray(value)) return undefined
    const index = indexOfKey(value, segment.item)
    return index < 0 ? undefined : value[index]
  }
  return isPlainRecord(value) ? (isPlainRecord(value.value) ? value.value : value) : undefined
}

const valueAt = (value: unknown, path: readonly DataPathSegment[]): unknown =>
  path.reduce(step, value)

/**
 * `value` with `next` at a change's place, records on the way made as needed; undefined when the
 * place is inside an item `value` no longer has.
 */
export const withValueAt = (
  value: FormValue,
  change: Pick<EntryChange, 'dataPath'>,
  next: unknown,
): FormValue | undefined => {
  const placed = updateAt(value, pathOf(change), () => next)
  return placed && isPlainRecord(placed.value) ? placed.value : undefined
}

/** What `value` holds at a change's place; undefined where it has nothing there. */
export const valueAtChange = (value: FormValue, change: Pick<EntryChange, 'dataPath'>): unknown =>
  valueAt(value, pathOf(change))

/** What a `replace` returns when the change has nothing to act on, so it can't be placed. */
const NOT_PLACED = Symbol('not-placed')

/**
 * `value` with what is at `path` replaced by `replace`'s result, copied on the way down; a
 * record missing on the way is made, so a field comes back inside an object the branch cleared.
 * Undefined when the path leads through an item or block the value no longer has. A record
 * member replaced by undefined is dropped.
 */
const updateAt = (
  value: unknown,
  path: readonly DataPathSegment[],
  replace: (old: unknown) => unknown,
): { value: unknown } | undefined => {
  if (path.length === 0) {
    const next = replace(value)
    return next === NOT_PLACED ? undefined : { value: next }
  }
  const [segment, ...rest] = path
  if ('field' in segment) {
    const record = isPlainRecord(value) ? value : value == null ? {} : undefined
    if (!record) return undefined
    const next = updateAt(record[segment.field], rest, replace)
    if (!next) return undefined
    const out = { ...record }
    if (next.value === undefined) delete out[segment.field]
    else out[segment.field] = next.value
    return { value: out }
  }
  if ('item' in segment) {
    if (!Array.isArray(value)) return undefined
    const index = indexOfKey(value, segment.item)
    if (index < 0) return undefined
    const next = updateAt(value[index], rest, replace)
    if (!next) return undefined
    const out = [...value]
    out[index] = next.value
    return { value: out }
  }
  if (!isPlainRecord(value)) return undefined
  if (!isPlainRecord(value.value)) return updateAt(value, rest, replace)
  const next = updateAt(value.value, rest, replace)
  return next && { value: { ...value, value: next.value } }
}

/**
 * `item` placed in `list` (which lacks it) where `order` has it: after the nearest item before it
 * in `order` that `list` holds, else before the nearest one after it, else at its place in `order`.
 */
const placeLike = (list: readonly unknown[], item: unknown, key: string, order: unknown[]) => {
  const at = indexOfKey(order, key)
  const indexIn = (other: unknown) =>
    isPlainRecord(other) ? indexOfKey(list, other[ITEM_KEY] as string) : -1
  for (let i = at - 1; i >= 0; i--) {
    const index = indexIn(order[i])
    if (index >= 0) return [...list.slice(0, index + 1), item, ...list.slice(index + 1)]
  }
  for (let i = at + 1; at > 0 && i < order.length; i++) {
    const index = indexIn(order[i])
    if (index >= 0) return [...list.slice(0, index), item, ...list.slice(index)]
  }
  return at > 0 ? [...list.slice(0, at), item, ...list.slice(at)] : [item, ...list]
}

const isNothing = (value: unknown): boolean => value === undefined || isEmptyContainer(value)

/**
 * Whether `value` holds `change` as `side` has it, so setting the change to `side` would change
 * nothing: a moved item placed as `side` places it, anything else the same value at the change's
 * path, an added or removed item's whole content included.
 */
export function holdsAs(value: FormValue, side: FormValue, change: EntryChange): boolean {
  if (change.item && change.kind === 'moved') {
    const placed = setChangeBack(value, side, change)
    return !!placed && equal(placed, value)
  }
  const path = pathOf(change)
  const [mine, theirs] = [valueAt(value, path), valueAt(side, path)]
  return (isNothing(mine) && isNothing(theirs)) || equal(mine, theirs)
}

/** Whether a change has a place in the form value that an undo can set back. */
export const canSetBack = (change: EntryChange): boolean => change.dataPath !== undefined

/**
 * `current` with `change` set to how `source` has it. A whole item added or removed is put in or
 * taken out; a moved item goes back beside its neighbours in `source`; anything else takes
 * `source`'s value at the change's path. Undefined when the change can't be placed in `current`,
 * such as a field inside an item `current` no longer has.
 */
export function setChangeBack(
  current: FormValue,
  source: FormValue,
  change: EntryChange,
): FormValue | undefined {
  if (!canSetBack(change)) return undefined
  const path = pathOf(change)
  const last = path[path.length - 1]
  let next: { value: unknown } | undefined
  if (change.item && last && 'item' in last) {
    const listPath = path.slice(0, -1)
    const order = valueAt(source, listPath)
    const sourceList = Array.isArray(order) ? order : []
    const wanted = valueAt(source, path)
    next = updateAt(current, listPath, (old) => {
      const list = Array.isArray(old) ? old : []
      const index = indexOfKey(list, last.item)
      if (wanted === undefined) return index < 0 ? old : list.filter((_, i) => i !== index)
      if (change.kind === 'moved') {
        if (index < 0) return NOT_PLACED
        const without = list.filter((_, i) => i !== index)
        return placeLike(without, list[index], last.item, sourceList)
      }
      return index >= 0 ? old : placeLike(list, structuredClone(wanted), last.item, sourceList)
    })
  } else {
    const wanted = valueAt(source, path)
    next = updateAt(current, path, () =>
      wanted === undefined ? undefined : structuredClone(wanted),
    )
  }
  const placed = next && isPlainRecord(next.value) ? next.value : undefined
  return placed && withoutEmptyContainers(placed, source, path)
}

const isEmptyContainer = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length === 0
    : isPlainRecord(value) && Object.keys(value).length === 0

/**
 * `value` without the records and lists on `path` that setting a change back left empty where
 * `source` has none, so a value set back matches `source` rather than holding `seo: {}`.
 */
const withoutEmptyContainers = (
  value: FormValue,
  source: FormValue,
  path: readonly DataPathSegment[],
): FormValue => {
  let out = value
  for (let end = path.length; end > 0; end--) {
    const at = path.slice(0, end)
    if (!('field' in at[at.length - 1])) continue
    if (valueAt(source, at) !== undefined || !isEmptyContainer(valueAt(out, at))) continue
    const next = updateAt(out, at, () => undefined)
    if (next && isPlainRecord(next.value)) out = next.value
  }
  return out
}

/**
 * The canopy path (`blocks[2].title`) of a change in `value`, which comment threads anchor to;
 * undefined when an item on it isn't in `value`.
 */
export function canopyPathOf(
  value: FormValue,
  change: EntryChange,
): CanopyPathSegment[] | undefined {
  const out: CanopyPathSegment[] = []
  let at: unknown = value
  for (const segment of pathOf(change)) {
    if ('item' in segment) {
      const index = Array.isArray(at) ? indexOfKey(at, segment.item) : -1
      if (index < 0) return undefined
      out.push(index)
    } else if ('field' in segment) {
      out.push(segment.field)
    }
    at = step(at, segment)
  }
  return out
}

/** An item change's place in `source`'s list: -1 for an item `source` lacks; undefined otherwise. */
const sourcePosition = (source: FormValue, change: EntryChange): number | undefined => {
  if (!change.item) return undefined
  const path = pathOf(change)
  const last = path[path.length - 1]
  if (!last || !('item' in last)) return undefined
  const list = valueAt(source, path.slice(0, -1))
  return Array.isArray(list) ? indexOfKey(list, last.item) : -1
}

/**
 * `current` with every one of `changes` set to how `source` has it, leaving anything else, such
 * as an unsaved edit to an unchanged field, as it is. Items are placed in `source`'s order, so
 * each lands beside a neighbour already back in place and the list ends in `source`'s order. A
 * change that can't be placed is skipped.
 */
export function setAllBack(
  current: FormValue,
  source: FormValue,
  changes: readonly EntryChange[],
): FormValue {
  const ordered = changes
    .map((change) => ({ change, position: sourcePosition(source, change) }))
    .sort((a, b) => (a.position ?? -2) - (b.position ?? -2))
  return ordered.reduce(
    (value, { change }) => setChangeBack(value, source, change) ?? value,
    current,
  )
}
