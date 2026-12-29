/**
 * Reads of files in a branch workspace that never follow a symbolic link.
 *
 * git writes a committed link into the workspace as a link, so every path below the workspace
 * root can be one. A link reads as if nothing were there: the last part of a path is refused by
 * the open itself, and the directories above it are checked after the open, so a link swapped in
 * before the read is caught too, unless the directory is put back before that check.
 */
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { isNodeError } from './error'

/** Codes by which a filesystem says there is no regular file at a path. */
const isAbsent = (err: unknown): boolean =>
  isNodeError(err) && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP')

/** A file that should be there is not. `ENOENT`, as a read of the path would say, with no path. */
export class FileMissingError extends Error {
  override name = 'FileMissingError'
  readonly code = 'ENOENT'
}

/** A directory, or another thing that is not a file, stands where a file belongs. */
export class NotAFileError extends Error {
  override name = 'NotAFileError'
  readonly code = 'EISDIR'
  constructor() {
    super('EISDIR: not a regular file')
  }
}

/** A file kept being replaced while it was read. */
export class FileChangedError extends Error {
  override name = 'FileChangedError'
  constructor() {
    super('The file kept changing while it was being read')
  }
}

/**
 * Whether `target` is inside `root` with no link among the parts below `root`, itself included.
 * A part that does not exist ends the walk: what is not there links nowhere.
 */
export async function isUnlinkedWithin(root: string, target: string): Promise<boolean> {
  const inside = path.relative(root, target)
  if (inside === '') return true
  const parts = inside.split(path.sep)
  if (parts[0] === '..' || path.isAbsolute(inside)) return false
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) return false
    } catch (err) {
      if (isAbsent(err)) return true
      throw err
    }
  }
  return true
}

/**
 * Refuses to write at `target`, a file or directory of Canopy's own state under `root`, when it is
 * a link or is reached through one: a checkout can leave one there, and the write would land
 * wherever it leads.
 */
export async function assertUnlinkedState(root: string, target: string): Promise<void> {
  if (await isUnlinkedWithin(root, target)) return
  throw new Error(
    `${path.relative(root, target)} is a symbolic link, or is reached through one, so nothing is written there`,
  )
}

/** A regular file as one open saw it. */
export interface OpenedFile {
  bytes: Buffer
  mtimeMs: number
  dev: number
  ino: number
}

/**
 * A regular file's bytes, or undefined when `file` is missing or a link. Anything else there
 * throws {@link NotAFileError}, so damage never reads as absence. Everything comes from one open, so the mtime describes the bytes, and on NFS the
 * open checks the file against the server where a path `stat` may answer from the client's cache.
 * Only the last part of `file` is checked for a link; see {@link readContainedFile}.
 *
 * `maxBytes` stops the read, throwing what `tooLarge` returns, however large the file claims to be.
 */
export async function openRegularFile(
  file: string,
  limit?: { maxBytes: number; tooLarge: () => Error },
): Promise<OpenedFile | undefined> {
  let handle: fs.FileHandle | undefined
  try {
    // The lstat serves platforms with no O_NOFOLLOW; elsewhere the open itself refuses a link.
    if (constants.O_NOFOLLOW === undefined && (await fs.lstat(file)).isSymbolicLink()) {
      return undefined
    }
    // O_NONBLOCK keeps a FIFO from hanging the request.
    handle = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    const stats = await handle.stat()
    if (!stats.isFile()) throw new NotAFileError()
    const bytes = limit ? await readUpTo(handle, limit.maxBytes) : await handle.readFile()
    if (!bytes) throw limit?.tooLarge()
    return { bytes, mtimeMs: stats.mtimeMs, dev: stats.dev, ino: stats.ino }
  } catch (err) {
    if (isAbsent(err)) return undefined
    throw err
  } finally {
    await handle?.close()
  }
}

/** The handle's bytes, or null once there are more than `max`. */
async function readUpTo(handle: fs.FileHandle, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, null)
    if (bytesRead === 0) return Buffer.concat(chunks, total)
    total += bytesRead
    if (total > max) return null
    chunks.push(buffer.subarray(0, bytesRead))
  }
}

/**
 * {@link openRegularFile} for a file under `root`, undefined also when any directory between them
 * is a link. The directories are checked after the open, and the file must still be the one at
 * `file`; one replaced in between, as a save does, is read again.
 */
export async function readContainedFile(
  root: string,
  file: string,
  limit?: Parameters<typeof openRegularFile>[1],
): Promise<OpenedFile | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const opened = await openRegularFile(file, limit)
    if (!opened || !(await isUnlinkedWithin(root, file))) return undefined
    try {
      const now = await fs.lstat(file)
      if (now.dev === opened.dev && now.ino === opened.ino) return opened
    } catch (err) {
      if (!isAbsent(err)) throw err
    }
  }
  throw new FileChangedError()
}
