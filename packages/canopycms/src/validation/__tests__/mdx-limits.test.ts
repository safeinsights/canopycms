import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { gfm } from 'micromark-extension-gfm'
import { mdxjs } from 'micromark-extension-mdxjs'
import { describe, expect, it } from 'vitest'

import type { EntrySchema } from '../../config'
import { renderMdx } from '../../mdx'
import { findMarkdownSafetyIssues, findUnsafeMarkdown, splitByStored } from '../markdown-safety'
import { markdownBlocks, preserveMarkdownSource } from '../../utils/markdown-body-splice'
import { parseMarkdownBody } from '../../utils/markdown-parse'
import { assertReadable, checkingBudget, splicingBudget } from '../mdx-limits'
import { isRecord } from '../mdx-values'

/** Milliseconds, with room for a slow machine: here the slowest refusal takes about three thousand. */
const PROMPT = 25_000

const table = (rows: number, columns: number) => {
  const line = (cell: string) => `|${`${cell}|`.repeat(columns)}\n`
  return line('a') + line('-') + line('b').repeat(rows)
}

const rows = (count: number, row: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => row(i)).join('\n')

/** Label, body, what the refusal says, and the dialects that refuse it. */
const TOO_MUCH: Array<[string, string, RegExp, Array<'md' | 'mdx'>]> = [
  [
    'a long body',
    'words and\n\n'.repeat(10_000),
    /more than 100,000 characters. Split the text/,
    ['md', 'mdx'],
  ],
  [
    'a long line',
    `a\n\n${'word '.repeat(4_000)}`,
    /starts "word word.*line 3.*too long/,
    ['md', 'mdx'],
  ],
  [
    'a long block',
    `${'word '.repeat(100)}\n`.repeat(70),
    /line 1.*Split that list, table or paragraph in two/,
    ['md', 'mdx'],
  ],
  ['punctuation in a row', `http://a.b/${'!'.repeat(17_000)}a`, /starts "http:/, ['md', 'mdx']],
  ['emphasis that never closes', '*a_ '.repeat(3_000), /too much formatting/, ['md', 'mdx']],
  ['brackets that never open', `${'a]'.repeat(40)}\n`.repeat(170), /formatting/, ['md', 'mdx']],
  ['code that never ends', `${'``,\\'.repeat(40)}\n`.repeat(90), /formatting/, ['md', 'mdx']],
  ['comments that never end', `${'a<!--'.repeat(40)}\n`.repeat(170), /formatting/, ['md', 'mdx']],
  ['many blocks that add up', `[${'\\\\h'.repeat(3_500)}\n\n`.repeat(9), /too long/, ['md', 'mdx']],
  [
    'an image pasted in as text',
    `![a](data:image/png;base64,${'iVBORw0K'.repeat(4_000)})`,
    /Upload the image instead/,
    ['md', 'mdx'],
  ],
  [
    'a longer image',
    `![a](data:image/png;base64,${'iVBORw0K'.repeat(14_000)})`,
    /Upload the image instead/,
    ['md', 'mdx'],
  ],
  [
    'tables with no "|" in their rows',
    `${`a\n|-|\n${'b\n'.repeat(495)}`}\n`.repeat(15),
    /too many lines/,
    ['md', 'mdx'],
  ],
  [
    'blank lines inside a list',
    `${'- '.repeat(40)}a${'\n'.repeat(20_000)}b`,
    /too many lines/,
    ['md', 'mdx'],
  ],
  [
    'a table, which is one paragraph without GFM',
    table(0, 2) + rows(24, () => `|${'*a_ '.repeat(230)}|b|`),
    /Split that list, table or paragraph in two/,
    ['md', 'mdx'],
  ],
  ['cells', `${table(400, 6)}\n`.repeat(5), /too many lines or table cells/, ['md', 'mdx']],
  ['quotes in one line', `${'>'.repeat(60)} a`, /line 1 is too deeply nested/, ['md', 'mdx']],
  ['lists in one line', '- 1. + * '.repeat(20) + 'a', /too deeply nested/, ['md', 'mdx']],
  [
    'footnotes, each inside the last',
    '[^a]: \n\n    '.repeat(300),
    /too many footnotes/,
    ['md', 'mdx'],
  ],
  [
    'lists that go on nesting over lines',
    rows(4, (i) => `${' '.repeat(96 * i)}${'- '.repeat(48)}a`),
    /line 3 is too deeply nested/,
    ['md', 'mdx'],
  ],
  [
    'list items',
    `${'- a\n'.repeat(1_000)}\n`.repeat(11),
    /too many (?:list items|lines)/,
    ['md', 'mdx'],
  ],
  [
    'braces in a string',
    `{"${'a}'.repeat(5_000)}"}`,
    /value that starts .* too long to read\. Shorten it, or split it/,
    ['mdx'],
  ],
  [
    'braces with no end',
    `<A b={"${'a} '.repeat(4_000)}`,
    /value that starts .* too long to read/,
    ['mdx'],
  ],
  [
    'a value of many lines',
    `{[${'1,\n\n'.repeat(3_000)}]}`,
    /value that starts .* too long to read/,
    ['mdx'],
  ],
  [
    'values that add up',
    `{"${'a}'.repeat(1_000)}"}\n\n`.repeat(40),
    /value that starts .* too long to read/,
    ['mdx'],
  ],
  ['line comments with no line after', `{"${'}//'.repeat(3_000)}"}`, /value that starts/, ['mdx']],
  [
    'line comments that a block comment joins',
    `{\`${`${'//'.repeat(1_400)}/*\n\n*/`.repeat(4)}${'}'.repeat(100)}\`}`,
    /value that starts/,
    ['mdx'],
  ],
  [
    'comments looked for before any reading',
    `{\`${`${'//'.repeat(1_000)}/*\n\n*/`.repeat(43)}\`}`,
    /too many "\/\/"/,
    ['md', 'mdx'],
  ],
  [
    'comments with no end',
    `{"${'/* '.repeat(1_500)}${'}'.repeat(800)}"}`,
    /value that starts/,
    ['mdx'],
  ],
  [
    'patterns acorn reads again at each level',
    `{${`${'['.repeat(400)}a${']=1'.repeat(400)},\n`.repeat(4)}"${'}'.repeat(480)}"}`,
    /value that starts/,
    ['mdx'],
  ],
  [
    'names acorn looks up one by one',
    `{() => { let ${rows(4_000, (i) => `a${i},`).replace(/\n(?!a\d*00,)/g, '')} a; "${'}'.repeat(400)}" }}`,
    /value that starts .* too long to read/,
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
    expect(issues[0]?.message).toMatch(message)
    expect(performance.now() - started).toBeLessThan(PROMPT)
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
    ['a paragraph of two thousand words', 'words and '.repeat(1_000)],
    ['a list of links', rows(600, (i) => `- [Page ${i}](/docs/page-${i})`)],
    ['a glossary', rows(450, (i) => `- **Term ${i}**: means`)],
    ['a list of a thousand plain items', rows(1_000, () => '- An item')],
    ['a large table', table(400, 10)],
    [
      'a table of links and figures',
      table(0, 3) + rows(400, (i) => `| [r](/x/${i}) | ${i}.25 | b |`),
    ],
    [
      'a table of long cells',
      table(0, 4) +
        rows(30, () => `|${` ${'Some *words* in a cell. '.repeat(10)}|`.repeat(3)} b |`),
    ],
    ['an aligned table of wide cells', `| a |\n|${'-'.repeat(900)}|\n| ${'b '.repeat(450)}|`],
    ['a rule and a border', `${'-'.repeat(200)}\n\n+${'-'.repeat(200)}+`],
    ['a row of dots', `Contents ${'.'.repeat(600)} 4`],
    ['a page of links', rows(1_500, (i) => `[${i}](https://x.test/page/${i})\n`)],
    ['a page of footnotes', rows(150, (i) => `Text[^${i}].\n\n[^${i}]: A note.\n`)],
    ['an outline', rows(40, (i) => `${'  '.repeat(i)}- ${i}`)],
    ['a long code block', `\`\`\`js\n${rows(500, (i) => `const a${i} = { b: [1, 2] }`)}\n\`\`\``],
    ['a value of many objects', `<A rows={[${'{ name: "a", size: 3 },'.repeat(400)}]} />`],
    [
      'a value of many addresses',
      `<A rows={[\n${rows(450, (i) => `{ to: "https://x.test/${i}" },`)}\n]} />`,
    ],
    ['a small image pasted in', `![a](data:image/png;base64,${'iVBORw0K'.repeat(1_200)})`],
    ['lines ended as on Windows', 'A longer line.\r\n\r\n'.repeat(3_000)],
  ])('is not %s', (_label, body) => {
    expect(findUnsafeMarkdown(body, 'mdx')).toEqual([])
    expect(renderMdx(body, { components: { A: () => null } }).issues).toEqual([])
  })

  it('counts any line ending as one', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      const read = (body: string) => () => assertReadable(body, checkingBudget())
      expect(read(`${'word '.repeat(10)}${end}${end}`.repeat(1_900))).not.toThrow()
      expect(read(`${'word '.repeat(10)}${end}${end}`.repeat(1_950))).toThrow(
        /more than 100,000 characters\. Split the text$/,
      )
      expect(read(`${'word '.repeat(80)}${end}`.repeat(70))).not.toThrow()
      expect(read(`${'word '.repeat(80)}${end}`.repeat(80))).toThrow(/line 1\)/)
    }
  })

  it('quotes a body on one line, without what could forge another', () => {
    const body = `a\u001b[2J\u0000b ${'word '.repeat(6_000)}`
    expect(findUnsafeMarkdown(body, 'md')[0]?.message).toMatch(/starts "a \[2J b word/)
  })

  /** What the refusal of a long block starting with `line` says. */
  const refusalOf = (line: string) =>
    findUnsafeMarkdown(`${line}\n${`${'word '.repeat(100)}\n`.repeat(70)}`, 'md')[0]?.message
  const advice = 'is too long, or has too much formatting, with no blank line in it.'
  const split = 'Split that list, table or paragraph in two'

  it.each([
    [
      'a list item with bold and a link',
      '- **Bold** and [a link](https://example.test/a_(b)) here',
      'Bold and a link here',
    ],
    ['a table row', '| Name | `Age_in_years` |', 'Name Age_in_years'],
    ['a heading', '## _Our_ work', 'Our work'],
    ['a quoted task', '> 1. [x] ~~old~~ news', 'old news'],
    ['an image in a link', '[![a chart](/c.png)](/page) below', 'a chart below'],
    ['a link cut off', `[here](https://example.test/${'a'.repeat(300)})`, 'here'],
    [
      'a long sentence',
      'one two three four five six seven eight nine ten',
      'one two three four five six seven eight',
    ],
  ])('quotes %s in plain words', (_label, line, words) => {
    expect(refusalOf(line)).toBe(`the part that starts "${words}…" (line 1) ${advice} ${split}`)
  })

  it.each(['| --- | --- |', '- **[](/a)**', '***'])('quotes nothing of %j, only markup', (line) => {
    expect(refusalOf(line)).toBe(`the part at line 1 ${advice} ${split}`)
  })

  it.each([
    ['one of its blocks', 8_000, 'an image is pasted in as text (line 3)'],
    ['the whole body', 14_000, 'an image is pasted in as text'],
  ])('quotes nothing of a pasted image that is %s', (_label, repeats, said) => {
    const body = `a\n\n![a](data:image/png;base64,${'iVBORw0K'.repeat(repeats)})`
    expect(findUnsafeMarkdown(body, 'md')[0]?.message).toBe(`${said}. Upload the image instead`)
  })

  it('marks a body it did not read, and no other, as too large', () => {
    expect(findUnsafeMarkdown('word '.repeat(5_000), 'mdx')[0]?.tooLarge).toBe(true)
    expect(findUnsafeMarkdown('{run()}', 'mdx')[0]?.tooLarge).toBeUndefined()
  })

  it('quotes no half of an emoji', () => {
    expect(refusalOf(`${'a'.repeat(39)}\u{1F600} and more`)).toContain(
      `starts "${'a'.repeat(39)}\u{1F600}…"`,
    )
  })

  it.each([
    [
      'its length',
      'word '.repeat(25_000),
      /^there are more than 100,000 characters\. Split the text$/,
    ],
    ['its footnotes', '[^a]: b\n\n'.repeat(201), /^there are too many footnotes\. Split the text$/],
    [
      'its comments',
      '// '.repeat(20_000),
      /^there are too many "\/\/" or "\/\*"\. Split the text$/,
    ],
    ['its list items', '- a\n'.repeat(10_001), /^there are too many (lines|list items)/],
    ['its lines', 'a\n'.repeat(10_001), /^there are too many lines or table cells\./],
    ['its cells', '|'.repeat(5_002), /^there are too many lines or table cells\./],
  ])('says why on its own, for %s', (_label, body, said) => {
    expect(findUnsafeMarkdown(body, 'md')[0]?.message).toMatch(said)
  })

  it('says only the size to a field already over it', () => {
    const schema: EntrySchema = [{ name: 'notes', type: 'mdx' }]
    const find = (notes: string) => findMarkdownSafetyIssues(schema, 'json', { notes })
    const stored = 'word '.repeat(5_000)
    expect(splitByStored(find(`${stored}!`), find(stored)).refused[0]?.message).toMatch(
      /^This text can't be saved as it is: /,
    )
  })

  it('says it cannot be saved where it refuses the text, and not where it keeps it', () => {
    const schema: EntrySchema = [{ name: 'notes', type: 'mdx' }]
    const found = findMarkdownSafetyIssues(schema, 'json', { notes: 'word '.repeat(5_000) })
    expect(splitByStored(found, []).refused[0]?.message).toMatch(
      /^This text can't be saved as it is: the part that starts /,
    )
    expect(splitByStored(found, found).kept[0]?.message).toMatch(/^the part that starts /)
  })

  it('keeps a stored field saved unchanged, so the rest of its entry can change', () => {
    const schema: EntrySchema = [{ name: 'notes', type: 'mdx' }]
    const find = (notes: string) => findMarkdownSafetyIssues(schema, 'json', { notes })
    const stored = 'word '.repeat(5_000)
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

  it('is bounded in length, however many fields hold it', () => {
    const page = 'A sentence of plain text.\n\n'.repeat(1_300)
    expect(find([page, page, page])).toEqual([])
    const [finding, ...rest] = find([page, page, page, page])
    expect(rest).toEqual([])
    expect(finding).toMatchObject({ fieldPath: 'notes[3]' })
    expect(finding?.issues[0]?.message).toMatch(/too much text in all\. Split it$/)
  })

  it.each([
    ['blocks', `[${'\\\\h'.repeat(4_000)}`],
    ['values', `{"${'a}'.repeat(700)}"}`],
  ])('is bounded in the cost of its %s, and refuses at once all that follows', (_label, costly) => {
    expect(find([costly])).toEqual([])
    const started = performance.now()
    const found = find(Array<string>(40).fill(costly))
    expect(found.length).toBeGreaterThan(20)
    expect(performance.now() - started).toBeLessThan(PROMPT)
  })
})

describe('how many more there are', () => {
  const schema: EntrySchema = [{ name: 'n', type: 'mdx', list: true }]
  const find = (count: number, body = '{run()}') =>
    findMarkdownSafetyIssues(schema, 'json', { n: Array<string>(count).fill(body) })
  const lastOf = (count: number) => splitByStored(find(count), []).refused.at(-1)?.message

  it('counts the problems of one field', () => {
    const message = (body: string) => splitByStored(find(1, body), []).refused[0]?.message
    expect(message('{run()}')).not.toMatch(/more/)
    expect(message('{run()} {run()}')).toMatch(/ \(and 1 more problem\)$/)
    expect(message('{run()} {run()} {run()}')).toMatch(/ \(and 2 more problems\)$/)
  })

  it('counts the fields past those reported, in a sentence of its own', () => {
    expect(lastOf(20)).not.toMatch(/more field/)
    expect(lastOf(21)).toMatch(/[^.]\. 1 more field also needs fixing\.$/)
    expect(lastOf(22)).toMatch(/[^.]\. 2 more fields also need fixing\.$/)
  })

  it.each([
    [21, '1 more field is kept the same way.'],
    [22, '2 more fields are kept the same way.'],
  ])('ends the last of %i kept fields with the count, after the caller words it', (count, said) => {
    const found = find(count)
    const { kept } = splitByStored(found, found, ({ message }) => `${message}. Do this.`)
    expect(kept.at(-1)?.message).toContain(`Do this. ${said}`)
    expect(kept.at(-1)?.message.endsWith(said)).toBe(true)
  })

  it('tells the caller how many fields a cut list left out', () => {
    expect(splitByStored(find(25), []).refused.at(-1)?.moreFields).toBe(5)
    expect(splitByStored(find(20), []).refused.at(-1)?.moreFields).toBeUndefined()
  })
})

describe('containers', () => {
  const OPENERS: Record<string, string[]> = {
    blockQuote: ['> ', '>'],
    gfmFootnoteDefinition: ['[^a]: ', '[^a\\]b]:', '[^\u00a0\u2003]:', '[^\\\u2028]:'],
    list: ['- ', '+ ', '* ', '1. ', '12) '],
  }

  it("are the parser's own, so that none opens uncounted", async () => {
    // What `mdast-util-from-markdown` parses with, by way of it, as it is no dependency of ours.
    const from = createRequire(createRequire(import.meta.url).resolve('mdast-util-from-markdown'))
    const { parse } = (await import(pathToFileURL(from.resolve('micromark')).href)) as {
      parse: (options: object) => { constructs: { document: Record<string, unknown> } }
    }
    const { constructs } = parse({ extensions: [gfm(), mdxjs()] })
    const names = Object.values(constructs.document)
      .flat()
      .map((construct) => (isRecord(construct) ? construct.name : undefined))
    expect([...new Set(names)].sort()).toEqual(Object.keys(OPENERS).sort())
  })

  it.each(Object.values(OPENERS).flat())('are counted for %j', (opener) => {
    const read = (body: string) => () => assertReadable(body, checkingBudget())
    expect(read(`${opener.repeat(20)}a`)).not.toThrow()
    expect(read(`${opener.repeat(60)}a`)).toThrow(/too deeply nested/)
    expect(read(`\uFEFF${opener.repeat(60)}a`)).toThrow(/too deeply nested/)
    expect(read(`${opener}a\n\n`.repeat(150))).not.toThrow()
  })
})

describe('fields of one entry', () => {
  const schema: EntrySchema = [
    { name: 'first', type: 'mdx' },
    { name: 'second', type: 'mdx' },
  ]
  const find = (first: string, second: string) =>
    findMarkdownSafetyIssues(schema, 'json', { first, second })

  it.each([
    ['its length', 'word '.repeat(6_000)],
    ['its values', `{"${'}'.repeat(9_000)}"}`],
  ])('can change beside a stored one refused for %s', (_label, stored) => {
    const { refused, kept } = splitByStored(find(stored, 'new {1}'), find(stored, 'old'))
    expect(refused).toEqual([])
    expect(kept.map((error) => error.fieldPath)).toEqual(['first'])
  })

  it('are told apart from the one that used up the time to check them', () => {
    const costly = `[${'\\\\h'.repeat(4_000)}`
    const [finding] = findMarkdownSafetyIssues([{ name: 'n', type: 'mdx', list: true }], 'json', {
      n: Array<string>(12).fill(costly),
    })
    expect(finding?.issues[0]?.message).toMatch(
      /the text earlier in the entry .*\. Split the entry$/,
    )
  })

  it('are each refused, not skipped, however many there are', () => {
    const list: EntrySchema = [{ name: 'n', type: 'mdx', list: true }]
    const started = performance.now()
    const found = findMarkdownSafetyIssues(list, 'json', { n: Array<string>(150_000).fill('a') })
    expect(found.length).toBeGreaterThan(140_000)
    const { refused } = splitByStored(found, [])
    expect(refused).toHaveLength(20)
    expect(refused[19]?.message).toMatch(/\. 14\d,\d{3} more fields also need fixing\.$/)
    expect(splitByStored(found.slice(0, 20), []).refused[19]?.message).not.toMatch(/more field/)
    expect(splitByStored(found, found)).toMatchObject({ refused: [], kept: { length: 20 } })
    expect(performance.now() - started).toBeLessThan(PROMPT)
    expect(
      findMarkdownSafetyIssues(list, 'json', { n: Array<string>(1_000).fill('A tag.') }),
    ).toEqual([])
  })
})

describe('a value and a render', () => {
  const chart = (points: number) =>
    `<A data={[\n${rows(points, (i) => `{ year: 2020, value: ${i}.5, label: "North" },`)}\n]} />`

  it('agree on a chart of five hundred points, and never save what does not render', () => {
    const saves = (points: number) => findUnsafeMarkdown(chart(points), 'mdx').length === 0
    const renders = (points: number) =>
      renderMdx(chart(points), { components: { A: () => null } }).issues.length === 0
    expect(saves(500)).toBe(true)
    for (const points of [500, 550, 580, 600, 650, 900]) {
      if (saves(points)) expect(renders(points)).toBe(true)
    }
    expect(renders(900)).toBe(false)
  })
})

describe('writing an edit into a long body', () => {
  // A heading whose restyle never reads back, so each is tried alone.
  const stubborn = (headings: number, paragraphs: number) =>
    ' # # #\n'.repeat(headings) + '\n' + 'Some words here.\n\n'.repeat(paragraphs)

  it.each(['md', 'mdx'] as const)('stops reading it again and loses nothing, in %s', (format) => {
    const body = stubborn(1_500, 4_800)
    const edited = body.replace('Some words', 'New words')
    const started = performance.now()
    for (const written of [
      preserveMarkdownSource(undefined, body, format),
      preserveMarkdownSource(body, edited, format),
    ]) {
      const sent = written.includes('New words') ? edited : body
      expect(markdownBlocks(written, format)?.map((block) => block.meaning)).toEqual(
        markdownBlocks(sent, format)?.map((block) => block.meaning),
      )
    }
    expect(performance.now() - started).toBeLessThan(PROMPT)
  })

  it('may read a long one a few times, and a short one often', () => {
    const readings = (paragraphs: number) => {
      const text = `${'Some words here. '.repeat(20)}\n\n`.repeat(paragraphs)
      const budget = splicingBudget(text.length)
      for (let count = 0; ; count++) {
        try {
          assertReadable(text, budget)
        } catch {
          return count
        }
      }
    }
    expect(readings(280)).toBe(4)
    expect(readings(5)).toBeGreaterThan(100)
  })

  it('still restyles the rest of a short one', () => {
    const written = preserveMarkdownSource(undefined, `${stubborn(5, 1)}* a\n* b\n`, 'md')
    expect(written).toContain('- a\n- b')
  })
})

describe('a stored body that nobody has checked', () => {
  const braces = `{"${'a}'.repeat(1_900)}"}\n\n`.repeat(20)

  it.each(['md', 'mdx'] as const)('is not parsed to splice an edit into it, in %s', (format) => {
    const started = performance.now()
    expect(parseMarkdownBody('word '.repeat(9_000), format)).toBeUndefined()
    expect(preserveMarkdownSource(braces, 'Short', format).trim()).toBe('Short')
    expect(performance.now() - started).toBeLessThan(PROMPT)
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
      expect.stringContaining('<script>'),
    ])
    const result = renderMdx(`${body}\n\nAfter`, { components: {} })
    expect(result.failed).toBe(false)
    expect(result.issues).toHaveLength(1)
  })

  it('are refused at once where acorn would read a long one over and over', () => {
    const started = performance.now()
    const issues = findUnsafeMarkdown(`export const a = [\n${'1,\n\n'.repeat(15_000)}`, 'mdx')
    expect(issues).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(PROMPT)
  })
})
