import { describe, expect, it } from 'vitest'
import { parse, parseDocument, Scalar, stringify } from 'yaml'

import { parseYaml, parseYamlDocument, printYaml, stringifyYaml } from './yaml-parse'

const messages = (errors: readonly Error[]) => errors.map((e) => e.message)

describe('parseYamlDocument', () => {
  it.each([
    ['a repeated key', 'a: 1\nb: 2\na: 3\n'],
    ['a repeated nested key', 'top:\n  - x: 1\n    x: 2\n'],
    ['a repeated key in a flow map', 'm: { a: 1, a: 2 }\n'],
    ['a key repeated in another spelling', '"a": 1\na: 2\n'],
    ['keys equal only as text', '1: a\n"1": b\n'],
    ['the same key in two maps', 'x: { a: 1 }\ny: { a: 1 }\n'],
    ['two list keys', '? [a]\n: 1\n? [a]\n: 2\n'],
    ['broken YAML', 'a: [1\n'],
    ['nothing', ''],
  ])('reports what yaml reports for %s', (_shape, text) => {
    const ours = parseYamlDocument(text)
    const theirs = parseDocument(text)
    expect(messages(ours.errors)).toEqual(messages(theirs.errors))
    expect(ours.toJS()).toEqual(theirs.toJS())
  })
})

describe('parseYaml', () => {
  it('returns what yaml returns', () => {
    const text = 'a: 1\nb: [x, { c: null }]\nd: |\n  text\n'
    expect(parseYaml(text)).toEqual(parse(text))
    expect(parseYaml('')).toBe(parse(''))
  })

  it('throws what yaml throws', () => {
    for (const text of ['a: 1\na: 2\n', 'a: [1\n']) {
      let thrown = ''
      try {
        parse(text)
      } catch (err: unknown) {
        thrown = (err as Error).message
      }
      expect(() => parseYaml(text)).toThrow(thrown)
    }
  })
})

describe('stringifyYaml', () => {
  it('prints what yaml prints', () => {
    const data = {
      a: 1,
      long: 'word '.repeat(40),
      text: 'one\n\n  two\nthree\n',
      list: [null, ' x'],
    }
    expect(stringifyYaml(data)).toBe(stringify(data))
  })

  it('writes a long string with a whitespace-only line so that it reads back', () => {
    const data = { text: `${'w '.repeat(45)}\n \n \nb`, key: { 'k\n \nk': 'v' } }
    expect(parse(stringifyYaml(data))).toEqual(data)
  })

  it.each([' \n', ' \n\t\n', '\n \n', '\t\n\n  '])(
    'writes %j, only blanks, so that it reads back',
    (text) => {
      const data = { text, list: [text], key: { [text]: 'v' } }
      expect(parse(stringifyYaml(data))).toEqual(data)
    },
  )

  it.each([
    ['starts with a blank', ` ${'w '.repeat(45)}\nx`],
    ['starts with a tab', `\t${'w '.repeat(45)}\n\nx`],
    ['ends in a line of blanks', `a\n \n${'w '.repeat(45)}\n `],
    ['holds a control character', `${'w '.repeat(45)}\n \nx\f`],
    ['holds a line separator', ` \u2028${'w '.repeat(45)}\nx`],
  ])('writes a long string that %s so that it reads back', (_shape, text) => {
    const data = { text, list: [text] }
    expect(parse(stringifyYaml(data))).toEqual(data)
  })

  it('unfolds such a string a file holds folded', () => {
    const doc = parseYamlDocument('t: >-\n  a\n\n  b\n')
    doc.set('t', Object.assign(new Scalar('a\n \nb'), { type: Scalar.BLOCK_FOLDED }))
    expect(parse(printYaml(doc))).toEqual({ t: 'a\n \nb' })
  })
})
