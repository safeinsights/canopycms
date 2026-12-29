import { describe, expect, it } from 'vitest'

import type { EntrySchema } from '../../config'
import { renderMdx } from '../../mdx'
import { findMarkdownSafetyIssues, findUnsafeMarkdown, splitByStored } from '../markdown-safety'
import { preserveMarkdownSource } from '../../utils/markdown-body-splice'
import { parseMarkdownBody } from '../../utils/markdown-parse'
import { assertReadable } from '../mdx-limits'

const table = (rows: number, columns: number) => {
  const line = (cell: string) => `|${`${cell}|`.repeat(columns)}\n`
  return line('a') + line('-') + line('b').repeat(rows)
}

/** Label, body, what the refusal says, and the dialects that refuse it. */
const TOO_MUCH: Array<[string, string, RegExp, Array<'md' | 'mdx'>]> = [
  ['a long body', 'words and\n\n'.repeat(10_000), /longer than 100,000 characters/, ['md', 'mdx']],
  ['a long line', `a\n\n${'word '.repeat(1_000)}`, /line 3 is too long/, ['md', 'mdx']],
  ['punctuation in a row', `http://a.b/${'!'.repeat(600)}a`, /too much punctuation/, ['md', 'mdx']],
  ['a long block', `${'word '.repeat(100)}\n`.repeat(50), /up to line 40 is/, ['md', 'mdx']],
  ['emphasis that never closes', '*a_ \n'.repeat(1_500), /up to line 834 is/, ['md', 'mdx']],
  [
    'brackets that never open',
    `${'a]'.repeat(40)}\n`.repeat(90),
    /without a blank line/,
    ['md', 'mdx'],
  ],
  ['code that never ends', `${'``,\\'.repeat(40)}\n`.repeat(90), /without a blank/, ['md', 'mdx']],
  [
    'comments that never end',
    `${'a<!--'.repeat(40)}\n`.repeat(90),
    /without a blank/,
    ['md', 'mdx'],
  ],
  ['lines with no blank one', 'a\n'.repeat(3_000), /up to line 2501 is/, ['md', 'mdx']],
  ['rows', `${table(400, 6)}\n`.repeat(5), /too many table cells/, ['md', 'mdx']],
  ['quotes in one line', `${'>'.repeat(60)} a`, /line 1 is too deeply nested/, ['md', 'mdx']],
  ['lists in one line', '- 1. + * '.repeat(20) + 'a', /too deeply nested/, ['md', 'mdx']],
  ['list items', `${'- a\n'.repeat(1_000)}\n`.repeat(11), /too many list items/, ['md', 'mdx']],
  [
    'braces in a string',
    `{"${'a}'.repeat(1_900)}"}\n\n`.repeat(12),
    /values are too long/,
    ['mdx'],
  ],
  [
    'braces with no end',
    `<A b={"${'a} '.repeat(1_300)}\n`.repeat(5),
    /values are too long/,
    ['mdx'],
  ],
  ['a value of many lines', `{[${'1,\n\n'.repeat(3_000)}]}`, /values are too long/, ['mdx']],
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
    ['a long list', '- An item with **bold** text\n'.repeat(400)],
    ['a list of a thousand plain items', '- An item\n'.repeat(1_000)],
    ['a large table', table(400, 10)],
    ['an aligned table of wide cells', `| a |\n|${'-'.repeat(900)}|\n| ${'b '.repeat(450)}|`],
    ['a rule and a border', `${'-'.repeat(200)}\n\n+${'-'.repeat(200)}+`],
    ['a wide code comment', `\`\`\`\n${'#'.repeat(200)}\n\`\`\``],
    ['a long code block', `\`\`\`js\n${'const a = { b: [1, 2] }\n'.repeat(600)}\`\`\``],
    ['a value of many objects', `<A rows={[${'{ name: "a", size: 3 },\n'.repeat(400)}]} />`],
    ['lines ended as on Windows', 'A line.\r\n\r\n'.repeat(3_000)],
  ])('is not %s', (_label, body) => {
    expect(findUnsafeMarkdown(body, 'mdx')).toEqual([])
    expect(renderMdx(body, { components: { A: () => null } }).issues).toEqual([])
  })

  it('counts any line ending as one', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      expect(() => assertReadable(`a${end}`.repeat(2_400))).not.toThrow()
      expect(() => assertReadable(`a${end}`.repeat(2_600))).toThrow(/line 2501/)
      expect(() =>
        assertReadable(`a${end}`.repeat(2_400) + end + `a${end}`.repeat(500)),
      ).not.toThrow()
    }
  })

  it('keeps a stored field saved unchanged, so the rest of its entry can change', () => {
    const schema: EntrySchema = [{ name: 'notes', type: 'mdx' }]
    const find = (notes: string) => findMarkdownSafetyIssues(schema, 'json', { notes })
    const stored = 'word '.repeat(1_000)
    expect(splitByStored(find(stored), find(stored))).toMatchObject({
      refused: [],
      kept: [{ fieldPath: 'notes' }],
    })
    expect(splitByStored(find(`${stored}!`), find(stored)).refused).toHaveLength(1)
  })
})

describe('what one entry may hold in all', () => {
  const schema: EntrySchema = [{ name: 'notes', type: 'mdx', list: true }]
  const find = (notes: string[]) => findMarkdownSafetyIssues(schema, 'json', { notes })

  it('is bounded, however many fields hold it', () => {
    const page = 'A sentence of plain text.\n\n'.repeat(2_300)
    expect(find([page, page, page])).toEqual([])
    const [finding, ...rest] = find([page, page, page, page])
    expect(rest).toEqual([])
    expect(finding).toMatchObject({ fieldPath: 'notes[3]' })
    expect(finding?.issues[0]?.message).toMatch(/entry holds more than 200,000 characters/)
  })

  it('bounds the values read in all of them together', () => {
    const braces = `{"${'a}'.repeat(1_900)}"}`
    expect(find([braces])).toEqual([])
    const started = performance.now()
    const found = find(Array<string>(40).fill(braces))
    expect(found.length).toBeGreaterThan(20)
    expect(performance.now() - started).toBeLessThan(6_000)
  })
})

describe('a stored body that nobody has checked', () => {
  const braces = `{"${'a}'.repeat(1_900)}"}\n\n`.repeat(20)

  it.each(['md', 'mdx'] as const)('is not parsed to splice an edit into it, in %s', (format) => {
    const started = performance.now()
    expect(parseMarkdownBody('word '.repeat(1_000), format)).toBeUndefined()
    expect(preserveMarkdownSource(braces, 'Short', format).trim()).toBe('Short')
    expect(performance.now() - started).toBeLessThan(4_000)
  })

  it('still has its import and export read as whole statements', () => {
    const tree = parseMarkdownBody('export const a = [\n1,\n\n2\n]\n\nText', 'mdx')
    expect(tree?.children.map((node) => node.type)).toEqual(['mdxjsEsm', 'paragraph'])
    expect(
      parseMarkdownBody(`export const a = [\n${'1,\n\n'.repeat(9_000)}]`, 'mdx'),
    ).toBeUndefined()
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
