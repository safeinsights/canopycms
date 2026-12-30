/**
 * Path utilities. Client-reachable code deep-imports `./branch-name` instead,
 * because this barrel pulls in node:fs; `pnpm lint:bundle` enforces that.
 */

export type {
  LogicalPath,
  PhysicalPath,
  SanitizedBranchName,
  BranchName,
  ContentId,
  Slug,
  PathValidationResult,
} from './types'

// Normalization utilities (client-safe)
export {
  normalizeFilesystemPath,
  normalizeCollectionPath,
  hasTraversalSequence,
  createLogicalPath,
  createPhysicalPath,
  entryLogicalPath,
  joinPath,
  trimSlashes,
} from './normalize'

// Normalization utilities (server-only, requires Node.js path module)
export { validateAndNormalizePath } from './normalize-server'

export {
  validateContentPath,
  isValidCollectionPath,
  sanitizeForPath,
  hasEmbeddedContentId,
  looksLikePhysicalPath,
  looksLikeLogicalPath,
  parseLogicalPath,
  parsePhysicalPath,
  isValidContentId,
  parseContentId,
  parseBranchName,
  parseBranchRef,
  parseCreatedBranchName,
  parseSlug,
  MAX_PATH_NAME_LENGTH,
} from './validation'

export { resolveLogicalPath } from './resolve'

export {
  resolveBranchPath,
  getDefaultBranchBase,
  resolveBranchPaths,
  BranchPathError,
  namesNoWorkspace,
  type BranchPathOptions,
  type BranchPathResult,
} from './branch'
export {
  sanitizeBranchName,
  RESERVED_SETTINGS_BRANCH_PREFIX,
  branchShortName,
  isSettingsBranchName,
} from './branch-name'
