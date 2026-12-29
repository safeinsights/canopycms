/** The content store's own error, apart from the store so modules under it can throw one. */

export type ContentStoreErrorCode =
  | 'NOT_FOUND'
  | 'NO_SCHEMA_ITEM'
  | 'FORBIDDEN'
  | 'VALIDATION'
  /** The read failed for a reason only the server log gives; see `withSafeReadErrors`. */
  | 'UNREADABLE'

export class ContentStoreError extends Error {
  code: ContentStoreErrorCode
  constructor(message: string, code: ContentStoreErrorCode) {
    super(message)
    this.code = code
  }
}
