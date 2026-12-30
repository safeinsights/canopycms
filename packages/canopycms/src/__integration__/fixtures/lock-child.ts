/**
 * One process of the content-write lock's two-process tests (`content-write-lock.integration.test.ts`).
 * It takes the lock on `branchRoot`, prints `held`, blocks its own thread until `resume` exists,
 * then writes `target` and prints how that ended.
 */
import fs from 'node:fs'

import { withContentWriteLock } from '../../utils/content-write-lock'

const [, , branchRoot, target, resume] = process.argv

/** Blocks the thread, as a long synchronous computation does: no timer can refresh the lock. */
function blockUntil(file: string): void {
  const cell = new Int32Array(new SharedArrayBuffer(4))
  while (!fs.existsSync(file)) Atomics.wait(cell, 0, 0, 20)
}

void withContentWriteLock(branchRoot, async (lease) => {
  fs.writeSync(1, 'held\n')
  blockUntil(resume)
  await lease.writeFile(target, 'first\n')
}).then(
  () => fs.writeSync(1, 'saved\n'),
  (err: unknown) =>
    fs.writeSync(1, `refused ${(err as { outcome?: string }).outcome ?? String(err)}\n`),
)
