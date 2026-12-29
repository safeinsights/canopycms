/**
 * Serialising an entry takes time linear in its size. Each case is one a quadratic pass turns into
 * minutes, so the generous limit separates the two on any machine without measuring anything.
 */
import { describe, expect, it } from 'vitest'

import { serializeEntry, type SerializableEntry } from './content-serialize'

const N = 40_000
const LIMIT_MS = 20_000

const list = (length: number, item: (i: number) => unknown) => ({
  items: Array.from({ length }, (_, i) => item(i)),
})
const keys = (prefix: string) =>
  Object.fromEntries(Array.from({ length: N }, (_, i) => [prefix + i, i]))

type Data = Record<string, unknown>
const CASES: [string, Data, Data][] = [
  ['a list of strings, all changed', list(N, (i) => `v${i}`), list(N, (i) => `w${i}`)],
  ['a list of equal strings, one added', list(N * 2, () => 'a'), list(N * 2 + 1, () => 'a')],
  [
    'a list of objects, all changed',
    list(N / 4, (i) => ({ a: `x${i}`, b: i })),
    list(N / 4, (i) => ({ a: `y${i}`, b: i })),
  ],
  [
    'a list of keyed items, reversed and changed',
    list(N / 4, (i) => ({ _key: `k${String(i).padStart(11, '0')}`, a: `x${i}` })),
    list(N / 4, (i) => ({ _key: `k${String(N / 4 - i).padStart(11, '0')}`, a: `y${i}` })),
  ],
  ['an object, every key renamed', keys('k'), keys('j')],
  ['a run of blank lines', { t: '\n'.repeat(N * 10) }, { t: `${'\n'.repeat(N * 10)}z` }],
  [
    'a run of whitespace-only lines beside a long one',
    { t: `${'long '.repeat(30)}${'\n '.repeat(N * 2)}` },
    { t: `${'long '.repeat(30)}${'\n '.repeat(N * 2)}z` },
  ],
  ['a run of spaces', { t: `a${' '.repeat(N * 10)}b` }, { t: `a${' '.repeat(N * 10)}c` }],
]

const entry = (format: SerializableEntry['format'], data: Data): SerializableEntry =>
  format === 'json' || format === 'yaml' ? { format, data } : { format, data, body: 'Hi\n' }

describe.each(['json', 'yaml', 'md'] as const)('serialising %s onto its file', (format) => {
  it.each(CASES)(
    'is linear for %s',
    (_shape, before, after) => {
      const raw = serializeEntry(entry(format, before), undefined, [])
      const written = serializeEntry(entry(format, after), raw, [])
      expect(written.length).toBeGreaterThan(N)
    },
    LIMIT_MS,
  )
})
