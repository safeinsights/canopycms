import matter from 'gray-matter'
import { describe, expect, it } from 'vitest'

import { parseFrontmatter } from './frontmatter'

describe('parseFrontmatter', () => {
  it.each([
    ['no frontmatter', '# Hello\n'],
    ['an empty file', ''],
    ['plain frontmatter', '---\ntitle: Hi\n---\nbody\n'],
    ['a blank line after it', '---\ntitle: Hi\n---\n\nbody\n'],
    ['CRLF', '---\r\ntitle: Hi\r\n---\r\n\r\nbody\r\n'],
    ['a byte order mark', '\uFEFF---\ntitle: Hi\n---\nbody\n'],
    ['four dashes', '----\ntitle: Hi\n---\n'],
    ['no closing line', '---\ntitle: Hi\n'],
    ['nothing after the opening line', '---'],
    ['only comments', '---\n# one\n\n  # two\n---\nbody\n'],
    ['only blank lines', '---\n\n \n---\nbody\n'],
    ['only a no-break space', '---\n\u00a0\n---\nbody\n'],
    ['a YAML 1.1 date and octal', '---\non: 2020-01-02\nn: 014\n---\n'],
    ['JSON', '---json\n{"a": 1}\n---\nbody\n'],
    ['JSON after a space', '--- json\n{"a": 1}\n---\nbody\n'],
    ['YAML by name', '---yaml\na: 1\n---\nbody\n'],
    ['YAML by its short name', '---yml\na: 1\n---\n'],
    ['YAML by name in capitals', '---YAML\na: 1\n---\n'],
    ['empty JSON', '---json\n---\nbody\n'],
    ['a named language with no closing line', '---json\n{"a": 1}\n'],
    ['a rule in the body', '---\na: 1\n---\nx\n---\ny\n'],
    ['text on the closing line', '---\na: 1\n--- x\nbody\n'],
  ])('reads %s as gray-matter does', (_shape, raw) => {
    const file = matter(raw, {}) as { data: unknown; content: string; matter?: string }
    expect(parseFrontmatter(raw)).toEqual({
      data: file.data,
      content: file.content,
      matter: file.matter ?? '',
    })
  })

  it('reads JSON with CRLF, and a file that is only the opening line', () => {
    expect(parseFrontmatter('---json\r\n{"a": 1}\r\n---\r\nbody\r\n')).toMatchObject({
      data: { a: 1 },
      content: 'body\r\n',
    })
    expect(parseFrontmatter('---json')).toEqual({ data: {}, content: '', matter: '' })
  })

  it('throws on malformed YAML and JSON', () => {
    expect(() => parseFrontmatter('---\na: [1\n---\n')).toThrow()
    expect(() => parseFrontmatter('---json\n{a\n---\n')).toThrow()
  })

  it.each([
    ['toml', '---toml\n'],
    ['coffee, after a space and with CRLF', '--- coffee \r\n'],
    ['js', '---js\n'],
    ['JavaScript, after a byte order mark', '\uFEFF---JavaScript\n'],
    ['the name of an object member', '---constructor\n'],
    ['text that is no language', '---title: Hi\n'],
  ])('refuses frontmatter named %s', (_name, open) => {
    expect(() => parseFrontmatter(`${open}{ a: 1 }\n---\nbody\n`)).toThrow(
      'Frontmatter must be YAML or JSON',
    )
  })

  it('reads a value that is not a map as gray-matter does, and nothing as {}', () => {
    expect(parseFrontmatter('---\n- a\n---\n').data).toEqual(['a'])
    expect(parseFrontmatter('---\nnull\n---\n').data).toEqual({})
  })
})
