import { describe, it, expect } from 'vitest'
import {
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
  exactBranchName,
  exactBranchSegment,
  isExactBranchForm,
} from './validation'

describe('path validation utilities', () => {
  describe('isValidContentId', () => {
    it('returns true for valid 12-char Base58 IDs', () => {
      expect(isValidContentId('abc123def456')).toBe(true)
      expect(isValidContentId('XYZabc123def')).toBe(true)
      expect(isValidContentId('vh2WdhwAFiSL')).toBe(true)
    })

    it('returns false for IDs with wrong length', () => {
      expect(isValidContentId('abc')).toBe(false)
      expect(isValidContentId('abc123def4567890')).toBe(false)
      expect(isValidContentId('')).toBe(false)
    })

    it('returns false for IDs with invalid characters', () => {
      // 0, O, I, l are excluded from Base58
      expect(isValidContentId('0abc23def456')).toBe(false)
      expect(isValidContentId('Oabc23def456')).toBe(false)
      expect(isValidContentId('Iabc23def456')).toBe(false)
      expect(isValidContentId('labc23def456')).toBe(false)
      // Special characters
      expect(isValidContentId('abc-23def456')).toBe(false)
      expect(isValidContentId('abc_23def456')).toBe(false)
    })
  })

  describe('hasEmbeddedContentId', () => {
    it('detects content ID in entry filenames', () => {
      expect(hasEmbeddedContentId('post.hello-world.vh2WdhwAFiSL.json')).toBe(true)
      expect(hasEmbeddedContentId('post.hello-world.abc123def456.mdx')).toBe(true)
      expect(hasEmbeddedContentId('home.XYZabc123def.json')).toBe(true)
    })

    it('detects content ID in collection directory names', () => {
      expect(hasEmbeddedContentId('posts.vh2WdhwAFiSL')).toBe(true)
      expect(hasEmbeddedContentId('blog.abc123def456')).toBe(true)
    })

    it('returns false for segments without content IDs', () => {
      expect(hasEmbeddedContentId('posts')).toBe(false)
      expect(hasEmbeddedContentId('hello-world')).toBe(false)
      expect(hasEmbeddedContentId('my-post.json')).toBe(false)
      expect(hasEmbeddedContentId('content')).toBe(false)
    })

    it('returns false for IDs with wrong length', () => {
      expect(hasEmbeddedContentId('post.hello.abc123.json')).toBe(false) // 6 chars
      expect(hasEmbeddedContentId('posts.abc')).toBe(false)
    })
  })

  describe('looksLikePhysicalPath', () => {
    it('identifies physical paths with embedded IDs', () => {
      expect(looksLikePhysicalPath('content/posts.vh2WdhwAFiSL/post.hello.abc123def456.json')).toBe(
        true,
      )
      expect(looksLikePhysicalPath('posts/post.hello.abc123def456.json')).toBe(true)
      expect(looksLikePhysicalPath('home.XYZabc123def.json')).toBe(true)
    })

    it('returns false for logical paths', () => {
      expect(looksLikePhysicalPath('content/posts/hello')).toBe(false)
      expect(looksLikePhysicalPath('posts/hello-world')).toBe(false)
      expect(looksLikePhysicalPath('posts')).toBe(false)
      expect(looksLikePhysicalPath('')).toBe(false)
    })
  })

  describe('looksLikeLogicalPath', () => {
    it('identifies logical paths without embedded IDs', () => {
      expect(looksLikeLogicalPath('content/posts/hello')).toBe(true)
      expect(looksLikeLogicalPath('posts/hello-world')).toBe(true)
      expect(looksLikeLogicalPath('posts')).toBe(true)
      expect(looksLikeLogicalPath('blog/posts/my-article')).toBe(true)
    })

    it('returns false for physical paths', () => {
      expect(looksLikeLogicalPath('posts.vh2WdhwAFiSL')).toBe(false)
      expect(looksLikeLogicalPath('post.hello.abc123def456.json')).toBe(false)
    })
  })

  describe('parseLogicalPath', () => {
    it('returns typed LogicalPath for valid logical paths', () => {
      const result = parseLogicalPath('posts/hello')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.path).toBe('posts/hello')
      }
    })

    it('rejects empty paths', () => {
      const result = parseLogicalPath('')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('required')
      }
    })

    it('bounds the length of a path and of each name in it', () => {
      const name = 'a'.repeat(255)
      const longest = `${name}/${name}/${name}/${name}/`
      expect(longest).toHaveLength(1024)
      expect(parseLogicalPath(longest)).toEqual({ ok: true, path: longest })
      expect(parseLogicalPath(`${longest}b`)).toMatchObject({
        ok: false,
        error: expect.stringContaining('max 1024'),
      })
      for (const path of [`posts/${name}b`, `${name}b/posts`, `posts\\${name}b`]) {
        expect(parseLogicalPath(path)).toMatchObject({
          ok: false,
          error: expect.stringContaining('max 255'),
        })
      }
    })

    it('rejects paths with traversal sequences', () => {
      const result = parseLogicalPath('posts/../admin')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })

    it('rejects physical paths', () => {
      const result = parseLogicalPath('posts.vh2WdhwAFiSL/post.hello.abc123def456.json')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('physical path')
      }
    })

    it('normalizes backslashes to forward slashes', () => {
      const result = parseLogicalPath('content\\posts\\hello')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.path).toBe('content/posts/hello')
      }
    })

    it('rejects backslash-encoded traversal sequences', () => {
      const result = parseLogicalPath('content\\..\\admin')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })
  })

  describe('parsePhysicalPath', () => {
    it('returns typed PhysicalPath for valid physical paths', () => {
      const result = parsePhysicalPath('post.hello.abc123def456.json')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.path).toBe('post.hello.abc123def456.json')
      }
    })

    it('rejects empty paths', () => {
      const result = parsePhysicalPath('')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('required')
      }
    })

    it('rejects paths with traversal sequences', () => {
      const result = parsePhysicalPath('../post.hello.abc123def456.json')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })

    it('rejects logical paths', () => {
      const result = parsePhysicalPath('posts/hello')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('logical path')
      }
    })

    it('rejects backslash traversal', () => {
      const result = parsePhysicalPath('content\\..\\.sensitive.abc123def456.json')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('traversal')
      }
    })

    it('normalizes backslashes to forward slashes', () => {
      const result = parsePhysicalPath('content\\posts\\post.hello.abc123def456.json')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.path).toBe('content/posts/post.hello.abc123def456.json')
      }
    })
  })

  describe('parseContentId', () => {
    it('returns typed ContentId for valid IDs', () => {
      const result = parseContentId('vh2WdhwAFiSL')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.id).toBe('vh2WdhwAFiSL')
      }
    })

    it('accepts various valid Base58 IDs', () => {
      const validIds = ['abc123def456', 'XYZabc123def', 'vh2WdhwAFiSL', '123456789ABC']
      validIds.forEach((id) => {
        const result = parseContentId(id)
        expect(result.ok).toBe(true)
      })
    })

    it('rejects empty or invalid IDs', () => {
      const result = parseContentId('')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('required')
      }
    })

    it('rejects IDs with wrong length', () => {
      const result = parseContentId('abc123')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('12 Base58 characters')
      }
    })

    it('rejects IDs with invalid Base58 characters', () => {
      // 0, O, I, l are excluded from Base58
      const invalidIds = ['0abc23def456', 'Oabc23def456', 'Iabc23def456', 'labc23def456']
      invalidIds.forEach((id) => {
        const result = parseContentId(id)
        expect(result.ok).toBe(false)
      })
    })

    it('rejects IDs with special characters', () => {
      const result = parseContentId('abc-23def456')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('12 Base58 characters')
      }
    })
  })

  describe('parseBranchName', () => {
    it('returns typed BranchName for valid branch names', () => {
      const result = parseBranchName('main')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.name).toBe('main')
      }
    })

    it('accepts various valid branch names', () => {
      const validNames = ['main', 'develop', 'feature/add-dark-mode', 'fix/bug-123', 'release/v1.0']
      validNames.forEach((name) => {
        const result = parseBranchName(name)
        expect(result.ok).toBe(true)
      })
    })

    it('rejects empty branch names', () => {
      const result = parseBranchName('')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('required')
      }
    })

    it('rejects branch names with double dots', () => {
      const result = parseBranchName('feature..bug')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('".."')
      }
    })

    it('rejects branch names starting or ending with slash', () => {
      let result = parseBranchName('/feature')
      expect(result.ok).toBe(false)

      result = parseBranchName('feature/')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('slash')
      }
    })

    it('rejects branch names with spaces', () => {
      const result = parseBranchName('my branch')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('space')
      }
    })

    it('rejects branch names starting or ending with dot', () => {
      let result = parseBranchName('.feature')
      expect(result.ok).toBe(false)

      result = parseBranchName('feature.')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('dot')
      }
    })

    it('rejects branch names with @{', () => {
      const result = parseBranchName('feature@{tag}')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('@{')
      }
    })

    it('rejects branch names with double slashes', () => {
      const result = parseBranchName('feature//bug')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('slash')
      }
    })

    it('rejects branch names ending with .lock', () => {
      const result = parseBranchName('feature.lock')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('.lock')
      }
    })

    it('rejects branch names with git-forbidden characters', () => {
      const forbidden = ['feat~1', 'feat^2', 'feat:bar', 'feat?x', 'feat*x', 'feat[0]', 'feat\\bar']
      forbidden.forEach((name) => {
        const result = parseBranchName(name)
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.error).toContain('invalid characters')
        }
      })
    })

    it('rejects branch names with control characters', () => {
      const result = parseBranchName('feat\x01bar')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('invalid characters')
      }
    })

    it('rejects branch names exceeding max length', () => {
      const result = parseBranchName('a'.repeat(251))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('too long')
      }
    })

    it('measures a name in the exact form by the name it decodes to', () => {
      const longest = `${'a/'.repeat(124)}ab`
      expect(longest).toHaveLength(250)
      expect(parseBranchName(exactBranchSegment(longest)).ok).toBe(true)
      expect(parseBranchName(exactBranchSegment(`${longest}c`)).ok).toBe(false)
      expect(exactBranchName(exactBranchSegment(`${longest}c`))).toBeNull()
    })

    it('accepts a well-formed exact form, and nothing else holding "~"', () => {
      for (const param of ['~spring', '~canopycms~prod~spring', '~feature~x']) {
        expect(parseBranchName(param)).toEqual({ ok: true, name: param })
      }
      for (const param of ['~', '~~spring', '~spring~', '~a~~b', '~a/b', '~-x', '~a..b', 'a~b']) {
        expect(parseBranchName(param).ok).toBe(false)
      }
    })

    it('accepts branch names at max length', () => {
      const result = parseBranchName('a'.repeat(250))
      expect(result.ok).toBe(true)
    })

    it('rejects branch names starting with a hyphen', () => {
      const leadingHyphen = ['-foo', '--output=x', '-B', '-']
      leadingHyphen.forEach((name) => {
        const result = parseBranchName(name)
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.error).toContain('start with "-"')
        }
      })
    })

    it('accepts branch names that merely contain a hyphen', () => {
      const validNames = ['my-branch', 'feature/foo-bar', 'a-b-c']
      validNames.forEach((name) => {
        const result = parseBranchName(name)
        expect(result.ok).toBe(true)
      })
    })

    it('rejects bare reserved refs "HEAD" and "@"', () => {
      let result = parseBranchName('HEAD')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('HEAD')
      }

      result = parseBranchName('@')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('@')
      }
    })

    it('accepts branch names that merely contain HEAD as a substring', () => {
      const validNames = ['HEADer', 'release-HEAD', 'my-@-branch']
      validNames.forEach((name) => {
        const result = parseBranchName(name)
        expect(result.ok).toBe(true)
      })
    })
  })

  describe('parseSlug', () => {
    it('returns typed Slug for valid slugs', () => {
      const result = parseSlug('my-first-post')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.slug).toBe('my-first-post')
      }
    })

    it('accepts various valid slugs', () => {
      const validSlugs = [
        'hello',
        'hello-world',
        'my-first-post',
        'post123',
        '2023-update',
        'posts',
        'blog-posts',
        'api-docs',
        '2023-articles',
      ]
      validSlugs.forEach((slug) => {
        const result = parseSlug(slug)
        expect(result.ok).toBe(true)
      })
    })

    it('rejects empty slugs', () => {
      const result = parseSlug('')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('required')
      }
    })

    it('rejects slugs with path separators', () => {
      let result = parseSlug('posts/hello')
      expect(result.ok).toBe(false)

      result = parseSlug('posts\\hello')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('separator')
      }
    })

    it('rejects slugs not starting with alphanumeric', () => {
      const result = parseSlug('-hello')
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('start with a letter or number')
      }
    })

    it('normalizes mixed-case slugs to lowercase', () => {
      const result = parseSlug('Hello-World')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.slug).toBe('hello-world')
      }
    })

    it('normalizes fully uppercase slugs to lowercase', () => {
      const result = parseSlug('HELLO')
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.slug).toBe('hello')
      }
    })

    it('rejects slugs with special characters', () => {
      const invalidSlugs = ['hello_world', 'hello.world', 'hello world', 'hello@world']
      invalidSlugs.forEach((slug) => {
        const result = parseSlug(slug)
        expect(result.ok).toBe(false)
      })
    })

    it('accepts slugs at exactly 64 characters', () => {
      const slug64 = 'a'.repeat(64)
      const result = parseSlug(slug64)
      expect(result.ok).toBe(true)
    })

    it('rejects slugs longer than 64 characters', () => {
      const longSlug = 'a'.repeat(65)
      const result = parseSlug(longSlug)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('too long')
      }
    })
  })
})

describe('the exact branch form', () => {
  it.each([
    ['canopycms/prod/spring', '~canopycms~prod~spring'],
    ['spring', '~spring'],
    ['release/v2.0', '~release~v2.0'],
  ])('writes %s as %s, and reads it back', (fullName, exact) => {
    expect(exactBranchSegment(fullName)).toBe(exact)
    expect(exactBranchName(exact)).toBe(fullName)
    expect(isExactBranchForm(exact)).toBe(true)
  })

  it('carries no character encodeURIComponent changes', () => {
    const exact = exactBranchSegment('canopycms/prod/spring')
    expect(encodeURIComponent(exact)).toBe(exact)
    expect(decodeURIComponent(exact)).toBe(exact)
  })

  it.each([
    ['a name that does not start with "~"', 'spring'],
    ['a full name with "/"', 'canopycms/prod/spring'],
    ['an empty name', '~'],
    ['an empty first part ("~~")', '~~spring'],
    ['an empty part inside', '~canopycms~~spring'],
    ['an empty last part', '~spring~'],
    ['a "/" inside the form', '~canopycms/prod~spring'],
    ['a name git refuses', '~a..b'],
    ['a name with a leading "-"', '~-x'],
    ['a name ending ".lock"', '~x.lock'],
    ['a name too long', exactBranchSegment('a'.repeat(251))],
  ])('reads no name from %s', (_label, param) => {
    expect(exactBranchName(param)).toBeNull()
  })

  it('refuses "~" in a branch\'s own name, so no ref is in the exact form', () => {
    expect(parseBranchRef('~spring').ok).toBe(false)
    expect(parseBranchRef('a~b').ok).toBe(false)
    expect(parseBranchRef('canopycms/prod/spring').ok).toBe(true)
  })
})

describe('parseCreatedBranchName', () => {
  it.each([
    ['spring', '', 'spring'],
    ['feature/x', 'canopycms/prod/', 'feature-x'],
    ['Spring-Update', 'canopycms/prod/', 'Spring-Update'],
    // Sanitizing can leave a leading '-' or '.', which the short name drops.
    ['@spring', 'canopycms/prod/', 'spring'],
    ['@.spring', 'canopycms/prod/', 'spring'],
    ['canopycms', 'canopycms/prod/', 'canopycms'],
    ['a_', 'canopycms/prod/', 'a_'],
    ['_1', '', '_1'],
    ['a'.repeat(235), 'canopycms/prod/', 'a'.repeat(235)],
  ])('creates %s in %j as the short name %s', (typed, namespace, shortName) => {
    expect(parseCreatedBranchName(typed, namespace)).toEqual({
      ok: true,
      name: `${namespace}${shortName}`,
      shortName,
    })
  })

  it.each([
    ['a typed name git refuses', 'a..b', '', /cannot contain "\.\."/],
    ['a typed exact form', '~spring', 'canopycms/prod/', /invalid characters/],
    [
      'a name the namespace makes too long',
      'a'.repeat(236),
      'canopycms/prod/',
      /too long \(max 235 characters\)/,
    ],
    [
      'a name typed with the namespace',
      'canopycms/prod/x',
      'canopycms/prod/',
      /without "canopycms\/prod\/"/,
    ],
    ['a name with no letter or digit', '日本', '', /at least one letter \(a–z\) or digit/],
    ['punctuation only', '%%', 'canopycms/prod/', /at least one letter \(a–z\) or digit/],
    ['an underscore alone', '_', '', /at least one letter \(a–z\) or digit/],
    ['underscores only', '__', 'canopycms/prod/', /at least one letter \(a–z\) or digit/],
    [
      'an underscore after a character that sanitizes away',
      '@_',
      '',
      /at least one letter \(a–z\) or digit/,
    ],
  ])('refuses %s', (_label, typed, namespace, why) => {
    const result = parseCreatedBranchName(typed, namespace)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toMatch(why)
  })
})
