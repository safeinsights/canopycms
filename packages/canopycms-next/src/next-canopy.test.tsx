import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  defineEntrySchema,
  type CanopyConfig,
  type EntryTypesFromRegistry,
  type FieldConfig,
} from 'canopycms'
import type { CanopyContextOptions, ListEntriesItem } from 'canopycms/server'
import type { AuthPlugin } from 'canopycms/auth'

// React's `cache` needs a server request; identity is equivalent here.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return { ...actual, cache: <T,>(fn: T): T => fn }
})
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
}))

const calls = vi.hoisted(() => [] as unknown[][])
const handler = vi.hoisted(() => vi.fn())
const request = vi.hoisted(() => ({ user: { type: 'anonymous' }, entry: null as unknown }))
vi.mock('./adapter', () => ({ createCanopyCatchAllHandler: () => handler }))

// Two contexts whose reads record which one they came from: the wrapper creates the
// request-scoped context first and the build context second.
vi.mock('canopycms/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('canopycms/server')>()
  let created = 0
  return {
    ...actual,
    createCanopyServices: vi.fn(async (config: CanopyConfig) => ({ config })),
    startDevContentWatcher: vi.fn(),
    createCanopyContext: ({ services }: CanopyContextOptions) => {
      const phase = created++ % 2 === 0 ? 'request' : 'build'
      const record =
        (method: string, result: unknown) =>
        async (...args: unknown[]) => {
          calls.push([phase, method, ...args.filter((arg) => arg !== undefined)])
          return result
        }
      const context = {
        phase,
        read: record('read', { data: {} }),
        readByUrlPath: async (...args: unknown[]) => {
          calls.push([phase, 'readByUrlPath', ...args.filter((arg) => arg !== undefined)])
          return request.entry
        },
        listEntries: record('listEntries', []),
        buildContentTree: record('buildContentTree', []),
        readSibling: record('readSibling', null),
        user: request.user,
        services,
      }
      return { getContext: async () => context, services }
    },
  }
})

const { createNextCanopy } = await import('./next-canopy')
type Reads<E extends object = object> = import('./next-canopy').CanopyReads<E>

const personSchema = defineEntrySchema([{ name: 'name', type: 'string', required: true }])
const entrySchemaRegistry = {
  post: defineEntrySchema([
    { name: 'title', type: 'string', required: true },
    { name: 'views', type: 'number', required: true },
  ]),
  doc: defineEntrySchema([{ name: 'heading', type: 'string', required: true }]),
  essay: defineEntrySchema([
    {
      name: 'author',
      type: 'reference',
      entryTypes: ['person'],
      resolvedSchema: personSchema,
      required: true,
    },
    {
      name: 'blocks',
      type: 'object',
      list: true,
      required: true,
      fields: [
        {
          name: 'people',
          type: 'reference',
          entryTypes: ['person'],
          resolvedSchema: personSchema,
          list: true,
          required: true,
        },
        { name: 'photo', type: 'image' },
      ],
    },
  ]),
}
type EntryTypes = EntryTypesFromRegistry<typeof entrySchemaRegistry>

const authPlugin: AuthPlugin = {
  verifiesCredentials: true,
  authenticate: async () => ({ success: false, error: 'unused' }),
  searchUsers: async () => [],
  getUserMetadata: async () => null,
  getGroupMetadata: async () => null,
  listGroups: async () => [],
}
const create = (config: Partial<CanopyConfig> = {}) =>
  createNextCanopy({
    config: { mode: 'dev', deployedAs: 'server', ...config } as CanopyConfig,
    authPlugin,
    entrySchemaRegistry,
  })

beforeEach(() => {
  calls.length = 0
  handler.mockReset()
  request.user = { type: 'anonymous' }
  request.entry = null
})
afterEach(() => {
  vi.unstubAllEnvs()
})

const callAll = async (reads: Reads) => {
  await reads.read({ entryPath: 'content/x', slug: 'y' })
  await reads.readByUrlPath('/x', { entryType: 'post', resolveReferences: false })
  await reads.listEntries({ entryType: ['post', 'doc'] })
  await reads.buildContentTree({ rootPath: 'content/docs' })
  await reads.readSibling('/x', 'y.json')
}
const expectedCalls = (phase: string, branch: object) => [
  [phase, 'read', { entryPath: 'content/x', slug: 'y', ...branch }],
  [phase, 'readByUrlPath', '/x', { entryType: 'post', resolveReferences: false, ...branch }],
  [phase, 'listEntries', { entryType: ['post', 'doc'], ...branch }],
  [phase, 'buildContentTree', { rootPath: 'content/docs', ...branch }],
  [phase, 'readSibling', '/x', 'y.json', ...('branch' in branch ? [branch] : [])],
]

describe('createNextCanopy', () => {
  it('reads through the request-scoped context at request time, destructured', async () => {
    const { read, readByUrlPath, listEntries, buildContentTree, readSibling, onBranch } = create()
    await callAll({ read, readByUrlPath, listEntries, buildContentTree, readSibling })
    expect(calls).toStrictEqual(expectedCalls('request', {}))

    calls.length = 0
    await callAll(onBranch('feature'))
    expect(calls).toStrictEqual(expectedCalls('request', { branch: 'feature' }))
  })

  it('reads through the build context during a build', async () => {
    vi.stubEnv('CANOPY_BUILD_MODE', 'true')
    const canopy = create()
    await callAll(canopy)
    expect(calls).toStrictEqual(expectedCalls('build', {}))

    calls.length = 0
    await callAll(canopy.onBranch('feature'))
    expect(calls).toStrictEqual(expectedCalls('build', { branch: 'feature' }))
  })

  it('returns each context from its getter, the build one refusing request-time reads in prod', async () => {
    const canopy = create({ mode: 'prod' })
    expect(await canopy.getCanopy()).toHaveProperty('phase', 'request')
    const build = await canopy.getCanopyForBuild()
    expect(build).not.toHaveProperty('user')
    await expect(async () => build.onBranch('feature').listEntries()).rejects.toThrow(
      /at request time on a production/,
    )
    expect(calls).toEqual([])
  })

  it('enumerates static params and the sitemap through the build context', async () => {
    const { contentStaticParams, contentSitemap } = create()
    expect(await contentStaticParams({ rootPath: 'content/posts' })).toEqual([])
    expect(await contentSitemap({ siteUrl: 'https://example.com' })).toEqual([])
    expect(calls.map(([phase, method]) => [phase, method])).toEqual([
      ['build', 'listEntries'],
      ['build', 'listEntries'],
    ])
    expect(calls[0][2]).toMatchObject({ rootPath: 'content/posts' })
  })

  it('maps metadata through the SEO location the config names', () => {
    const { entryToMetadata } = create({ seo: { group: 'seo' } })
    expect(entryToMetadata({ seo: { metaTitle: 'Grouped' }, metaTitle: 'Flat' }).title).toBe(
      'Grouped',
    )
  })

  it('serves a preview page from the request-scoped context', async () => {
    const PostView = () => null
    const props = {
      params: Promise.resolve({ path: ['x'] }),
      searchParams: Promise.resolve({ branch: 'feature' }),
    }
    const page = () => create().createPreviewPage({ views: { post: PostView } })(props)
    await expect(page()).rejects.toThrow('NEXT_NOT_FOUND')
    expect(calls).toEqual([])

    request.user = { type: 'authenticated' }
    request.entry = { data: {}, path: '/x', meta: { entryType: 'post' } }
    expect((await page()).type).toBe(PostView)
    expect(calls).toStrictEqual([['request', 'readByUrlPath', '/x', { branch: 'feature' }]])
  })

  it('routes every method to the one API handler with its request and params', async () => {
    const { routeHandlers } = create()
    expect(Object.keys(routeHandlers)).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
    for (const [method, handle] of Object.entries(routeHandlers)) {
      const response = new Response(method)
      handler.mockResolvedValueOnce(response)
      const req = new Request('https://example.com/api/canopycms/x', { method })
      const ctx = { params: Promise.resolve({ canopycms: ['x'] }) }
      expect(await handle(req, ctx)).toBe(response)
      expect(handler).toHaveBeenLastCalledWith(req, ctx)
    }
  })

  it('rejects every call when the context cannot be created', async () => {
    const { readByUrlPath, routeHandlers } = createNextCanopy({
      config: { mode: 'dev', deployedAs: 'server' } as CanopyConfig,
      entrySchemaRegistry,
    })
    await expect(readByUrlPath('/x')).rejects.toThrow(/authPlugin is required/)
    await expect(
      routeHandlers.GET(new Request('https://example.com'), {
        params: Promise.resolve({}),
      }),
    ).rejects.toThrow(/authPlugin is required/)
  })
})

// Checked by `pnpm typecheck`, not by running them.
describe('CanopyReads types', () => {
  const typesOf = (reads: Reads<EntryTypes>) => ({
    one: () => reads.readByUrlPath('/x', { entryType: 'post' }),
    several: () => reads.readByUrlPath('/x', { entryType: ['post', 'doc'] }),
    explicit: () => reads.readByUrlPath<{ custom: true }>('/x', { entryType: 'post' }),
    unnamed: () => reads.readByUrlPath('/x', { entryType: 'elsewhere' }),
    untyped: () => reads.readByUrlPath('/x'),
    list: () =>
      reads.listEntries({
        entryType: 'post',
        filter: (e) => e.data.views > 1,
        sort: (a, b) => a.data.views - b.data.views,
      }),
    listSeveral: () => reads.listEntries({ entryType: ['post', 'doc'] }),
    listExtract: () =>
      reads.listEntries({ entryType: 'post', extract: (raw) => String(raw.title) }),
    essay: () => reads.readByUrlPath('/x', { entryType: 'essay' }),
    essayIds: () => reads.readByUrlPath('/x', { entryType: 'essay', resolveReferences: false }),
    essayList: () => reads.listEntries({ entryType: 'essay' }),
    essayListResolved: () => reads.listEntries({ entryType: 'essay', resolveReferences: true }),
    listUntyped: () => reads.listEntries({ filter: (e) => e.data.title === 'x' }),
  })
  type Of<K extends keyof ReturnType<typeof typesOf>> = Awaited<
    ReturnType<ReturnType<typeof typesOf>[K]>
  >
  type Data<R> = NonNullable<R> extends { data: infer D } ? D : never

  it('types data from the entryType passed', () => {
    expectTypeOf(typesOf).toBeFunction()
    expectTypeOf<Data<Of<'one'>>>().toEqualTypeOf<EntryTypes['post']>()
    expectTypeOf<NonNullable<Of<'one'>>['meta']['entryType']>().toEqualTypeOf<'post'>()
    expectTypeOf<Data<Of<'several'>>>().toEqualTypeOf<EntryTypes['post'] | EntryTypes['doc']>()
    expectTypeOf<Of<'list'>[number]['data']>().toEqualTypeOf<EntryTypes['post']>()
  })

  it('types a reference as its id exactly where the read leaves it one', () => {
    type Essay = EntryTypes['essay']
    expectTypeOf<Data<Of<'essay'>>>().toEqualTypeOf<Essay>()
    expectTypeOf<Of<'essayListResolved'>[number]['data']>().toEqualTypeOf<Essay>()
    type Ids = Data<Of<'essayIds'>>
    expectTypeOf<Of<'essayList'>[number]['data']>().toEqualTypeOf<Ids>()
    expectTypeOf<Ids['author']>().toEqualTypeOf<string | null>()
    expectTypeOf<Ids['blocks'][number]['people'][number]>().toEqualTypeOf<string | null>()
    expectTypeOf<Ids['blocks'][number]['photo']>().toEqualTypeOf<Essay['blocks'][number]['photo']>()
  })

  it('narrows a listing of several types on entryType', () => {
    type Doc = Extract<Of<'listSeveral'>[number], { entryType: 'doc' }>
    expectTypeOf<Doc['data']>().toEqualTypeOf<EntryTypes['doc']>()
  })

  it('leaves an explicit type, an extract, and an unnamed type as CanopyContext types them', () => {
    expectTypeOf<Data<Of<'explicit'>>>().toEqualTypeOf<{ custom: true }>()
    expectTypeOf<Data<Of<'unnamed'>>>().toEqualTypeOf<unknown>()
    expectTypeOf<Data<Of<'untyped'>>>().toEqualTypeOf<unknown>()
    expectTypeOf<Of<'listExtract'>>().toEqualTypeOf<ListEntriesItem<string>[]>()
    expectTypeOf<Of<'listUntyped'>>().toEqualTypeOf<ListEntriesItem[]>()
  })

  it('reads untyped when the registry is annotated as a plain record', () => {
    type Loose = ReturnType<typeof createNextCanopy<Record<string, readonly FieldConfig[]>>>
    expectTypeOf<ReturnType<Loose['onBranch']>>().toEqualTypeOf<Reads>()
  })

  it('lets one loader take the unbound reads and the bound ones, but not a branch', () => {
    type Canopy = ReturnType<typeof create>
    expectTypeOf<Canopy>().toMatchTypeOf<Reads<EntryTypes>>()
    expectTypeOf<ReturnType<Canopy['onBranch']>>().toEqualTypeOf<Reads<EntryTypes>>()
    const bound = (reads: Reads<EntryTypes>) =>
      // @ts-expect-error a bound read takes no branch
      reads.read({ entryPath: 'content/x', branch: 'feature' })
    expectTypeOf(bound).toBeFunction()
  })
})
