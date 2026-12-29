import { describe, expect, it } from 'vitest'

import type { CanopyConfigFragment, CollectionConfig, ValidateEntryHook } from '../types'
import type { ContentId } from '../../paths/types'
import type { AuthPlugin } from '../../auth/plugin'
import { ROOT_COLLECTION_ID } from '../../paths/types'
import { composeCanopyConfig, defineCanopyConfig } from '../helpers'
import { flattenSchema } from '../flatten'
import { mediaSchema } from '../schemas/media'
import { fieldSchema } from '../schemas/field'
import {
  ensureSelectFieldsHaveOptions,
  ensureReferenceFieldsHaveScope,
  ensureItemTitleFieldsExist,
  ensureNoGroupsInsideComplexFields,
  ensureMaxItemsPlacement,
  ensureNoFlattenedFieldNameCollisions,
  validateCanopyConfig,
} from '../validation'

const gitAuthor = {
  gitBotAuthorName: 'Test Bot',
  gitBotAuthorEmail: 'bot@example.com',
  mode: 'dev' as const,
}

// Minimal stub satisfying the AuthPlugin interface, for fragment-merge tests (SCH-H2).
const fakeAuthPlugin: AuthPlugin = {
  authenticate: async () => ({ success: false, error: 'not implemented' }),
  searchUsers: async () => [],
  getUserMetadata: async () => null,
  getGroupMetadata: async () => null,
  listGroups: async () => [],
}

const fakeValidateEntry: ValidateEntryHook = async () => []

describe('config validation', () => {
  it('accepts a minimal config', () => {
    expect(() => validateCanopyConfig({ ...gitAuthor })).not.toThrow()
  })

  // SEC-C1: `mode` has no default. A prod deploy that omits it must fail validation
  // loudly instead of silently running header-trusting dev auth semantics.
  it('throws when mode is omitted, with an error mentioning "mode"', () => {
    const { mode: _mode, ...withoutMode } = gitAuthor

    expect(() => validateCanopyConfig({ ...withoutMode })).toThrow(/mode/i)
  })

  // SEC-C1: composeCanopyConfig must not paper over a missing mode either — if no
  // fragment in the chain supplies it, validation should fail the same way.
  it('throws from composeCanopyConfig when no fragment supplies mode', () => {
    const posts: CanopyConfigFragment = {
      gitBotAuthorName: gitAuthor.gitBotAuthorName,
      gitBotAuthorEmail: gitAuthor.gitBotAuthorEmail,
    }

    expect(() => composeCanopyConfig(posts)).toThrow(/mode/i)
  })

  it('round-trips an explicit mode: "prod"', () => {
    const config = validateCanopyConfig({ ...gitAuthor, mode: 'prod' })

    expect(config.mode).toBe('prod')
  })

  // SCH-M1: defaultBranchAccess/defaultPathAccess must resolve to 'deny' (fail closed),
  // not undefined, when omitted. An outer .optional() around a .default('deny') schema
  // previously short-circuited before the inner default ran.
  it('defaults defaultBranchAccess and defaultPathAccess to "deny" when omitted', () => {
    const config = validateCanopyConfig({ ...gitAuthor })

    expect(config.defaultBranchAccess).toBe('deny')
    expect(config.defaultPathAccess).toBe('deny')
  })

  it('still allows an explicit "allow" for defaultBranchAccess/defaultPathAccess', () => {
    const config = validateCanopyConfig({
      ...gitAuthor,
      defaultBranchAccess: 'allow',
      defaultPathAccess: 'allow',
    })

    expect(config.defaultBranchAccess).toBe('allow')
    expect(config.defaultPathAccess).toBe('allow')
  })

  // Level-scoped defaultPathAccess: object form round-trips exactly, with omitted
  // levels left undefined rather than filled in (resolveDefaultPathAccess handles the
  // fail-closed 'deny' fallback at read time, not the schema).
  it('accepts an object form of defaultPathAccess and round-trips it exactly', () => {
    const config = validateCanopyConfig({
      ...gitAuthor,
      defaultPathAccess: { read: 'allow' },
    })

    expect(config.defaultPathAccess).toEqual({ read: 'allow' })
  })

  it('rejects an unknown level key in the defaultPathAccess object form', () => {
    expect(() =>
      validateCanopyConfig({
        ...gitAuthor,
        defaultPathAccess: { readx: 'allow' },
      } as Record<string, unknown>),
    ).toThrow()
  })

  it('rejects an invalid level value in the defaultPathAccess object form', () => {
    expect(() =>
      validateCanopyConfig({
        ...gitAuthor,
        defaultPathAccess: { read: 'sometimes' },
      } as Record<string, unknown>),
    ).toThrow()
  })

  it('rejects unknown fields (strict mode)', () => {
    expect(() =>
      validateCanopyConfig({
        ...gitAuthor,
        unknownField: 'oops',
      } as Record<string, unknown>),
    ).toThrow()
  })

  it('composes config fragments from multiple files', () => {
    const posts: CanopyConfigFragment = {
      ...gitAuthor,
    }
    const pages: CanopyConfigFragment = {
      ...gitAuthor,
      media: { adapter: 'local' as const },
    }

    const config = composeCanopyConfig(posts, pages)

    expect(config.media?.adapter).toBe('local')
  })

  // SCH-H2: composeCanopyConfig previously only merged a hand-picked subset of fragment
  // keys, silently dropping authPlugin/validateEntry (and others) even though they're
  // typed on CanopyConfigFragment. Verify the full fragment is merged.
  it('preserves authPlugin, validateEntry, and other previously-dropped fields through composeCanopyConfig', () => {
    const base: CanopyConfigFragment = {
      ...gitAuthor,
      authPlugin: fakeAuthPlugin,
      validateEntry: fakeValidateEntry,
      githubTokenEnvVar: 'MY_BOT_TOKEN',
      deployedAs: 'static',
      settingsBranch: 'canopy-settings',
      allowNetworkRemoteInProd: true,
      editor: { title: 'My Editor' },
      entryLinkUrl: () => '/some/url',
    }

    const config = composeCanopyConfig(base)

    expect(config.authPlugin).toBe(fakeAuthPlugin)
    expect(config.validateEntry).toBe(fakeValidateEntry)
    expect(config.githubTokenEnvVar).toBe('MY_BOT_TOKEN')
    expect(config.deployedAs).toBe('static')
    expect(config.settingsBranch).toBe('canopy-settings')
    expect(config.allowNetworkRemoteInProd).toBe(true)
    expect(config.editor?.title).toBe('My Editor')
    expect(typeof config.entryLinkUrl).toBe('function')
  })

  // PR-F: allowNetworkRemoteInProd must be accepted by the .strict() schema (it's
  // consumed by GitManager's prod-mode network-remote guard, not by config
  // validation itself) and must default to undefined/falsy when omitted.
  it('accepts allowNetworkRemoteInProd and defaults it to undefined when omitted', () => {
    const withFlag = validateCanopyConfig({
      ...gitAuthor,
      mode: 'prod',
      allowNetworkRemoteInProd: true,
    })
    expect(withFlag.allowNetworkRemoteInProd).toBe(true)

    const withoutFlag = validateCanopyConfig({ ...gitAuthor, mode: 'prod' })
    expect(withoutFlag.allowNetworkRemoteInProd).toBeUndefined()
  })

  it('accepts unauthenticatedStatus 401 or 419 only', () => {
    const base = { ...gitAuthor, mode: 'prod' as const }
    expect(
      validateCanopyConfig({ ...base, unauthenticatedStatus: 419 }).unauthenticatedStatus,
    ).toBe(419)
    expect(
      validateCanopyConfig({ ...base, unauthenticatedStatus: 401 }).unauthenticatedStatus,
    ).toBe(401)
    expect(validateCanopyConfig(base).unauthenticatedStatus).toBeUndefined()
    expect(() =>
      validateCanopyConfig({ ...base, unauthenticatedStatus: 403 as unknown as 419 }),
    ).toThrow()
  })

  it("accepts danglingReferences 'error' or 'warn' only", () => {
    const base = { ...gitAuthor, mode: 'prod' as const }
    expect(validateCanopyConfig({ ...base, danglingReferences: 'warn' }).danglingReferences).toBe(
      'warn',
    )
    expect(validateCanopyConfig(base).danglingReferences).toBeUndefined()
    expect(() =>
      validateCanopyConfig({ ...base, danglingReferences: 'off' as unknown as 'warn' }),
    ).toThrow()
  })

  it('keeps seo through the parse and refuses a misspelled or misshapen one', () => {
    const base = { ...gitAuthor, mode: 'prod' as const }
    const seo = { group: 'seo', fields: { noindex: 'hidden', title: 'seoTitle' } }
    expect(validateCanopyConfig({ ...base, seo }).seo).toEqual(seo)
    expect(validateCanopyConfig(base).seo).toBeUndefined()
    for (const bad of [
      { fields: { noIndex: 'hidden' } },
      { group: '' },
      { fields: { noindex: 3 } },
      { grop: 'seo' },
    ]) {
      expect(() => validateCanopyConfig({ ...base, seo: bad as never })).toThrow()
    }
  })

  it('lets a later fragment override an earlier fragment field-by-field', () => {
    const first: CanopyConfigFragment = {
      ...gitAuthor,
      settingsBranch: 'first-branch',
      deployedAs: 'static',
    }
    const second: CanopyConfigFragment = {
      settingsBranch: 'second-branch',
    }

    const config = composeCanopyConfig(first, second)

    // Later fragment's explicit value wins...
    expect(config.settingsBranch).toBe('second-branch')
    // ...but a field the later fragment never mentions is not clobbered by undefined.
    expect(config.deployedAs).toBe('static')
  })

  it('flattens nested paths relative to parents', () => {
    const schema = {
      collections: [
        {
          name: 'content',
          path: 'content',
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'pages',
              path: 'content/pages', // Full path from content root (as produced by meta-loader)
              entries: [
                {
                  name: 'entry',
                  format: 'md' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
            },
          ],
        },
      ],
    } as const

    const configBundle = defineCanopyConfig({
      ...gitAuthor,
    })
    const cfg = configBundle.server
    const flat = flattenSchema(schema, cfg.contentRoot || 'content')

    const contentCollection = flat.find((item) => item.logicalPath === 'content/content')
    const pagesCollection = flat.find((item) => item.logicalPath === 'content/content/pages')

    expect(contentCollection).toBeDefined()
    expect(contentCollection?.type).toBe('collection')
    expect(pagesCollection).toBeDefined()
    expect(pagesCollection?.type).toBe('collection')
    expect(pagesCollection?.parentPath).toBe('content/content')
  })

  it('handles deeply nested collections with correct paths', () => {
    const schema = {
      collections: [
        {
          name: 'docs',
          path: 'docs',
          entries: [
            {
              name: 'entry',
              format: 'md' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'api',
              path: 'docs/api', // Full path from content root (as produced by meta-loader)
              entries: [
                {
                  name: 'entry',
                  format: 'md' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
              collections: [
                {
                  name: 'v2',
                  path: 'docs/api/v2', // Full path from content root (as produced by meta-loader)
                  entries: [
                    {
                      name: 'entry',
                      format: 'md' as const,
                      schema: [{ name: 'content', type: 'markdown' as const }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    } as const

    const configBundle = defineCanopyConfig({
      ...gitAuthor,
    })
    const cfg = configBundle.server
    const flat = flattenSchema(schema, cfg.contentRoot || 'content')

    const docsCollection = flat.find((item) => item.logicalPath === 'content/docs')
    const apiCollection = flat.find((item) => item.logicalPath === 'content/docs/api')
    const v2Collection = flat.find((item) => item.logicalPath === 'content/docs/api/v2')

    expect(docsCollection).toBeDefined()
    expect(docsCollection?.type).toBe('collection')

    expect(apiCollection).toBeDefined()
    expect(apiCollection?.type).toBe('collection')
    expect(apiCollection?.parentPath).toBe('content/docs')

    expect(v2Collection).toBeDefined()
    expect(v2Collection?.type).toBe('collection')
    expect(v2Collection?.parentPath).toBe('content/docs/api')
  })

  it('correctly flattens nested collections without path duplication', () => {
    const schema = {
      collections: [
        {
          name: 'docs',
          path: 'docs',
          entries: [
            {
              name: 'entry',
              format: 'mdx' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'api',
              path: 'docs/api', // Full path from content root (as produced by meta-loader)
              entries: [
                {
                  name: 'entry',
                  format: 'mdx' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
              collections: [
                {
                  name: 'v1',
                  path: 'docs/api/v1', // Full path from content root (as produced by meta-loader)
                  entries: [
                    {
                      name: 'entry',
                      format: 'mdx' as const,
                      schema: [{ name: 'title', type: 'string' as const }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    } as const

    const configBundle = defineCanopyConfig({
      ...gitAuthor,
    })
    const cfg = configBundle.server
    const flat = flattenSchema(schema, cfg.contentRoot || 'content')

    // Find all collections
    const docs = flat.find((item) => item.type === 'collection' && item.name === 'docs')
    const api = flat.find((item) => item.type === 'collection' && item.name === 'api')
    const v1 = flat.find((item) => item.type === 'collection' && item.name === 'v1')

    // Verify docs collection (child of content root)
    expect(docs).toBeDefined()
    expect(docs?.logicalPath).toBe('content/docs')
    expect(docs?.parentPath).toBe('content') // Now has content root as parent

    // Verify api collection (nested under docs)
    expect(api).toBeDefined()
    expect(api?.logicalPath).toBe('content/docs/api')
    expect(api?.parentPath).toBe('content/docs')

    // Verify v1 collection (nested under api)
    expect(v1).toBeDefined()
    expect(v1?.logicalPath).toBe('content/docs/api/v1')
    expect(v1?.parentPath).toBe('content/docs/api')
  })

  it('handles schema-meta-loader nested structure correctly (from .collection.json pattern)', () => {
    // This simulates the structure created by schema-meta-loader
    // where nested collections have FULL paths (e.g., "docs/api") not relative paths (e.g., "api")
    const schema = {
      collections: [
        {
          name: 'docs',
          path: 'docs', // Top-level path
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'api',
              path: 'docs/api', // FULL path from content root (as set by schema-meta-loader)
              entries: [
                {
                  name: 'entry',
                  format: 'json' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
              collections: [
                {
                  name: 'v1',
                  path: 'docs/api/v1', // FULL path from content root
                  entries: [
                    {
                      name: 'entry',
                      format: 'json' as const,
                      schema: [{ name: 'title', type: 'string' as const }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    } as const

    const configBundle = defineCanopyConfig({
      ...gitAuthor,
    })
    const cfg = configBundle.server
    const flat = flattenSchema(schema, cfg.contentRoot || 'content')

    // Find all collections
    const docs = flat.find((item) => item.type === 'collection' && item.name === 'docs')
    const api = flat.find((item) => item.type === 'collection' && item.name === 'api')
    const v1 = flat.find((item) => item.type === 'collection' && item.name === 'v1')

    // Verify docs collection (child of content root)
    expect(docs).toBeDefined()
    expect(docs?.logicalPath).toBe('content/docs')
    expect(docs?.parentPath).toBe('content') // Now has content root as parent

    // Verify api collection (nested under docs)
    expect(api).toBeDefined()
    expect(api?.logicalPath).toBe('content/docs/api') // Should NOT be 'content/docs/docs/api'
    expect(api?.parentPath).toBe('content/docs')

    // Verify v1 collection (nested under api)
    expect(v1).toBeDefined()
    expect(v1?.logicalPath).toBe('content/docs/api/v1') // Should NOT be 'content/docs/docs/api/api/v1'
    expect(v1?.parentPath).toBe('content/docs/api')
  })

  it('strips embedded IDs from collection paths for logical identity', () => {
    // This test verifies that embedded IDs in directory names are stripped from logical paths
    // Directory on disk: "docs.bChqT78gcaLd", but logical path should be "docs"
    // This keeps IDs hidden from URLs and the editor while still using them for filesystem uniqueness
    const schema = {
      collections: [
        {
          name: 'docs',
          path: 'docs', // Logical path without ID
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'api',
              path: 'docs/api', // Logical path without ID
              entries: [
                {
                  name: 'entry',
                  format: 'json' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
              collections: [
                {
                  name: 'v1',
                  path: 'docs/api/v1', // Logical path without ID
                  entries: [
                    {
                      name: 'entry',
                      format: 'json' as const,
                      schema: [{ name: 'title', type: 'string' as const }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          name: 'posts',
          path: 'posts', // Logical path without ID
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
        },
      ],
    } as const

    const configBundle = defineCanopyConfig({
      ...gitAuthor,
    })
    const cfg = configBundle.server
    const flat = flattenSchema(schema, cfg.contentRoot || 'content')

    // Find all collections
    const docs = flat.find((item) => item.type === 'collection' && item.name === 'docs')
    const api = flat.find((item) => item.type === 'collection' && item.name === 'api')
    const v1 = flat.find((item) => item.type === 'collection' && item.name === 'v1')
    const posts = flat.find((item) => item.type === 'collection' && item.name === 'posts')

    // Verify docs collection (child of content root) - NO embedded ID in logical path
    expect(docs).toBeDefined()
    expect(docs?.logicalPath).toBe('content/docs')
    expect(docs?.parentPath).toBe('content') // Now has content root as parent

    // Verify api collection (nested under docs) - NO embedded ID in logical path
    expect(api).toBeDefined()
    expect(api?.logicalPath).toBe('content/docs/api')
    expect(api?.parentPath).toBe('content/docs')

    // Verify v1 collection (nested under api) - NO embedded ID in logical path
    expect(v1).toBeDefined()
    expect(v1?.logicalPath).toBe('content/docs/api/v1')
    expect(v1?.parentPath).toBe('content/docs/api')

    // Verify posts collection (child of content root) - NO embedded ID in logical path
    expect(posts).toBeDefined()
    expect(posts?.logicalPath).toBe('content/posts')
    expect(posts?.parentPath).toBe('content') // Now has content root as parent
  })

  it('threads contentId from CollectionConfig through to FlatSchemaItem', () => {
    const TEST_ID = 'a1b2c3d4e5f6' as ContentId
    const CHILD_ID = 'Xz9kL2mN4pQr' as ContentId

    const schema = {
      collections: [
        {
          name: 'posts',
          path: 'posts',
          contentId: TEST_ID,
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'drafts',
              path: 'posts/drafts',
              contentId: CHILD_ID,
              entries: [
                {
                  name: 'entry',
                  format: 'json' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
            },
          ],
        } satisfies CollectionConfig,
      ],
    }

    const flat = flattenSchema(schema, 'content')

    const root = flat.find((item) => item.type === 'collection' && item.logicalPath === 'content')
    const posts = flat.find((item) => item.type === 'collection' && item.name === 'posts')
    const drafts = flat.find((item) => item.type === 'collection' && item.name === 'drafts')

    // Root collection gets the sentinel
    expect(root).toBeDefined()
    expect(root?.type === 'collection' && root.contentId).toBe(ROOT_COLLECTION_ID)

    // Child collections carry their own contentId
    expect(posts?.type === 'collection' && posts.contentId).toBe(TEST_ID)
    expect(drafts?.type === 'collection' && drafts.contentId).toBe(CHILD_ID)
  })

  it('leaves contentId undefined when CollectionConfig has no contentId', () => {
    const schema = {
      collections: [
        {
          name: 'pages',
          path: 'pages',
          // No contentId — simulates static config (not loaded from filesystem)
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
        },
      ],
    }

    const flat = flattenSchema(schema, 'content')
    const pages = flat.find((item) => item.type === 'collection' && item.name === 'pages')

    expect(pages).toBeDefined()
    expect(pages?.type === 'collection' && pages.contentId).toBeUndefined()
  })

  it('uses collection.path (not collection.name) for nested collection logical paths', () => {
    // Regression: collection.name from .collection.json can be mixed-case (e.g., "EdPlus-Learning-at-Scale")
    // but collection.path is derived from directory names via extractSlugFromFilename (always lowercase).
    // The logical path must use collection.path so lookups via lowercase slugs match.
    const schema = {
      collections: [
        {
          name: 'data-catalog',
          path: 'data-catalog',
          entries: [
            {
              name: 'entry',
              format: 'json' as const,
              schema: [{ name: 'title', type: 'string' as const }],
            },
          ],
          collections: [
            {
              name: 'EdPlus-Learning-at-Scale', // Mixed-case name from .collection.json
              path: 'data-catalog/edplus-learning-at-scale', // Lowercase path from directory name
              entries: [
                {
                  name: 'doc',
                  format: 'mdx' as const,
                  schema: [{ name: 'title', type: 'string' as const }],
                },
              ],
            },
          ],
        },
      ],
    } as const

    const flat = flattenSchema(schema, 'content')

    const nested = flat.find(
      (item) => item.type === 'collection' && item.name === 'EdPlus-Learning-at-Scale',
    )
    expect(nested).toBeDefined()
    // Logical path uses collection.path (lowercase), not collection.name (mixed-case)
    expect(nested?.logicalPath).toBe('content/data-catalog/edplus-learning-at-scale')
    // Display name preserved as-is
    expect(nested?.name).toBe('EdPlus-Learning-at-Scale')
    expect(nested?.parentPath).toBe('content/data-catalog')
  })
})

// The ensure* field-shape validators take a flat EntrySchema (field array) directly.
// They're called from createEntrySchemaRegistry on each schema in the registry; these
// tests exercise them on representative field arrays without any config wrapper.

describe('ensureSelectFieldsHaveOptions', () => {
  it('passes when select field has non-empty options', () => {
    expect(() =>
      ensureSelectFieldsHaveOptions([{ name: 'tags', type: 'select', options: ['a', 'b'] }]),
    ).not.toThrow()
  })

  it('throws when select field has no options', () => {
    expect(() => ensureSelectFieldsHaveOptions([{ name: 'tags', type: 'select' }])).toThrow(
      'Select field "tags" requires options',
    )
  })

  it('throws when select field has empty options array', () => {
    expect(() =>
      ensureSelectFieldsHaveOptions([{ name: 'tags', type: 'select', options: [] }]),
    ).toThrow('Select field "tags" requires options')
  })

  it('ignores non-select fields', () => {
    expect(() =>
      ensureSelectFieldsHaveOptions([
        { name: 'title', type: 'string' },
        { name: 'ref', type: 'reference', collections: ['authors'] },
      ]),
    ).not.toThrow()
  })

  it('validates select fields inside group fields', () => {
    expect(() =>
      ensureSelectFieldsHaveOptions([
        {
          name: 'seo',
          type: 'group',
          fields: [{ name: 'category', type: 'select' }],
        },
      ]),
    ).toThrow('Select field "category" requires options')
  })

  it('validates select fields inside object fields', () => {
    expect(() =>
      ensureSelectFieldsHaveOptions([
        {
          name: 'meta',
          type: 'object',
          fields: [{ name: 'category', type: 'select' }],
        },
      ]),
    ).toThrow('Select field "category" requires options')
  })

  it('validates select fields inside block templates', () => {
    expect(() =>
      ensureSelectFieldsHaveOptions([
        {
          name: 'blocks',
          type: 'block',
          templates: [{ name: 'card', fields: [{ name: 'category', type: 'select' }] }],
        },
      ]),
    ).toThrow('Select field "category" requires options')
  })
})

describe('ensureReferenceFieldsHaveScope', () => {
  it('passes when reference field has collections', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([
        { name: 'ref', type: 'reference', collections: ['authors'] },
      ]),
    ).not.toThrow()
  })

  it('passes when reference field has entryTypes', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([{ name: 'ref', type: 'reference', entryTypes: ['partner'] }]),
    ).not.toThrow()
  })

  it('passes when reference field has both', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([
        { name: 'ref', type: 'reference', collections: ['catalog'], entryTypes: ['partner'] },
      ]),
    ).not.toThrow()
  })

  it('throws when reference field has neither', () => {
    expect(() => ensureReferenceFieldsHaveScope([{ name: 'ref', type: 'reference' }])).toThrow(
      'Reference field "ref" requires at least one of "collections" or "entryTypes"',
    )
  })

  it('throws when collections is empty array', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([{ name: 'ref', type: 'reference', collections: [] }]),
    ).toThrow('Reference field "ref" requires at least one of "collections" or "entryTypes"')
  })

  it('throws when entryTypes is empty array', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([{ name: 'ref', type: 'reference', entryTypes: [] }]),
    ).toThrow('Reference field "ref" requires at least one of "collections" or "entryTypes"')
  })

  it('ignores non-reference fields', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([
        { name: 'title', type: 'string' },
        { name: 'tags', type: 'select', options: ['a'] },
      ]),
    ).not.toThrow()
  })

  it('validates reference fields inside object fields', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([
        {
          name: 'meta',
          type: 'object',
          fields: [{ name: 'ref', type: 'reference' }],
        },
      ]),
    ).toThrow('Reference field "ref"')
  })

  it('validates reference fields inside block templates', () => {
    expect(() =>
      ensureReferenceFieldsHaveScope([
        {
          name: 'blocks',
          type: 'block',
          templates: [{ name: 'card', fields: [{ name: 'ref', type: 'reference' }] }],
        },
      ]),
    ).toThrow('Reference field "ref"')
  })
})

describe('ensureItemTitleFieldsExist', () => {
  const listObject = (itemTitleField?: string) => ({
    name: 'features',
    type: 'object',
    list: true,
    ...(itemTitleField === undefined ? {} : { itemTitleField }),
    fields: [{ name: 'title', type: 'string' }],
  })

  it('throws when itemLabel sits on an object that is not a list', () => {
    const { list: _list, ...single } = listObject()
    expect(() =>
      ensureItemTitleFieldsExist([{ ...listObject(), itemLabel: 'feature' }]),
    ).not.toThrow()
    expect(() => ensureItemTitleFieldsExist([{ ...single, itemLabel: 'feature' }])).toThrow(
      'itemLabel applies only to list: true objects',
    )
  })

  it('throws when itemLabel is blank or not text', () => {
    for (const itemLabel of ['', '   ', 3]) {
      expect(() => ensureItemTitleFieldsExist([{ ...listObject(), itemLabel }])).toThrow(
        'which must be non-blank text',
      )
    }
  })

  it('passes when itemTitleField names a direct child, or is absent', () => {
    expect(() => ensureItemTitleFieldsExist([listObject('title')])).not.toThrow()
    expect(() => ensureItemTitleFieldsExist([listObject()])).not.toThrow()
  })

  it('throws when itemTitleField names no direct child', () => {
    expect(() => ensureItemTitleFieldsExist([listObject('missing')])).toThrow(
      'Object field "features" has itemTitleField "missing"',
    )
  })

  it('accepts a number child and rejects a child whose value is not shown as typed', () => {
    const withChild = (type: string) => [
      {
        name: 'features',
        type: 'object',
        list: true,
        itemTitleField: 'pick',
        fields: [{ name: 'pick', type, ...(type === 'reference' ? { collections: ['x'] } : {}) }],
      },
    ]
    expect(() => ensureItemTitleFieldsExist(withChild('number'))).not.toThrow()
    expect(() => ensureItemTitleFieldsExist(withChild('reference'))).toThrow(
      'must name a string, number or date field',
    )
    expect(() => ensureItemTitleFieldsExist(withChild('markdown'))).toThrow(
      'must name a string, number or date field',
    )
  })

  it('rejects itemTitleField on an object that is not a list', () => {
    expect(() => ensureItemTitleFieldsExist([{ ...listObject('title'), list: false }])).toThrow(
      'applies only to list: true objects',
    )
  })

  it('does not accept a field that is only nested deeper', () => {
    expect(() =>
      ensureItemTitleFieldsExist([
        {
          name: 'outer',
          type: 'object',
          list: true,
          itemTitleField: 'title',
          fields: [{ name: 'inner', type: 'object', fields: [{ name: 'title', type: 'string' }] }],
        },
      ]),
    ).toThrow('itemTitleField "title"')
  })

  it('checks objects nested in groups, objects and block templates', () => {
    const bad = listObject('missing')
    expect(() =>
      ensureItemTitleFieldsExist([{ type: 'group', name: 'g', fields: [bad] }]),
    ).toThrow()
    expect(() =>
      ensureItemTitleFieldsExist([{ name: 'o', type: 'object', fields: [bad] }]),
    ).toThrow()
    expect(() =>
      ensureItemTitleFieldsExist([
        { name: 'b', type: 'block', templates: [{ name: 't', fields: [bad] }] },
      ]),
    ).toThrow()
  })

  it('is kept by the field schema rather than stripped', () => {
    const parsed = fieldSchema.parse(listObject('title'))
    expect(parsed).toMatchObject({ itemTitleField: 'title' })
  })
})

describe('ensureNoGroupsInsideComplexFields', () => {
  it('passes when a group is at the top level', () => {
    expect(() =>
      ensureNoGroupsInsideComplexFields([
        { name: 'seo', type: 'group', fields: [{ name: 'metaTitle', type: 'string' }] },
      ]),
    ).not.toThrow()
  })

  it('passes when a group is nested inside another group', () => {
    expect(() =>
      ensureNoGroupsInsideComplexFields([
        {
          name: 'outer',
          type: 'group',
          fields: [{ name: 'inner', type: 'group', fields: [{ name: 'a', type: 'string' }] }],
        },
      ]),
    ).not.toThrow()
  })

  it('throws when a group is directly inside an object field', () => {
    expect(() =>
      ensureNoGroupsInsideComplexFields([
        {
          name: 'meta',
          type: 'object',
          fields: [{ name: 'seo', type: 'group', fields: [{ name: 'metaTitle', type: 'string' }] }],
        },
      ]),
    ).toThrow('Inline group "seo" cannot be nested inside a object field')
  })

  it('throws when a group is inside a block template', () => {
    expect(() =>
      ensureNoGroupsInsideComplexFields([
        {
          name: 'blocks',
          type: 'block',
          templates: [
            {
              name: 'hero',
              fields: [
                { name: 'seo', type: 'group', fields: [{ name: 'metaTitle', type: 'string' }] },
              ],
            },
          ],
        },
      ]),
    ).toThrow('Inline group "seo" cannot be nested inside a block field')
  })

  it('throws when a group is inside an object that is inside a top-level group', () => {
    expect(() =>
      ensureNoGroupsInsideComplexFields([
        {
          name: 'outer',
          type: 'group',
          fields: [
            {
              name: 'meta',
              type: 'object',
              fields: [{ name: 'inner', type: 'group', fields: [{ name: 'a', type: 'string' }] }],
            },
          ],
        },
      ]),
    ).toThrow('Inline group "inner" cannot be nested inside a object field')
  })
})

describe('ensureMaxItemsPlacement', () => {
  const quoteBlock = (fields: unknown[]) => ({
    name: 'blocks',
    type: 'block',
    templates: [{ name: 'quote', fields }],
  })

  it('accepts maxItems on a string list, a reference list, an object list and a block field', () => {
    expect(() =>
      ensureMaxItemsPlacement([
        { name: 'tags', type: 'string', list: true, maxItems: 3 },
        { name: 'featured', type: 'reference', list: true, maxItems: 1 },
        { name: 'links', type: 'object', list: true, maxItems: 5, fields: [] },
        { ...quoteBlock([]), maxItems: 2 },
      ]),
    ).not.toThrow()
  })

  it('accepts a list inside a group, an object or a block template', () => {
    const tags = { name: 'tags', type: 'string', list: true, maxItems: 2 }
    expect(() =>
      ensureMaxItemsPlacement([
        { name: 'meta', type: 'group', fields: [tags] },
        { name: 'hero', type: 'object', fields: [tags] },
        quoteBlock([tags]),
      ]),
    ).not.toThrow()
  })

  it('refuses maxItems on a non-list string field, naming the field', () => {
    expect(() =>
      ensureMaxItemsPlacement([{ name: 'title', type: 'string', maxItems: 2 }], 'a schema'),
    ).toThrow(
      'a schema: field "title" has maxItems, but it is not a list; only a `list: true` field or a block field holds items',
    )
  })

  it('refuses maxItems on a non-list object field', () => {
    expect(() =>
      ensureMaxItemsPlacement([{ name: 'hero', type: 'object', maxItems: 2, fields: [] }]),
    ).toThrow('field "hero" has maxItems, but it is not a list')
  })

  it('refuses a non-list field nested inside an object, a group or a block template', () => {
    const bad = { name: 'headline', type: 'string', maxItems: 2 }
    for (const nested of [
      { name: 'hero', type: 'object', fields: [bad] },
      { name: 'meta', type: 'group', fields: [bad] },
      quoteBlock([bad]),
    ]) {
      expect(() => ensureMaxItemsPlacement([nested])).toThrow('field "headline" has maxItems')
    }
  })

  it('refuses a maxItems that is not a positive whole number', () => {
    for (const maxItems of [0, -1, 1.5, '2', Number.NaN]) {
      expect(() =>
        ensureMaxItemsPlacement([{ name: 'tags', type: 'string', list: true, maxItems }]),
      ).toThrow('field "tags" has maxItems, which must be a positive whole number')
    }
  })

  it('ignores a field that carries no maxItems', () => {
    expect(() => ensureMaxItemsPlacement([{ name: 'title', type: 'string' }])).not.toThrow()
    expect(() => ensureMaxItemsPlacement(undefined)).not.toThrow()
  })
})

describe('ensureNoFlattenedFieldNameCollisions', () => {
  it('passes with no duplicates', () => {
    expect(() =>
      ensureNoFlattenedFieldNameCollisions([
        { name: 'title', type: 'string' },
        { name: 'seo', type: 'group', fields: [{ name: 'metaTitle', type: 'string' }] },
      ]),
    ).not.toThrow()
  })

  it('throws when a group field collides with a top-level field', () => {
    expect(() =>
      ensureNoFlattenedFieldNameCollisions([
        { name: 'title', type: 'string' },
        { name: 'seo', type: 'group', fields: [{ name: 'title', type: 'string' }] },
      ]),
    ).toThrow('Field name collision')
  })

  it('throws when two groups have a field with the same name', () => {
    expect(() =>
      ensureNoFlattenedFieldNameCollisions([
        { name: 'nav', type: 'group', fields: [{ name: 'label', type: 'string' }] },
        { name: 'seo', type: 'group', fields: [{ name: 'label', type: 'string' }] },
      ]),
    ).toThrow('Field name collision')
  })

  it('passes when collisions are in separate object scopes', () => {
    expect(() =>
      ensureNoFlattenedFieldNameCollisions([
        { name: 'hero', type: 'object', fields: [{ name: 'title', type: 'string' }] },
        { name: 'footer', type: 'object', fields: [{ name: 'title', type: 'string' }] },
      ]),
    ).not.toThrow()
  })

  it('throws on collision within a nested object scope', () => {
    expect(() =>
      ensureNoFlattenedFieldNameCollisions([
        {
          name: 'hero',
          type: 'object',
          fields: [
            { name: 'title', type: 'string' },
            { name: 'inner', type: 'group', fields: [{ name: 'title', type: 'string' }] },
          ],
        },
      ]),
    ).toThrow('Field name collision')
  })
})

// SCH-H1: mediaSchema must be a discriminated union keyed on `adapter` so each adapter's
// required fields are enforced. Previously (plain z.union) a malformed s3 config could
// fall through to a looser branch, silently stripping fields (e.g. `bucket`) instead of
// failing validation.
describe('mediaSchema', () => {
  it('rejects a malformed s3 config missing region', () => {
    expect(() => mediaSchema.parse({ adapter: 's3', bucket: 'x' })).toThrow()
  })

  it('rejects a malformed s3 config missing bucket', () => {
    expect(() => mediaSchema.parse({ adapter: 's3', region: 'us-east-1' })).toThrow()
  })

  it('parses a valid s3 config with all fields intact', () => {
    const result = mediaSchema.parse({
      adapter: 's3',
      bucket: 'my-bucket',
      region: 'us-east-1',
      uploadUrl: '/asset-upload/',
      maxUploadBytes: 1024,
    })

    expect(result).toEqual({
      adapter: 's3',
      bucket: 'my-bucket',
      region: 'us-east-1',
      uploadUrl: '/asset-upload/',
      maxUploadBytes: 1024,
    })
  })

  it('parses a valid local config with all fields intact', () => {
    expect(mediaSchema.parse({ adapter: 'local', directory: 'assets-dir' })).toEqual({
      adapter: 'local',
      directory: 'assets-dir',
    })
  })

  it('parses a minimal local config', () => {
    expect(mediaSchema.parse({ adapter: 'local' })).toEqual({ adapter: 'local' })
  })

  it.each([
    { adapter: 'local' },
    { adapter: 's3', bucket: 'my-bucket', region: 'us-east-1' },
    { adapter: 'lfs' },
  ])('rejects publicBaseUrl on the $adapter adapter, which nothing reads', (media) => {
    expect(() => mediaSchema.parse({ ...media, publicBaseUrl: '/assets-mount' })).toThrow(
      /publicBaseUrl/,
    )
  })

  it('rejects an unknown adapter name', () => {
    expect(() => mediaSchema.parse({ adapter: 'cloudinary' })).toThrow()
  })

  // Each branch carries its own .strict(). CanopyConfigSchema's .strict() does not recurse,
  // so before these branches had one, a misspelled media key parsed successfully and was
  // silently dropped — the adopter's setting simply never took effect, with no diagnostic.
  describe('unknown keys', () => {
    it('rejects an unknown key on the s3 branch', () => {
      expect(() =>
        mediaSchema.parse({
          adapter: 's3',
          bucket: 'my-bucket',
          region: 'us-east-1',
          uploadURL: '/asset-upload/', // a real, plausible misspelling of uploadUrl
        }),
      ).toThrow()
    })

    it('rejects an unknown key on the local branch', () => {
      expect(() => mediaSchema.parse({ adapter: 'local', bucket: 'my-bucket' })).toThrow()
    })

    it('rejects uploadUrl on the local branch, where it means nothing', () => {
      expect(() => mediaSchema.parse({ adapter: 'local', uploadUrl: '/asset-upload/' })).toThrow()
    })
  })

  describe('uploadUrl', () => {
    it('parses an s3 config carrying a site-relative uploadUrl', () => {
      const result = mediaSchema.parse({
        adapter: 's3',
        bucket: 'my-bucket',
        region: 'us-east-1',
        uploadUrl: '/asset-upload/',
      })

      expect(result).toEqual({
        adapter: 's3',
        bucket: 'my-bucket',
        region: 'us-east-1',
        uploadUrl: '/asset-upload/',
      })
    })

    it('parses an s3 config carrying an absolute uploadUrl', () => {
      expect(
        mediaSchema.parse({
          adapter: 's3',
          bucket: 'my-bucket',
          region: 'us-east-1',
          uploadUrl: 'https://cdn.example.com/asset-upload/',
        }),
      ).toMatchObject({ uploadUrl: 'https://cdn.example.com/asset-upload/' })
    })

    it('rejects a protocol-relative uploadUrl, which would inherit the editor scheme', () => {
      expect(() =>
        mediaSchema.parse({
          adapter: 's3',
          bucket: 'my-bucket',
          region: 'us-east-1',
          uploadUrl: '//cdn.example.com',
        }),
      ).toThrow()
    })
  })
})

// basePath is the deployment prefix the host Next.js app is served under (e.g.
// '/preview-123', matching next.config's basePath). See config/types.ts's CanopyConfig
// doc comment for the full rationale, incl. disambiguation from collectStaticParams'
// unrelated basePath option.
describe('basePath', () => {
  it('is undefined by default (no deployment prefix configured)', () => {
    const config = validateCanopyConfig({ ...gitAuthor })
    expect(config.basePath).toBeUndefined()
  })

  it('round-trips a configured basePath', () => {
    const config = validateCanopyConfig({ ...gitAuthor, basePath: '/preview-123' })
    expect(config.basePath).toBe('/preview-123')
  })

  it('accepts a basePath missing its leading slash -- joinUrlPrefix normalizes shape at every use site', () => {
    expect(() => validateCanopyConfig({ ...gitAuthor, basePath: 'preview-123' })).not.toThrow()
  })

  it('accepts a basePath with trailing slashes -- joinUrlPrefix normalizes shape at every use site', () => {
    expect(() => validateCanopyConfig({ ...gitAuthor, basePath: '/preview-123/' })).not.toThrow()
  })

  it('trims surrounding whitespace rather than baking it into every URL', () => {
    // ' /preview-123' is a plausible paste/templating artifact. Untrimmed it produced
    // '/ /preview-123/api/canopycms' for the editor's API base.
    const config = validateCanopyConfig({ ...gitAuthor, basePath: '  /preview-123  ' })
    expect(config.basePath).toBe('/preview-123')
  })

  it('rejects a whitespace-only basePath', () => {
    expect(() => validateCanopyConfig({ ...gitAuthor, basePath: '   ' })).toThrow()
  })

  it('rejects an empty-string basePath', () => {
    expect(() => validateCanopyConfig({ ...gitAuthor, basePath: '' })).toThrow()
  })
})

describe('defaultBaseBranch', () => {
  it.each([
    '--upload-pack=touch /tmp/x;',
    '--upload-p=x',
    '--exec=x',
    '-c',
    'main:refs/heads/other',
    'a b',
    'a..b',
    'main@{1}',
    'HEAD',
    'x\n--exec=y',
    'main.lock',
  ])('refuses %j, which git would not take as a branch', (defaultBaseBranch) => {
    expect(() => validateCanopyConfig({ ...gitAuthor, defaultBaseBranch })).toThrow(
      /defaultBaseBranch: Branch name|defaultBaseBranch: Invalid branch name/,
    )
  })

  it.each(['main', 'release/2026.12', 'team--docs', 'a_b-c.d'])('takes %j', (defaultBaseBranch) => {
    expect(validateCanopyConfig({ ...gitAuthor, defaultBaseBranch }).defaultBaseBranch).toBe(
      defaultBaseBranch,
    )
  })

  it('takes an empty string, which means unset', () => {
    expect(validateCanopyConfig({ ...gitAuthor, defaultBaseBranch: '' }).defaultBaseBranch).toBe('')
  })
})

describe('defineCanopyConfig().client()', () => {
  it('carries a configured basePath through to the client config', () => {
    const { client } = defineCanopyConfig({ ...gitAuthor, basePath: '/preview-123' })
    expect(client().basePath).toBe('/preview-123')
  })

  it('names no branch, which only the server can know for its deployment', () => {
    const { client } = defineCanopyConfig({
      ...gitAuthor,
      defaultBaseBranch: 'testing-main',
      defaultActiveBranch: 'testing-main',
    })
    expect(Object.keys(client())).not.toContain('defaultBaseBranch')
    expect(Object.keys(client())).not.toContain('defaultActiveBranch')
  })

  it('leaves basePath undefined on the client config when unset (regression guard)', () => {
    const { client } = defineCanopyConfig({ ...gitAuthor })
    expect(client().basePath).toBeUndefined()
  })
  it('carries editor.previewPrefix through to the client config', () => {
    const { client } = defineCanopyConfig({ ...gitAuthor, editor: { previewPrefix: '/preview' } })
    expect(client().editor?.previewPrefix).toBe('/preview')
  })

  it('exposes nothing of media to the editor', () => {
    // The editor loads assets through the authenticated raw route (editor/context/AssetContext).
    const { client } = defineCanopyConfig({
      ...gitAuthor,
      media: { adapter: 's3', bucket: 'canary-bucket-name', region: 'us-east-1' },
    })
    expect(JSON.stringify(client())).not.toContain('canary-bucket-name')
  })
})

describe('editor.previewPrefix validation', () => {
  const withPrefix = (previewPrefix: string) =>
    validateCanopyConfig({ ...gitAuthor, editor: { previewPrefix } })

  it.each(['/preview', '/preview/', '/a/b', 'https://cms.example.com', 'http://localhost:3000/p'])(
    'accepts %s',
    (value) => {
      expect(withPrefix(value).editor?.previewPrefix).toBe(value)
    },
  )

  it.each([
    'preview',
    '',
    '//cdn.example.com',
    '/\\evil.example.com',
    '/preview\\x',
    'https://cms.example.com\\evil',
    '/preview?x=1',
    '/preview#top',
    'https://cms.example.com?x=1',
    'javascript:alert(1)',
    'ftp://cms.example.com',
    '/preview/../x',
    '/pre\tview',
    'https:cms.example.com',
  ])('rejects %s', (value) => {
    expect(() => withPrefix(value)).toThrow(/previewPrefix/)
  })
})

describe('editorUrl validation', () => {
  const withUrl = (editorUrl: string) => validateCanopyConfig({ ...gitAuthor, editorUrl })

  it.each([
    'https://cms.example.org/edit',
    'https://cms.example.org',
    'http://localhost:3000/edit',
  ])('accepts %s', (value) => {
    expect(withUrl(value).editorUrl).toBe(value)
  })

  it.each([
    '/edit',
    '',
    '//cms.example.org/edit',
    'https://user:pass@cms.example.org/edit',
    'https://cms.example.org/edit?branch=x',
    'https://cms.example.org/edit#top',
    'javascript:alert(1)',
    'ftp://cms.example.org/edit',
    'https://cms.example.org/a b',
  ])('rejects %s', (value) => {
    expect(() => withUrl(value)).toThrow(/editorUrl/)
  })

  it('stays off the client config', () => {
    const { client } = defineCanopyConfig({ ...gitAuthor, editorUrl: 'https://cms.example.org/e' })
    expect(JSON.stringify(client())).not.toContain('cms.example.org')
  })
})

describe('editor.previewBase validation', () => {
  it('accepts a route or false, which marks entries with no page', () => {
    const previewBase = { 'content/posts': '/blog', 'content/settings': false as const }
    expect(
      validateCanopyConfig({ ...gitAuthor, editor: { previewBase } }).editor?.previewBase,
    ).toEqual(previewBase)
  })

  it('rejects true, which names no route', () => {
    expect(() =>
      validateCanopyConfig({ ...gitAuthor, editor: { previewBase: { 'content/settings': true } } }),
    ).toThrow(/previewBase/)
  })
})

describe('editor.preview validation', () => {
  const withPreview = (preview: unknown) =>
    validateCanopyConfig({ ...gitAuthor, editor: { preview } } as Parameters<
      typeof validateCanopyConfig
    >[0]).editor?.preview

  it.each([
    [true],
    [false],
    [{}],
    [{ default: false }],
    [{ default: false, entryTypes: { post: true, default: false } }],
  ])('accepts %j, unchanged, and hands it to the editor', (preview) => {
    expect(withPreview(preview)).toEqual(preview)
    expect(
      defineCanopyConfig({ ...gitAuthor, editor: { preview } }).client().editor?.preview,
    ).toEqual(preview)
  })

  it('stays unset when the config does not set it', () => {
    expect(withPreview(undefined)).toBeUndefined()
  })

  it.each([
    ['a type beside entryTypes', { post: false }],
    ['a route', { entryTypes: { post: '/blog' } }],
    ['a list of types', { entryTypes: ['post'] }],
    ['a string', 'off'],
    ['null', null],
    ['a non-boolean default', { default: 'off' }],
  ])('refuses %s, saying what it takes', (_name, preview) => {
    expect(() => withPreview(preview)).toThrow(/editor\.preview must be true, false, or/)
  })
})

describe('fields with no default', () => {
  it.each([
    'defaultBaseBranch',
    'defaultRemoteName',
    'deploymentName',
    'githubTokenEnvVar',
    'dev',
  ] as const)('leaves an unset %s undefined, so what resolves it can tell', (key) => {
    expect(validateCanopyConfig(gitAuthor)[key]).toBeUndefined()
    expect(validateCanopyConfig({ ...gitAuthor, [key]: undefined })[key]).toBeUndefined()
  })

  it('leaves an unset dev.contentSync undefined', () => {
    expect(validateCanopyConfig({ ...gitAuthor, dev: {} }).dev).toEqual({})
  })
})

describe('mdxAllow site default', () => {
  const mdxAllow = { components: { Callout: {} }, htmlTags: [], expressions: false }

  it('is kept by validation and reaches the client config', () => {
    expect(validateCanopyConfig({ ...gitAuthor, mdxAllow }).mdxAllow).toEqual(mdxAllow)
    expect(defineCanopyConfig({ ...gitAuthor, mdxAllow }).client().mdxAllow).toEqual(mdxAllow)
  })

  it('refuses a tag outside the base policy', () => {
    expect(() =>
      validateCanopyConfig({ ...gitAuthor, mdxAllow: { htmlTags: ['iframe'] } }),
    ).toThrow(/HTML tags the base MDX policy accepts/)
  })
})
