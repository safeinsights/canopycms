import type { FieldConfig, UnavailableReference } from 'canopycms'
import {
  bindReadsToBranch,
  type BranchReads,
  type BuildContentTreeOptions,
  type CanopyBuildContext,
  type CanopyContext,
  type ContentReadMeta,
  type ContentReadResult,
  type ContentTreeNode,
  type DefaultEntryTypes,
  type EntryTypesFromRegistry,
  type ListEntriesItem,
  type ListEntriesOptions,
  type ReadByUrlPathOptions,
} from 'canopycms/server'
import {
  bindEntryToMetadata,
  createNextCanopyContext,
  type NextCanopyContextResult,
  type NextCanopyOptions,
} from './context-wrapper'

type EntryTypeName<TEntryTypes> = keyof TEntryTypes & string

/** A registry annotated with an index signature names no entry type, so its reads are untyped. */
type EntryTypesOf<TRegistry extends Record<string, readonly FieldConfig[]>> =
  string extends keyof TRegistry ? object : EntryTypesFromRegistry<TRegistry>

/** `T` as read without resolving references: each reference is its bare id. */
type WithReferenceIds<T> = [Extract<T, UnavailableReference>] extends [never]
  ? ReferenceIdsWithin<T>
  : string | Extract<T, null | undefined>
type ReferenceIdsWithin<T> = T extends readonly (infer I)[]
  ? WithReferenceIds<I>[]
  : T extends object
    ? { [P in keyof T]: WithReferenceIds<T[P]> }
    : T

/** An entry type's data as a read with `resolveReferences: R` returns it. */
type EntryData<T, R extends boolean> = R extends true ? T : WithReferenceIds<T>

/** One entry type's listing items: `entryType` is the literal, so a union of them narrows on it. */
type TypedListItem<TEntryTypes, K extends EntryTypeName<TEntryTypes>, R extends boolean> = {
  [P in K]: ListEntriesItem<EntryData<TEntryTypes[P], R>> & { entryType: P }
}[K]

/**
 * The content reads, typed by the site's entry types: passing an `entryType` the map names types
 * the entry's data from its schema. An explicit type argument, or a type the map does not name,
 * reads as it does on `CanopyContext`.
 *
 * `onBranch(...)` returns this, so it is the type for a loader's `reads` parameter:
 * `CanopyReads<EntryTypes>`. `TBranch` is the `branch` option, which only unbound reads take.
 */
export interface CanopyReads<TEntryTypes extends object = object, TBranch extends object = object> {
  readByUrlPath: {
    <K extends EntryTypeName<TEntryTypes>, R extends boolean = true>(
      urlPath: string,
      options: { entryType: K | readonly K[]; resolveReferences?: R } & TBranch,
    ): Promise<{
      data: EntryData<TEntryTypes[K], R>
      path: string
      meta: ContentReadMeta & { entryType: K }
    } | null>
    <T = unknown>(
      urlPath: string,
      options?: ReadByUrlPathOptions & TBranch,
    ): Promise<ContentReadResult<T> | null>
  }
  read: <T = unknown>(
    input: { entryPath: string; slug?: string; resolveReferences?: boolean } & TBranch,
  ) => Promise<ContentReadResult<T>>
  listEntries: {
    <K extends EntryTypeName<TEntryTypes>, R extends boolean = false>(
      options: {
        entryType: K | readonly K[]
        extract?: never
        filter?: (entry: TypedListItem<TEntryTypes, K, R>) => boolean
        sort?: (a: TypedListItem<TEntryTypes, K, R>, b: TypedListItem<TEntryTypes, K, R>) => number
        rootPath?: string
        resolveReferences?: R
      } & TBranch,
    ): Promise<TypedListItem<TEntryTypes, K, R>[]>
    <T = Record<string, unknown>>(
      options?: ListEntriesOptions<T> & TBranch,
    ): Promise<ListEntriesItem<T>[]>
  }
  buildContentTree: <T = unknown, TTreeEntryTypes = DefaultEntryTypes>(
    options?: BuildContentTreeOptions<T, TTreeEntryTypes> & TBranch,
  ) => Promise<ContentTreeNode<T>[]>
  /** The text of `<entryId>.<name>` beside the entry at `urlPath`; see `CanopyContext`. */
  readSibling: (urlPath: string, name: string, options?: TBranch) => Promise<string | null>
}

type RouteContext = { params: Promise<Record<string, string | string[]>> }
/** `Request`, not `NextRequest`: `next/server`'s types do not resolve under `nodenext`. */
type RouteHandler = (req: Request, ctx: RouteContext) => Promise<Response>

/** The exports of the catch-all API route. */
export type NextCanopyRouteHandlers = Record<
  'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  RouteHandler
>

export interface CreateNextCanopyOptions<
  TRegistry extends Record<string, readonly FieldConfig[]>,
> extends NextCanopyOptions {
  /** Key it by entry-type name: its keys are what types an `entryType` read. */
  entrySchemaRegistry: TRegistry
}

/**
 * What `createNextCanopy` returns. Each function is the member of `NextCanopyContextResult` it is
 * named for (`contentStaticParams` and `contentSitemap` are its `generateContent*` helpers).
 */
export interface NextCanopy<TEntryTypes extends object = object> extends CanopyReads<
  TEntryTypes,
  { branch?: string }
> {
  /** Request-scoped context: the signed-in user, with branch and path access enforced. */
  getCanopy: () => Promise<CanopyContext>
  /**
   * Build context, an advanced escape hatch: it bypasses all access checks, and its reads throw at
   * request time on a production server. Prefer the reads here, which select it during a build.
   */
  getCanopyForBuild: () => Promise<CanopyBuildContext>
  /** See `NextCanopyContextResult['onBranch']`. */
  onBranch: (branch?: string) => CanopyReads<TEntryTypes>
  contentStaticParams: NextCanopyContextResult['generateContentStaticParams']
  contentSitemap: NextCanopyContextResult['generateContentSitemap']
  entryToMetadata: NextCanopyContextResult['entryToMetadata']
  createPreviewPage: NextCanopyContextResult['createPreviewPage']
  /** `export const { GET, POST, PUT, PATCH, DELETE } = routeHandlers` in the API route file. */
  routeHandlers: NextCanopyRouteHandlers
}

/**
 * A site's whole server-side CanopyCMS surface, ready to destructure and export from
 * `lib/canopy.ts`. The context is created once, when that module loads; every async function
 * awaits it.
 *
 * ```ts
 * export const { getCanopy, readByUrlPath, listEntries, routeHandlers } = createNextCanopy({
 *   config: config.server,
 *   authPlugin,
 *   entrySchemaRegistry,
 * })
 * ```
 *
 * Pages that only read content import that module, so nothing here may import a client module;
 * see `withCanopyPreview`.
 */
export function createNextCanopy<TRegistry extends Record<string, readonly FieldConfig[]>>(
  options: CreateNextCanopyOptions<TRegistry>,
): NextCanopy<EntryTypesOf<TRegistry>> {
  const context = createNextCanopyContext(options)

  const reads: Pick<NextCanopyContextResult, keyof BranchReads> = {
    read: async (input) => (await context).read(input),
    readByUrlPath: async (urlPath, opts) => (await context).readByUrlPath(urlPath, opts),
    listEntries: async (opts) => (await context).listEntries(opts),
    buildContentTree: async (opts) => (await context).buildContentTree(opts),
    readSibling: async (...args) => (await context).readSibling(...args),
  }

  const handle: RouteHandler = async (req, ctx) => (await context).handler(req, ctx)

  return {
    ...reads,
    onBranch: (branch) => bindReadsToBranch(reads, branch),
    getCanopy: async () => (await context).getCanopy(),
    getCanopyForBuild: async () => (await context).getCanopyForBuild(),
    contentStaticParams: async (opts) => (await context).generateContentStaticParams(opts),
    contentSitemap: async (opts) => (await context).generateContentSitemap(opts),
    entryToMetadata: bindEntryToMetadata(options.config),
    createPreviewPage: (previewOptions) => async (props) =>
      (await context).createPreviewPage(previewOptions)(props),
    routeHandlers: { GET: handle, POST: handle, PUT: handle, PATCH: handle, DELETE: handle },
  }
}
