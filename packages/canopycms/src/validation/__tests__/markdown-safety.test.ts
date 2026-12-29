import { describe, expect, it } from 'vitest'

import type { EntrySchema, MdxAllowlist, MdxPropAllow } from '../../config'
import { validateEntryFormValue } from '../entry-validator'
import { findMarkdownSafetyIssues, findUnsafeMarkdown, splitByStored } from '../markdown-safety'
import { allowlistIdentity, resolveMdxAllowlist } from '../mdx-allowlist'
import { elementProblems, readStyle } from '../mdx-element-rules'
import { ACCEPTED_MDX, ORDINARY_BUT_REFUSED_MDX, ORDINARY_MDX, REFUSED_MDX } from './mdx-corpus'

const mdx = (source: string) => findUnsafeMarkdown(source, 'mdx')
const md = (source: string) => findUnsafeMarkdown(source, 'md')

describe('findUnsafeMarkdown: MDX that runs code is refused', () => {
  it.each(REFUSED_MDX)('refuses %s', (_label, source, pattern) => {
    const issues = mdx(source)
    expect(issues.length).toBeGreaterThan(0)
    expect(issues.map((i) => i.message).join('\n')).toMatch(pattern)
  })

  it('refuses a body nested too deeply to check, rather than throwing', () => {
    const issues = mdx('<A>'.repeat(300) + '</A>'.repeat(300))
    expect(issues).toHaveLength(1)
    expect(issues[0]?.key).toBeUndefined()
  })

  it('reports the line of the offending construct', () => {
    const [issue] = mdx('# Title\n\nSome text\n\n{danger()}\n')
    expect(issue?.line).toBe(5)
    expect(issue?.message).toMatch(/line 5/)
  })

  it('refuses a body that does not parse, rather than letting it through unchecked', () => {
    const issues = mdx('Text <Callout>unclosed')
    expect(issues).toHaveLength(1)
    expect(issues[0]?.message).toMatch(/does not parse/)
  })

  it('refuses an expression only a site with remark-gfm runs: a footnote definition', () => {
    // Without GFM, `[^1]: {x()}` is a link definition whose URL is the text `{x()}`.
    expect(
      mdx('Text[^1]\n\n[^1]: {x()}')
        .map((i) => i.message)
        .join(),
    ).toMatch(/expressions/)
  })

  it('refuses an expression only a site without remark-gfm runs: after a bare www. URL', () => {
    // With GFM, `www.example.com/{x()}` is one autolink literal and the braces are its URL.
    expect(
      mdx('See www.example.com/{x()}')
        .map((i) => i.message)
        .join(),
    ).toMatch(/expressions/)
  })
})

describe('findUnsafeMarkdown: MDX that runs no code is accepted', () => {
  it.each(ACCEPTED_MDX)('accepts %s', (_label, source) => {
    expect(mdx(source)).toEqual([])
  })
})

describe('findUnsafeMarkdown: words and names that only look refused', () => {
  it.each(ORDINARY_MDX)('accepts %s', (source) => {
    expect(mdx(source)).toEqual([])
  })

  it.each(ORDINARY_BUT_REFUSED_MDX)('refuses %s all the same', (source) => {
    expect(mdx(source).length).toBeGreaterThan(0)
  })

  it('refuses a body whose references would repeat a long address', () => {
    const [issue] = mdx(`${'[a] '.repeat(600)}\n\n[a]: /${'x'.repeat(2000)}`)
    expect(issue?.message).toMatch(/too large/)
  })

  it('tells allowlists apart by the values they list', () => {
    const identity = (values: string[]) =>
      allowlistIdentity(resolveMdxAllowlist({ propValues: { Card: { as: values } } }, undefined))
    expect(identity(['h2'])).toBe(identity(['h2']))
    expect(identity(['h2'])).not.toBe(identity(['form']))
  })

  it('takes the values a site lists for a prop, and narrows nothing else', () => {
    const allow = resolveMdxAllowlist(
      { propValues: { Heading: { as: ['h2', 'form'], tab: ['style'] } } },
      undefined,
    )
    const issues = (source: string) => findUnsafeMarkdown(source, 'mdx', allow).length
    expect(issues('<Heading as="form" tab="style" tone="x" />')).toBe(0)
    expect(issues('<Other variant="note" />')).toBe(0)
    expect(issues('<Heading as="h3" />')).toBe(1)
    expect(issues('<Heading opts={{ tab: "style" }} />')).toBe(1)
    expect(issues('<Other tab="style" />')).toBe(1)
  })

  it('takes any word in a prop the site says is only text, but no other rule', () => {
    const allow = resolveMdxAllowlist({ propValues: { Tab: { title: 'text' } } }, undefined)
    const issues = (source: string) => findUnsafeMarkdown(source, 'mdx', allow).length
    expect(issues('<Tab title="Style" />')).toBe(0)
    expect(issues('<Tab title={["script", { a: "style" }]} />')).toBe(0)
    expect(issues('<Tab title="Overview" />')).toBe(0)
    expect(issues('<Tab title="javascript:x()" />')).toBe(1)
    expect(issues('<Tab label="Style" />')).toBe(1)
  })

  it.each<[string, MdxPropAllow]>([
    ['any value', true],
    ['any text', 'string'],
    ['other values', ['h4', 'x-y']],
  ])('holds a prop to its listed values where `components` allows %s too', (_label, as) => {
    const allow = resolveMdxAllowlist(
      { components: { Box: { props: { as } } }, propValues: { Box: { as: ['h2', 'h4'] } } },
      undefined,
    )
    const issues = (source: string) => findUnsafeMarkdown(source, 'mdx', allow).length
    expect(issues('<Box as="h4" />')).toBe(0)
    expect(issues('<Box as="x-y" />')).toBe(1)
    expect(issues('<Box as="h3" />')).toBe(1)
  })

  it('still holds a text prop to what `components` allows', () => {
    const allow = resolveMdxAllowlist(
      {
        components: { Tab: { props: { title: { type: 'string', maxLength: 5 } } } },
        propValues: { Tab: { title: 'text' } },
      },
      undefined,
    )
    expect(findUnsafeMarkdown('<Tab title="Style" />', 'mdx', allow)).toEqual([])
    expect(findUnsafeMarkdown('<Tab title="Styles" />', 'mdx', allow)).toHaveLength(1)
  })

  it("adds a field's listed values to the site's, prop by prop", () => {
    const allow = resolveMdxAllowlist(
      { propValues: { Box: { size: ['h3'], tone: ['warm'] }, Tab: { title: 'text' } } },
      { propValues: { Box: { as: ['h2'], size: ['h4'] }, Card: { tag: ['li'] } } },
    )
    const issues = (source: string) => findUnsafeMarkdown(source, 'mdx', allow).length
    expect(issues('<Box as="h2" size="h3" tone="warm" />')).toBe(0)
    expect(issues('<Card tag="li" />')).toBe(0)
    expect(issues('<Tab title="Style" />')).toBe(0)
    expect(issues('<Box as="h3" />')).toBe(1)
    expect(issues('<Box size="h4" />')).toBe(1)
    expect(issues('<Card tag="h2" />')).toBe(1)
  })

  it('says how to accept a word it refuses, in a way that works', () => {
    const said = (source: string) =>
      mdx(source)
        .map((i) => i.message)
        .join()
    expect(said('<Tab title="Style" />')).toMatch(/Reword it.*propValues.*'text'/)
    expect(said('<Tabs items={["style"]} />')).toMatch(/Reword it.*propValues.*'text'/)
    expect(said('<Field form="contact" />')).toMatch(/propValues/)
    expect(said('<Card component="ui/button" />')).toMatch(/propValues.*'text'/)
    expect(said('<Icon name="close" href="/x" />')).toMatch(/propValues/)
    const listed = resolveMdxAllowlist(
      {
        propValues: {
          Tabs: { items: 'text' },
          Field: { form: ['contact'] },
          Card: { component: ['ui/button'], as: 'text' },
          Icon: { name: ['close'] },
        },
      },
      undefined,
    )
    expect(findUnsafeMarkdown('<Tabs items={["style"]} />', 'mdx', listed)).toEqual([])
    expect(findUnsafeMarkdown('<Field form="contact" />', 'mdx', listed)).toEqual([])
    const card = '<Card component="ui/button" as="Date picker" />'
    expect(findUnsafeMarkdown(card, 'mdx', listed)).toEqual([])
    expect(findUnsafeMarkdown('<Icon name="close" href="/x" />', 'mdx', listed)).toEqual([])
  })
})

describe('elementProblems', () => {
  it('accepts no address beside a base, frame or form that a browser would follow off the site', () => {
    const gaps = [
      '',
      ' ',
      '\t',
      '\n',
      '\u0001',
      '/',
      '\\',
      '//',
      '\\\\',
      '/\\',
      '/ /',
      './/',
      '..//',
    ]
    const hosts = [
      'x.test',
      'x.test.',
      'x',
      '127.0.0.1',
      '[::1]',
      'é.test',
      'x。test',
      'x%2etest',
      'text/html,x',
    ]
    const starts = [
      '',
      'http:',
      'https:',
      'HTTPS:',
      'ht\ttps:',
      'ftp:',
      'ws:',
      'file:',
      'data:',
      '?',
      '#',
      '..',
    ]
    const texts = starts.flatMap((start) =>
      gaps.flatMap((gap) => hosts.map((host) => `${start}${gap}${host}`)),
    )
    const stays = (text: string, page: string) => {
      try {
        const url = new URL(text, page)
        // A web page may open no file, and a data: address with no comma holds nothing.
        const inert = url.protocol === 'file:' || (url.protocol === 'data:' && !text.includes(','))
        return inert || url.origin === new URL(page).origin
      } catch {
        return true
      }
    }
    const accepted = texts.filter((text) =>
      ['base', 'embed', 'form', 'frame', 'meta', 'object', 'portal'].some(
        (tag) =>
          elementProblems({
            tag: 'Card',
            by: 'component',
            authored: true,
            filled: false,
            attributes: [
              ['kind', tag],
              ['at', text],
            ],
          }).length === 0,
      ),
    )
    expect(accepted).toContain('/x')
    expect(accepted.length).toBeGreaterThan(20)
    for (const page of ['http://site.test/a/b', 'https://site.test/a/b']) {
      expect(accepted.filter((text) => !stays(text, page))).toEqual([])
      expect(texts.filter((text) => !stays(text, page)).length).toBeGreaterThan(100)
    }
  })

  it('names an element with a long name in short in each message', () => {
    const attributes = Array.from({ length: 50 }, (_, i) => ` on${i}="x"`).join('')
    const issues = mdx(`<A${'a'.repeat(3000)}${attributes} />`)
    expect(issues).toHaveLength(50)
    expect(issues.every(({ message }) => message.length < 200)).toBe(true)
  })

  it('reads each part of deeply nested children a few times at most', () => {
    let reads = 0
    const leaf = new Proxy(['x'], {
      get: (list, key) => {
        if (key === '0') reads++
        return Reflect.get(list, key) as unknown
      },
    })
    let children: unknown = leaf
    for (let depth = 0; depth < 200; depth++) children = [children]
    const attributes = [['children', children]] as const
    elementProblems({ tag: 'A', by: 'component', authored: true, filled: false, attributes })
    expect(reads).toBeLessThan(10)
  })

  it('counts a line ending in a style as one character, as save does', () => {
    const style = 'color:red;\r\n'.repeat(430)
    expect(readStyle(style, { by: 'browser', authored: true })).toEqual({ color: 'red' })
  })

  it('reads text that is nearly a host name in time in proportion to its length', () => {
    const attributes = [
      ['kind', 'base'],
      ['at', `${'a.bb?'.repeat(25_000)} x`],
    ] as const
    const started = performance.now()
    elementProblems({ tag: 'A', by: 'component', authored: true, filled: false, attributes })
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('reads a long url(…) in a style in time in proportion to its length', () => {
    const started = performance.now()
    const background = `url(${' '.repeat(50_000)}`
    expect(readStyle({ background }, { by: 'browser', authored: true })).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(500)
  })

  it.each([
    ['words', 'base'],
    ['name', 'all'],
    ['target', 'x'],
  ])('reads an element once for each question, however many %s ask it', (name, word) => {
    let reads = 0
    const attributes = [[name, Array<string>(1000).fill(word)]] as const
    const problems = elementProblems({
      tag: 'Card',
      by: 'component',
      authored: true,
      filled: false,
      get attributes() {
        reads++
        return attributes
      },
    })
    expect(problems).toEqual([])
    expect(reads).toBeLessThan(10)
  })
})

describe('findUnsafeMarkdown: markdown dialect', () => {
  it('refuses a javascript: link', () => {
    expect(md('[x](javascript:alert(1))')).toHaveLength(1)
  })

  it('refuses a javascript: autolink', () => {
    expect(md('<javascript:alert(1)>')).toHaveLength(1)
  })

  it('treats braces, imports and components as text, which markdown renders as text', () => {
    expect(md('import x from "y"\n\n{fetch()} <Callout>x</Callout>')).toEqual([])
  })

  it.each([
    ['a tag', '<script>x</script>'],
    ['an attribute', '<div onclick="x">y</div>'],
    ['a tag that parses once trimmed', '\u00a0<div>\n\n<iframe src="/x" />\n\n</div>'],
    ['a tag in a table cell', '| a |\n| - |\n| x <iframe src="/x" /> |'],
    ['a tag with CRLF line endings', 'One\r\n\r\n<iframe\r\nsrc="/x"\r\n/>'],
  ])('refuses %s that the base policy refuses', (_label, source) => {
    expect(md(source)).not.toEqual([])
  })

  it.each([
    ['tags the base policy accepts', 'H<sub>2</sub>O <a href="/x" class="y">z</a>'],
    ['a tag in code', 'Use `<iframe src="x">`.\n\n```html\n<script>x</script>\n```'],
    ['an escaped tag', 'Use \\<iframe src="x" /> here.'],
    ['a tag in a comment', 'Text\n\n<!-- <iframe src="x" /> -->\n\nMore'],
    ['a void tag that MDX cannot parse', 'One<br>two'],
    ['a stray brace or bracket', 'if (a < b) { return }'],
    ['an autolink', 'See <https://example.com/x>.'],
    ['a placeholder in angle brackets', 'Set <name> to a value.'],
    ['a component with any prop', '<Chart onSelect="x" data-x="y" />'],
  ])('accepts %s', (_label, source) => {
    expect(md(source)).toEqual([])
  })

  it.each([
    ['tags', '<b>'.repeat(20_000) + 'x' + '</b>'.repeat(20_000)],
    ['an expression', `{${'['.repeat(20_000)}${']'.repeat(20_000)}} <b>x</b>`],
  ])('refuses a body with %s nested too deeply to check', (_label, source) => {
    expect(md(source)[0]?.message).toMatch(
      /too deeply nested|too long|too many|cannot be checked|there are/,
    )
  })

  it.each([
    ['an expression', '{"' + '}'.repeat(40_000)],
    ['an export', 'export const a = `\n' + '\n'.repeat(40_000)],
  ])('caps the reading of %s that never ends', (_label, source) => {
    const started = performance.now()
    expect(md(`${source}<b>x</b>`)[0]?.message).toMatch(
      /too deeply nested|too long|too many|cannot be checked|there are/,
    )
    expect(performance.now() - started).toBeLessThan(20_000)
  })

  it.each([
    ['a no-break space', '\u00a0'],
    ['an em space', '\u2003'],
    ['a form feed', '\f'],
    ['a line separator', '\u2028'],
  ])('refuses a tag with %s before its name', (_label, space) => {
    expect(md(`<${space}iframe src="/x" />`)).toHaveLength(1)
  })

  it('accepts a long expression that ends, beside a tag', () => {
    const rows = Array.from({ length: 400 }, (_, i) => `{ name: "item ${i}", size: 3 },`)
    expect(md(`<b>x</b>\n\n{[\n${rows.join('\n')}\n]}`)).toEqual([])
  })

  it('accepts template syntax that is no expression, beside a tag', () => {
    const prose = 'Prose with {braces} and {{ site.url }} in it.\n\n'.repeat(2_000)
    expect(md(`{% include note.html %}\n\n<b>x</b>\n\n${prose}`)).toEqual([])
  })

  it.each([
    ['{% note %}', 80],
    ['{# note #}', 80],
    ['{{@index}}', 80],
  ])('accepts %s throughout a long body, beside a tag', (syntax, kilobytes) => {
    const paragraph = `${syntax} starts this line.\n\n`
    const body = paragraph.repeat(Math.ceil((kilobytes * 1024) / paragraph.length))
    expect(md(`<b>x</b>\n\n${body}`)).toEqual([])
  })

  it.each([
    ['a tag', '<iframe src="/x" />'],
    ['an event handler', '<a onclick="x"></a>'],
  ])('finds %s in a tag only the brace-counting syntax reads', (_label, inner) => {
    const body = `<b title={"{"} /> \`"}>${inner}</b>\n\``
    expect(md(body)).not.toEqual([])
    expect(mdx(body)).not.toEqual([])
  })

  it('reads on past a brace inside a string or comment', () => {
    for (const code of ['"\\u{1F600}"', '"}"', '/* } */ 1', '`}`', '[{ a: "}" }]']) {
      expect(md(`{${code}} <iframe src="/x" />`)).toHaveLength(1)
    }
  })

  it('keeps a stored field too complex to check, saved unchanged', () => {
    const fields: EntrySchema = [{ name: 'notes', type: 'markdown' }]
    const find = (notes: string) => findMarkdownSafetyIssues(fields, 'json', { notes })
    const stored = '<b>'.repeat(20_000) + 'x' + '</b>'.repeat(20_000)
    expect(splitByStored(find(stored), find(stored)).refused).toEqual([])
    expect(splitByStored(find(`${stored}!`), find(stored)).refused).toHaveLength(1)
  })

  it('shares one reading limit between the strings of an entry', () => {
    const fields: EntrySchema = [
      { name: 'notes', type: 'markdown', list: true },
      { name: 'more', type: 'markdown' },
    ]
    const costly = `<b>x</b>\n\nexport const a = [${'1,\n\n'.repeat(600)}`
    const find = (data: Record<string, unknown>) =>
      findMarkdownSafetyIssues(fields, 'json', data).map((finding) => finding.fieldPath)
    expect(find({ notes: [costly], more: costly })).toEqual([])
    expect(find({ notes: Array.from({ length: 30 }, () => costly), more: costly })).toContain(
      'more',
    )
  })

  it('reads no code in a body without a tag', () => {
    expect(md('{"' + '}'.repeat(15_000))).toEqual([])
  })

  it.each([
    ['md', md],
    ['mdx', mdx],
  ])('reads a footnote label as the editor does, as text and tags, in %s', (_dialect, check) => {
    const label = '[^<canvas{...{}}tabindex="0">x</canvas>]'
    expect(check(`\`x\n${label}: a\n\`\n\n| \`a | ${label} | \` |\n|---|---|---|`)).not.toEqual([])
  })

  it('refuses in MDX too a tag that parses once trimmed', () => {
    // As given, the tag sits in code; trimmed, it does not.
    const body = '\ufeff\u000b1. \n\t```\n<iframe />```>'
    expect(mdx(body)).not.toEqual([])
  })

  it('names the tag, its line and what to do', () => {
    expect(md('One\n\n<iframe src="/x" />')).toEqual([
      expect.objectContaining({
        line: 3,
        message: expect.stringMatching(/^The <iframe> tag is not allowed.*as code.*\(line 3\)$/),
      }),
    ])
  })
})

describe('findMarkdownSafetyIssues', () => {
  const schema: EntrySchema = [
    { name: 'title', type: 'string' },
    { name: 'summary', type: 'mdx' },
    { name: 'trusted', type: 'mdx', executable: true },
    { name: 'notes', type: 'markdown' },
    { name: 'callouts', type: 'mdx', list: true },
    {
      name: 'sections',
      type: 'object',
      list: true,
      fields: [{ name: 'text', type: 'mdx' }],
    },
    {
      name: 'blocks',
      type: 'block',
      templates: [{ name: 'prose', fields: [{ name: 'text', type: 'mdx' }] }],
    },
  ]

  it('checks mdx fields wherever they nest, and names each offending field', () => {
    const errors = findMarkdownSafetyIssues(schema, 'json', {
      title: '{not markdown, a string field}',
      summary: '{a()}',
      callouts: ['fine', '{b()}'],
      sections: [{ text: 'ok' }, { text: 'import x from "y"' }],
      blocks: [{ template: 'prose', value: { text: '<script>x</script>' } }],
    })
    expect(errors.map((e) => e.fieldPath).sort()).toEqual(
      ['blocks[0].text', 'callouts[1]', 'sections[1].text', 'summary'].sort(),
    )
  })

  it('leaves an executable field alone', () => {
    expect(
      findMarkdownSafetyIssues(schema, 'json', { trusted: 'import x from "y"\n\n{x()}' }),
    ).toEqual([])
  })

  it('checks a markdown field as markdown: braces are text, links are checked', () => {
    expect(findMarkdownSafetyIssues(schema, 'json', { notes: '{x()}' })).toEqual([])
    expect(
      findMarkdownSafetyIssues(schema, 'json', { notes: '[x](javascript:alert(1))' }).map(
        (e) => e.fieldPath,
      ),
    ).toEqual(['notes'])
  })

  describe('the body', () => {
    const withBody = (bodyType: 'markdown' | 'mdx', executable?: boolean): EntrySchema => [
      { name: 'title', type: 'string' },
      { name: 'content', type: bodyType, isBody: true, ...(executable ? { executable } : {}) },
    ]

    it('is MDX in an mdx entry even when its field is typed markdown', () => {
      const errors = findMarkdownSafetyIssues(withBody('markdown'), 'mdx', { content: '{x()}' })
      expect(errors.map((e) => e.fieldPath)).toEqual(['content'])
    })

    it('is markdown in an md entry even when its field is typed mdx', () => {
      expect(findMarkdownSafetyIssues(withBody('mdx'), 'md', { content: '{x()}' })).toEqual([])
      // An HTML comment, common in markdown, does not parse as MDX.
      expect(
        findMarkdownSafetyIssues(withBody('mdx'), 'md', { content: 'x\n\n<!-- c -->' }),
      ).toEqual([])
    })

    it('is markdown in an md entry when its field is typed markdown', () => {
      expect(findMarkdownSafetyIssues(withBody('markdown'), 'md', { content: '{x()}' })).toEqual([])
    })

    it('is checked when the schema declares no body field', () => {
      const errors = findMarkdownSafetyIssues([{ name: 'title', type: 'string' }], 'mdx', {
        body: 'import x from "y"',
      })
      expect(errors.map((e) => e.fieldPath)).toEqual(['body'])
    })

    it('is left alone when its field is executable', () => {
      expect(findMarkdownSafetyIssues(withBody('mdx', true), 'mdx', { content: '{x()}' })).toEqual(
        [],
      )
    })

    it('is not a body in a json entry, where an isBody field is an ordinary field', () => {
      const errors = findMarkdownSafetyIssues(withBody('markdown'), 'json', { content: '{x()}' })
      expect(errors).toEqual([])
    })
  })

  it('is left to the server: the editor does not block a save on it', () => {
    // A save may keep code the stored entry already holds, which only the server can tell.
    const fields: EntrySchema = [{ name: 'content', type: 'mdx', isBody: true }]
    expect(validateEntryFormValue(fields, 'mdx', { content: '<script>x</script>' })).toEqual([])
  })
})

describe('splitByStored', () => {
  const fields: EntrySchema = [
    { name: 'summary', type: 'mdx' },
    { name: 'aside', type: 'mdx' },
    { name: 'callouts', type: 'mdx', list: true },
  ]
  const find = (data: Record<string, unknown>) => findMarkdownSafetyIssues(fields, 'json', data)
  const split = (saved: Record<string, unknown>, stored: Record<string, unknown>) =>
    splitByStored(find(saved), find(stored))

  it('refuses every issue of a new entry, folded into one error per field', () => {
    const { refused, kept } = split({ summary: '{a()}\n\n{b()}\n\n{c()}' }, {})
    expect(kept).toEqual([])
    expect(refused).toHaveLength(1)
    expect(refused[0]?.message).toMatch(/line 1/)
    expect(refused[0]?.message).toMatch(/2 more/)
  })

  it('keeps a field holding code that is saved unchanged, while other fields change', () => {
    const stored = { summary: 'Intro\n\n{legacy()}\n\n<iframe src="/x" />', aside: 'Old' }
    const { refused, kept } = split({ ...stored, aside: 'New aside' }, stored)
    expect(refused).toEqual([])
    expect(kept.map((e) => e.fieldPath)).toEqual(['summary'])
    expect(kept[0]?.message).toMatch(/1 more/)
  })

  it('keeps an unchanged list item holding code wherever it moves in the list', () => {
    const { refused } = split({ callouts: ['ok', '{x()}'] }, { callouts: ['{x()}', 'ok'] })
    expect(refused).toEqual([])
  })

  it('refuses any change to a field holding code, since kept code reads what is around it', () => {
    const pairs: Array<[string, string]> = [
      // Text edited beside the code.
      ['Intro\n\n{legacy()}', 'Intro, edited\n\n{legacy()}'],
      // A sibling prop the kept function reads.
      ['<Run fn={(s) => s} arg="a" />', '<Run fn={(s) => s} arg="b" />'],
      // A new parent that calls a kept function.
      ['Intro {() => hit()}', 'Intro <BrowserOnly>{() => hit()}</BrowserOnly>'],
      // Markup a kept script reads.
      ['<script>{"run()"}</script>', '<script>{"run()"}</script>\n\n<span title="x">x</span>'],
      // New text inside a kept script.
      ['<script>console.log(1)</script>', '<script>steal(document.cookie)</script>'],
      // A call to what kept import/export defines.
      [
        'export const Foo = () => null\n\nIntro',
        'export const Foo = () => null\n\nIntro\n\n<Foo />',
      ],
      // A footnote definition no reference renders, made live.
      ['[^x]: {hit("E")}', 'See[^x]\n\n[^x]: {hit("E")}'],
      // A second copy of kept code.
      ['{legacy()}', '{legacy()}\n\n{legacy()}'],
      // Moved from a quote, where it compiles to different code.
      ['> {a\n> -b}', '{a\n> -b}'],
    ]
    for (const [stored, saved] of pairs) {
      expect(split({ summary: saved }, { summary: stored }).refused).toHaveLength(1)
    }
  })

  it('tells an author editing around stored code why the edit is refused', () => {
    const { refused } = split(
      { summary: 'Intro, edited\n\n{legacy()}' },
      { summary: 'Intro\n\n{legacy()}' },
    )
    expect(refused[0]?.message).toMatch(
      /already holds content it refuses.*unchanged or with that content removed/,
    )
    expect(split({ summary: '{new()}' }, {}).refused[0]?.message).not.toMatch(/already holds/)
  })

  it('refuses a stored field copied into a second list item', () => {
    const { refused, kept } = split({ callouts: ['{x()}', '{x()}'] }, { callouts: ['{x()}'] })
    expect(refused).toHaveLength(1)
    expect(kept).toHaveLength(1)
  })

  it('refuses stored code moved to a field of another name', () => {
    const { refused } = split({ aside: '{legacy()}' }, { summary: '{legacy()}' })
    expect(refused.map((e) => e.fieldPath)).toEqual(['aside'])
  })

  it('accepts removing the code', () => {
    expect(split({ summary: 'Intro, edited' }, { summary: 'Intro\n\n{legacy()}' }).refused).toEqual(
      [],
    )
  })

  it('keeps a field whatever its line endings', () => {
    const stored = {
      summary: 'export const meta = {\r\n  title: "x",\r\n}\r\n\r\nTotal: {a +\r\n  b}',
    }
    const saved = { summary: 'export const meta = {\n  title: "x",\n}\n\nTotal: {a +\n  b}' }
    expect(split(saved, stored).refused).toEqual([])
  })

  it('keeps code only in a field of the same dialect', () => {
    const blockFields: EntrySchema = [
      {
        name: 'blocks',
        type: 'block',
        templates: [
          { name: 'note', fields: [{ name: 'text', type: 'markdown' }] },
          { name: 'rich', fields: [{ name: 'text', type: 'mdx' }] },
        ],
      },
    ]
    const found = (template: string) =>
      findMarkdownSafetyIssues(blockFields, 'json', {
        blocks: [{ template, value: { text: '[a](javascript:x())' } }],
      })
    expect(splitByStored(found('rich'), found('note')).refused).toHaveLength(1)
    expect(splitByStored(found('rich'), found('rich')).refused).toEqual([])
  })

  describe('across block templates sharing a field name', () => {
    const blocks: EntrySchema = [
      {
        name: 'blocks',
        type: 'block',
        templates: [
          { name: 'narrow', fields: [{ name: 'm', type: 'mdx', mdxAllow: { components: {} } }] },
          { name: 'wide', fields: [{ name: 'm', type: 'mdx' }] },
        ],
      },
    ]
    // One issue under `narrow`, two under `wide`.
    const text = '<Foo a="javascript:alert(1)" b="javascript:alert(2)" />'
    const findings = (...templates: string[]) =>
      findMarkdownSafetyIssues(blocks, 'json', {
        blocks: templates.map((template) => ({ template, value: { m: text } })),
      })

    it('keeps one saved field per stored field of the same template', () => {
      const { refused, kept } = splitByStored(findings('wide', 'wide'), findings('wide'))
      expect(kept.map((e) => e.fieldPath)).toEqual(['blocks[0].m'])
      expect(refused.map((e) => e.fieldPath)).toEqual(['blocks[1].m'])
    })

    it('refuses stored content moved into a template whose allowlist refuses it', () => {
      expect(splitByStored(findings('narrow'), findings('wide')).kept).toEqual([])
      expect(splitByStored(findings('narrow', 'narrow'), findings('wide')).kept).toEqual([])
    })
  })

  it('never keeps a body that does not parse, which cannot be checked', () => {
    const { refused, kept } = split({ summary: '<A>{x()}' }, { summary: '<A>{x()}' })
    expect(kept).toEqual([])
    expect(refused.map((e) => e.fieldPath)).toEqual(['summary'])
  })
})

describe('a markdown field with renderAs: mdx', () => {
  const schema: EntrySchema = [
    { name: 'summary', type: 'markdown', renderAs: 'mdx' },
    { name: 'notes', type: 'markdown' },
    { name: 'trusted', type: 'markdown', renderAs: 'mdx', executable: true },
  ]
  const paths = (data: Record<string, unknown>) =>
    findMarkdownSafetyIssues(schema, 'json', data).map((e) => e.fieldPath)

  it.each([
    ['an expression', 'Total: {count}'],
    ['an import', "import X from './x'"],
    ['a member-expression component', '<motion.div />'],
  ])('refuses %s, as an mdx field does', (_label, source) => {
    expect(paths({ summary: source })).toEqual(['summary'])
    expect(paths({ notes: source })).toEqual([])
  })

  it('keeps the markdown checks', () => {
    expect(paths({ summary: '[x](javascript:alert(1))' })).toEqual(['summary'])
  })

  it('accepts what an mdx field accepts', () => {
    expect(paths({ summary: '<Callout type="tip">**Hi** {/* note */}</Callout>' })).toEqual([])
  })

  it('is left alone when executable', () => {
    expect(paths({ trusted: '{x()}' })).toEqual([])
  })

  it('makes the body of an md entry MDX', () => {
    const fields: EntrySchema = [{ name: 'body', type: 'markdown', isBody: true, renderAs: 'mdx' }]
    expect(
      findMarkdownSafetyIssues(fields, 'md', { body: '{x()}' }).map((e) => e.fieldPath),
    ).toEqual(['body'])
  })

  it('keeps stored code only while the field is saved unchanged', () => {
    const stored = findMarkdownSafetyIssues(schema, 'json', { summary: 'Intro {legacy()}' })
    const same = findMarkdownSafetyIssues(schema, 'json', { summary: 'Intro {legacy()}' })
    const edited = findMarkdownSafetyIssues(schema, 'json', { summary: 'Intro! {legacy()}' })
    expect(splitByStored(same, stored).refused).toEqual([])
    expect(splitByStored(edited, stored).refused).toHaveLength(1)
  })
})

describe('findUnsafeMarkdown with an mdxAllow allowlist', () => {
  const narrow = resolveMdxAllowlist(
    {
      components: { Callout: { props: { type: ['info', 'warning'] } } },
      htmlTags: [],
      expressions: false,
      fragments: false,
    },
    undefined,
  )
  const messages = (source: string, allow: MdxAllowlist = {}) =>
    findUnsafeMarkdown(source, 'mdx', resolveMdxAllowlist(allow, undefined)).map((i) => i.message)
  const narrowMessages = (source: string) =>
    findUnsafeMarkdown(source, 'mdx', narrow).map((i) => i.message)

  it('accepts prose and the allowed component with an allowed string value', () => {
    expect(
      narrowMessages(
        '# Title\n\nSome **prose** with [a link](/x) and ![an image](/i.png).\n\n<Callout type="info">\n  Body\n</Callout>\n\n<Callout>No props</Callout>',
      ),
    ).toEqual([])
  })

  it('names a refused component and the allowed ones', () => {
    expect(narrowMessages('<Note>x</Note>')).toEqual([
      'Component <Note> is not allowed here; allowed: Callout (line 1)',
    ])
    expect(messages('<Note />', { components: { Callout: {}, Aside: {} } })).toEqual([
      'Component <Note> is not allowed here; allowed: Aside, Callout (line 1)',
    ])
    expect(messages('<Note />', { components: {} })).toEqual([
      'Component <Note> is not allowed: no components are allowed here (line 1)',
    ])
  })

  it('refuses an allowed component inline as well as in flow', () => {
    expect(narrowMessages('Text <Note>x</Note> more')).toHaveLength(1)
  })

  it('names a refused HTML tag and the allowed ones', () => {
    expect(narrowMessages('<div>x</div>')).toEqual([
      '<div> is not allowed here; allowed HTML tags: none (line 1)',
    ])
    expect(messages('<div><span>x</span></div>', { htmlTags: ['div', 'b'] })).toEqual([
      '<span> is not allowed here; allowed HTML tags: b, div (line 1)',
    ])
  })

  it('refuses every expression, inert ones and comments too, when expressions is false', () => {
    for (const source of ['{300}', 'a {" "} b', '{/* note */}', '{}']) {
      expect(narrowMessages(source)).toEqual([
        '{…} expressions are not allowed here, not even comments or plain values (line 1)',
      ])
      expect(messages(source)).toEqual([])
    }
  })

  it('takes a plain string where expressions is false, and refuses the same value in braces', () => {
    expect(narrowMessages('<Callout type="info">x</Callout>')).toEqual([])
    expect(narrowMessages('<Callout type={"info"}>x</Callout>')).toEqual([
      'type on <Callout> must be a plain "string": {…} values are not allowed here (line 1)',
    ])
  })

  it('names a refused prop value and the allowed ones', () => {
    expect(narrowMessages('<Callout type="danger">x</Callout>')).toEqual([
      'type="danger" on <Callout> is not allowed here; allowed values: "info", "warning" (line 1)',
    ])
    expect(narrowMessages('<Callout type>x</Callout>')).toHaveLength(1)
  })

  it('names a refused prop and the allowed ones', () => {
    expect(narrowMessages('<Callout kind="x">x</Callout>')).toEqual([
      'Prop kind on <Callout> is not allowed here; allowed: type (line 1)',
    ])
    expect(messages('<Callout kind="x" />', { components: { Callout: { props: {} } } })).toEqual([
      'Prop kind on <Callout> is not allowed: <Callout> takes no props here (line 1)',
    ])
  })

  it('reads a prop missing from the props map as not allowed, whatever its name', () => {
    expect(narrowMessages('<Callout constructor="x" toString="y">x</Callout>')).toHaveLength(2)
  })

  it('accepts any prop of a component with no props list', () => {
    expect(messages('<Callout kind="x" level={2} />', { components: { Callout: {} } })).toEqual([])
  })

  it('matches a value list against a literal expression, a bare prop and a string', () => {
    const allow: MdxAllowlist = {
      components: { Chart: { props: { height: [300], open: [true], tone: ['a'] } } },
    }
    expect(messages('<Chart height={300} open tone="a" />', allow)).toEqual([])
    expect(messages('<Chart height="300" />', allow)).toEqual([
      'height="300" on <Chart> is not allowed here; allowed values: 300 (line 1)',
    ])
    expect(messages('<Chart open={false} />', allow)).toEqual([
      'open={…} on <Chart> is not allowed here; allowed values: true (line 1)',
    ])
    expect(messages('<Chart tone={["a"]} />', allow)).toHaveLength(1)
  })

  it('refuses fragments when fragments is false', () => {
    expect(narrowMessages('<>x</>')).toEqual(['Fragments (<>…</>) are not allowed here (line 1)'])
    expect(messages('<>x</>')).toEqual([])
  })

  describe("the 'string' prop allowance", () => {
    const quoted = (prop: string) =>
      `Prop ${prop} on <Callout> must be a quoted string, e.g. ${prop}="…" (line 1)`
    const plain: MdxAllowlist = { components: { Callout: { props: { title: 'string' } } } }
    const capped = (maxLength?: number): MdxAllowlist => ({
      components: {
        Callout: { props: { title: { type: 'string', ...(maxLength ? { maxLength } : {}) } } },
      },
    })

    it('accepts a double-quoted, a single-quoted and an empty string', () => {
      expect(messages('<Callout title="Hello" />', plain)).toEqual([])
      expect(messages("<Callout title='Hello' />", plain)).toEqual([])
      expect(messages('<Callout title="" />', plain)).toEqual([])
    })

    it('refuses a bare attribute', () => {
      expect(messages('<Callout title />', plain)).toEqual([quoted('title')])
    })

    it('refuses a string, a template literal and a number in braces', () => {
      expect(messages('<Callout title={"Hello"} />', plain)).toEqual([quoted('title')])
      expect(messages('<Callout title={`Hello`} />', plain)).toEqual([quoted('title')])
      expect(messages('<Callout title={300} />', plain)).toEqual([quoted('title')])
    })

    it('reports a brace value once when expressions is false', () => {
      expect(messages('<Callout title={"Hello"} />', { ...plain, expressions: false })).toEqual([
        'title on <Callout> must be a plain "string": {…} values are not allowed here (line 1)',
      ])
    })

    it('caps the length in characters, counting a code point once', () => {
      expect(messages('<Callout title="abcde" />', capped(5))).toEqual([])
      expect(messages('<Callout title="abcdef" />', capped(5))).toEqual([
        'Prop title on <Callout> must be at most 5 characters; it has 6 (line 1)',
      ])
      expect(messages('<Callout title="😀😀😀😀😀" />', capped(5))).toEqual([])
      expect(messages('<Callout title="😀😀😀😀😀😀" />', capped(5))).toEqual([
        'Prop title on <Callout> must be at most 5 characters; it has 6 (line 1)',
      ])
    })

    it('takes any length when the object form sets no maxLength', () => {
      expect(messages(`<Callout title="${'x'.repeat(3000)}" />`, capped())).toEqual([])
    })

    it('refuses a bare attribute and a brace value under the object form', () => {
      expect(messages('<Callout title />', capped(5))).toEqual([quoted('title')])
      expect(messages('<Callout title={"abc"} />', capped(5))).toEqual([quoted('title')])
    })

    it('leaves `true` taking a bare attribute and a brace value', () => {
      const any: MdxAllowlist = { components: { Callout: { props: { title: true } } } }
      expect(messages('<Callout title />', any)).toEqual([])
      expect(messages('<Callout title={"x"} />', any)).toEqual([])
    })

    it('still runs the base policy first', () => {
      const allow: MdxAllowlist = { components: { Link: { props: { href: 'string' } } } }
      expect(messages('<Link href="javascript:alert(1)" />', allow)).toHaveLength(1)
      expect(messages('<Link href="/ok" />', allow)).toEqual([])
    })

    it('still refuses a prop outside the map', () => {
      expect(messages('<Callout kind="x" />', plain)).toEqual([
        'Prop kind on <Callout> is not allowed here; allowed: title (line 1)',
      ])
    })
  })

  describe('only narrows the base policy', () => {
    it('still refuses a script URL in an allowed prop', () => {
      const allow: MdxAllowlist = { components: { Link: { props: { href: true } } } }
      expect(messages('<Link href="javascript:alert(1)" />', allow)).toHaveLength(1)
    })

    it('still refuses an allowed value list holding a script URL', () => {
      const allow: MdxAllowlist = {
        components: { Link: { props: { to: ['javascript:alert(1)'] } } },
      }
      expect(messages('<Link to="javascript:alert(1)" />', allow)).toHaveLength(1)
    })

    it('still refuses handlers, srcdoc and code in a prop the allowlist names', () => {
      const allow: MdxAllowlist = {
        components: { Button: { props: { onClick: true, srcDoc: true, data: true } } },
      }
      expect(messages('<Button onClick="x()" />', allow)).toHaveLength(1)
      expect(messages('<Button srcDoc="<script></script>" />', allow)).toHaveLength(1)
      expect(messages('<Button data={load()} />', allow)).toHaveLength(1)
    })

    it('still refuses a tag outside the safe set, and its unsafe attributes', () => {
      expect(messages('<script>x</script>', { htmlTags: ['script'] })).toHaveLength(1)
      expect(messages('<a onclick="x()">x</a>', { htmlTags: ['a'] })).toHaveLength(1)
    })

    it('still refuses a non-component name listed as a component', () => {
      expect(messages('<MDXContent />', { components: { MDXContent: {} } })).toHaveLength(1)
    })

    it('still refuses imports and spreads', () => {
      expect(narrowMessages("import X from './x'")).toHaveLength(1)
      expect(messages('<Callout {...p} />', { components: { Callout: {} } })).toHaveLength(1)
    })
  })
})

describe('resolveMdxAllowlist', () => {
  it('is the base policy when neither field nor site sets anything', () => {
    const allow = resolveMdxAllowlist(undefined, undefined)
    expect(allow.components).toBeUndefined()
    expect(allow.htmlTags.has('div')).toBe(true)
    expect(allow.expressions).toBe(true)
    expect(allow.fragments).toBe(true)
  })

  it('takes each key from the field, else the site', () => {
    const allow = resolveMdxAllowlist(
      { components: { Callout: {} }, expressions: true },
      { components: { Aside: {} }, htmlTags: [], expressions: false, fragments: false },
    )
    expect([...(allow.components?.keys() ?? [])]).toEqual(['Callout'])
    expect(allow.htmlTags.size).toBe(0)
    expect(allow.expressions).toBe(true)
    expect(allow.fragments).toBe(false)
  })

  it('takes an empty list from the field over the site', () => {
    const allow = resolveMdxAllowlist(
      { htmlTags: [], components: {} },
      { htmlTags: ['div'], components: { Aside: {} } },
    )
    expect(allow.htmlTags.size).toBe(0)
    expect(allow.components?.size).toBe(0)
  })
})

describe('findMarkdownSafetyIssues with a site mdxAllow', () => {
  const site: MdxAllowlist = { components: { Callout: {} } }
  const schema: EntrySchema = [
    { name: 'summary', type: 'mdx' },
    { name: 'aside', type: 'mdx', mdxAllow: { components: { Aside: {} } } },
    { name: 'notes', type: 'markdown' },
    { name: 'trusted', type: 'mdx', executable: true },
  ]
  const paths = (data: Record<string, unknown>) =>
    findMarkdownSafetyIssues(schema, 'json', data, site).map((e) => e.fieldPath)

  it('applies to an mdx field, under its own mdxAllow', () => {
    expect(paths({ summary: '<Aside />', aside: '<Aside />' })).toEqual(['summary'])
    expect(paths({ summary: '<Callout />', aside: '<Callout />' })).toEqual(['aside'])
  })

  it('does not reach a markdown or an executable field', () => {
    expect(paths({ notes: '<Aside />', trusted: '<Aside />' })).toEqual([])
  })

  it('applies to the body of an mdx entry with no body field', () => {
    const errors = findMarkdownSafetyIssues([], 'mdx', { body: '<Aside />' }, site)
    expect(errors.map((e) => e.fieldPath)).toEqual(['body'])
  })
})
