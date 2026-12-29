import { describe, expect, it } from 'vitest'

import { entrySizeProblem, MAX_ENTRY_DEPTH, MAX_ENTRY_VALUES } from './entry-size'

const nested = (depth: number, wrap: (inner: unknown) => unknown): Record<string, unknown> => {
  let value: unknown = 'leaf'
  for (let i = 0; i < depth - 1; i++) value = wrap(value)
  return { root: value }
}

describe('entrySizeProblem', () => {
  it.each([
    ['one list', (n: number) => ({ items: Array.from({ length: n - 1 }, () => 'a') })],
    ['one object', (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i, 0]))],
    [
      'objects in a list',
      (n: number) => ({ items: Array.from({ length: (n - 1) / 3 }, () => ({ a: 1, b: 2 })) }),
    ],
    ['empty lists', (n: number) => ({ a: Array.from({ length: n - 2 }, () => []), b: null })],
  ])('accepts exactly the limit in %s, and refuses more', (_shape, make) => {
    const at = MAX_ENTRY_VALUES - ((MAX_ENTRY_VALUES - 1) % 3)
    const extra = Object.fromEntries(
      Array.from({ length: MAX_ENTRY_VALUES - at }, (_, i) => [`x${i}`, 1]),
    )
    expect(entrySizeProblem({ ...make(at), ...extra })).toBeUndefined()
    expect(entrySizeProblem({ ...make(at), ...extra, more: 1 })).toMatch(/more than 50,000 values/)
  })

  it.each([
    ['objects', (inner: unknown) => ({ a: inner })],
    ['lists', (inner: unknown) => [inner]],
  ])('accepts exactly the depth limit in %s, and refuses one more', (_shape, wrap) => {
    expect(entrySizeProblem(nested(MAX_ENTRY_DEPTH, wrap))).toBeUndefined()
    expect(entrySizeProblem(nested(MAX_ENTRY_DEPTH + 1, wrap))).toMatch(/more than 100 levels/)
  })
})
