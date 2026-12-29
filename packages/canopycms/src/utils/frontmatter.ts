/**
 * Splitting an md/mdx file as gray-matter's `matter()` does, but only for frontmatter that is data,
 * and in time linear in its size. Nothing here calls `matter()` to parse, and lint keeps it so: it
 * would read frontmatter in any language the file names.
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
const { engines } = matter as unknown as {
  engines: { yaml: { parse: (text: string) => unknown } }
}
const readYaml = (text: string) => engines.yaml.parse(text)
const readJson = (text: string): unknown => JSON.parse(text)

/** By what may follow the opening `---`. */
const READERS: ReadonlyMap<string, (text: string) => unknown> = new Map([
  ['', readYaml],
  ['yaml', readYaml],
  ['yml', readYaml],
  ['json', readJson],
])

/** Throws on malformed frontmatter, and on any in a language other than YAML or JSON. */
export function parseFrontmatter(raw: string): FrontmatterFile {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  if (!text.startsWith(DELIMITER) || text[DELIMITER.length] === '-') {
    return { data: {}, content: text, matter: '' }
  }
  const newline = text.indexOf('\n')
  const firstLine = newline === -1 ? text.length : newline
  const language = text.slice(DELIMITER.length, firstLine).trim()
  const read = READERS.get(language)
  if (read === undefined) {
    throw new Error('Frontmatter must be YAML or JSON: `---`, `---yaml` or `---json` opens it')
  }

  const start = language === '' ? DELIMITER.length : firstLine
  const close = text.indexOf(`\n${DELIMITER}`, start)
  const block = text.slice(start, close === -1 ? text.length : close)
  const rest = close === -1 ? '' : text.slice(close + 1 + DELIMITER.length)
  return {
    data: holdsOnlyComments(block) ? {} : (read(block) ?? {}),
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
