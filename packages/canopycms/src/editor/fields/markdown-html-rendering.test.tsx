/**
 * What the rich-text editor puts in the page for HTML in a body. Both layers are held to the same
 * bodies: MarkdownField's editor renders none of it live, and the save check refuses it.
 */
import React, { Suspense } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { findUnsafeMarkdown } from '../../validation/markdown-safety'
import { EditorErrorBoundary } from '../components/EditorErrorBoundary'
import { createApiClientWrapper, setupMockApiClient } from '../hooks/__test__/test-utils'
import { CanopyCMSProvider } from '../theme'
import { MDXEditorLazy } from './MarkdownField'
// Preloads MarkdownField's lazy chunk, as MarkdownField.test.tsx explains.
import '@mdxeditor/editor'

vi.mock('../../api', async () => ({
  ...(await vi.importActual('../../api')),
  createApiClient: vi.fn(),
}))
vi.mock('./entry-link', () => ({ InsertEntryLink: () => null }))

let ApiClient: React.FC<{ children: React.ReactNode }>

beforeAll(async () => {
  ApiClient = createApiClientWrapper(await setupMockApiClient())
})
afterEach(cleanup)

/** The content area MarkdownField's editor draws for `body`, and whether it opened the body. */
async function draw(body: string, readOnly: boolean) {
  const onError = vi.fn()
  const view = render(
    <CanopyCMSProvider>
      <ApiClient>
        <EditorErrorBoundary
          context={{ boundary: 'rich-text' }}
          fallback={() => null}
          onCaught={onError}
        >
          <Suspense fallback={null}>
            <MDXEditorLazy
              markdown={body}
              readOnly={readOnly}
              onChange={() => {}}
              onError={onError}
              onInsert={(insert) => insert()}
              imageUploadHandler={() => Promise.reject(new Error('no uploads in this test'))}
              imagePreviewHandler={(src) => Promise.resolve(src)}
            />
          </Suspense>
        </EditorErrorBoundary>
      </ApiClient>
    </CanopyCMSProvider>,
  )
  await act(async () => {})
  return {
    content: view.container.querySelector('.canopy-mdx-content'),
    opened: onError.mock.calls.length === 0,
  }
}

const LIVE_TAGS =
  'script, iframe, object, embed, base, meta, link, style, form, input, button, select, textarea, dialog'

/** Elements and attributes under `root`, outside the editor's own controls, that a body may not add. */
function liveMarkup(root: Element): string[] {
  const found: string[] = []
  for (const element of root.querySelectorAll('*')) {
    // The editor's own controls for a table or image, which carry its CSS-module classes.
    if (element.closest('[class*="_table"] button, [class*="_image"] button')) continue
    const tag = element.tagName.toLowerCase()
    if (element.matches(LIVE_TAGS)) found.push(`<${tag}>`)
    for (const { name, value } of element.attributes) {
      if (/^on|^srcdoc$|^formaction$/.test(name)) found.push(`${tag} ${name}`)
      // eslint-disable-next-line no-control-regex
      if (/^(?:javascript|vbscript|data:text)/i.test(value.replace(/[\u0000-\u0020]/g, ''))) {
        found.push(`${tag} ${name} URL`)
      }
    }
  }
  return found
}

const REFUSED: Record<string, string> = {
  'a frame with a script URL': '<iframe src="javascript:void 0"></iframe>',
  'a frame with its own document': 'Text <iframe srcdoc="<p>x</p>" /> more.',
  'an event handler': '<details open ontoggle="void 0">\n\nText\n\n</details>',
  'an event handler in mixed case': '<div onMouseOver="void 0">Text</div>',
  'a handler on inline text': 'Some <b onclick="void 0">bold</b> text.',
  'an object': '<object data="https://example.com/x"></object>',
  'an embed': '<embed src="https://example.com/x" />',
  'a script': '<script src="https://example.com/x.js"></script>',
  'a base URL': '<base href="https://example.com/" />',
  'a meta refresh': '<meta http-equiv="refresh" content="0" />',
  'a stylesheet link': '<link rel="stylesheet" href="https://example.com/x.css" />',
  'a style element': '<style>body</style>',
  'a form': '<form action="https://example.com/"><b>Text</b></form>',
  'a hidden input': 'Text <input type="hidden" name="x" value="y" />',
  'a button with its own action': '<button formaction="https://example.com/">Go</button>',
  'a script URL on a link': '<a href="javascript:void 0">Text</a>',
  'a script URL split by a tab': '<a href="java\tscript:void 0">Text</a>',
  'a script URL written as an entity': '<a href="&#106;avascript:void 0">Text</a>',
  'an element in a table cell': '| a |\n| - |\n| <iframe src="javascript:void 0" /> |',
  'an element in a list item': '- one\n  - <iframe src="javascript:void 0" />',
  'an element in a quote': '> <details open ontoggle="void 0">Text</details>',
  'an element inside a component': '<Callout>\n\n<iframe srcdoc="x" />\n\n</Callout>',
  'an element inside safe elements': '<div>\n<p>One <i onclick="void 0">two</i></p>\n</div>',
  'an element in a heading': '# Title <iframe srcdoc="x" />',
  'an element inside emphasis': 'Some *text <iframe srcdoc="x" />* here.',
  'an element that parses once the body is trimmed':
    '\u00a0<div>\n\n<iframe srcdoc="x" />\n\n</div>',
  'an element with a no-break space before its name':
    '<\u00a0details open ontoggle="void 0">Text</\u00a0details>',
  'an element with a form feed before its name': 'Text <\fiframe srcdoc="x" /> more.',
  'an element whose tag spans lines': '<iframe\n  title="x"\n  srcdoc="x"\n/>',
}

describe.each(Object.entries(REFUSED))('%s', (_name, body) => {
  it.each([false, true])('is not live in the editor (readOnly: %s)', async (readOnly) => {
    const { content, opened } = await draw(body, readOnly)
    // Opened as rich text, so that nothing live means the element was made inert.
    expect(opened).toBe(true)
    if (content === null) throw new Error('the editor did not mount')
    expect(liveMarkup(content)).toEqual([])
  })

  it.each(['md', 'mdx'] as const)('is refused by the save check in %s', (dialect) => {
    expect(findUnsafeMarkdown(body, dialect)).not.toEqual([])
  })
})

it('marks a tag the editor will not render, by name, for its label', async () => {
  const { content } = await draw('<iframe src="https://example.com/" />', false)
  // MarkdownField's stylesheet labels this attribute; without it the tag is an unexplained gap.
  expect(content?.querySelector('[data-mdx-blocked-tag="iframe"]')).not.toBeNull()
})

/** Bodies mixing HTML with syntax that plain markdown and MDX read differently. */
const AMBIGUOUS: Record<string, string> = {
  'a comment before an element': '<!-- note -->\n\n<iframe srcdoc="x" />',
  'a comment beside an element': 'Text <!-- note --> <iframe srcdoc="x" /> more.',
  'a comment inside code': '`<!--` <iframe srcdoc="x" /> `-->`',
  'an unclosed element': 'One<br>\n\n<iframe srcdoc="x" />',
  'an expression that does not parse': '{a b}\n\n<iframe srcdoc="x" />',
  'highlighted text': '==Text <iframe srcdoc="x" />==',
  'struck text': '~Text <iframe srcdoc="x" />~',
  'a footnote label holding an element, beside a table':
    '`x\n[^<iframe{...{}}srcdoc="x" />]: a\n`\n\n| `a | [^<iframe{...{}}srcdoc="x" />] | ` |\n|---|---|---|',
  'a footnote': 'Text[^1]\n\n[^1]: <iframe srcdoc="x" />',
}

it.each(Object.entries(AMBIGUOUS))(
  'what the editor opens with an element in it, the save check refuses in md: %s',
  async (_name, body) => {
    const { opened } = await draw(body, false)
    expect(opened && findUnsafeMarkdown(body, 'md').length === 0).toBe(false)
  },
)
