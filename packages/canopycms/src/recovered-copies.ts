import fs from 'node:fs/promises'
import path from 'node:path'

import type { SimpleGit } from 'simple-git'
import * as z from 'zod'

import { isNodeError } from './utils/error'
import { createGitIn } from './utils/git-client'

/**
 * The copies a clone keeps of its working tree as an interrupted rebase left it, each a commit under
 * a ref of its own (worker/rebase-recovery.ts makes them). No fetch or push takes these refs, and
 * the ref is all there is: the commit message lists the files, so nothing else can go missing.
 */
export const RECOVERED_REFS = 'refs/canopy/recovered/'

const listSchema = z.object({
  /** When the copy was made, ISO. */
  at: z.string(),
  /** On disk, matching no version git had of the path. Git being cut off in one looks the same. */
  changed: z.array(z.string()),
  /** Missing from disk though git had not removed them. */
  deleted: z.array(z.string()),
  /** Missing from disk where git may have removed them or a person. */
  unclear: z.array(z.string()),
  /** How many others differed from the branch, each matching a version git had. */
  matched: z.number(),
})

export type RecoveredFiles = z.infer<typeof listSchema>

export interface RecoveredCopy extends RecoveredFiles {
  ref: string
}

export const recoveredCopyMessage = (files: RecoveredFiles): string =>
  `The working tree an interrupted rebase left\n\n${JSON.stringify(files)}\n`

/** Whether a person has files to look at in it, so it is kept until they remove it. */
export const holdsWork = ({ changed, deleted }: RecoveredFiles): boolean =>
  changed.length + deleted.length > 0

const absentAs =
  <T>(value: T) =>
  (err: unknown): T => {
    if (isNodeError(err) && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return value
    throw err
  }

/** Whether the clone may have copies, from its files alone, so that most clones cost no git. */
async function mayHaveCopies(gitDir: string): Promise<boolean> {
  const loose = await fs.readdir(path.join(gitDir, RECOVERED_REFS)).catch(absentAs([]))
  if (loose.length > 0) return true
  const packed = await fs.readFile(path.join(gitDir, 'packed-refs'), 'utf-8').catch(absentAs(''))
  return packed.includes(RECOVERED_REFS)
}

/** The clone's copies, oldest first. A ref that is not one of ours is left out. */
export async function listRecoveredCopies(
  branchRoot: string,
  git?: SimpleGit,
): Promise<RecoveredCopy[]> {
  const gitDir = path.join(branchRoot, '.git')
  if (!(await mayHaveCopies(gitDir))) return []
  const out = await (git ?? createGitIn(gitDir)).raw([
    'for-each-ref',
    '--format=%(refname)%00%(contents:body)%00',
    RECOVERED_REFS,
  ])
  const fields = out.split('\0')
  const copies: RecoveredCopy[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    let body: unknown
    try {
      body = JSON.parse(fields[i + 1])
    } catch {
      continue
    }
    const files = listSchema.safeParse(body)
    if (files.success) copies.push({ ref: fields[i].trim(), ...files.data })
  }
  return copies
}
