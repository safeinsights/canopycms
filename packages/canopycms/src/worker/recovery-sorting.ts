import type { RecoveredFiles } from '../recovered-copies'
import { isCanopyInternalPath } from '../utils/git'

/**
 * Which list each file goes in when a cut-off sync is recovered (rebase-recovery.ts). A file is
 * sorted by how the disk differs from the branch, and by what git was doing: one function for a
 * rebase and one for a merge, as git leaves different things behind. Both are pure, and neither
 * guesses who wrote a file.
 *
 * Every list but `kept` goes back to the branch's version. `changed`, `deleted` and `unclear` are
 * named in the copy for a person to look at (recovered-copies.ts).
 */
export interface SortedDifferences extends Omit<RecoveredFiles, 'at' | 'matched'> {
  /** As some version git had of them: its own work. */
  matched: string[]
  /** Left as they are on disk. */
  kept: string[]
}

/** A path that differs between two trees: here, `from` the branch `to` the disk. */
export interface TreeChange {
  file: string
  /** Mode and blob on each side, or empty for no file. */
  from: string
  to: string
}

/** What git had done when it was cut off in a rebase. */
export interface RebaseProgress {
  /** Each path's mode and blob in every commit and index of the rebase but the branch's own. */
  versions: ReadonlyMap<string, ReadonlySet<string>>
  /** HEAD is off the branch: git's first checkout is done, and its index written. */
  detached: boolean
  /** Empty when git's index is gone. */
  inIndex: ReadonlySet<string>
  /** The branch's paths that the base has none for, which the first checkout removes. Null: unknown. */
  ontoLacks: ReadonlySet<string> | null
}

/**
 * Sort `differing`, from the branch to the disk, after a rebase. It starts from a clean tree and can
 * write any path, so all that is on disk is git's work or was saved since: only new files stay.
 */
export function sortAfterRebase(
  differing: readonly TreeChange[],
  { versions, detached, inIndex, ontoLacks }: RebaseProgress,
): SortedDifferences {
  const sorted = emptyLists()
  const ours = differing.filter(({ file }) => !isCanopyInternalPath(file))
  const isInTheWay = inTheWayOf(ours.filter(isMissing))

  const sortMissing = (file: string) => {
    if (inIndex.size === 0 || ontoLacks === null) return sorted.unclear
    if (!detached) return ontoLacks.has(file) ? sorted.unclear : sorted.deleted
    // One the index lacks too is of a commit git had yet to replay.
    return inIndex.has(file) ? sorted.deleted : sorted.matched
  }
  for (const change of ours) {
    const { file, from: onBranch, to: onDisk } = change
    const had = versions.get(file)
    if (isSubmoduleDirectory(change)) sorted.matched.push(file)
    else if (isMissing(change)) sortMissing(file).push(file)
    else if (had?.has(onDisk)) sorted.matched.push(file)
    else if (onBranch === '' && had === undefined && !isInTheWay(file)) sorted.kept.push(file)
    else sorted.changed.push(file)
  }
  return sorted
}

/** What git had done when it was cut off in a merge, which is a fast-forward to `target`. */
export interface MergeProgress {
  /** The paths the merge writes, each with the mode and blob it writes there, or empty to remove it. */
  target: ReadonlyMap<string, string>
  /**
   * Every file was done, which git's index, written after them all, shows, and no earlier recovery
   * was cut off since: so no file is missing by either's hand, part-way.
   */
  filesDone: boolean
  /** The paths in git's index, which once every file is done are those it left on disk. */
  inIndex: ReadonlySet<string>
  /** Whether a path lies outside a sparse clone's cone, where git removes any file it finds. */
  isOutsideCone: (file: string) => boolean
}

/**
 * Sort `differing`, from the branch to the disk, after a merge. It can start with saves in the tree,
 * but none where it writes. So a difference anywhere else is a person's, from before or since, and
 * stays; one where it writes is git's work or was saved since.
 */
export function sortAfterMerge(
  differing: readonly TreeChange[],
  { target, filesDone, inIndex, isOutsideCone }: MergeProgress,
): SortedDifferences {
  const sorted = emptyLists()
  const ours = differing.filter(({ file }) => !isCanopyInternalPath(file))
  const isInTheWay = inTheWayOf(ours.filter((c) => isMissing(c) && target.has(c.file)))

  const sortWritten = ({ file, to: onDisk }: TreeChange, written: string) => {
    if (onDisk !== '') return onDisk === written ? sorted.matched : sorted.changed
    // Git removes a file before it writes it anew, so until it is done any can be missing by its hand.
    if (!filesDone) return sorted.unclear
    return inIndex.has(file) ? sorted.deleted : sorted.matched
  }
  const sortUnwritten = (change: TreeChange) => {
    if (isMissing(change)) return isOutsideCone(change.file) ? sorted.unclear : sorted.kept
    return isInTheWay(change.file) ? sorted.changed : sorted.kept
  }
  for (const change of ours) {
    const written = target.get(change.file)
    if (isSubmoduleDirectory(change)) sorted.matched.push(change.file)
    else if (written !== undefined) sortWritten(change, written).push(change.file)
    else sortUnwritten(change).push(change.file)
  }
  return sorted
}

/**
 * Add to `sorted`, after either kind, the new files git had brought that are gone from disk, which
 * the branch lacks too: the next sync brings them back, over a person's deletion.
 */
export function addBroughtAndGone(
  sorted: SortedDifferences,
  brought: readonly string[],
  onDisk: ReadonlySet<string>,
  { ranBefore, indexLocked }: { ranBefore: boolean; indexLocked: boolean },
): void {
  const gone = brought.filter((file) => !onDisk.has(file))
  // It took them all away itself.
  const earlierRunFinished = ranBefore && gone.length === brought.length
  if (earlierRunFinished) return
  // One cut off part-way, or a git killed under its index's lock, as in an abort, can have too.
  const list = indexLocked || ranBefore ? sorted.unclear : sorted.deleted
  list.push(...gone)
}

const emptyLists = (): SortedDifferences => ({
  changed: [],
  deleted: [],
  unclear: [],
  matched: [],
  kept: [],
})

const isMissing = ({ to }: TreeChange) => to === ''

/** A submodule's empty directory, gone from disk, is no one's work. */
const isSubmoduleDirectory = (change: TreeChange) =>
  isMissing(change) && change.from.startsWith('160000 ')

/** Whether a file stands where one of `missing`, which goes back, needs a directory, or the reverse. */
const inTheWayOf = (missing: readonly TreeChange[]) => (file: string) =>
  missing.some((other) => isInside(other.file, file) || isInside(file, other.file))

export const isInside = (file: string, directory: string) => file.startsWith(`${directory}/`)
