import { hasTraversalSequence } from '../paths/normalize'
import { MAX_LOGICAL_PATH_LENGTH } from '../paths/validation'
import type { PermissionPath } from './types'

/** Parse a PermissionPath. SECURITY: rejects path traversal in permission rules. */
export function parsePermissionPath(
  path: string,
): { ok: true; path: PermissionPath } | { ok: false; error: string } {
  if (!path || typeof path !== 'string') {
    return { ok: false, error: 'Permission path is required' }
  }

  // SECURITY: Prevent path traversal attacks
  if (hasTraversalSequence(path)) {
    return {
      ok: false,
      error: 'Permission path contains traversal sequence (..)',
    }
  }

  // Normalize separators to prevent bypass via backslashes
  const normalized = path.replace(/\\/g, '/')

  if (normalized.startsWith('/') || normalized.endsWith('/')) {
    return {
      ok: false,
      error: 'Permission path cannot start or end with a slash',
    }
  }

  if (normalized.includes('//')) {
    return {
      ok: false,
      error: 'Permission path cannot contain consecutive slashes',
    }
  }

  return { ok: true, path: normalized as PermissionPath }
}

/** The most `*`, and the most `[`, in one folder or entry name of a rule; the most `**` in a rule. */
const MAX_RULE_WILDCARDS = 2

/** The most folder and entry names in a rule that may hold a wildcard, `**` aside. */
const MAX_WILDCARD_NAMES = 5

/**
 * Why a new permission rule is refused, as a sentence about the rule that says what to change,
 * or undefined when it is accepted. Every accepted rule compiles, and has few enough `**`
 * for the matcher to find every path it covers. For rules being written only: a stored rule this
 * refuses still loads and applies (`loadPathPermissions` reports it).
 */
export function permissionRuleProblem(rulePath: string): string | undefined {
  if (rulePath.length > MAX_LOGICAL_PATH_LENGTH) {
    return `is longer than ${MAX_LOGICAL_PATH_LENGTH} characters. Shorten it.`
  }
  if (/[{}]/.test(rulePath)) {
    return 'contains "{" or "}". Add one rule for each path, or put "?" in place of a brace that is part of a name.'
  }
  if (/[?*+@!]\(/.test(rulePath)) {
    return 'contains "(" after "?", "*", "+", "@" or "!". Add one rule for each path, or put "?" in place of a "(" that is part of a name.'
  }
  if (rulePath.includes('[:')) {
    return 'contains "[:". Use a range that lists every character you need, such as "[a-zA-Z0-9]", or put "?" in place of a "[" that is part of a name.'
  }
  const names = rulePath.split('/')
  if (names.filter((name) => name === '**').length > MAX_RULE_WILDCARDS) {
    return `uses "**" more than ${MAX_RULE_WILDCARDS} times. Name more of the folders, or split it into several rules.`
  }
  if (names.some((name) => name !== '**' && name.split('*').length - 1 > MAX_RULE_WILDCARDS)) {
    return `uses "*" more than ${MAX_RULE_WILDCARDS} times in one folder or entry name. Use fewer, or split it into several rules.`
  }
  if (names.some((name) => name.split('[').length - 1 > MAX_RULE_WILDCARDS)) {
    return `uses "[" more than ${MAX_RULE_WILDCARDS} times in one folder or entry name. Use fewer, or split it into several rules.`
  }
  if (names.filter((name) => name !== '**' && /[*?[]/.test(name)).length > MAX_WILDCARD_NAMES) {
    return `uses "*", "?" or "[" in more than ${MAX_WILDCARD_NAMES} folder or entry names. Name more of the folders, or use "**" for any number of them.`
  }
  return undefined
}

const MAX_QUOTED_RULE_LENGTH = 80

/** A rule's path in quotes, on one line and cut short enough to read in a message. */
export const quoteRulePath = (rulePath: string): string =>
  JSON.stringify(
    rulePath.length > MAX_QUOTED_RULE_LENGTH
      ? `${rulePath.slice(0, MAX_QUOTED_RULE_LENGTH)}…`
      : rulePath,
  )
