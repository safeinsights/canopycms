import { describe, expect, it } from 'vitest'
import { parse, parseDocument } from 'yaml'

import { parseYaml, parseYamlDocument } from './yaml-parse'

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
