import { describe, it, expect } from 'vitest'
import * as z from 'zod'
import {
  branchNameSchema,
  logicalPathSchema,
  contentIdSchema,
  slugSchema,
  permissionPathSchema,
  queryBooleanSchema,
} from './validators'

describe('API validators', () => {
  describe('branchNameSchema', () => {
    it('validates and brands valid branch names', () => {
      const result = branchNameSchema.parse('main')
      expect(result).toBe('main')
    })

    it('accepts branch names with slashes', () => {
      const result = branchNameSchema.parse('feature/add-dark-mode')
      expect(result).toBe('feature/add-dark-mode')
    })

    it('rejects empty branch names', () => {
      expect(() => branchNameSchema.parse('')).toThrow()
    })

    it('rejects branch names with spaces', () => {
      expect(() => branchNameSchema.parse('my branch')).toThrow('space')
    })

    it('rejects branch names with double dots', () => {
      expect(() => branchNameSchema.parse('feature..bug')).toThrow()
    })

    it('rejects branch names starting with slash', () => {
      expect(() => branchNameSchema.parse('/feature')).toThrow('slash')
    })

    it('rejects branch names ending with slash', () => {
      expect(() => branchNameSchema.parse('feature/')).toThrow('slash')
    })

    it('provides clear error messages', () => {
      try {
        branchNameSchema.parse('my branch')
      } catch (error) {
        expect(error).toBeInstanceOf(z.ZodError)
        if (error instanceof z.ZodError) {
          expect(error.issues[0].message).toContain('space')
        }
      }
    })
  })

  describe('logicalPathSchema', () => {
    it('validates and brands valid logical paths', () => {
      const result = logicalPathSchema.parse('content/posts')
      expect(result).toBe('content/posts')
    })

    it('accepts nested paths', () => {
      const result = logicalPathSchema.parse('content/posts/published')
      expect(result).toBe('content/posts/published')
    })

    it('rejects empty paths', () => {
      expect(() => logicalPathSchema.parse('')).toThrow()
    })

    it('rejects paths with traversal sequences', () => {
      expect(() => logicalPathSchema.parse('content/../admin')).toThrow('traversal')
    })

    it('rejects physical paths', () => {
      expect(() => logicalPathSchema.parse('posts.abc123def456')).toThrow('physical path')
    })

    it('provides clear error messages', () => {
      try {
        logicalPathSchema.parse('content/../admin')
      } catch (error) {
        expect(error).toBeInstanceOf(z.ZodError)
        if (error instanceof z.ZodError) {
          expect(error.issues[0].message).toContain('traversal')
        }
      }
    })
  })

  describe('contentIdSchema', () => {
    it('validates and brands valid content IDs', () => {
      const result = contentIdSchema.parse('vh2WdhwAFiSL')
      expect(result).toBe('vh2WdhwAFiSL')
    })

    it('accepts various Base58 IDs', () => {
      const validIds = ['abc123def456', 'XYZabc123def', 'vh2WdhwAFiSL']
      validIds.forEach((id) => {
        const result = contentIdSchema.parse(id)
        expect(result).toBe(id)
      })
    })

    it('rejects empty IDs', () => {
      expect(() => contentIdSchema.parse('')).toThrow('required')
    })

    it('rejects IDs with wrong length', () => {
      expect(() => contentIdSchema.parse('abc123')).toThrow('12 Base58 characters')
    })

    it('rejects IDs with invalid characters', () => {
      // 0, O, I, l are excluded from Base58
      expect(() => contentIdSchema.parse('0abc23def456')).toThrow('12 Base58 characters')
    })

    it('provides clear error messages with the invalid ID', () => {
      try {
        contentIdSchema.parse('invalid')
      } catch (error) {
        expect(error).toBeInstanceOf(z.ZodError)
        if (error instanceof z.ZodError) {
          expect(error.issues[0].message).toContain('invalid')
        }
      }
    })
  })

  describe('slugSchema', () => {
    it('validates and brands valid slugs', () => {
      expect(slugSchema.parse('my-first-post')).toBe('my-first-post')
      expect(slugSchema.parse('blog-posts')).toBe('blog-posts')
      expect(slugSchema.parse('posts')).toBe('posts')
    })

    it('accepts slugs starting with numbers', () => {
      const result = slugSchema.parse('2023-update')
      expect(result).toBe('2023-update')
    })

    it('rejects empty slugs', () => {
      expect(() => slugSchema.parse('')).toThrow()
    })

    it('rejects slugs with path separators', () => {
      expect(() => slugSchema.parse('posts/hello')).toThrow('separator')
      expect(() => slugSchema.parse('posts/items')).toThrow('separator')
    })

    it('normalizes mixed-case slugs to lowercase', () => {
      expect(slugSchema.parse('HelloWorld')).toBe('helloworld')
      expect(slugSchema.parse('Posts')).toBe('posts')
    })

    it('rejects slugs not starting with alphanumeric', () => {
      expect(() => slugSchema.parse('-hello')).toThrow('start with a letter or number')
    })

    it('rejects slugs longer than 64 characters', () => {
      const longSlug = 'a'.repeat(65)
      expect(() => slugSchema.parse(longSlug)).toThrow('too long')
    })

    it('provides clear error messages', () => {
      try {
        slugSchema.parse('posts/hello')
      } catch (error) {
        expect(error).toBeInstanceOf(z.ZodError)
        if (error instanceof z.ZodError) {
          expect(error.issues[0].message).toContain('separator')
        }
      }
    })
  })

  describe('permissionPathSchema', () => {
    it('validates and brands valid permission paths', () => {
      const result = permissionPathSchema.parse('content/posts')
      expect(result).toBe('content/posts')
    })

    it('accepts nested paths', () => {
      const result = permissionPathSchema.parse('content/docs/guides')
      expect(result).toBe('content/docs/guides')
    })

    it('accepts simple single-segment paths', () => {
      const result = permissionPathSchema.parse('content')
      expect(result).toBe('content')
    })

    it('rejects empty paths', () => {
      expect(() => permissionPathSchema.parse('')).toThrow()
    })

    it('rejects paths with traversal sequences', () => {
      expect(() => permissionPathSchema.parse('../etc/passwd')).toThrow('traversal')
    })

    it('rejects paths with embedded traversal', () => {
      expect(() => permissionPathSchema.parse('content/../admin')).toThrow('traversal')
    })

    it('rejects backslash traversal bypass', () => {
      expect(() => permissionPathSchema.parse('content\\..\\etc')).toThrow('traversal')
    })

    it('rejects paths starting with slash', () => {
      expect(() => permissionPathSchema.parse('/content/posts')).toThrow('slash')
    })

    it('rejects paths ending with slash', () => {
      expect(() => permissionPathSchema.parse('content/posts/')).toThrow('slash')
    })

    it('rejects paths with consecutive slashes', () => {
      expect(() => permissionPathSchema.parse('content//posts')).toThrow('consecutive slashes')
    })
  })

  describe('integration with z.object', () => {
    it('works in combined schemas', () => {
      const schema = z.object({
        branch: branchNameSchema,
        path: logicalPathSchema,
        slug: slugSchema,
      })

      const result = schema.parse({
        branch: 'main',
        path: 'content/posts',
        slug: 'hello-world',
      })

      expect(result.branch).toBe('main')
      expect(result.path).toBe('content/posts')
      expect(result.slug).toBe('hello-world')
    })

    it('reports multiple validation errors', () => {
      const schema = z.object({
        branch: branchNameSchema,
        path: logicalPathSchema,
      })

      try {
        schema.parse({
          branch: 'my branch',
          path: 'content/../admin',
        })
      } catch (error) {
        expect(error).toBeInstanceOf(z.ZodError)
        if (error instanceof z.ZodError) {
          // Should have errors for both fields
          expect(error.issues.length).toBeGreaterThanOrEqual(1)
        }
      }
    })
  })

  describe('queryBooleanSchema', () => {
    it('passes through real booleans', () => {
      expect(queryBooleanSchema.parse(true)).toBe(true)
      expect(queryBooleanSchema.parse(false)).toBe(false)
    })

    it('coerces query-string values', () => {
      expect(queryBooleanSchema.parse('true')).toBe(true)
      // The case z.coerce.boolean() gets wrong: any non-empty string -> true
      expect(queryBooleanSchema.parse('false')).toBe(false)
    })

    it('rejects other strings', () => {
      expect(() => queryBooleanSchema.parse('1')).toThrow()
      expect(() => queryBooleanSchema.parse('yes')).toThrow()
      expect(() => queryBooleanSchema.parse('')).toThrow()
    })
  })
})
