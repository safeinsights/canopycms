/**
 * The md/mdx body parser the save path and the merge engine share, so both read a body the same
 * way. Dependency-free of node built-ins: the merge engine runs in the browser bundle too.
 */

import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mdxFromMarkdown } from 'mdast-util-mdx'
import { gfm } from 'micromark-extension-gfm'

import { TooMuchToReadError, assertReadable, splicingBudget } from '../validation/mdx-limits'
import type { ReadingBudget } from '../validation/mdx-limits'
import { boundedMdxjs } from '../validation/mdx-syntax'
import { createDebugLogger } from './debug'
import { getErrorMessage } from './error'

const log = createDebugLogger({ prefix: 'MarkdownParse' })

export type MarkdownBodyFormat = 'md' | 'mdx'

export type MarkdownRoot = ReturnType<typeof fromMarkdown>

/** The body could take the parser too long, so nobody knows whether it parses. */
export const UNREAD = Symbol('unread')

/** `text`'s mdast with GFM, and MDX for `mdx`; undefined when it does not parse. */
export function readMarkdownBody(
  text: string,
  format: MarkdownBodyFormat,
  budget: ReadingBudget = splicingBudget(text.length),
): MarkdownRoot | typeof UNREAD | undefined {
  try {
    assertReadable(text, budget)
    return format === 'mdx'
      ? fromMarkdown(text, {
          extensions: [gfm(), boundedMdxjs({ budget, readEsm: true })],
          mdastExtensions: [gfmFromMarkdown(), mdxFromMarkdown()],
        })
      : fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  } catch (err: unknown) {
    log.debug('markdown-parse', 'body does not parse', { error: getErrorMessage(err) })
    return err instanceof TooMuchToReadError ? UNREAD : undefined
  }
}

/** `readMarkdownBody` for a caller that treats a body it cannot read as one that does not parse. */
export function parseMarkdownBody(
  text: string,
  format: MarkdownBodyFormat,
  budget?: ReadingBudget,
): MarkdownRoot | undefined {
  const tree = readMarkdownBody(text, format, budget)
  return tree === UNREAD ? undefined : tree
}
