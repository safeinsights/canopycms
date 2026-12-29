import { describe, expect, it } from 'vitest'

import type { EntrySchema } from '../../config'
import { renderMdx } from '../../mdx'
import { findMarkdownSafetyIssues, findUnsafeMarkdown, splitByStored } from '../markdown-safety'
import { assertReadable } from '../mdx-limits'

const table = (rows: number, columns: number) => {
  const line = (cell: string) => `|${`${cell}|`.repeat(columns)}\n`
  return line('a') + line('-') + line('b').repeat(rows)
}

/** Label, body, what the refusal says, and the dialects that refuse it. */
const TOO_MUCH: Array<[string, string, RegExp, Array<'md' | 'mdx'>]> = [
  ['a long body', 'word '.repeat(20_001), /longer than 100,000 characters/, ['md', 'mdx']],
  ['emphasis that never closes', '*a_ '.repeat(1_500), /at line 1 is too long/, ['md', 'mdx']],
  ['brackets', `a\n\n${']'.repeat(3_000)}`, /at line 3 is too long/, ['md', 'mdx']],
  ['addresses', 'a.'.repeat(3_000), /too long/, ['md', 'mdx']],
  ['lines with no blank one', 'a\n'.repeat(3_000), /at line 2001 is too long/, ['md', 'mdx']],
  ['rows', table(1_900, 6), /too many cells/, ['md', 'mdx']],
  ['columns', table(1, 6_000), /too many cells/, ['md', 'mdx']],
  ['quotes in one line', `${'>'.repeat(60)} a`, /line 1 is too deeply nested/, ['md', 'mdx']],
  ['lists in one line', '- 1. + * '.repeat(20) + 'a', /too deeply nested/, ['md', 'mdx']],
  ['list items', `${'- a\n'.repeat(1_000)}\n`.repeat(11), /too many list items/, ['md', 'mdx']],
  ['braces in a string', `{"${'}'.repeat(20_000)}"}`, /values are too long/, ['mdx']],
  ['braces with no end', `<A b={"${'}'.repeat(20_000)}`, /values are too long/, ['mdx']],
  [
    'many values that add up',
    `<A b={"${'}'.repeat(2_000)}"} />\n\n`.repeat(20),
    /values are too long/,
    ['mdx'],
  ],
]

const cases = TOO_MUCH.flatMap(([label, body, message, dialects]) =>
  dialects.map((dialect) => [label, dialect, body, message] as const),
)

describe('a body that would take the parser too long', () => {
  it.each(cases)('is refused for %s in %s, at once', (_label, dialect, body, message) => {
    const started = performance.now()
    const issues = findUnsafeMarkdown(body, dialect)
    expect(issues).toHaveLength(1)
    expect(issues[0]?.message).toMatch(/^This body cannot be checked: /)
    expect(issues[0]?.message).toMatch(message)
    // The slowest reads ten million characters of `{…}`; unbounded, each case takes far longer.
    expect(performance.now() - started).toBeLessThan(6_000)
  })

  it.each(TOO_MUCH)('fails to render for %s, for the same reason', (_label, body, message) => {
    const { failed, issues } = renderMdx(body, { components: { A: () => null } })
    expect(failed).toBe(true)
    expect(issues).toHaveLength(1)
    expect(issues[0]?.message).toMatch(/^This body could not be rendered: /)
    expect(issues[0]?.message).toMatch(message)
  })

  it.each([
    [
      'a long article',
      'A sentence of *plain* text, with a [link](/x). It goes on.\n\n'.repeat(1_500),
    ],
    ['a long list', '- An item with **bold** text\n'.repeat(300)],
    ['a list of a thousand plain items', '- An item\n'.repeat(1_000)],
    ['a large table', table(400, 10)],
    ['a long code block', `\`\`\`js\n${'const a = { b: [1, 2] }\n'.repeat(600)}\`\`\``],
    ['a value of many objects', `<A rows={[${'{ name: "a", size: 3 },'.repeat(400)}]} />`],
    ['lines ended as on Windows', 'A line.\r\n\r\n'.repeat(3_000)],
  ])('is not %s', (_label, body) => {
    expect(findUnsafeMarkdown(body, 'mdx')).toEqual([])
    expect(renderMdx(body, { components: { A: () => null } }).issues).toEqual([])
  })

  it('counts any line ending as one', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      expect(() => assertReadable(`a${end}`.repeat(1_900))).not.toThrow()
      expect(() => assertReadable(`a${end}`.repeat(2_100))).toThrow(/line 2001/)
      expect(() => assertReadable(`a${end}`.repeat(1_900) + end + 'a.'.repeat(500))).not.toThrow()
    }
  })

  it('keeps a stored field saved unchanged, so the rest of its entry can change', () => {
    const schema: EntrySchema = [{ name: 'notes', type: 'mdx' }]
    const find = (notes: string) => findMarkdownSafetyIssues(schema, 'json', { notes })
    const stored = 'word '.repeat(20_001)
    expect(splitByStored(find(stored), find(stored))).toMatchObject({
      refused: [],
      kept: [{ fieldPath: 'notes' }],
    })
    expect(splitByStored(find(`${stored}!`), find(stored)).refused).toHaveLength(1)
  })
})

describe('import and export', () => {
  it.each([
    ['a statement', 'import a from "b"'],
    ['one no parser accepts', 'export const a = ((('],
    ['a word that starts a line of prose', 'import duties rose last year'],
    ['one with blank lines inside', 'export const a = [\n1,\n\n2\n]'],
  ])('are refused for %s, and the rest of the body is still read', (_label, body) => {
    const issues = findUnsafeMarkdown(`${body}\n\n<script />`, 'mdx')
    expect(issues.map((issue) => issue.message)).toEqual([
      expect.stringMatching(/^import\/export/),
      expect.stringMatching(/<script>/),
    ])
    const result = renderMdx(`${body}\n\nAfter`, { components: {} })
    expect(result.failed).toBe(false)
    expect(result.issues).toHaveLength(1)
  })

  it('are refused at once where acorn would read a long one over and over', () => {
    const started = performance.now()
    const issues = findUnsafeMarkdown(`export const a = [\n${'1,\n\n'.repeat(15_000)}`, 'mdx')
    expect(issues).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(4_000)
  })
})
