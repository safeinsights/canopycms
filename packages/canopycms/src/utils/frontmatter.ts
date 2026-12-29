/**
 * Splitting an md/mdx file as gray-matter's `matter()` does, in time linear in its size.
 * `matter()` looks for comment-only frontmatter with a regex that is quadratic in a run of blank
 * lines, which a multi-line string an editor typed can hold.
 */

import matter from 'gray-matter'

export interface FrontmatterFile {
  /** The frontmatter's value: `{}` when it is absent or holds nothing. */
  data: unknown
  /** The text after the frontmatter. */
  content: string
  /** The frontmatter's own text, `''` without one. */
  matter: string
}

const DELIMITER = '---'

/** gray-matter's YAML reader: js-yaml, which reads YAML 1.1. */
const yamlEngine = matter as unknown as {
  engines: { yaml: { parse: (text: string) => unknown } }
}

/** Throws on malformed frontmatter, as `matter()` does. Never reads or fills `matter()`'s cache. */
export function parseFrontmatter(raw: string): FrontmatterFile {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  if (!text.startsWith(DELIMITER) || text[DELIMITER.length] === '-') {
    return { data: {}, content: text, matter: '' }
  }
  const newline = text.indexOf('\n')
  if (newline === -1 || text.slice(DELIMITER.length, newline).trim() !== '') {
    // A named language (`---json`), or a delimiter with nothing after it.
    const file = matter(raw, {}) as { data: unknown; content: string; matter?: string }
    return { data: file.data ?? {}, content: file.content, matter: file.matter ?? '' }
  }

  const close = text.indexOf(`\n${DELIMITER}`, DELIMITER.length)
  const block = text.slice(DELIMITER.length, close === -1 ? text.length : close)
  const rest = close === -1 ? '' : text.slice(close + 1 + DELIMITER.length)
  return {
    data: holdsOnlyComments(block) ? {} : (yamlEngine.engines.yaml.parse(block) ?? {}),
    content: rest.replace(/^\r?\n?/, ''),
    matter: block,
  }
}

/** gray-matter reads frontmatter of only comments and blank lines as empty, unparsed. */
function holdsOnlyComments(block: string): boolean {
  return block.split('\n').every((line) => {
    const text = line.trimStart()
    return text === '' || (text.startsWith('#') && text.length > 1)
  })
}
