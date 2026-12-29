import * as z from 'zod'
import { describe, expect, it } from 'vitest'

import { MAX_REQUEST_LIST_ITEMS, stringListSchema } from '../utils/request-lists'
import { getAllRoutes } from './route-builder'
import './routes'

/** Far below what would trouble a server, and above the largest body a route takes today. */
const MAX_ISSUES = 30_000

type Def = z.core.$ZodTypes['_zod']['def']
const defOf = (schema: z.core.$ZodType): Def => (schema as z.core.$ZodTypes)._zod.def

const maxLengthOf = (schema: z.core.$ZodType): number => {
  const lengths = (defOf(schema).checks ?? []).flatMap((check) => {
    const def = check._zod.def as z.core.$ZodCheckMaxLengthDef
    return def.check === 'max_length' ? [def.maximum] : []
  })
  return lengths.length > 0 ? Math.min(...lengths) : Infinity
}

/** The most issues one value of `schema` can produce, or Infinity when the value's size decides. */
const worstCaseIssues = (schema: z.core.$ZodType): number => {
  const def = defOf(schema)
  switch (def.type) {
    case 'array':
      return maxLengthOf(schema) * worstCaseIssues(def.element)
    case 'object':
      return Object.values(def.shape).reduce((sum, field) => sum + worstCaseIssues(field), 1)
    case 'union':
      return def.options.reduce((sum, option) => sum + worstCaseIssues(option), 1)
    case 'record':
      return ['unknown', 'any'].includes(defOf(def.valueType).type) ? 2 : Infinity
    case 'optional':
    case 'nullable':
    case 'default':
    case 'catch':
      return worstCaseIssues(def.innerType)
    case 'pipe':
      return worstCaseIssues(def.in) + worstCaseIssues(def.out)
    case 'string':
    case 'number':
    case 'boolean':
    case 'enum':
    case 'literal':
    case 'unknown':
    case 'custom':
    case 'transform':
      return 1 + (def.checks?.length ?? 0)
    default:
      return Infinity
  }
}

const bodies = getAllRoutes().flatMap((route) =>
  route.bodySchema ? [{ name: `${route.method} ${route.path}`, schema: route.bodySchema }] : [],
)
const bodyOf = (name: string): z.ZodType => {
  const found = bodies.find((body) => body.name === name)
  if (!found) throw new Error(`no route ${name}`)
  return found.schema
}

describe('request bodies', () => {
  it('finds the routes that take one', () => {
    expect(bodies.length).toBeGreaterThan(20)
  })

  it.each(bodies)('$name cannot report more issues than a server can hold', ({ schema }) => {
    expect(worstCaseIssues(schema)).toBeLessThanOrEqual(MAX_ISSUES)
  })

  it('counts an unbounded list, a typed record and nested limits as too many', () => {
    expect(worstCaseIssues(z.object({ a: z.array(z.string()) }))).toBe(Infinity)
    expect(worstCaseIssues(z.record(z.string(), z.string()))).toBe(Infinity)
    const nested = z.array(z.object({ ids: z.array(z.string()).max(1000) })).max(1000)
    expect(worstCaseIssues(nested)).toBeGreaterThan(MAX_ISSUES)
  })

  it.each([
    ['PUT /permissions', 'permissions'],
    ['PUT /groups/internal', 'groups'],
  ])('%s answers an oversized list of wrong items with one issue', (route, key) => {
    const result = bodyOf(route).safeParse({ [key]: new Array(MAX_REQUEST_LIST_ITEMS + 1).fill(0) })
    expect(result.error?.issues).toHaveLength(1)
    expect(result.error?.issues[0]).toMatchObject({ code: 'too_big', path: [key] })
  })

  it('reports a list of wrong strings once, inside a rule too', () => {
    const wrong = new Array(50_000).fill(0)
    expect(stringListSchema.safeParse(wrong).error?.issues).toHaveLength(1)
    const rule = { path: 'content/posts', read: { allowedUsers: wrong } }
    const result = bodyOf('PUT /permissions').safeParse({ permissions: [rule] })
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: ['permissions', 0, 'read', 'allowedUsers'],
        message: 'must be a list of text values',
      }),
    ])
  })

  it.each([
    [['a', ''], true],
    [[], true],
    [['a', null], false],
    ['a', false],
    [{ length: 0 }, false],
    [undefined, false],
  ])('stringListSchema on %j: %s', (value, ok) => {
    expect(stringListSchema.safeParse(value).success).toBe(ok)
  })
})
