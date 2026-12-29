/**
 * Reads of a file colocated with an entry that is not itself an entry (a data profile, say).
 *
 * The files come from a branch anyone with push access may have written, and what is read may
 * reach a browser, so a symlink is refused, and no error carries a server path or a file's
 * content.
 */
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { extractIdFromFilename } from '../content-id-index'
import { isNodeError } from './error'

/** @internal The largest sibling `readEntrySibling` returns: 5 MB. */
export const MAX_SIBLING_BYTES = 5 * 1024 * 1024

/**
 * One plain filename part with an extension: no separator, no leading dot, nothing a filesystem
 * treats specially. The extension is required because `<entryId>.json` is an entry's filename.
 */
const SIBLING_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/
const MAX_NAME_LENGTH = 200

/** A sibling that exists but cannot be returned. Its message is safe to show. */
export class SiblingFileError extends Error {
  override name = 'SiblingFileError'
}

/** The codes by which a filesystem says there is no regular file at a path. */
const isAbsent = (err: unknown): boolean =>
  isNodeError(err) && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP')

const unreadable = (label: string, err: unknown): SiblingFileError =>
  new SiblingFileError(
    `${label} could not be read (${(isNodeError(err) && err.code) || 'unknown error'})`,
  )

/**
 * A regular file's UTF-8 text, or null when `file` is missing, or is a symlink or anything else
 * that is not a regular file. `label` names it in errors, which never carry `file`. Only the last
 * part of `file` is checked for a symlink.
 */
export async function readRegularFile(
  file: string,
  label: string,
  maxBytes?: number,
): Promise<string | null> {
  return (await readWithIdentity(file, label, maxBytes))?.text ?? null
}

async function readWithIdentity(
  file: string,
  label: string,
  maxBytes: number | undefined,
): Promise<{ text: string; dev: number; ino: number } | null> {
  let handle: fs.FileHandle | undefined
  try {
    // The lstat serves platforms with no O_NOFOLLOW; elsewhere the open itself refuses a symlink.
    // O_NONBLOCK keeps a FIFO from hanging the request.
    if (!(await fs.lstat(file)).isFile()) return null
    handle = await fs.open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    const stats = await handle.stat()
    if (!stats.isFile()) return null
    const bytes =
      maxBytes === undefined ? await handle.readFile() : await readUpTo(handle, maxBytes)
    if (!bytes) throw new SiblingFileError(`${label} is larger than the ${maxBytes}-byte limit`)
    return { text: bytes.toString('utf8'), dev: stats.dev, ino: stats.ino }
  } catch (err) {
    if (err instanceof SiblingFileError) throw err
    if (isAbsent(err)) return null
    throw unreadable(label, err)
  } finally {
    await handle?.close()
  }
}

/** The handle's bytes, or null once there are more than `max`, however large the file claims to be. */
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
 * The text of `<entryId>.<name>` in the entry's own directory, or null when there is none or
 * `name` is not a plain filename with an extension.
 *
 * Path permissions are per entry and a directory holds several entries' files, so this returns
 * only what is unambiguously this entry's: never a file that is itself an entry's (an entry type
 * may be spelled like an id), and nothing when another entry in the directory carries the same id.
 * A name that spells an entry's filename throws, because an ordinary 12-letter word can be an id:
 * `demographics.json` would otherwise be a file that silently never reads.
 */
export async function readEntrySibling(options: {
  /** The branch workspace or checkout the entry was read from. */
  root: string
  /** The entry's own file, absolute. */
  entryFile: string
  entryId: string
  name: string
}): Promise<string | null> {
  const { root, entryFile, entryId, name } = options
  if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH || !SIBLING_NAME.test(name)) {
    return null
  }
  const filename = `${entryId}.${name}`
  if (extractIdFromFilename(filename)) {
    throw new SiblingFileError(
      `${filename} is spelled like an entry's filename, so it cannot be a sibling. Rename it.`,
    )
  }
  const dir = path.dirname(entryFile)
  const file = path.join(dir, filename)

  try {
    // Again when the file changed underneath, as a branch sync replacing it does.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!(await isUnlinkedWithin(root, dir))) return null
      if (!(await isSoleOwner(dir, filename, entryId))) return null
      const read = await readWithIdentity(file, filename, MAX_SIBLING_BYTES)
      if (!read) return null
      // The directory may have been swapped for a symlink before the open: what was read must
      // still be what is at this path.
      const now = await fs.lstat(file)
      if (now.dev === read.dev && now.ino === read.ino && (await isUnlinkedWithin(root, dir))) {
        return read.text
      }
    }
  } catch (err) {
    if (err instanceof SiblingFileError) throw err
    if (isAbsent(err)) return null
    throw unreadable(filename, err)
  }
  throw new SiblingFileError(`${filename} changed while it was being read`)
}

/**
 * Whether `dir` holds `filename`, spelled exactly so, and only one entry with `entryId`. Ids are
 * compared without case, since on a case-insensitive filesystem two that differ only in case
 * share their siblings.
 */
async function isSoleOwner(dir: string, filename: string, entryId: string): Promise<boolean> {
  const names = await fs.readdir(dir)
  const id = entryId.toLowerCase()
  const owners = names.filter((name) => extractIdFromFilename(name)?.toLowerCase() === id)
  return owners.length === 1 && names.includes(filename)
}

/** Whether `dir` is inside `root` with no symlink between them. */
async function isUnlinkedWithin(root: string, dir: string): Promise<boolean> {
  const inside = path.relative(root, dir)
  if (inside.startsWith('..') || path.isAbsolute(inside)) return false
  const [realRoot, realDir] = await Promise.all([fs.realpath(root), fs.realpath(dir)])
  return path.relative(realRoot, realDir) === inside
}
