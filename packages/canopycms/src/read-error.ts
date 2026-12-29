/**
 * What a failed content read tells its caller. At request time a page may show the error it gets,
 * and the filesystem, git and parser errors under a read carry server paths or quote the file. So
 * only errors this package words for a caller, and what the page's own callbacks throw, pass through; any other becomes one stable message,
 * and the server log keeps the cause. A build reads the developer's own checkout and gets the
 * error itself.
 */
import { BranchProvisioningBusyError } from './branch-provisioning'
import { readsFromCheckout } from './build-mode'
import type { CanopyConfig } from './config'
import { ContentStoreError } from './content-store-error'
import { RemoteNotReadyError } from './git-manager'
import { SchemaUnavailableError } from './schema/schema-unavailable-error'
import { BaseBranchUnresolvedError } from './utils/base-branch'
import { getErrorMessage, redactCredentials } from './utils/error'
import { canopyLogError } from './utils/logger'
import { SiblingFileError } from './utils/sibling-file'

/**
 * A page's own callbacks (`extract`, `filter`, `sort`), with whatever they throw remembered: that
 * is the page's error, and a framework reads its own `notFound()` or redirect from it.
 */
export class CallerErrors {
  private readonly thrown = new Set<unknown>()

  wrap<A extends unknown[], R>(
    callback: ((...args: A) => R) | undefined,
  ): ((...args: A) => R) | undefined {
    if (!callback) return undefined
    return (...args) => {
      try {
        return callback(...args)
      } catch (err) {
        this.thrown.add(err)
        throw err
      }
    }
  }

  has(err: unknown): boolean {
    return this.thrown.has(err)
  }
}

/**
 * Runs a read of `what` (a logical name, never a server path), wording its failure as above.
 * `callerErrors` holds what the caller's own callbacks threw, which passes through.
 */
export async function withSafeReadErrors<T>(
  config: CanopyConfig,
  what: string,
  read: () => Promise<T>,
  callerErrors?: CallerErrors,
): Promise<T> {
  try {
    return await read()
  } catch (err) {
    if (
      readsFromCheckout(config) ||
      callerErrors?.has(err) ||
      err instanceof SchemaUnavailableError ||
      err instanceof ContentStoreError ||
      err instanceof SiblingFileError ||
      err instanceof BranchProvisioningBusyError
    ) {
      throw err
    }
    canopyLogError(
      `CanopyCMS: could not read ${JSON.stringify(what)}:`,
      redactCredentials(getErrorMessage(err)),
    )
    // The class stays, as `workerNotReadyResponse` answers the first by it; only the text changes.
    if (err instanceof RemoteNotReadyError) {
      throw new RemoteNotReadyError('the remote repository', err.workerStartupFailure)
    }
    if (err instanceof BaseBranchUnresolvedError) {
      throw new BaseBranchUnresolvedError('the base branch could not be resolved.')
    }
    throw new ContentStoreError(
      `${what} could not be read; the server log has the cause`,
      'UNREADABLE',
    )
  }
}
