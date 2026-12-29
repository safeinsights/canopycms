/**
 * Reads of a file colocated with an entry that is not itself an entry (a data profile, say).
 *
 * What is read may reach a browser, so no error here carries a server path or a file's content.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { extractIdFromFilename } from '../content-id-index'
import {
  FileChangedError,
  NotAFileError,
  isUnlinkedWithin,
  openRegularFile,
  readContainedFile,
} from './contained-file'
import { isNodeError, isNotFoundError } from './error'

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

const asSiblingError = (label: string, err: unknown): SiblingFileError => {
  if (err instanceof SiblingFileError) return err
  if (err instanceof FileChangedError) {
    return new SiblingFileError(`${label} changed while it was being read`)
  }
  return new SiblingFileError(
    `${label} could not be read (${(isNodeError(err) && err.code) || 'unknown error'})`,
  )
}

/**
 * A regular file's UTF-8 text, or null when `file` is missing, or is a symlink or anything else
 * that is not a regular file. `label` names it in errors, which never carry `file`. Only the last
 * part of `file` is checked for a symlink.
 */
export async function readRegularFile(file: string, label: string): Promise<string | null> {
  try {
    return (await openRegularFile(file))?.bytes.toString('utf8') ?? null
  } catch (err) {
    if (err instanceof NotAFileError) return null
    throw asSiblingError(label, err)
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
  try {
    if (!(await isUnlinkedWithin(root, dir))) return null
    if (!(await isSoleOwner(dir, filename, entryId))) return null
    const read = await readContainedFile(root, path.join(dir, filename), {
      maxBytes: MAX_SIBLING_BYTES,
      tooLarge: () =>
        new SiblingFileError(`${filename} is larger than the ${MAX_SIBLING_BYTES}-byte limit`),
    })
    return read?.bytes.toString('utf8') ?? null
  } catch (err) {
    if (isNotFoundError(err) || err instanceof NotAFileError) return null
    throw asSiblingError(filename, err)
  }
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
