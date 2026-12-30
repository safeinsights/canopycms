import * as z from 'zod'
import { describe, expect, it } from 'vitest'

import { getAllRoutes } from './route-builder'
import './routes'

const LONG_PATH = `content/${'a/'.repeat(600)}b`
const LONG_NAME = `content/${'a'.repeat(256)}`
const ORDINARY = 'content/docs/getting-started'

/**
 * A route's top-level fields that hold a content path, by name. Not `canopyPath`, a field path;
 * `parentPath`, which meets no permission rule; nor the `collections` list of reference options,
 * which reference-options.test.ts covers.
 */
const PATH_FIELD = /^(path|from|collection|entryPath|collectionPath|logicalPath)$/

const objectShape = (schema: unknown): Record<string, z.ZodType> =>
  schema instanceof z.ZodObject ? (schema.shape as Record<string, z.ZodType>) : {}

const fields = getAllRoutes().flatMap((route) =>
  [route.paramsSchema, route.bodySchema].flatMap((schema) =>
    Object.entries(objectShape(schema))
      .filter(([key]) => PATH_FIELD.test(key))
      .map(([key, field]) => ({ name: `${route.method} ${route.path} ${key}`, field })),
  ),
)

describe('a content path in a request', () => {
  it('finds the routes that take one', () => {
    expect(fields.length).toBeGreaterThan(10)
  })

  it.each(fields)('$name is bounded', ({ field }) => {
    expect(field.safeParse(ORDINARY).success).toBe(true)
    expect(field.safeParse(LONG_PATH).success).toBe(false)
    expect(field.safeParse(LONG_NAME).success).toBe(false)
  })
})
