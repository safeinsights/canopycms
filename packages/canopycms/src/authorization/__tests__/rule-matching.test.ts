import { describe, expect, it } from 'vitest'

import { checkPathAccess } from '../'
import { unsafeAsPermissionPath } from '../test-utils'
import { unsafeAsLogicalPath } from '../../paths/test-utils'

/**
 * What a stored rule covers, for the two shapes the Permission Manager writes: an entry's exact
 * path, and `<folder>/**`. These decide who can read and edit what, so a change of matching
 * library must leave every row as it is.
 */
const MATCHES: Array<[rule: string, path: string, covered: boolean]> = [
  // An entry's exact path.
  ['content/about', 'content/about', true],
  ['content/about', 'content/about-us', false],
  ['content/about', 'content/About', false],
  ['content/about', 'content/about/team', false],
  ['content/about', 'content/docs/about', false],
  ['content/docs/v1.2', 'content/docs/v1.2', true],
  ['content/docs/v1.2', 'content/docs/v1x2', false],
  ['content/docs/a+b', 'content/docs/a+b', true],
  ['content/docs/a+b', 'content/docs/aab', false],
  ['content/docs/.hidden', 'content/docs/.hidden', true],
  ['content/docs/2026-plan', 'content/docs/2026-plan', true],

  // A folder and everything under it.
  ['content/**', 'content/about', true],
  ['content/**', 'content/docs/guides/start', true],
  ['content/**', 'content', false],
  ['content/**', 'contents/about', false],
  ['content/hr/**', 'content/hr/plan', true],
  ['content/hr/**', 'content/hr/2026/q1/plan', true],
  ['content/hr/**', 'content/hr/index', true],
  ['content/hr/**', 'content/hr', false],
  ['content/hr/**', 'content/hr-archive/plan', false],
  ['content/hr/**', 'content/HR/plan', false],
  ['content/hr/**', 'content/docs/hr/plan', false],
  ['content/hr/**', 'content/hr/.draft', true],
  ['content/hr/**', 'content/hr/.drafts/plan', true],
  ['content/v1.2/**', 'content/v1x2/plan', false],
  ['content/a+b/**', 'content/a+b/plan', true],

  // What a listing asks to learn whether a new entry may be added to a collection.
  ['content/hr/**', 'content/hr/*', true],
  ['content/hr/plan', 'content/hr/*', false],
]

const covers = (rule: string, path: string): boolean =>
  checkPathAccess({
    rules: [{ path: unsafeAsPermissionPath(rule), read: { allowedUsers: ['someone-else'] } }],
    logicalPath: unsafeAsLogicalPath(path),
    user: { type: 'authenticated', userId: 'user-1', groups: [] },
    defaultAccess: 'allow',
    level: 'read',
  }).reason !== 'no_rule_match'

describe('what a permission rule covers', () => {
  it.each(MATCHES)('%s against %s: %s', (rule, path, covered) => {
    expect(covers(rule, path)).toBe(covered)
  })
})
