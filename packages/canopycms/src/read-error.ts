/**
 * What a failed content read tells its caller. At request time a page may show the error it gets,
 * and the filesystem, git and parser errors under a read carry server paths or quote the file. So
 * only errors this package words for a caller pass through; any other becomes one stable message,
 * and the server log keeps the cause. A build reads the developer's own checkout and gets the
 * error itself.
 */
import { readsFromCheckout } from './build-mode'
import type { CanopyConfig } from './config'
import { ContentStoreError } from './content-store-error'
import { RemoteNotReadyError } from './git-manager'
import { BaseBranchUnresolvedError } from './utils/base-branch'
import { getErrorMessage, redactCredentials } from './utils/error'
import { canopyLogError } from './utils/logger'
import { SiblingFileError } from './utils/sibling-file'

/** Runs a read of `what` (a logical name, never a server path), wording its failure as above. */
export async function withSafeReadErrors<T>(
  config: CanopyConfig,
  what: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read()
  } catch (err) {
    if (
      readsFromCheckout(config) ||
      err instanceof ContentStoreError ||
      err instanceof SiblingFileError ||
      err instanceof RemoteNotReadyError ||
      err instanceof BaseBranchUnresolvedError
    ) {
      throw err
    }
    canopyLogError(
      `CanopyCMS: could not read ${JSON.stringify(what)}:`,
      redactCredentials(getErrorMessage(err)),
    )
    throw new ContentStoreError(
      `${what} could not be read; the server log has the cause`,
      'UNREADABLE',
    )
  }
}
