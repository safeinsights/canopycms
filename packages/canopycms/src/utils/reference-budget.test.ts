import { describe, expect, it } from 'vitest'

import {
  MAX_ENTRY_REFERENCE_COST,
  ReferenceBudget,
  ReferenceLimitError,
  ReferenceReads,
  referenceCost,
} from './reference-budget'

describe('referenceCost', () => {
  it('grows with text, keys and the number of values', () => {
    const base = referenceCost({ a: '' })
    expect(referenceCost({ a: 'x'.repeat(100) })).toBe(base + 100)
    expect(referenceCost({ abc: '' })).toBe(base + 2)
    expect(referenceCost({ a: '', b: null })).toBeGreaterThan(base)
    expect(referenceCost({ a: new Uint8Array(500) })).toBe(base + 500)
  })

  it('counts a value at every place it is used, and stops counting past the limit', () => {
    const once = { text: 'x'.repeat(1_000) }
    expect(referenceCost([once, once]) - referenceCost([once])).toBeGreaterThan(1_000)

    // Doubled forty times, this would never finish if it were counted out.
    let shared: unknown = once
    for (let i = 0; i < 40; i++) shared = [shared, shared]
    expect(referenceCost(shared)).toBeGreaterThan(MAX_ENTRY_REFERENCE_COST)
  })
})

describe('ReferenceBudget', () => {
  const messageOf = (task: () => void): string => {
    try {
      task()
    } catch (err) {
      if (err instanceof ReferenceLimitError) return err.message
      throw err
    }
    return ''
  }

  it('names the field that brings in the most, not the one that passed the limit', () => {
    const budget = new ReferenceBudget('content/pages/home', new ReferenceBudget())
    budget.charge(MAX_ENTRY_REFERENCE_COST - 10, 'cards[3]')
    const message = messageOf(() => budget.charge(20, 'author'))
    expect(message).toMatch(/"cards" of content\/pages\/home/)
    expect(message).toMatch(/The largest is at "cards\[3\]"\./)
    expect(() => budget.assertOpen()).toThrow(ReferenceLimitError)
  })

  it('names the entries that bring in the most when they are over together', () => {
    const batch = new ReferenceBudget()
    const entry = (name: string, cost: number) =>
      messageOf(() => new ReferenceBudget(name, batch).charge(cost, 'cards'))
    for (let i = 0; i < 50; i++) expect(entry(`small-${i}`, 1_000)).toBe('')
    let message = ''
    for (let i = 0; message === '' && i < 200; i++)
      message = entry(`large-${i}`, MAX_ENTRY_REFERENCE_COST - i)
    expect(message).toMatch(/The most comes from large-0, large-1, large-2\./)
    // No entry of that listing starts another read.
    expect(() => new ReferenceBudget('content/pages/next', batch).assertOpen()).toThrow(message)
  })
})

describe('ReferenceReads', () => {
  it('reads each target once, a few at a time, and none after the limit', async () => {
    const reads = new ReferenceReads()
    const budget = new ReferenceBudget('content/pages/home', reads.budget)
    let [started, active, most] = [0, 0, 0]
    const read = async () => {
      started++
      most = Math.max(most, ++active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active--
      return { text: 'x'.repeat(MAX_ENTRY_REFERENCE_COST / 4) }
    }
    const all = Array.from({ length: 200 }, (_, i) => reads.use(`id-${i}`, budget, 'cards', read))
    const results = await Promise.allSettled(all)

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3)
    expect(most).toBeLessThanOrEqual(16)
    expect(started).toBeLessThan(40)
  })

  it('shares one read between uses, giving each its own copy', async () => {
    const reads = new ReferenceReads()
    const budget = new ReferenceBudget('content/pages/home', reads.budget)
    let started = 0
    const use = () => reads.use('id', budget, 'cards', async () => ({ n: ++started, list: [] }))
    const [a, b] = await Promise.all([use(), use()])
    expect(started).toBe(1)
    expect(a).toEqual(b)
    expect(a.list).not.toBe(b.list)
  })
})
