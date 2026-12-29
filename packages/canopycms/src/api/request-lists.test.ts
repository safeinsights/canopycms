import * as z from 'zod'
import { describe, expect, it } from 'vitest'

import { MAX_REQUEST_LIST_ITEMS, stringListSchema } from '../utils/request-lists'
import { getAllRoutes } from './route-builder'
import './routes'

/** Far below what would trouble a server, and above the largest body a route takes today. */
const MAX_ISSUES = 50_000

type Def = z.core.$ZodTypes['_zod']['def']
const defOf = (schema: z.core.$ZodType): Def => (schema as z.core.$ZodTypes)._zod.def

/** The list's limit, if zod applies it before the elements: only length checks may come first. */
const maxLengthOf = (schema: z.core.$ZodType): number => {
  for (const check of defOf(schema).checks ?? []) {
    const def = check._zod.def as z.core.$ZodCheckMaxLengthDef
    if (def.check === 'max_length') return def.maximum
    if ((def.check as string) !== 'min_length') return Infinity
  }
  return Infinity
}

const isAnything = (schema: z.core.$ZodType): boolean =>
  ['unknown', 'any'].includes(defOf(schema).type)

/** Whether a check may add any number of issues: `superRefine` and `check`, but not `refine`. */
const addsManyIssues = (check: z.core.$ZodCheck<never>): boolean => {
  const def = check._zod.def as { check: string; fn?: unknown }
  return def.check === 'custom' && typeof def.fn !== 'function'
}

/** Whether every value holds one item, so a transform of it has no list to report on. */
const isScalar = (schema: z.core.$ZodType): boolean => {
  const def = defOf(schema)
  return def.type === 'union'
    ? def.options.every(isScalar)
    : ['string', 'number', 'boolean', 'enum', 'literal'].includes(def.type)
}

/** The most issues one value of `schema` can produce, or Infinity when the value's size decides. */
const worstCaseIssues = (schema: z.core.$ZodType): number => {
  const def = defOf(schema)
  if (def.checks?.some(addsManyIssues)) return Infinity
  switch (def.type) {
    case 'array':
      return maxLengthOf(schema) * worstCaseIssues(def.element)
    case 'object':
      return def.catchall && !isAnything(def.catchall) && defOf(def.catchall).type !== 'never'
        ? Infinity
        : Object.values(def.shape).reduce((sum, field) => sum + worstCaseIssues(field), 1)
    case 'union':
      return def.options.reduce((sum, option) => sum + worstCaseIssues(option), 1)
    case 'record':
      return isAnything(def.valueType) && !defOf(def.keyType).checks?.length ? 2 : Infinity
    case 'optional':
    case 'nullable':
    case 'default':
    case 'catch':
      return worstCaseIssues(def.innerType)
    case 'pipe':
      return defOf(def.out).type === 'transform' && !isScalar(def.in)
        ? Infinity
        : worstCaseIssues(def.in) + worstCaseIssues(def.out)
    case 'string':
    case 'number':
    case 'boolean':
    case 'enum':
    case 'literal':
    case 'null':
    case 'date':
    case 'never':
    case 'unknown':
    case 'custom':
    case 'transform':
      return 1 + (def.checks?.length ?? 0)
    default:
      return Infinity
  }
}

const MANY = MAX_ISSUES + 10_000
const huge = [
  new Array(MANY).fill(0),
  Object.fromEntries(Array.from({ length: MANY }, (_, i) => [`k${i}`, 0])),
  'a,'.repeat(MANY),
]

/** Values that put something huge at each place `schema` has, for the checks a walk can't read. */
const attacks = (schema: z.core.$ZodType): unknown[] => {
  const def = defOf(schema)
  switch (def.type) {
    case 'array':
      return [...huge, ...attacks(def.element).map((value) => [value])]
    case 'object': {
      const fields = Object.entries(def.shape)
      return [
        ...huge,
        ...fields.flatMap(([key, field]) => attacks(field).map((value) => ({ [key]: value }))),
      ]
    }
    case 'union':
      return def.options.flatMap(attacks)
    case 'record':
      return [...huge, ...attacks(def.valueType).map((value) => ({ key: value }))]
    case 'optional':
    case 'nullable':
    case 'default':
    case 'catch':
      return attacks(def.innerType)
    case 'pipe':
      return attacks(def.in)
    default:
      return huge
  }
}
const mostIssues = (schema: z.ZodType): number =>
  Math.max(...attacks(schema).map((value) => schema.safeParse(value).error?.issues.length ?? 0))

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

  it.each(bodies)('$name reports few issues for huge values', ({ schema }) => {
    expect(mostIssues(schema)).toBeLessThanOrEqual(MAX_ISSUES)
  })

  const issuePer = (parts: (value: never) => unknown[]) => (value: unknown, ctx: z.RefinementCtx) =>
    parts(value as never).forEach(() => ctx.addIssue({ code: 'custom', message: 'no' }))
  it.each<[string, z.ZodType]>([
    ['a list with no limit', z.object({ a: z.array(z.string()) })],
    ['nested limits', z.array(z.object({ a: z.array(z.string()).max(1000) })).max(1000)],
    ['a limit after another check', z.array(z.string()).refine(Boolean).max(2000)],
    ['a record of checked values', z.record(z.string(), z.string())],
    ['a record of checked keys', z.record(z.string().regex(/^x/), z.unknown())],
    ['checked unknown keys', z.object({}).catchall(z.string())],
    [
      'an issue per key',
      z.record(z.string(), z.unknown()).superRefine(issuePer((v) => Object.keys(v))),
    ],
    [
      'an issue per part of a string',
      z.string().superRefine(issuePer((v: string) => v.split(','))),
    ],
    [
      'an issue per string in an otherwise valid list',
      z.object({ id: z.string(), ids: stringListSchema.superRefine(issuePer((v: string[]) => v)) }),
    ],
    [
      'an issue per item once the whole body is valid',
      z.object({ id: z.string(), ids: stringListSchema }).check((ctx) => {
        for (const id of ctx.value.ids) ctx.issues.push({ code: 'custom', input: id })
      }),
    ],
    [
      'an issue per item in a transform of a valid body',
      z
        .object({ id: z.string(), ids: stringListSchema })
        .transform(issuePer((v: { ids: string[] }) => v.ids)),
    ],
    ['an issue per item in a transform', z.unknown().transform(issuePer((v) => Object.keys(v)))],
  ])('would refuse %s', (_label, schema) => {
    expect(Math.max(worstCaseIssues(schema), mostIssues(schema))).toBeGreaterThan(MAX_ISSUES)
  })

  it.each([
    ['PUT /permissions', 'permissions'],
    ['PUT /groups/internal', 'groups'],
  ])('%s answers an oversized list of wrong items with one issue', (route, key) => {
    const result = bodyOf(route).safeParse({ [key]: new Array(MAX_REQUEST_LIST_ITEMS + 1).fill(0) })
    expect(result.error?.issues).toHaveLength(1)
    expect(result.error?.issues[0]).toMatchObject({
      path: [key],
      message: 'has too many items: one request can hold 2,000',
    })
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
