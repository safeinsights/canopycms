import { describe, expect, it } from 'vitest'
import { findMarkdownSafetyIssues, type MarkdownSafetyFinding } from '../../server'
import type { EntrySchema } from '../../config'

describe('findMarkdownSafetyIssues from canopycms/server', () => {
  const fields: EntrySchema = [
    { name: 'title', type: 'string' },
    { name: 'body', type: 'mdx', isBody: true },
  ]

  it('names the field and line of an unsafe body, and passes a safe one', () => {
    const findings: MarkdownSafetyFinding[] = findMarkdownSafetyIssues(fields, 'mdx', {
      title: 'Post',
      body: 'Hello\n\n[x](javascript:alert(1))\n',
    })
    expect(findings).toHaveLength(1)
    expect(findings[0].fieldPath).toBe('body')
    expect(findings[0].issues[0].line).toBe(3)

    expect(findMarkdownSafetyIssues(fields, 'mdx', { title: 'Post', body: 'Hello' })).toEqual([])
  })

  it("applies the site's mdxAllow", () => {
    const data = { body: '<Callout>hi</Callout>\n' }
    expect(findMarkdownSafetyIssues(fields, 'mdx', data)).toEqual([])
    expect(findMarkdownSafetyIssues(fields, 'mdx', data, { components: {} })).toHaveLength(1)
  })
})
