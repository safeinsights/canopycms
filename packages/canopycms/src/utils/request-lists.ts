/**
 * How a request body's lists are validated, so an oversized one can't exhaust memory. zod keeps an
 * issue for every bad element, so a few megabytes of wrong elements become gigabytes of issues, and
 * a body is validated before its route's guards run. api/request-lists.test.ts walks every route's
 * body schema and fails on a list that could still do this.
 */

import * as z from 'zod'

/**
 * The most items a request's list of objects may hold. zod checks a list's length before its
 * elements, so an oversized list is one issue.
 */
export const MAX_REQUEST_LIST_ITEMS = 2_000

/**
 * A list of strings of any length, checked as one value: one issue however many elements are wrong.
 * Lists nest (each permission rule holds six), so a length limit on each would still multiply.
 */
export const stringListSchema = z.custom<string[]>(
  (value) => Array.isArray(value) && value.every((item) => typeof item === 'string'),
  'must be a list of text values',
)
