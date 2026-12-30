/**
 * Zod schemas for field configuration validation.
 */

import * as z from 'zod'

import { fieldTypes, markdownFieldTypes, primitiveFieldTypes } from '../types'
import type { FieldType, MdxAllowlist } from '../types'
import {
  SAFE_HTML_TAGS,
  isComponentName,
  isRefusedComponentProp,
  markdownFieldOptionsError,
} from '../../validation/mdx-allowlist'

const fieldBaseSchema = z.object({
  name: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  list: z.boolean().optional(),
  isTitle: z.boolean().optional(),
  isBody: z.boolean().optional(),
  // Listed so a parse keeps it (zod strips unknown keys); which fields may carry it is
  // `ensureMaxItemsPlacement`'s call (config/validation.ts).
  maxItems: z.number().int().positive().optional(),
})

export const selectOptionSchema = z.union([
  z.string(),
  z.object({
    label: z.string().min(1),
    value: z.string().min(1),
  }),
])

export const referenceOptionSchema = z.union([
  z.string(),
  z.object({
    label: z.string().min(1),
    value: z.string().min(1),
  }),
])

const primitiveFieldSchema = fieldBaseSchema.extend({
  type: z.enum(primitiveFieldTypes).exclude([...markdownFieldTypes]),
  // Listed so a parse keeps it (zod strips unknown keys); which fields may carry it is
  // `ensureStampOnPublishPlacement`'s call (config/validation.ts).
  stampOnPublish: z.boolean().optional(),
})

const mdxPropAllowSchema = z.union([
  z.literal(true),
  z.literal('string'),
  z.object({ type: z.literal('string'), maxLength: z.number().int().min(1).optional() }).strict(),
  z.array(z.union([z.string(), z.number(), z.boolean()])).min(1, 'must list at least 1 value'),
])

/**
 * A record whose keys `keyError` checks, before any value. A key schema would do the same, but zod
 * reports one that fails only as "Invalid key in record".
 */
const recordOf = <V extends z.ZodType>(value: V, keyError: (key: string) => string | undefined) =>
  z
    .record(z.string(), z.unknown())
    .superRefine((record, ctx) => {
      for (const key of Object.keys(record)) {
        const message = keyError(key)
        if (message !== undefined) ctx.addIssue({ code: 'custom', path: [key], message })
      }
    })
    .pipe(z.record(z.string(), value))

const componentNameError = (name: string): string | undefined =>
  isComponentName(name)
    ? undefined
    : 'must be a component name: capitalised, with no dot, and not MDXContent or MDXLayout'

const propNameError = (name: string): string | undefined => {
  if (name === '') return 'must be a prop name, not empty'
  return isRefusedComponentProp(name)
    ? 'event handlers, srcdoc and dangerouslySetInnerHTML are always refused'
    : undefined
}

/** Strict, so a misspelt key is an error rather than a silently wider policy. */
export const mdxAllowlistSchema: z.ZodType<MdxAllowlist> = z
  .object({
    components: recordOf(
      z.object({ props: recordOf(mdxPropAllowSchema, propNameError).optional() }).strict(),
      componentNameError,
    ).optional(),
    propValues: recordOf(
      recordOf(
        z.union([
          z.literal('text'),
          z
            .array(z.union([z.string(), z.number(), z.boolean()]))
            .min(1, 'must list at least 1 value'),
        ]),
        propNameError,
      ),
      componentNameError,
    ).optional(),
    htmlTags: z
      .array(
        z.string().refine((tag) => SAFE_HTML_TAGS.has(tag), {
          message: 'must be one of the HTML tags the base MDX policy accepts',
        }),
      )
      .optional(),
    expressions: z.boolean().optional(),
    fragments: z.boolean().optional(),
  })
  .strict()

const markdownFieldSchema = fieldBaseSchema.extend({
  type: z.enum(markdownFieldTypes),
  executable: z.boolean().optional(),
  renderAs: z.literal('mdx').optional(),
  mdxAllow: mdxAllowlistSchema.optional(),
})

// "W:H" aspect ratio, e.g. "16:9" or "1:1" — positive integers on both sides,
// no leading zeros (leading zero would parse as `0` via Number(), which the
// field's own regex already rejects as the first character class excludes it).
const ASPECT_RATIO_RE = /^[1-9][0-9]*:[1-9][0-9]*$/

// Image field: aspect and altOptional configure the editor's crop step and alt
// text requirement (see ImageFieldConfig in ../types). The field VALUE itself
// ({ src, alt, width?, height?, crop? }) is validated at the write boundary by
// validation/entry-validator.ts, not here — this schema only covers the field
// definition's own config.
export const imageFieldSchema = fieldBaseSchema.extend({
  type: z.literal('image'),
  aspect: z
    .string()
    .regex(ASPECT_RATIO_RE, 'aspect must be "W:H" with positive integers (e.g. "16:9")')
    .optional(),
  altOptional: z.boolean().optional(),
})

const selectFieldSchema = fieldBaseSchema.extend({
  type: z.literal('select'),
  options: z.array(selectOptionSchema).min(1),
})

/**
 * A dotted field path for `optionSort: { field }`: non-empty segments, so `'a..b'` and `'.a'`
 * fail at config time rather than sorting on a value no entry has.
 * @internal Exported for the reference-options endpoint, which validates `sortField` the same way.
 */
export const referenceSortFieldSchema = z
  .string()
  .regex(/^[^.]+(\.[^.]+)*$/, 'must be a field name or a dotted path such as "meta.publishedAt"')

// At least one of `collections` or `entryTypes` must be specified (enforced by config validation).
/** @internal Exported for tests. */
export const referenceFieldSchema = fieldBaseSchema.extend({
  type: z.literal('reference'),
  collections: z.array(z.string().min(1)).min(1).optional(),
  entryTypes: z.array(z.string().min(1)).min(1).optional(),
  displayField: z.string().min(1).optional(),
  options: z.array(referenceOptionSchema).optional(),
  // Must be listed here, not just on ReferenceFieldConfig: zod strips unknown keys by
  // default, so a consumer that adopts this schema's parse output would silently delete a
  // runtime-consumed flag and the feature would no-op with no error. (`resolvedSchema` is
  // absent on purpose — it is type-inference-only and stripping it changes no behavior.)
  includeBody: z.boolean().optional(),
  optionSort: z
    .union([
      z.enum(['label', 'collection']),
      z
        .object({
          field: referenceSortFieldSchema,
          direction: z.enum(['asc', 'desc']).optional(),
        })
        .strict(),
    ])
    .optional(),
})

// Use a mutable holder to enable forward references in recursive z.lazy() closures.
// blockSchema/objectFieldSchema reference fieldHolder[0] via z.lazy, which is resolved
// after the full fieldSchema is constructed below.
const fieldHolder: [z.ZodTypeAny] = [z.never()]

export const blockSchema = z.object({
  name: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
  fields: z.array(z.lazy(() => fieldHolder[0])).min(1),
})

const blockFieldSchema = fieldBaseSchema.extend({
  type: z.literal('block'),
  templates: z.array(blockSchema).min(1),
})

const objectFieldSchema = fieldBaseSchema.extend({
  type: z.literal('object'),
  fields: z.array(z.lazy(() => fieldHolder[0])).min(1),
  itemTitleField: z.string().min(1).optional(),
  itemLabel: z.string().trim().min(1).optional(),
})

// Inline group field: visual grouping only, no data nesting
const inlineGroupFieldSchema = z.object({
  type: z.literal('group'),
  name: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
  fields: z.array(z.lazy(() => fieldHolder[0])).min(1),
})

const customFieldSchema = fieldBaseSchema.extend({ type: z.string().min(1) }).passthrough()

const knownFieldSchema: z.ZodTypeAny = z
  .discriminatedUnion('type', [
    primitiveFieldSchema,
    markdownFieldSchema,
    selectFieldSchema,
    referenceFieldSchema,
    imageFieldSchema,
    objectFieldSchema,
    blockFieldSchema,
    inlineGroupFieldSchema,
  ])
  .superRefine((field, ctx) => {
    if (field.type !== 'markdown' && field.type !== 'mdx') return
    const message = markdownFieldOptionsError(field)
    if (message !== undefined) ctx.addIssue({ code: 'custom', message })
  })

const isBuiltInType = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  'type' in value &&
  fieldTypes.includes(value.type as FieldType)

/** Picks one schema by `type`: a union of the two would report only "Invalid input". */
const fieldSchema: z.ZodTypeAny = z.unknown().transform((value, ctx) => {
  const result = (isBuiltInType(value) ? knownFieldSchema : customFieldSchema).safeParse(value)
  if (result.success) return result.data
  ctx.issues.push(
    ...result.error.issues.map((issue) => ({ ...issue, input: value }) as z.core.$ZodRawIssue),
  )
  return z.NEVER
})
fieldHolder[0] = fieldSchema

export { fieldSchema }
