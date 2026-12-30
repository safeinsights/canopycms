import { describe, it, expect } from 'vitest'
import { parsePermissionPath, permissionRuleProblem, quoteRulePath } from './validation'

describe('authorization validation', () => {
  describe('parsePermissionPath', () => {
    it('returns typed PermissionPath for valid paths', () => {
      const result = parsePermissionPath('content/posts')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.path).toBe('content/posts')
      }
    })

    it('accepts various valid permission paths', () => {
      const validPaths = [
        'content',
        'content/posts',
        'content/posts/published',
        'content/settings/config',
        'assets/images',
      ]
      validPaths.forEach((path) => {
        const result = parsePermissionPath(path)
        expect(result.ok).toBe(true)
      })
    })

    it('rejects empty paths', () => {
      const result = parsePermissionPath('')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('required')
      }
    })

    it('rejects paths with traversal sequences', () => {
      const result = parsePermissionPath('content/../admin')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })

    it('rejects paths with double-dot at start', () => {
      const result = parsePermissionPath('../content')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })

    it('rejects paths with double-dot at end', () => {
      const result = parsePermissionPath('content/..')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })

    it('rejects paths starting with slash', () => {
      const result = parsePermissionPath('/content/posts')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('start')
      }
    })

    it('rejects paths ending with slash', () => {
      const result = parsePermissionPath('content/posts/')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('end')
      }
    })

    it('rejects paths with consecutive slashes', () => {
      const result = parsePermissionPath('content//posts')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('consecutive')
      }
    })

    it('normalizes backslashes to forward slashes', () => {
      const result = parsePermissionPath('content\\posts')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.path).toBe('content/posts')
      }
    })

    it('prevents bypass via backslashes with traversal', () => {
      const result = parsePermissionPath('content\\..\\admin')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })
  })

  describe('permissionRuleProblem', () => {
    it.each([
      'content/about',
      'content/hr/**',
      '**/private/**',
      'content/*/draft-*',
      'content/posts/*-*-draft',
      'content/posts/2026-*/*-draft/*-*',
      'content/docs/v1.2',
      'content/docs/a+b',
      'content/docs/plan (old)',
      'content/docs/page-?',
      'content/docs/[a-c]*',
      'content/docs/[a-c][0-9]/**',
      `content/${'*/'.repeat(5)}**`,
      `content/${'a'.repeat(1024 - 'content/'.length)}`,
    ])('accepts %s', (rule) => {
      expect(permissionRuleProblem(rule)).toBeUndefined()
    })

    it.each([
      [
        'a rule over the length limit',
        `content/${'a'.repeat(1025 - 'content/'.length)}`,
        'Shorten',
      ],
      ['a rule far over the length limit', 'a'.repeat(65_600), 'Shorten'],
      ['alternatives in braces', 'content/{hr,legal}/**', 'one rule for each path'],
      ['a numeric range', 'content/{1..9}/**', 'one rule for each path'],
      ['an unclosed brace', 'content/{hr', 'one rule for each path'],
      ['an extglob +()', 'content/+(a|b)/x', 'one rule for each path'],
      ['an extglob *()', 'content/*(a|b)/x', 'one rule for each path'],
      ['an extglob ?()', 'content/?(a|b)/x', 'one rule for each path'],
      ['an extglob @()', 'content/@(a|b)/x', 'one rule for each path'],
      ['an extglob !()', 'content/!(a|b)/x', 'one rule for each path'],
      ['a named character class', 'content/[[:alpha:]]-x', 'every character you need'],
      ['a named character class in a range', 'content/*[a[:digit:]]*', 'every character you need'],
      ['three * in a name', 'content/posts/*-*-*', 'folder or entry name'],
      ['three * in a middle name', 'content/*a*b*/x', 'folder or entry name'],
      ['three adjacent *', 'content/***/x', 'folder or entry name'],
      ['three [ in a name', 'content/[a][b][c]/x', 'uses "["'],
      ['wildcards in six names', 'content/?/*/[a]/?/*/[a]', 'more than 5 folder'],
      ['three **', 'content/**/hr/**/2026/**', 'Name more of the folders'],
    ])('refuses %s', (_name, rule, remedy) => {
      expect(permissionRuleProblem(rule)).toContain(remedy)
    })
  })

  it('quotes a rule on one short line', () => {
    expect(quoteRulePath('content/hr/**')).toBe('"content/hr/**"')
    expect(quoteRulePath('a'.repeat(5000)).length).toBeLessThan(100)
    expect(quoteRulePath('content/{a\n[ERROR] b')).not.toContain('\n')
  })
})
