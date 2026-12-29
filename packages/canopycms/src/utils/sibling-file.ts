/**
 * Reads of a file colocated with an entry that is not itself an entry (a data profile, say).
 *
 * The files come from a branch anyone with push access may have written, and what is read may
 * reach a browser, so nothing here follows a symlink, and no error carries a server path or a
 * file's content.
 */
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { isNodeError } from './error'

/** The largest sibling `readEntrySibling` returns: 5 MB. */
export const MAX_SIBLING_BYTES = 5 * 1024 * 1024

/** One plain filename part: no separator, no leading dot, nothing a filesystem treats specially. */
const SIBLING_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/**
 * A regular file's UTF-8 text, or null when `file` is missing, or is a symlink or anything else
 * that is not a regular file. `label` names it in errors, which never carry `file`.
 */
export async function readRegularFile(
  file: string,
  label: string,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<string | null> {
  let handle: fs.FileHandle | undefined
  try {
    // O_NOFOLLOW makes the open itself refuse a symlink, so no swap can come between a check and
    // the read. O_NONBLOCK keeps a FIFO from hanging the request.
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stats = await handle.stat()
    if (!stats.isFile()) return null
    if (stats.size > maxBytes) {
      throw new SiblingFileError(`${label} is larger than the ${maxBytes}-byte limit`)
    }
    return await handle.readFile('utf8')
  } catch (err) {
    if (err instanceof SiblingFileError) throw err
    const code = isNodeError(err) ? err.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return null
    throw new SiblingFileError(`${label} could not be read (${code ?? 'unknown error'})`)
  } finally {
    await handle?.close()
  }
}

/** A sibling that exists but cannot be returned. Its message is safe to show. */
export class SiblingFileError extends Error {
  override name = 'SiblingFileError'
}

/**
 * The text of `<entryId>.<name>` in the entry's own directory, or null when there is none or
 * `name` is not a plain filename.
 *
 * Only that name is reachable: a directory holds several entries' files, and path permissions
 * are per entry, so a free choice of name would let a reader of one entry read another's.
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
  if (typeof name !== 'string' || !SIBLING_NAME.test(name) || name.includes('..')) return null
  const dir = path.dirname(entryFile)
  if (!(await isUnlinkedWithin(root, dir))) return null
  const filename = `${entryId}.${name}`
  return readRegularFile(path.join(dir, filename), filename, MAX_SIBLING_BYTES)
}

/** Whether `dir` is inside `root` with no symlink between them. */
async function isUnlinkedWithin(root: string, dir: string): Promise<boolean> {
  const inside = path.relative(root, dir)
  if (inside.startsWith('..') || path.isAbsolute(inside)) return false
  try {
    const [realRoot, realDir] = await Promise.all([fs.realpath(root), fs.realpath(dir)])
    return path.relative(realRoot, realDir) === inside
  } catch {
    return false
  }
}
