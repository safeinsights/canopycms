/**
 * How a request body's lists are validated, so an oversized one can't exhaust memory. zod keeps an
 * issue for every bad element, so a few megabytes of wrong elements become gigabytes of issues, and
 * a body is validated before its route's guards run. api/request-lists.test.ts walks every route's
 * body schema and fails on a list that could still do this.
 */

import * as z from 'zod'

/** The most items a request's list of objects may hold. @internal Exported for tests. */
export const MAX_REQUEST_LIST_ITEMS = 2_000

/**
 * A request's list of objects. The limit comes before any other check: zod skips the elements of a
 * list that is too long only when nothing but a length check has run.
 */
export const objectListSchema = <S extends z.ZodType>(item: S) =>
  z
    .array(item)
    .max(
      MAX_REQUEST_LIST_ITEMS,
      `has too many items: one request can hold ${MAX_REQUEST_LIST_ITEMS.toLocaleString('en-US')}`,
    )

/**
 * A list of strings of any length, checked as one value: one issue however many elements are wrong.
 * Lists nest (each permission rule holds six), so a length limit on each would still multiply.
 */
export const stringListSchema = z.custom<string[]>(
  (value) => Array.isArray(value) && value.every((item) => typeof item === 'string'),
  {
    error: ({ input }) =>
      input === undefined ? 'is missing: a list of text values' : 'must be a list of text values',
  },
)
