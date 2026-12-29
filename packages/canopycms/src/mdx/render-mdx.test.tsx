import { createRequire } from 'node:module'

import { forwardRef, memo } from 'react'
import type { ElementType, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { mdxFromMarkdown } from 'mdast-util-mdx'
import { mdxjs } from 'micromark-extension-mdxjs'
import remarkGfm from 'remark-gfm'
import type { Processor } from 'unified'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { mockConsole } from '../test-utils/console-spy'
import type { MockConsole } from '../test-utils/console-spy'
import { ACCEPTED_MDX, REFUSED_MDX } from '../validation/__tests__/mdx-corpus'
import { findUnsafeMarkdown } from '../validation/markdown-safety'
import { isComponentName, resolveMdxAllowlist } from '../validation/mdx-allowlist'
import { nodeIssues } from '../validation/mdx-node-policy'
import { estreeOf, isRecord, programLiteral } from '../validation/mdx-values'
import { renderMdx, renderMdxAsync, requireMdx } from './index'
import type { RenderMdxOptions } from './index'

/** jsdom ships no types. */
interface PageWindow extends Window {
  Event: typeof Event
  HTMLElement: typeof HTMLElement
  pwned?: () => void
}
const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (
    markup: string,
    options: {
      runScripts: 'dangerously'
      virtualConsole: object
      beforeParse: (window: PageWindow) => void
    },
  ) => { window: PageWindow }
  VirtualConsole: new () => object
}

declare global {
  var pwned: ((...args: unknown[]) => string) | undefined
}

/** Props every component below was given, in order. */
let given: Array<Record<string, unknown>> = []

/** The least careful component a site could write: it spreads whatever it is given onto a tag. */
const Spread = (props: Record<string, unknown> = {}) => {
  given.push(props)
  const { children, ...rest } = props
  const attributes = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => typeof value !== 'object'),
  )
  return <a {...attributes}>{children as ReactNode}</a>
}

const NAMES = new Set(
  [...REFUSED_MDX, ...ACCEPTED_MDX, ['', '<Callout /><Outer /><Inner />']]
    .flatMap(([, body]) => [...body.matchAll(/<([A-Z]\w*)/g)])
    .map((match) => match[1]),
)
const components: Record<string, ElementType> = Object.fromEntries(
  [...NAMES].map((name) => [name, Spread]),
)
const site: RenderMdxOptions = { components, remarkPlugins: [remarkGfm] }

const html = (content: ReactNode) => renderToStaticMarkup(<>{content}</>)

const render = (body: string, options: RenderMdxOptions = site) => {
  const result = renderMdx(body, options)
  return { ...result, html: html(result.content) }
}

/** Loads `markup` in a page that runs scripts, fires every likely event, and counts what ran. */
async function runs(markup: string): Promise<number> {
  let count = 0
  const { window } = new JSDOM(`<!doctype html><body>${markup}</body>`, {
    runScripts: 'dangerously',
    // Unlistened, so a followed http link says nothing about jsdom not navigating.
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.pwned = () => {
        count++
      }
    },
  })
  for (const element of window.document.querySelectorAll('*')) {
    for (const type of ['load', 'error', 'mouseover', 'focus', 'toggle', 'begin']) {
      element.dispatchEvent(new window.Event(type))
    }
    if (element instanceof window.HTMLElement) element.click()
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  window.close()
  return count
}

function isData(value: unknown): boolean {
  if (typeof value === 'function' || typeof value === 'symbol') return false
  if (typeof value !== 'object' || value === null) return true
  const prototype: unknown = Object.getPrototypeOf(value)
  return (
    (prototype === Object.prototype || prototype === Array.prototype) &&
    Object.values(value).every(isData)
  )
}

/** Calls into `pwned` in this process: what evaluating a body would do. */
let calls = 0
globalThis.pwned = () => {
  calls++
  return 'ran'
}

let output: MockConsole

beforeEach(() => {
  output = mockConsole()
})

afterEach(() => {
  output.restore()
  given = []
  calls = 0
  // `Spread` puts every prop on a tag, which React names; it should have nothing else to say.
  expect(output.all().error.filter((line) => !/^Warning: Invalid (event|DOM)/.test(line))).toEqual(
    [],
  )
})

async function expectInert(markup: string) {
  expect(calls).toBe(0)
  expect(await runs(markup)).toBe(0)
  for (const { children: _children, ...props } of given) expect(isData(props)).toBe(true)
}

describe('the page the tests below load markup in', () => {
  it.each([
    ['a script', '<script>pwned()</script>'],
    ['a handler', '<img src="x" onerror="pwned()">'],
    ['a javascript: link', '<a href="javascript:pwned()">x</a>'],
    ['a javascript: link with an entity', '<a href="java&#115;cript:pwned()">x</a>'],
  ])('runs %s', async (_label, markup) => {
    expect(await runs(markup)).toBeGreaterThan(0)
  })
})

const HOSTILE: Array<[string, string]> = [
  ['an expression as a flow block', '{pwned()}'],
  ['an expression in a sentence', 'a {pwned()} b'],
  ['an expression in a heading', '# a {pwned()}'],
  ['an expression in emphasis in a link', '[**{pwned()}**](/x)'],
  ['an expression in an attribute', '<Callout title={pwned()} />'],
  ['an expression in a tag attribute', '<div title={pwned()}>x</div>'],
  ['an element holding an expression, as an attribute', '<Callout icon={<b>{pwned()}</b>} />'],
  ['an expression among children', '<Callout>\n  a {pwned()}\n</Callout>'],
  ['a spread attribute', '<Callout {...{ title: pwned() }} />'],
  ['a spread of handlers on a tag', '<img src="x" {...{ onError: pwned }} />'],
  ['a nested component', '<Outer>\n<Inner>\n<Callout>{pwned()}</Callout>\n</Inner>\n</Outer>'],
  ['a nested component inline', '<Outer><Inner a={pwned()} /></Outer>'],
  ['a list item', '- one\n- two\n  - {pwned()}'],
  ['a table cell', '| a |\n| - |\n| {pwned()} |'],
  ['a table cell attribute', '| a |\n| - |\n| <Callout a={pwned()} /> |'],
  ['a blockquote', '> > {pwned()}'],
  ['a footnote', 'x[^1]\n\n[^1]: {pwned()}'],
  ['an import', 'import x from "data:text/javascript,pwned()"\n\n# Hi'],
  ['an export', 'export const x = pwned()\n\n# Hi'],
  ['an exported default layout', 'export default function L() { return pwned() }'],
  ['a template literal with a hole', '<Callout title={`a${pwned()}`} />'],
  ['a tagged template', '<Callout title={pwned`x`} />'],
  ['a conditional', '{true && pwned()}'],
  ['a getter', '<Callout a={{ get b() { return pwned() } }} />'],
  ['a method', '<Callout a={{ toString() { return pwned() } }} />'],
  ['a computed key', '<Callout a={{ [pwned()]: 1 }} />'],
  ['a call deep in a literal', '<Callout a={[[{ b: [1, -pwned()] }]]} />'],
  ['a sequence', '{(pwned(), 1)}'],
  ['a class', '<Callout a={class { static x = pwned() }} />'],
  ['a dynamic import', '{import("data:text/javascript,pwned()")}'],
  ['a script', '<script>pwned()</script>'],
  ['a script holding a template', '<script>{`pwned()`}</script>'],
  ['a script in upper case', '<SCRIPT>pwned()</SCRIPT>'],
  ['a script in an svg', '<svg><script>{"pwned()"}</script></svg>'],
  ['an svg handler', '<svg onload="pwned()" />'],
  [
    'an animated link',
    '<svg><a><animate attributeName="href" values="javascript:pwned()" /></a></svg>',
  ],
  ['an svg link', '<svg><a xlink:href="javascript:pwned()"><text>x</text></a></svg>'],
  ['a namespaced link on a component', '<Callout xlink:href="javascript:pwned()">x</Callout>'],
  ['an iframe document', '<iframe srcdoc="<script>pwned()</script>" />'],
  ['a handler on a tag', '<img src="x" onerror="pwned()" />'],
  ['a handler in mixed case on a tag', '<img src="x" oNeRrOr="pwned()" />'],
  ['a handler on a component', '<Callout onClick="pwned()">x</Callout>'],
  [
    'dangerouslySetInnerHTML on a tag',
    '<div dangerouslySetInnerHTML={{ __html: "<img src=x onerror=pwned()>" }} />',
  ],
  [
    'dangerouslySetInnerHTML on a component',
    '<Callout dangerouslySetInnerHTML={{ __html: "<img src=x onerror=pwned()>" }} />',
  ],
  ['a javascript: link', '[x](javascript:pwned())'],
  ['a javascript: link in mixed case', '[x](JaVaScRiPt:pwned())'],
  ['a javascript: link spelled with entities', '[x](java&#x73;cript&colon;pwned())'],
  ['a javascript: autolink', '<Callout>\n[x]: <javascript:pwned()>\n\n[x]\n</Callout>'],
  ['a javascript: href', '<a href="javascript:pwned()">x</a>'],
  ['a javascript: href with entities', '<a href="java&#115;cript&#58;pwned()">x</a>'],
  ['a javascript: href with a newline', '<a href="java\nscript:pwned()">x</a>'],
  ['a javascript: href after a control character', '<a href="&#1;javascript:pwned()">x</a>'],
  ['a javascript: href as an expression', '<a href={"javascript:pwned()"}>x</a>'],
  ['a javascript: href on a component', '<Callout href="javascript:pwned()">x</Callout>'],
  ['a javascript: href in an unused definition', '[a]: javascript:pwned()'],
  ['a data: document link', '[x](data:text/html,<script>pwned()</script>)'],
  ['a data: document image', '<img src="data:image/svg+xml,<svg onload=pwned()>" />'],
  ['a prop that sets the prototype', '<Callout __proto__={{ onClick: "pwned()" }} />'],
  ['a member-expression name', '<a.b.c d={pwned()} />'],
  ['a member of a real component', '<Callout.constructor a="pwned()" />'],
  ['the name constructor', '<constructor a="pwned()" />'],
  ['the name __proto__', '<__proto__ a="pwned()" />'],
  ["the placeholder's own name", '<_CanopyMdxBlocked issues={[{ message: "x" }]} />'],
  ['a custom element', '<x-y onclick="pwned()">x</x-y>'],
]

describe('renderMdx: a hostile body', () => {
  it.each(HOSTILE)('runs nothing and shows a placeholder for %s', async (_label, body) => {
    const result = render(body)
    expect(result.issues.length).toBeGreaterThan(0)
    expect(result.html).toContain('data-canopy-mdx-blocked')
    expect(result.failed).toBe(false)
    await expectInert(result.html)
  })

  it.each([
    ['an HTML comment', 'a\n\n<!-- <script>pwned()</script> -->'],
    ['a doctype', '<!doctype html>'],
    ['an unclosed tag', '<Callout>{pwned()}'],
    ['an unclosed brace', 'a {pwned('],
    ['a stray closing tag', '</Callout>{pwned()}'],
  ])('fails on %s, which is not MDX', async (_label, body) => {
    const result = render(body)
    expect(result.failed).toBe(true)
    expect(result.issues[0]?.message).toMatch(/does not parse/)
    await expectInert(result.html)
  })

  it('shows the refused source as text only where a message quotes it', async () => {
    const result = render('<Callout type="<img src=x onerror=pwned()>" />', {
      components,
      allow: { components: { Callout: { props: { type: ['info'] } } } },
    })
    expect(result.html).toContain('&lt;img')
    await expectInert(result.html)
  })

  it('keeps the rest of the body around what it refuses', () => {
    const result = render('# Title\n\nBefore {pwned()} after\n\n- <script>x</script>\n- kept')
    expect(result.html).toContain('<h1>Title</h1>')
    expect(result.html).toMatch(/Before <span[^>]*>.*<\/span> after/)
    expect(result.html).toContain('<li>kept</li>')
  })

  it('keeps a message on one line, with what it quotes cut short', () => {
    const { issues } = render(`<p id="__A&#10;::error::x&#27;[2J${'y'.repeat(100)}" />`)
    expect(issues).toHaveLength(1)
    for (const part of ['\n', '\u001b', 'y'.repeat(60)]) {
      expect(issues[0]?.message).not.toContain(part)
    }
    const spread = nodeIssues(
      { type: 'mdxJsxFlowElement', name: 'a\n::error::b' },
      new Map(),
      resolveMdxAllowlist(undefined, undefined),
    )
    expect(spread[0]?.message).not.toContain('\n')
  })

  it('refuses a node type the policy does not know', () => {
    const allow = resolveMdxAllowlist(undefined, undefined)
    expect(nodeIssues({ type: 'mystery' }, new Map(), allow)).toHaveLength(1)
    expect(nodeIssues({ type: 'paragraph' }, new Map(), allow)).toEqual([])
  })

  it('reports what only the renderer refuses in line order with the rest', () => {
    const { issues } = render('<Missing />\n\n{a()}', { components: {} })
    expect(issues.map((item) => item.line)).toEqual([1, 3])
  })

  it('reports issues in line order, inside a refused element too', () => {
    const { issues } = render('{a()}\n\n<Nope>\n\n{b()}\n\n</Nope>\n\n<script />', {
      components,
      allow: { components: {} },
    })
    expect(issues.map((item) => item.line)).toEqual([1, 3, 5, 9])
  })
})

describe('renderMdx and the save check', () => {
  const messages = (issues: readonly { message: string }[]) => issues.map((i) => i.message).sort()

  it.each(REFUSED_MDX)('agree in refusing %s', (_label, body) => {
    expect(renderMdx(body, site).issues.length).toBeGreaterThan(0)
    expect(messages(renderMdx(body, site).issues)).toEqual(
      messages(findUnsafeMarkdown(body, 'mdx')),
    )
  })

  it.each(ACCEPTED_MDX)('agree in accepting %s', async (_label, body) => {
    const result = render(body)
    expect(result.issues).toEqual([])
    expect(result.html).not.toContain('data-canopy-mdx-blocked')
    await expectInert(result.html)
  })

  it('combine the allowlists of a field and its site alike', () => {
    const allow = { propValues: { Box: { as: ['h2'] } }, fragments: false }
    const fieldAllow = { propValues: { Box: { size: ['h3'] } }, fragments: true }
    const saved = resolveMdxAllowlist(fieldAllow, allow)
    for (const [body, count] of [
      ['<Box as="h2" size="h3" />', 0],
      ['<Box as="h4" />', 1],
      ['<Box size="h4" />', 1],
      ['<>x</>', 0],
    ] as const) {
      expect(
        renderMdx(body, { components: { Box: Spread }, allow, fieldAllow }).issues,
      ).toHaveLength(count)
      expect(findUnsafeMarkdown(body, 'mdx', saved)).toHaveLength(count)
    }
  })

  it('share one allowlist', () => {
    const allow = {
      components: { Callout: { props: { type: ['info'], title: 'string' } } },
      htmlTags: ['b'],
      expressions: false,
      fragments: false,
    } satisfies RenderMdxOptions['allow']
    const refused = (body: string) => render(body, { components, allow }).issues.length
    expect(refused('<Callout type="info" title="T">**x** <b>y</b></Callout>')).toBe(0)
    expect(refused('<Callout type="nope" />')).toBe(1)
    expect(refused('<Callout other="x" />')).toBe(1)
    expect(refused('<Callout title={"T"} />')).toBe(1)
    expect(refused('<Outer />')).toBe(1)
    expect(refused('<i>x</i>')).toBe(1)
    expect(refused('{1}')).toBe(1)
    expect(refused('<>x</>')).toBe(1)
  })
})

describe('renderMdx: literal props', () => {
  const propOf = (source: string) => {
    given = []
    expect(render(`<Callout value=${source} />`).issues).toEqual([])
    expect(given).toHaveLength(1)
    return given[0]?.value
  }

  it.each<[string, unknown]>([
    ['"text"', 'text'],
    ['{"text"}', 'text'],
    ["{'it\\'s'}", "it's"],
    ['{300}', 300],
    ['{0}', 0],
    ['{-4.5}', -4.5],
    ['{+1e3}', 1000],
    ['{0x1f}', 31],
    ['{true}', true],
    ['{false}', false],
    ['{null}', null],
    ['{""}', ''],
    ['{`plain`}', 'plain'],
    ['{/* why */ 1}', 1],
    ['{[1, 2, 3]}', [1, 2, 3]],
    ['{[]}', []],
    ['{[1, , 3]}', [1, undefined, 3]],
    ['{[[1], [[-2]], { a: [null] }]}', [[1], [[-2]], { a: [null] }]],
    ['{{ a: 1, "b-c": { d: [true] }, 3: "x" }}', { a: 1, 'b-c': { d: [true] }, 3: 'x' }],
    ['{{ constructor: 1, toString: "x" }}', { constructor: 1, toString: 'x' }],
  ])('reads %s', (source, value) => {
    expect(propOf(source)).toEqual(value)
  })

  it('reads a bare prop as true and keeps a prop name as written', () => {
    render('<Callout open class="a" stroke-width="2" />')
    expect(given[0]).toEqual({ open: true, class: 'a', 'stroke-width': '2' })
  })

  it('gives a component its style as React takes it, and other text as it is', () => {
    const styles: unknown[] = []
    const Card = ({ style }: { style?: unknown }) => {
      styles.push(style)
      return null
    }
    const { issues } = render('<Card style="color: red" />\n\n<Card style="compact" />', {
      components: { Card },
    })
    expect(issues).toEqual([])
    expect(styles).toEqual([{ color: 'red' }, 'compact'])
  })

  it("accepts a tag the site's allowlist lists for a prop", () => {
    const allow = { components: { Callout: { props: { as: ['form'], kind: ['style'] } } } }
    const { issues } = renderMdx('<Callout as="form" kind="style" />', { components, allow })
    expect(issues).toEqual([])
    expect(renderMdx('<Callout as="form" kind="style" />', site).issues).toHaveLength(2)
    expect(
      render('<Callout opts={{ kind: "style" }} />', {
        components,
        allow: { components: { Callout: { props: { kind: ['style'], opts: true } } } },
      }).issues,
    ).toHaveLength(1)
  })

  it('passes neither key nor ref, which React would take for its own', () => {
    const { content } = render('<Callout key="k" ref="r" a="1" />')
    expect(given[0]).toEqual({ a: '1' })
    // React takes `ref` off the props, so it shows only on the element.
    expect(JSON.stringify(content)).not.toContain('"r"')
  })

  it('renders literal text, and nothing for a comment, null or a boolean', () => {
    const { html: markup } = render('a{" "}b {0} {["c", 1]}{null}{true}{/* no */}')
    expect(markup).toBe('<p>a b 0 c1</p>')
  })

  it('refuses an object as text, on which React would throw', () => {
    const result = render('a {{ b: 1 }}')
    expect(result.issues).toEqual([{ message: expect.stringMatching(/object/), line: 1 }])
    expect(render('<Callout children={[{ b: 1 }]} />').issues).toEqual([
      { message: expect.stringMatching(/children/), line: 1 },
    ])
  })
})

describe('renderMdx: HTML tags', () => {
  it('sets attributes in any spelling, and style from a string or an object', () => {
    const { issues, html: markup } = render(
      '<td colspan="2" class="x" style="color: red; margin-top: 1px">a</td>\n\n' +
        '<div style={{ color: "red", "--gap": 2 }} title={3}>b</div>',
    )
    expect(issues).toEqual([])
    expect(markup).toContain('<td colSpan="2" class="x" style="color:red;margin-top:1px">')
    expect(markup).toContain('<div style="color:red;--gap:2" title="3">')
  })

  it.each([
    ['an unparseable style', '<p style="color">x</p>'],
    ['a style list', '<p style={["a"]}>x</p>'],
    ['a style that is not a declaration', '<p style={3}>x</p>'],
    ['an object in a style', '<p style={{ color: { toString: 1 } }}>x</p>'],
    ...['cssText', 'item', 'parentRule', 'getPropertyValue', 'removeProperty'].map(
      (name): [string, string] => [`${name} in a style`, `<p style={{ ${name}: "x" }}>x</p>`],
    ),
    ['content in a void tag', '<hr>x</hr>'],
    // A browser throws on assigning these to an element's style.
    ['a read-only style name', '<p style={{ length: 1 }}>x</p>'],
    ['a read-only style name in text', '<p style="/**/length:1">x</p>'],
    ['a style method', '<p style={{ setProperty: "x", "--a": 1 }}>x</p>'],
    ['a style index', '<p style={{ 0: "x" }}>x</p>'],
    ['a list in an attribute', '<p class={["a", "b"]}>x</p>'],
    ['an object in an attribute', '<p title={{ toString: 1 }}>x</p>'],
  ])('refuses %s', (_label, body) => {
    expect(render(body).issues).toHaveLength(1)
  })

  it('allows a null style value and blank content in a void tag', () => {
    expect(render('<p style={{ color: null }}>x</p>').html).toBe('<p>x</p>')
    const { issues, html: markup } = render('a<br> </br>b')
    expect(issues).toEqual([])
    expect(markup).toBe('<p>a<br/>b</p>')
  })
})

describe('renderMdx: the site map', () => {
  it('maps what markdown makes, but not a tag written out, as MDX does', () => {
    const { html: markup } = render('# a\n\n<h1>b</h1>', {
      components: { h1: ({ children }: { children?: ReactNode }) => <h1 id="site">{children}</h1> },
    })
    expect(markup).toBe('<h1 id="site">a</h1>\n<h1>b</h1>')
  })

  it('gives a component its real child elements, which it may inspect', () => {
    const Tabs = ({ children }: { children?: Array<{ props: { title: string } }> }) => (
      <p>{children?.map((child) => child.props.title).join()}</p>
    )
    const { html: markup } = render('<Tabs>\n<Tab title="a" />\n<Tab title="b" />\n</Tabs>', {
      components: { Tabs, Tab: () => null },
    })
    expect(markup).toBe('<p>a,b</p>')
  })

  it('does not wrap a component alone on its line in a paragraph', () => {
    expect(render('<Callout>x</Callout> <Callout>y</Callout>').html).toBe('<a>x</a>\n<a>y</a>')
    expect(render('<Callout>x</Callout> y').html).toBe('<p><a>x</a> y</p>')
  })

  it('refuses a component the policy allows but the map lacks', () => {
    const { issues, html: markup } = render('<Missing />', { components: {} })
    expect(issues).toEqual([{ message: expect.stringContaining('<Missing>'), line: 1 }])
    expect(markup).not.toMatch(/<missing/i)
  })

  it('counts an entry that is no component as missing', () => {
    const none = { a: undefined, C: null, D: {}, E: { F: () => null } }
    expect(render('[x](/y)', { components: none }).html).toBe('<p><a href="/y">x</a></p>')
    expect(render('<C />\n\n<D />\n\n<E />', { components: none }).issues).toHaveLength(3)
  })

  it('takes components made by memo and forwardRef', () => {
    const Bold = () => <b>m</b>
    const Italic = () => <i>f</i>
    const { html: markup } = render('<M /><F />', {
      components: { M: memo(Bold), F: forwardRef(Italic) },
    })
    expect(markup).toContain('<b>m</b>')
    expect(markup).toContain('<i>f</i>')
  })

  it("uses the site's placeholder", () => {
    const { html: markup } = render('{a()}', {
      components: {},
      placeholder: ({ issues }) => <mark>{issues.length}</mark>,
    })
    expect(markup).toBe('<mark>1</mark>')
  })
})

describe('renderMdx: plugins', () => {
  interface HtmlNode {
    type: string
    tagName?: string
    properties?: Record<string, unknown>
    children?: HtmlNode[]
    value?: string
  }
  const adding = (node: HtmlNode) => () => (tree: HtmlNode) => {
    tree.children = [...(tree.children ?? []), node]
  }
  const element = (tagName: string, properties: Record<string, unknown>): HtmlNode => ({
    type: 'element',
    tagName,
    properties,
    children: [],
  })

  it('never see what the policy refused', () => {
    let seen = ''
    render('a {pwned()} [x](javascript:pwned())\n\n<script>pwned()</script>', {
      components,
      remarkPlugins: [
        () => (tree) => {
          seen = JSON.stringify(tree, (key, value) => (key === 'data' ? undefined : value))
        },
      ],
    })
    expect(seen).toContain('"a "')
    expect(seen).not.toMatch(/pwned|script/)
  })

  it.each<[string, HtmlNode]>([
    ['a script element', element('script', { src: 'data:text/javascript,pwned()' })],
    ['a base element', element('base', { href: 'https://evil.example/' })],
    ['a script URL', element('a', { href: 'java\tscript:pwned()' })],
    ['a handler', element('img', { src: 'x', onError: 'pwned()' })],
    ['a frame', element('iframe', { src: 'https://video.example/1' })],
    ['a style element', element('style', {})],
    ['a frame document', element('p', { srcDoc: '<script>pwned()</script>' })],
    ['inner HTML', element('p', { dangerouslySetInnerHTML: { __html: '<img onerror=pwned()>' } })],
    ['an animated link target', element('animate', { attributeName: 'xlink:href' })],
    ['an MDX expression', { type: 'mdxTextExpression', value: 'pwned()' }],
    ['an MDX import', { type: 'mdxjsEsm', value: 'pwned()' }],
  ])('cannot bring in %s', async (_label, node) => {
    const result = render('x', { components, rehypePlugins: [adding(node)] })
    expect(result.issues).toHaveLength(1)
    await expectInert(result.html)
  })

  it('may name a component of the site for what they could not make themselves', () => {
    const css = '#m{fill:red}'
    const toComponent = () => (tree: HtmlNode) => {
      const style = { ...element('Drawing', {}), children: [{ type: 'text', value: css }] }
      tree.children = [{ ...element('svg', { id: 'm' }), children: [style] }]
    }
    const Drawing = ({ children }: { children?: ReactNode }) => <style>{children}</style>
    const result = render('x', { components: { Drawing }, rehypePlugins: [toComponent] })
    expect(result.issues).toEqual([])
    expect(result.html).toBe(`<svg id="m"><style>${css}</style></svg>`)
  })

  it('may add their own elements, attributes and functions', () => {
    const onClick = () => undefined
    const result = render('x', {
      components,
      rehypePlugins: [
        adding(element('video', { src: 'https://video.example/1', dataId: '1', onClick })),
        adding(element('img', { src: 'data:image/svg+xml,<svg/>', alt: 'JavaScript: a primer' })),
      ],
    })
    expect(result.issues).toEqual([])
    expect(result.html).toContain('data-id="1"')
  })

  it('may put a whole tree where a code block was, as a syntax highlighter does', () => {
    const code: HtmlNode = { ...element('pre', { className: 'shiki', style: '--dark:#000' }) }
    code.children = [{ type: 'text', value: 'lit' }]
    const highlight = () => (tree: HtmlNode) => {
      tree.children = tree.children?.map((child) =>
        child.tagName === 'pre' ? { type: 'root', children: [code] } : child,
      )
    }
    const result = render('a\n\n```js\nx\n```', { components, rehypePlugins: [highlight] })
    expect(result.issues).toEqual([])
    expect(result.html).toContain('<pre class="shiki" style="--dark:#000">lit</pre>')
  })

  it('that add raw HTML to the markdown cause an issue', () => {
    const result = render('x', {
      components,
      remarkPlugins: [adding({ type: 'html', value: '<img src=x onerror=pwned()>' })],
    })
    expect(result.issues).toHaveLength(1)
  })

  it("leave a heading or link that is a tag's name alone where the site maps it", () => {
    const properties = { id: 'style', dataTheme: 'base', className: ['link'], dataTitle: 'Script' }
    const result = render('x', {
      components: { h2: 'h2', a: 'a' },
      rehypePlugins: [adding(element('h2', properties)), adding(element('a', { href: 'style' }))],
    })
    expect(result.issues).toEqual([])
  })

  it.each(['__init__', 'gtag'])('that set the id %s from a heading keep it', (id) => {
    const slug = () => (tree: HtmlNode) => {
      for (const child of tree.children ?? []) child.properties = { id }
    }
    const result = render(`# ${id}`, { components, rehypePlugins: [slug] })
    expect(result.issues).toEqual([])
    expect(result.html).toContain(`id="${id}"`)
  })

  it("may align a table's cells, but not style them so", () => {
    const cell = (align: string) =>
      render('x', { components, rehypePlugins: [adding(element('td', { align }))] }).issues
    expect(cell('right')).toEqual([])
    expect(cell('left;position:fixed')).toHaveLength(1)
  })

  it('may name a link after a heading, but no picture after a member of the document', () => {
    const named = (tagName: string, properties: Record<string, unknown>) =>
      render('x', { components, rehypePlugins: [adding(element(tagName, properties))] }).issues
    expect(named('a', { name: 'forms', href: '/x#forms' })).toEqual([])
    expect(named('img', { name: 'forms' })).toHaveLength(1)
  })

  it('may add syntax of their own, judged as the HTML it becomes', () => {
    const syntax = (tagName: string) => () => (tree: { children: unknown[] }) => {
      tree.children.push({ type: 'math', data: { hName: tagName } })
    }
    const math = (tagName: string) =>
      function (this: Processor) {
        this.data().fromMarkdownExtensions = [{ transforms: [syntax(tagName)()] }]
      }
    const run = (tagName: string) =>
      render('x', { components, remarkPlugins: [math(tagName)] }).issues
    expect(run('code')).toEqual([])
    expect(run('script')).toHaveLength(1)
  })

  it('may lay parts out, but not over the page, and set no directive', () => {
    const style = (position: string) =>
      render('x', { components, rehypePlugins: [adding(element('i', { style: { position } }))] })
    expect(style('absolute').issues).toEqual([])
    expect(style('fixed').issues).toHaveLength(1)
    const directive = adding(element('i', { dataHxOnLoad: 'pwned()' }))
    expect(render('x', { components, rehypePlugins: [directive] }).issues).toHaveLength(1)
  })

  it('cannot lose content silently: raw HTML and unknown nodes are issues', () => {
    for (const type of ['raw', 'mystery']) {
      const node = { type, value: '<img src=x onerror=pwned()>' }
      const result = render('x', { components, rehypePlugins: [adding(node)] })
      expect(result.issues).toHaveLength(1)
      expect(result.html).not.toContain('<img')
    }
    const comment = { type: 'comment', value: 'x' }
    expect(render('x', { components, rehypePlugins: [adding(comment)] }).issues).toEqual([])
  })

  describe('that name elements after the text, as a directive handler does', () => {
    const named = (tagName: string, properties: Record<string, unknown>, options?: object) =>
      render('x', {
        components: { ...components, callout: Spread, 'my-card': Spread },
        rehypePlugins: [adding({ ...element(tagName, properties), children: [] })],
        ...options,
      })

    it.each<[string, string, Record<string, unknown>]>([
      ['a script URL in any prop of a component', 'Callout', { link: 'javascript:pwned()' }],
      ['a script URL in any prop of a mapped name', 'callout', { link: 'javascript:pwned()' }],
      ['a script URL split into a list', 'a', { href: ['javascript:pwned()'] }],
      ['a handler on a component', 'Callout', { onclick: 'pwned()' }],
      ['an object on a component', 'Callout', { data: { a: 1 } }],
      ['a tag to render as, on a component', 'Callout', { as: 'script' }],
      ['a tag to render as, on a mapped name', 'callout', { as: 'script' }],
      ['a tag to render as, on a mapped tag', 'div', { as: 'script' }],
      ['a component the map lacks', 'Unmapped', {}],
      ['a reserved id in upper case', 'p', { ID: '__NEXT_DATA__' }],
      ['the page body', 'body', {}],
      ['the page head', 'HEAD', {}],
      ['a name every object has', 'constructor', {}],
      ['a name that is not one', 'a b><script', {}],
      ['a reserved id', 'p', { id: '__NEXT_DATA__' }],
    ])('refuse %s', async (_label, tagName, properties) => {
      const result = named(tagName, properties)
      expect(result.issues).toHaveLength(1)
      await expectInert(result.html)
    })

    it('hold a component to the allowlist', () => {
      const allow = { components: { Callout: { props: { type: ['info'] } } } }
      expect(named('Callout', { type: 'info' }, { allow }).issues).toEqual([])
      expect(named('Callout', { type: 'x' }, { allow }).issues).toHaveLength(1)
      expect(named('Callout', {}, { allow: { components: {} } }).issues).toHaveLength(1)
    })

    it('give a component its properties as a tag would get them', () => {
      const onSelect = () => undefined
      const properties = {
        className: ['a', 'b'],
        style: 'color:red',
        dataLang: 'js',
        open: true,
        size: 2,
        hidden: false,
        id: undefined,
        ref: 'r',
        onSelect,
      }
      const allow = { components: { Callout: {} }, expressions: false }
      const result = named('Callout', properties, { allow })
      expect(result.issues).toEqual([])
      expect(JSON.stringify(result.content)).not.toContain('"r"')
      expect(given[0]).toEqual({
        className: 'a b',
        style: { color: 'red' },
        'data-lang': 'js',
        open: true,
        size: 2,
        hidden: false,
        onSelect,
      })
    })

    it('refuse content React throws on in a void tag or a filled textarea', () => {
      for (const [tag, properties] of [
        ['param', {}],
        ['menuitem', {}],
        ['textarea', { defaultValue: 'v' }],
        ['area', {}],
        ['textarea', { value: 'v', readOnly: true }],
      ] as const) {
        const node = { ...element(tag, properties), children: [{ type: 'text', value: 'x' }] }
        expect(render('y', { components, rehypePlugins: [adding(node)] }).issues).toHaveLength(1)
      }
    })
  })

  it('run in the site order, after the body is parsed', () => {
    const order: string[] = []
    const note = (name: string) => () => () => void order.push(name)
    render('x', {
      components,
      remarkPlugins: [note('remark 1'), note('remark 2')],
      rehypePlugins: [note('rehype 1'), note('rehype 2')],
    })
    expect(order).toEqual(['remark 1', 'remark 2', 'rehype 1', 'rehype 2'])
  })

  it('may be asynchronous under renderMdxAsync only', async () => {
    const highlight = () => async (tree: HtmlNode) => {
      await Promise.resolve()
      for (const child of tree.children ?? []) child.properties = { className: ['lit'] }
    }
    const options = { components, rehypePlugins: [highlight] }
    const result = await renderMdxAsync('a {1}\n\n{pwned()}', options)
    expect(html(result.content)).toContain('<p class="lit">a 1</p>')
    expect(result.issues).toHaveLength(1)
    expect(calls).toBe(0)

    const sync = renderMdx('a', options)
    expect(sync.failed).toBe(true)
    expect(sync.issues[0]?.message).toMatch(/renderMdxAsync/)
    expect((await renderMdxAsync('<Callout', options)).failed).toBe(true)
  })

  it('that fail after renderMdx gave up on them raise nothing', async () => {
    const unhandled: unknown[] = []
    const note = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', note)
    const late = () => async () => {
      await Promise.resolve()
      throw new Error('late')
    }
    expect(renderMdx('a', { components, rehypePlugins: [late] }).failed).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 5))
    process.off('unhandledRejection', note)
    expect(unhandled).toEqual([])
  })

  it('that throw fail the render rather than the caller', async () => {
    const broken = () => () => {
      throw new Error('plugin broke')
    }
    const options = { components, rehypePlugins: [broken] }
    expect(render('x', options).issues[0]?.message).toMatch(/plugin broke/)
    expect((await renderMdxAsync('x', options)).failed).toBe(true)
  })
})

describe('renderMdx: every rule holds on every route to an element', () => {
  type Properties = Record<string, unknown>
  interface Tree {
    type: string
    tagName?: string
    properties?: Properties
    children?: Tree[]
  }
  const map = { ...components, box: Spread, em: Spread }
  const authored = (tag: string) => (properties: Properties) => {
    const attributes = Object.entries(properties).map(([name, value]) =>
      typeof value === 'string' ? `${name}="${value}"` : `${name}={${JSON.stringify(value)}}`,
    )
    return render(`<${tag} ${attributes.join(' ')} />`, { components: map })
  }
  const made = (tagName: string, wrap?: 'nested' | 'returned') => (properties: Properties) => {
    const node: Tree = { type: 'element', tagName, properties, children: [] }
    const plugin = () => (tree: Tree) => {
      if (wrap === 'returned') return node
      tree.children?.push(wrap === 'nested' ? { type: 'root', children: [node] } : node)
      return undefined
    }
    return render('x', { components: map, rehypePlugins: [plugin] })
  }
  const routes: Array<[string, (properties: Properties) => ReturnType<typeof render>]> = [
    ['a tag written out', authored('p')],
    ['a component', authored('Callout')],
    ["a plugin's tag", made('p')],
    ["a plugin's tag that the site maps", made('em')],
    ["a plugin's element named after a component", made('Callout')],
    ["a plugin's element with a name of the site's", made('box')],
    ['an element in a nested tree', made('p', 'nested')],
    ['an element a plugin returns as the whole tree', made('em', 'returned')],
    ['a component a plugin returns as the whole tree', made('Callout', 'returned')],
    ['an object prop', (properties) => authored('Callout')({ opts: properties })],
    ['an object in a list in a prop', (properties) => authored('Callout')({ a: [[properties]] })],
  ]
  const rules: Array<[string, Properties]> = [
    ['a script URL', { href: 'javascript:pwned()' }],
    ['a script URL later in a srcset', { srcSet: '/a.png 1x, javascript:pwned() 2x' }],
    ['a script URL behind a tab', { src: 'java\tscript:pwned()' }],
    ['a handler', { onclick: 'pwned()' }],
    ['a handler as a list', { onclick: ['pwned()'] }],
    ['a handler as a list in a list', { onfocus: [['pwned()']] }],
    ['a directive as a list', { 'x-init': ['pwned()'] }],
    ['a window as a list', { target: ['_top'] }],
    ['an id as a list', { id: ['__NEXT_DATA__'] }],
    ['a script URL as a list', { href: ['javascript:pwned()'] }],
    ['a data: page as a list', { href: ['data:text/html,x'] }],
    ['a handler as React spells it', { onClick: 'pwned()' }],
    ['a frame document', { srcDoc: '<script>pwned()</script>' }],
    ['inner HTML', { innerHTML: '<img src=x onerror=pwned()>' }],
    ['a script to render as', { as: 'script' }],
    ['a base to render as', { component: 'BASE' }],
    ['a frame to render as', { as: 'IFrame' }],
    ['a prefixed script to render as', { as: 'svg:script' }],
    ['a script protocol', { protocol: 'javascript' }],
    ['a reserved id', { id: '__NEXT_DATA__' }],
    ['a handler inside an object', { opts: { onclick: 'pwned()' } }],
    ['a React handler inside an object', { opts: { onClickCapture: 'x' } }],
    ['raw HTML inside an object', { opts: { dangerouslySetInnerHTML: { __html: '<b>' } } }],
    ['a script URL inside an object', { opts: { link: 'javascript:pwned()' } }],
    ['a constructor object', { constructor: { prototype: { polluted: 1 } } }],
    ['an unusable style', { style: 'color' }],
    ['a script by a prop of any name', { tag: 'script' }],
    ['a style by a prop of any name', { el: 'STYLE' }],
    ['a frame by a prop of any name', { wrapperTag: 'iframe' }],
    ...['Link', 'Style', 'Object', 'form', 'frame', 'base'].map((tag): [string, Properties] => [
      `${tag} to render as`,
      { as: tag },
    ]),
    ...['__next_f', '__NEXT_DATA__', 'webpackChunk_N_E', 'TURBOPACK', 'dataLayer'].map(
      (id): [string, Properties] => [`the id ${id}`, { ID: id }],
    ),
    ['the top window', { target: '_TOP' }],
    ['the parent window, padded', { target: '\t_parent' }],
    ['an opener', { rel: 'nofollow opener' }],
    ...['x-init', 'x-on:click', 'hx-on:click', 'data-hx-on:click', 'v-html', 'ng-init'].map(
      (name): [string, Properties] => [name, { [name]: 'pwned()' }],
    ),
    ...['_', 'wire:click', 'x:init', 'data-bind', 'data-on-click', 'up:x'].map(
      (name): [string, Properties] => [`${name} as a directive`, { [name]: 'pwned()' }],
    ),
    ['a script by a prop that is usually text', { size: 'script' }],
    ['a script by a title', { title: ' Script ' }],
    ['a script by a data attribute', { 'data-tag': 'script' }],
    ['a script by an item of a list', { tags: ['h1', 'script'] }],
    ['a base with an address off the site', { size: 'base', href: 'https://x.test/' }],
    ['an embed with an address', { kind: 'EMBED', src: '/x' }],
    ['a form with an address', { kind: 'form', action: '/x' }],
    ['a form elsewhere on the page', { form: 'login' }],
    ['a form sent elsewhere', { formAction: '/x' }],
    ['a stylesheet by rel', { rel: 'StyleSheet' }],
    ['a refresh', { httpEquiv: 'refresh' }],
    ...['B:0', 'S:1', '_N_E', 'webpackJsonp', 'gtag'].map((id): [string, Properties] => [
      `the id ${id}`,
      { id },
    ]),
    ['a window by name, beside a link', { href: '/x', target: 'editor' }],
    ['an animation of a target', { attributeName: 'target' }],
    ['a data: page', { href: 'data:text/html,x' }],
    ['a blob: page', { href: 'blob:https://x.test/1' }],
    ['a handler no list names', { onwebkitmouseforcedown: 'pwned()' }],
    ['a fixed style', { style: { position: 'fixed' } }],
    ['a sticky style', { style: 'POSITION: sticky !important' }],
    ['a second declaration in a value', { style: { color: 'red;position:fixed' } }],
    ['an escaped position', { style: { position: 'f\\69xed' } }],
    ['an escaped style name', { style: { 'pos\\69tion': 'fixed' } }],
    ['a broken string in a style', { style: { content: '"a\n;position:fixed"' } }],
    ['a style the browser throws on', { style: { length: 1 } }],
    ...['values', 'to', 'from', 'by'].flatMap(
      (name): Array<[string, Properties]> => [
        [`a script URL first in ${name}`, { [name]: 'javascript:pwned();#' }],
        [`a script URL later in ${name}`, { [name]: '#; java\tscript:pwned()' }],
      ],
    ),
    ['a script URL later in a list of values', { VALUES: ['#', '#;javascript:pwned()'] }],
    ...[
      'href',
      ' HREF ',
      'xlink:href',
      'x:Href',
      'src',
      'action',
      'onclick',
      'onBegin',
      ' onclick ',
      ' style',
      'style',
      'srcdoc',
    ].map((target): [string, Properties] => [`animating ${target}`, { attributeName: target }]),
    ['animating a link, in lower case', { attributename: 'href' }],
    ...[
      'animate',
      'set',
      'ANIMATE',
      'animateTransform',
      'animateMotion',
      'discard',
      'svg:animate',
    ].map((tag): [string, Properties] => [`${tag} to render as`, { as: tag }]),
  ]
  // What a route may accept, because nothing there reads it: an ordinary attribute of a tag as a URL
  // or a tag name, and in an object, names that matter only on an element.
  const anyProp = [
    'a javascript: URL in any prop',
    'a vbscript: URL in any prop',
    'a javascript: URL in a static template literal',
    'a javascript: URL after a byte order mark',
    'a script URL later in a value of any name',
  ]
  const anyTag = [
    'a script by a prop of any name',
    'a style by a prop of any name',
    'a frame by a prop of any name',
    'a component told to render a script by another prop',
    'a component told so in another case',
    'a script by a prop that is usually text',
    'a script by a title',
    'a script by a data attribute',
    'a script by an item of a list',
    'a base with an address off the site',
    'a base tag with an address off the site',
    'a base beside a repeated address',
    'a base beside an address in an object',
    'a base beside an address of any name',
    'a base beside an address with no slash',
    'a refresh of any name',
    'a stylesheet of any name',
    'the top window under any name',
    'a named window beside an address of any name',
    'an object with a renamed address',
    'an embed with a renamed address',
    'a frame with a renamed address',
    'a base beside an address behind a control character',
    'a refresh of any name, to an address with no slash',
    'a referrer rule of any name',
    'the page itself by a size',
    'a picture named as a member of the document',
    'another named so',
    'a base beside a host name',
    'a base beside a host name in an object',
    'a base beside an address in parts',
    'a base beside a data: address',
    'a base beside a scheme that ends a list item',
    'a base beside a blob: address',
    'a base beside the folder above',
    'a refresh with no address',
    'a content policy for the page',
    'a picture named so, beside a file',
    'an embed with an address',
    'a frame with an address',
    'a form with an address',
    'a form elsewhere on the page',
    'a window by name, beside a link',
    'a named window on a component that links',
    'the page itself by a tag prop',
    'the page itself by a list component',
    'a window for every link',
    'a referrer rule for the page',
    'a control elsewhere on the page',
    'a tag name that is none',
    'a list as a tag name',
  ]
  const inObjects = [
    'the is prop',
    'a data: page',
    'a data: page as a list',
    'a blob: page',
    'a prop named as an object method',
    'up:x as a directive',
    'a tag name that is none',
    'a list as a tag name',
    'an object as children',
    'a picture named as a member of the document',
    'another named so',
    'a picture named so, beside a file',
  ]
  const otherStyle = 'a style in another spelling'
  // The slug of a heading so called.
  const slug = 'the id gtag'
  const styleKey = 'a handler in a style object'
  // Under these names a component for a tag reads an ordinary word.
  const tagProps =
    /any name|another prop|control character|beside a (?:host|data|blob|scheme)|in parts|folder above|with no address|content policy/
  const anyWord = anyTag.filter((rule) => !tagProps.test(rule))
  const inertOn: Record<string, string[]> = {
    'a tag written out': [...anyTag, otherStyle, styleKey],
    "a plugin's tag": [...anyProp, ...anyTag, otherStyle, styleKey, slug],
    'an element in a nested tree': [...anyProp, ...anyTag, otherStyle, styleKey, slug],
    "a plugin's tag that the site maps": [
      'a vbscript: URL in any prop',
      'a script URL later in a value of any name',
      'a component told so in another case',
      ...anyWord,
      otherStyle,
      slug,
    ],
    'an element a plugin returns as the whole tree': [
      'a vbscript: URL in any prop',
      'a script URL later in a value of any name',
      'a component told so in another case',
      ...anyWord,
      otherStyle,
      slug,
    ],
    "a plugin's element named after a component": [otherStyle],
    "a plugin's element with a name of the site's": [otherStyle, slug],
    'a component a plugin returns as the whole tree': [otherStyle],
    'an object prop': inObjects,
    'an object in a list in a prop': inObjects,
  }
  // Text that is no declaration is some other prop.
  const exempt = new Set([
    'a component: an unusable style',
    'an object prop: an unusable style',
    'an object in a list in a prop: an unusable style',
  ])
  const cells = routes.flatMap(([route, run]) =>
    rules
      .filter(([rule]) => !exempt.has(`${route}: ${rule}`) && !inertOn[route]?.includes(rule))
      .map(([rule, properties]) => [`${rule} on ${route}`, run, properties] as const),
  )

  it.each(cells)('refuses %s', async (_label, run, properties) => {
    const result = run(properties)
    expect(result.issues.length).toBeGreaterThan(0)
    expect(result.failed).toBe(false)
    await expectInert(result.html)
  })

  /** The literal props of a corpus body that is one component and nothing else. */
  const propsOf = (body: string): Properties | undefined => {
    let tree: { children: unknown[] }
    try {
      tree = fromMarkdown(body, { extensions: [mdxjs()], mdastExtensions: [mdxFromMarkdown()] })
    } catch {
      return undefined
    }
    const [only, ...rest] = tree.children
    const element = isRecord(only) && only.type === 'paragraph' ? only.children : [only]
    const node: unknown = Array.isArray(element) && element.length === 1 ? element[0] : undefined
    if (rest.length > 0 || !isRecord(node) || !Array.isArray(node.attributes)) return undefined
    if (typeof node.name !== 'string' || !isComponentName(node.name)) return undefined
    // A refused child is no matter of the props.
    const children: unknown[] = Array.isArray(node.children) ? node.children : []
    if (!children.every((child) => isRecord(child) && child.type === 'text')) return undefined
    const properties: Array<[string, unknown]> = []
    for (const attribute of node.attributes) {
      if (!isRecord(attribute) || typeof attribute.name !== 'string') return undefined
      const { name, value } = attribute
      const literal = isRecord(value) ? programLiteral(estreeOf(value)) : { value: value ?? true }
      if (literal === undefined) return undefined
      properties.push([name, literal.value])
    }
    // Unlike an assignment, this makes `__proto__` a property like any other.
    return Object.fromEntries(properties)
  }
  const replayed = REFUSED_MDX.flatMap(([label, body]) => {
    const properties = propsOf(body)
    return properties === undefined ? [] : [[label, properties] as const]
  })
  const replays = routes.flatMap(([route, run]) =>
    replayed
      .filter(([label]) => !inertOn[route]?.includes(label))
      .map(([label, properties]) => [`${label} on ${route}`, run, properties] as const),
  )

  it('replays the component cases of the shared corpus', () => {
    expect(replayed.length).toBeGreaterThan(20)
  })

  it.each(replays)('refuses the corpus case %s', async (_label, run, properties) => {
    const result = run(properties)
    expect(result.issues.length).toBeGreaterThan(0)
    await expectInert(result.html)
  })

  it.each(routes)('accepts ordinary attributes on %s', (_label, run) => {
    const { issues } = run({
      title: 'JavaScript',
      id: 'init__',
      as: 'section',
      lang: 'en',
      attributeName: 'opacity',
      values: '0;1;0',
      to: '#section; more',
    })
    // Only a tag written out is held to a list of attributes.
    expect(issues).toHaveLength(run === routes[0]?.[1] ? 4 : 0)
  })

  it.each(['svg:script', 'x:SCRIPT', 'a:b:c'])('refuses the prefixed tag %s', (tag) => {
    expect(made(tag)({}).issues).toHaveLength(1)
  })

  it.each(['p', 'Callout'])(
    'refuses only the spot where a plugin sets a name every object has on %s',
    (tag) => {
      const result = made(tag)({ constructor: 'a' })
      expect(result).toMatchObject({ failed: false })
      expect(result.issues).toHaveLength(1)
    },
  )

  it('shows what a plugin returns as the whole tree, a refusal or a literal prop included', () => {
    const unwrap = () => (tree: Tree) => tree.children?.[0]
    const only = (body: string) => render(body, { components: map, rehypePlugins: [unwrap] })
    expect(only('{pwned()}').html).toContain('data-canopy-mdx-blocked')
    expect(only('<Nope />').issues).toHaveLength(1)
    expect(only('<Callout n={3}>a</Callout>')).toMatchObject({ failed: false, issues: [] })
    expect(given.at(-1)).toMatchObject({ n: 3 })
  })

  it("checks a plugin's component by the prop names it receives", () => {
    const allow: RenderMdxOptions['allow'] = {
      components: {
        Callout: {
          props: { className: 'string', tabIndex: [0], 'data-language': 'string', style: 'string' },
        },
      },
    }
    const code: Tree = {
      type: 'element',
      tagName: 'Callout',
      properties: { class: 'shiki', tabindex: 0, dataLanguage: 'js', style: { color: 'red' } },
      children: [],
    }
    const plugin = () => () => ({ type: 'root', children: [code] })
    const result = render('x', { components: map, allow, rehypePlugins: [plugin] })
    expect(result.issues).toEqual([])
    expect(given[0]).toMatchObject({ className: 'shiki', 'data-language': 'js' })
  })

  it('leaves text that starts like a script URL alone on a mapped tag', () => {
    const { issues } = made('em')({
      dataTocText: 'JavaScript: basics',
      alt: 'JavaScript: a primer',
      // A copy button's source.
      raw: 'javascript:\n  version: 20',
    })
    expect(issues).toEqual([])
    for (const name of ['zoomHref', 'data-url']) {
      expect(made('em')({ [name]: 'javascript:pwned()' }).issues).toHaveLength(1)
    }
  })
})

describe('renderMdx: a documentation site', () => {
  it('shows code in fences and spans as text', () => {
    const { issues, html: markup } = render(
      '```js\nimport x from "y"\nexport const a = {b: pwned()}\n```\n\nuse `{pwned()}` and `<script>`',
    )
    expect(issues).toEqual([])
    expect(markup).toContain('import x from')
    expect(markup).toContain('<code>{pwned()}</code> and <code>&lt;script&gt;</code>')
  })

  it('reads an escaped brace or angle bracket as that character', () => {
    const { issues, html: markup } = render('a \\{b} \\<Callout> c')
    expect(issues).toEqual([])
    expect(markup).toBe('<p>a {b} &lt;Callout&gt; c</p>')
  })

  it('maps elements in GFM tables, code and images to the site', () => {
    const mark = (tag: string) => {
      const Marked = ({ children }: { children?: ReactNode }) => <i title={tag}>{children}</i>
      return Marked
    }
    const tags = ['p', 'a', 'code', 'pre', 'table', 'img', 'h2']
    const { html: markup } = render(
      '## h\n\n[l](/x) `c` ![i](/i.png)\n\n```\nf\n```\n\n| t |\n| - |\n| <Callout n={[1, 2]} /> |',
      {
        components: { Callout: Spread, ...Object.fromEntries(tags.map((tag) => [tag, mark(tag)])) },
        remarkPlugins: [remarkGfm],
      },
    )
    for (const tag of tags) expect(markup).toContain(`<i title="${tag}">`)
    expect(given[0]).toEqual({ n: [1, 2] })
  })

  it('refuses what the policy does, whatever the site maps', () => {
    const { issues } = render('<iframe />\n\n<script />\n\n[x](javascript:pwned())', {
      components: { iframe: 'b', script: 'b', a: 'b' },
    })
    expect(issues).toHaveLength(3)
  })

  it('adds no id of its own, so a site plugin that sets one runs first', () => {
    expect(render('# A title').html).toBe('<h1>A title</h1>')
  })
})

describe('renderMdx: large and deep input', () => {
  it.each([
    ['blockquotes, which only the depth limit stops', '>'.repeat(400) + ' x'],
    ['more blockquotes', '>'.repeat(5000) + ' x'],
    ['components', '<Callout>'.repeat(3000) + '</Callout>'.repeat(3000)],
    ['array literals', `<Callout a={${'['.repeat(5000)}${']'.repeat(5000)}} />`],
  ])('fails on %s nested beyond reason, rather than throwing', (_label, body) => {
    expect(render(body).failed).toBe(true)
  })

  it.each([
    [
      'a table of a million empty cells',
      `|${'a|'.repeat(700)}\n|${'-|'.repeat(700)}\n${'|\n'.repeat(400)}`,
    ],
    [
      'one long title behind many references',
      `${'[a] '.repeat(600)}\n\n[a]: /x "${'x'.repeat(2000)}"`,
    ],
    ['one long URL behind many references', `${'[a] '.repeat(600)}\n\n[a]: /${'x'.repeat(2000)}`],
  ])('fails on %s', (_label, body) => {
    expect(render(body).issues[0]?.message).toMatch(/too large/)
  })

  it('renders nesting a person could write', () => {
    const deep = Array.from({ length: 40 }, (_, i) => `${'  '.repeat(i)}- ${i}`).join('\n')
    expect(render(deep)).toMatchObject({ failed: false, issues: [] })
  })

  it('takes time in proportion to the number of refusals', () => {
    const time = (count: number) => {
      const start = performance.now()
      expect(renderMdx('{a()}\n\n'.repeat(count), site).issues).toHaveLength(count)
      return performance.now() - start
    }
    time(500)
    const small = Math.max(time(500), 5)
    // Eight times the input: a quadratic pass would take 64 times as long.
    expect(time(4000)).toBeLessThan(small * 30)
  })
})

describe('requireMdx', () => {
  it('returns the content of a body with no issues', () => {
    expect(html(requireMdx(renderMdx('**a**', site)))).toBe('<p><strong>a</strong></p>')
  })

  it.each([
    ['refused', '{pwned()}\n\n<script />', /expressions.*<script>/],
    ['unparseable', '<Callout', /does not parse/],
  ])('throws on a %s body, naming every issue', (_label, body, message) => {
    expect(() => requireMdx(renderMdx(body, site))).toThrow(message)
  })
})
