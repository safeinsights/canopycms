import { loadOrCreateBranchContext } from './branch-workspace'
import { resolveBranchParam } from './branch-param'
import { SchemaUnavailableError } from './schema/schema-unavailable-error'
import { ContentStore, ContentStoreError, type ReferenceTargetAccess } from './content-store'
import {
  namesNoWorkspace,
  resolveBranchPaths,
  type ContentId,
  type LogicalPath,
  type PhysicalPath,
  type Slug,
} from './paths'
import { trimSlashes } from './paths/normalize'
import { exactBranchName, isExactBranchForm } from './paths/validation'
import { computeEntryUrl, isIndexSlug } from './utils/entry-url'
import { type OperatingMode } from './operating-mode'
import type { CanopyServices } from './services'
import type { BranchContext } from './types'
import type { CanopyUser } from './user'
import { isDeployedStatic, isBuildMode, readsFromCheckout } from './build-mode'
import { isNotFoundError } from './utils/error'
import { resolveEntryLinksInData } from './entry-link-resolver'
import { baseBranchOf } from './utils/base-branch'
import { CONTENT_READER_USER_ID } from './system-users'
import { withSafeReadErrors } from './read-error'

export interface ContentReaderOptions {
  services: CanopyServices
  basePathOverride?: string
  defaultBranch?: string
  createdBy?: string
  /**
   * Provision a workspace for a branch that has none. Off by default: a `branch` handed in from a
   * request (`?branch=`) would otherwise let any visitor create a workspace per distinct name, so
   * turn it on only when every branch name the reader sees is trusted.
   */
  allowCreateBranch?: boolean
  /**
   * The sole branch resolver when given, replacing `allowCreateBranch`: null reads as NOT_FOUND.
   * Reads from the checkout (static deployments, builds) never call it.
   */
  getBranchContext?: (branch: string) => Promise<BranchContext | null>
}

export interface ReadContentInput {
  /**
   * Resolved schema path (e.g., content/posts or content/home). An entry-TYPE path like
   * `content/home` is valid and resolves that singleton -- except under `urlAddressableOnly`
   * below, which rejects it.
   */
  entryPath: LogicalPath
  slug?: Slug
  branch?: string
  /** User making the request. Required - use ANONYMOUS_USER for public access. */
  user: CanopyUser
  /** Whether to automatically resolve reference fields. Defaults to true. */
  resolveReferences?: boolean
  /** Whether to resolve entry:ID links in body/markdown fields. Defaults to true. */
  resolveEntryLinks?: boolean
  /**
   * This read is addressing an entry by its PUBLISHED URL, so accept only what enumeration
   * publishes. Two rules, both off by default:
   *
   * 1. `entryPath` must be a COLLECTION. A published URL is `/<collectionSegments>/<slug>` (or
   *    the collapsed collection path, for an index entry), so its non-slug segments are always
   *    collection names. An `entryPath` resolving to an entry-TYPE item would be delegated by
   *    `ContentStore.buildPaths` to the parent collection, answering at URLs no forward surface
   *    emits.
   * 2. The resolved entry's type must be one its collection declares, matching the
   *    `parseTypedFilename(filename, collection.entries)` check `listEntries` applies. A legacy
   *    untyped file has no type token to fail on -- see `declaresEntryType`.
   *
   * Set by `readByUrlPath` and nothing else: `read({ entryPath: 'content/home' })` and direct
   * `ContentStore` use keep the entry-type delegation, a supported API and the only way to
   * address a singleton structurally. Misusing this flag can only make a read stricter.
   */
  urlAddressableOnly?: boolean
}

/**
 * Structural metadata surfaced alongside a resolved content read. Shared by
 * `ContentReader['read']` here and by `CanopyBuildContext`'s `read`/`readByUrlPath`
 * (context.ts), which both wrap this same reader.
 */
export interface ContentReadMeta {
  /**
   * Absolute filesystem path to the resolved entry file. **Server-only**: do not serialize it
   * to the client or embed it in public output, as it reveals the deployment's filesystem
   * layout (home dir / EFS mount / branch name).
   */
  physicalPath: PhysicalPath
  /**
   * The resolved entry type name, read from the entry's own filename
   * (`{type}.{slug}.{id}.{ext}`) -- immutable once the file is created, and NOT re-validated
   * against the collection's current `entries` config on every read. So it is usually, but not
   * guaranteed to be, a key in that config: it diverges when an entry type was renamed or
   * removed from the schema after files using the old name were created, or when the file was
   * hand-authored with an unrecognized type token.
   *
   * A legacy entry file (`{slug}.{ext}`) records no type at all, so this falls back to the
   * collection's DEFAULT entry type, which may not be what the file is. `entryId` being
   * `undefined` is the signal that this happened.
   */
  entryType: string
  /**
   * The entry's 12-char Base58 content ID, when the resolved file carries one. Undefined only
   * for legacy entry files predating embedded-ID filenames (`{slug}.{ext}` rather than
   * `{type}.{slug}.{id}.{ext}`) -- see the `entryType` caveat above for what that implies.
   */
  entryId?: ContentId
  /** The entry's slug within its collection, by the rule `listEntries` uses. */
  slug: Slug
  /** The entry's URL path with no query, by the rule `listEntries` uses. */
  urlPath: string
}

/** What a content read resolves to. */
export interface ContentReadResult<T = unknown> {
  data: T
  /**
   * The requested `entryPath` and slug as a percent-encoded URL path, plus `?branch=<name>`.
   * Through an entry-type `entryPath` it is not the entry's URL. Compare entries by
   * `meta.urlPath`.
   */
  path: string
  meta: ContentReadMeta
}

export interface ContentReader {
  read: <T = unknown>(input: ReadContentInput, message?: string) => Promise<ContentReadResult<T>>
}

/** @internal The reader `CanopyContext` (context.ts) builds on. */
export interface ContentReaderInternal extends ContentReader {
  /**
   * Read the first of `inputs` that resolves, against one store resolved once for their branch,
   * so a lookup trying several paths resolves the branch and its schema once. Every input must
   * name the same branch and user. An error `isMiss` accepts moves on to the next input; null
   * when every input misses, or when resolving the branch itself throws a miss.
   */
  readFirst: <T = unknown>(
    inputs: readonly ReadContentInput[],
    isMiss: (err: unknown, input: ReadContentInput) => boolean,
  ) => Promise<ContentReadResult<T> | null>
}

/**
 * Server-side helper to read content directly from a branch workspace. A branch with no workspace
 * reads as NOT_FOUND unless `allowCreateBranch` or a `getBranchContext` resolver says otherwise.
 */
export const createContentReader = (options: ContentReaderOptions): ContentReader => {
  const { read } = createContentReaderInternal(options)
  return { read }
}

/** @internal {@link createContentReader} plus `readFirst`, for context.ts. */
export const createContentReaderInternal = (
  options: ContentReaderOptions,
): ContentReaderInternal => {
  const services = options.services
  const operatingMode: OperatingMode = services.config.mode
  const basePathOverride = options.basePathOverride
  const defaultBranch =
    options.defaultBranch ?? services.config.defaultActiveBranch ?? baseBranchOf(services.config)
  const allowCreateBranch = options.allowCreateBranch ?? false
  const createdBy = options.createdBy ?? CONTENT_READER_USER_ID

  const resolveBranchContext = async (branchName: string): Promise<BranchContext> => {
    // Static deployments and builds read from the checkout: loadOrCreateBranchContext
    // returns a synthetic cwd context without git ops, regardless of allowCreateBranch
    // or a custom getBranchContext resolver.
    if (readsFromCheckout(services.config)) {
      return loadOrCreateBranchContext({
        config: services.config,
        branchName,
        mode: operatingMode,
        basePathOverride,
        createdBy,
        remoteUrl: services.config.defaultRemoteUrl,
      })
    }

    if (options.getBranchContext) {
      const resolved = await options.getBranchContext(branchName)
      if (!resolved) throw new ContentStoreError(`Branch not found: ${branchName}`, 'NOT_FOUND')
      return resolved
    }

    // An existing branch resolves first, so a short name reads its namespace branch; only a
    // name that resolves to none is provisioned.
    const existing = await resolveBranchParam(branchName, services.config, {
      basePathOverride,
    }).catch((err: unknown) => {
      if (namesNoWorkspace(err)) return null
      throw err
    })
    if (existing) return existing
    // The exact form provisions the branch its full name names; a malformed one names none.
    const named = isExactBranchForm(branchName) ? exactBranchName(branchName) : branchName
    if (allowCreateBranch && named !== null) {
      const context = await loadOrCreateBranchContext({
        config: services.config,
        branchName: named,
        mode: operatingMode,
        basePathOverride,
        createdBy,
        remoteUrl: services.config.defaultRemoteUrl,
      })
      // A workspace already at this name's key that holds another branch is that branch's.
      if (context.branch.name === named) return context
    }
    throw new ContentStoreError(`Branch not found: ${branchName}`, 'NOT_FOUND')
  }

  const resolveStore = async (branchName: string) => {
    const context = await resolveBranchContext(branchName)
    const { branchRoot } = resolveBranchPaths(context, operatingMode, basePathOverride)

    const branchSchemaCache = services.branchSchemaCache
    const contentRootName = services.config.contentRoot || 'content'
    const { flatSchema: branchFlatSchema } = await branchSchemaCache.getSchema(
      branchRoot,
      services.entrySchemaRegistry,
      contentRootName,
    )

    return {
      context,
      branchRoot,
      store: new ContentStore(branchRoot, branchFlatSchema, { contentRootName }),
    }
  }

  const resolveTarget = (input: ReadContentInput) => {
    const entryPath = input.entryPath
    if (!entryPath) {
      throw new ContentStoreError('entryPath is required', 'VALIDATION')
    }
    const branchName = input.branch ?? defaultBranch
    return { entryPath, slug: input.slug, branchName, user: input.user }
  }

  const encodeSlug = (value?: string): string =>
    (value ?? '')
      .split('/')
      .filter(Boolean)
      .map((segment) => encodeURIComponent(segment))
      .join('/')

  const contentRoot = trimSlashes(services.config.contentRoot ?? 'content')
  // The `val === contentRoot` branch matters as much as the prefix one: a root-level entry's
  // collectionPath IS the content root, which does not start with `${contentRoot}/`, so
  // without it the root index reports `path: '/content'` (and a root entry `/content/about`)
  // -- paths that resolve to nothing.
  //
  // Both branches stay guarded on `contentRoot` so an empty one passes the value through
  // unchanged, exactly as `computeEntryUrl` does. Unreachable today (`contentRootSchema` is
  // `relativePathSchema.default('content')` with `.min(1)`), but a blanket short-circuit would
  // be the WRONG answer if it ever were reachable: it would flatten every entry to root.
  const stripRoot = (val: string) =>
    contentRoot && val === contentRoot
      ? ''
      : contentRoot && val.startsWith(`${contentRoot}/`)
        ? val.slice(contentRoot.length + 1)
        : val

  const buildEntryPath = (opts: {
    collectionPath: LogicalPath
    slug?: string
    branch?: string
  }) => {
    const stripped = stripRoot(opts.collectionPath)
    const base = stripped ? `/${stripped}` : '/'

    const appendBranch = (url: string) =>
      opts.branch
        ? `${url}${url.includes('?') ? '&' : '?'}branch=${encodeURIComponent(opts.branch)}`
        : url
    const trimmed = base.endsWith('/') ? base.slice(0, -1) : base
    // An index entry's URL is its COLLECTION's path. Without this collapse `path` handed back
    // `/docs/index` for an entry advertised at `/docs` -- `resolveUrlPathCandidates`
    // deliberately does not resolve the former, so a caller linking `path` linked to a 404.
    // Same index decision as computeEntryUrl/listEntries/buildPreviewSrc, through the same
    // predicate. NOTE this builder still keeps its own content-root strip and its own encoding
    // rather than delegating wholesale -- see safeinsights/canopycms#646.
    const encodedSlug = isIndexSlug(opts.slug) ? '' : encodeSlug(opts.slug)
    const url = encodedSlug ? `${trimmed}/${encodedSlug}` : trimmed || '/'
    return appendBranch(url)
  }

  type ResolvedStore = Awaited<ReturnType<typeof resolveStore>>

  const readDocument = async (input: ReadContentInput, resolved: ResolvedStore) => {
    const { entryPath, slug, user } = resolveTarget(input)
    const { context, branchRoot, store } = resolved

    // Rule 1 of urlAddressableOnly (see ReadContentInput): a published URL's non-slug segments
    // are collection names, so a candidate landing on an entry-TYPE item can only ever produce a
    // URL enumeration never emits. NO_SCHEMA_ITEM is what assertCollection raises for exactly
    // this condition, and readByUrlPath treats it as a miss and tries the next candidate.
    if (input.urlAddressableOnly && !store.isCollectionPath(entryPath)) {
      throw new ContentStoreError(`Path is not a collection: ${entryPath}`, 'NO_SCHEMA_ITEM')
    }

    // Get the path WITHOUT reading the file
    let logicalPath: LogicalPath
    // Absolute filesystem path to the entry file. Surfaced on read() / readByUrlPath()
    // for server-side colocated-artifact reads (e.g. a sibling profile.json). Already
    // computed here by path resolution; just carried through.
    let physicalPath: PhysicalPath
    // Entry type + content ID come out of path resolution (buildPaths() derives both from the
    // schema item / filename), surfaced on read() / readByUrlPath() so callers can route or
    // key by them without a separate listEntries lookup or filename parse.
    let entryType: string
    let entryId: ContentId | undefined
    let urlPath: string
    let resolvedSlug: Slug
    try {
      const resolved = await store.resolveDocumentPath(entryPath, slug ?? '')
      logicalPath = resolved.logicalPath
      physicalPath = resolved.absolutePath as PhysicalPath
      // resolveDocumentPath() always sets entryTypeName for a valid schema item, so no
      // further fallback is needed here; `id` is the one field that can be legitimately
      // absent, for legacy entry files without an embedded ID (see ContentReadMeta).
      entryType = resolved.entryTypeName
      entryId = resolved.id as ContentId | undefined
      resolvedSlug = resolved.slug
      urlPath = computeEntryUrl(resolved.collectionPath, resolved.slug, contentRoot)
    } catch (err) {
      const message = err instanceof ContentStoreError ? err.message : 'Invalid content request'
      const code = err instanceof ContentStoreError ? err.code : 'VALIDATION'
      throw new ContentStoreError(message, code)
    }

    // Rule 2 of urlAddressableOnly (see ReadContentInput): buildPaths' directory scan matches on
    // slug alone, so it happily returns a file whose type token the collection no longer (or
    // never did) declare -- a file listEntries skips. Checked here rather than inside the scan so
    // the write path can still find, edit and rename it; making it unfindable would make the
    // mistake unrecoverable through the editor.
    if (input.urlAddressableOnly && !store.declaresEntryType(entryPath, entryType)) {
      throw new ContentStoreError(
        `Entry type '${entryType}' is not declared by ${entryPath}`,
        'NO_SCHEMA_ITEM',
      )
    }

    // Check permissions BEFORE reading the file (security). The same checker then judges every
    // reference target, so a reference cannot carry a target's data past these rules.
    const shouldCheckPermissions = !(isDeployedStatic(services.config) || isBuildMode())
    let referenceAccess: ReferenceTargetAccess | undefined
    if (shouldCheckPermissions) {
      const checkAccess = await services.createContentAccessChecker(context, branchRoot, user)
      referenceAccess = (targetPath) => checkAccess(targetPath, 'read').allowed
      const access = checkAccess(logicalPath, 'read')
      if (!access.allowed) {
        if (services.config.mode !== 'prod') {
          const reasons: string[] = []
          if (!access.branch.allowed) {
            reasons.push(`branch access denied (${access.branch.reason})`)
          }
          if (!access.path.allowed) {
            reasons.push(`path access denied (${access.path.reason ?? 'unknown'})`)
          }
          const detail = reasons.length > 0 ? `: ${reasons.join(', ')}` : ''
          const groupsHint =
            user.groups.length === 0
              ? ' (user has no group memberships — is CANOPY_BOOTSTRAP_ADMIN_IDS configured?)'
              : ''
          throw new ContentStoreError(`Forbidden${detail}${groupsHint}`, 'FORBIDDEN')
        }
        throw new ContentStoreError('Forbidden', 'FORBIDDEN')
      }
    }

    // ONLY if permissions pass, read the file
    try {
      const doc = await store.read(entryPath, slug ?? '', {
        resolveReferences: input.resolveReferences ?? true,
        referenceAccess,
      })
      return { doc, store, physicalPath, entryType, entryId, slug: resolvedSlug, urlPath }
    } catch (err: unknown) {
      // An entry of an unavailable type reads as absent, as adopter listings leave it out.
      if (isNotFoundError(err) || err instanceof SchemaUnavailableError) return null
      throw err
    }
  }

  const readResolved = async <T = unknown>(
    input: ReadContentInput,
    resolved: ResolvedStore,
    message?: string,
  ): Promise<ContentReadResult<T>> => {
    const { entryPath, slug, branchName } = resolveTarget(input)
    const result = await readDocument(input, resolved)
    if (!result || typeof result.doc !== 'object' || !('data' in result.doc)) {
      const defaultMessage = `Content not found for ${entryPath}${slug ? `/${slug}` : ''} on branch ${branchName}`
      throw new ContentStoreError(message ?? defaultMessage, 'NOT_FOUND')
    }
    const { doc, store, physicalPath, entryType, entryId, slug: entrySlug, urlPath } = result

    // For md/mdx format, merge the body into the data so callers get a complete object.
    // The field name comes from the schema's isBody flag (defaults to 'body').
    const docRecord = doc as Record<string, unknown>
    const rawData = docRecord.data as Record<string, unknown>
    const body = docRecord.body as string | undefined
    const bodyFieldName = (docRecord.bodyFieldName as string | undefined) ?? 'body'

    let data = (body != null ? { ...rawData, [bodyFieldName]: body } : rawData) as T

    if (input.resolveEntryLinks ?? true) {
      const idIndex = await store.idIndex()
      data = resolveEntryLinksInData(data, idIndex, contentRoot, services.config.entryLinkUrl) as T
    }
    const path = buildEntryPath({
      collectionPath: entryPath,
      slug,
      branch: branchName,
    })
    return { data, path, meta: { physicalPath, entryType, entryId, slug: entrySlug, urlPath } }
  }

  const read: ContentReader['read'] = async (input, message) => {
    const { branchName, entryPath, slug } = resolveTarget(input)
    return withSafeReadErrors(
      services.config,
      slug ? `${entryPath}/${slug}` : entryPath,
      async () => readResolved(input, await resolveStore(branchName), message),
    )
  }

  const readFirst: ContentReaderInternal['readFirst'] = async <T = unknown>(
    inputs: readonly ReadContentInput[],
    isMiss: (err: unknown, input: ReadContentInput) => boolean,
  ) => {
    const [first] = inputs
    if (!first) return null
    const what = first.slug ? `${first.entryPath}/${first.slug}` : first.entryPath
    return withSafeReadErrors(services.config, what, () => readFirstOf<T>(first, inputs, isMiss))
  }

  const readFirstOf = async <T>(
    first: ReadContentInput,
    inputs: readonly ReadContentInput[],
    isMiss: (err: unknown, input: ReadContentInput) => boolean,
  ): Promise<ContentReadResult<T> | null> => {
    if (inputs.some((input) => input.branch !== first.branch || input.user !== first.user)) {
      throw new Error('readFirst: every input must name the same branch and user')
    }
    let resolved: ResolvedStore
    try {
      resolved = await resolveStore(resolveTarget(first).branchName)
    } catch (err) {
      if (isMiss(err, first)) return null
      throw err
    }
    for (const input of inputs) {
      try {
        return await readResolved<T>(input, resolved)
      } catch (err) {
        if (isMiss(err, input)) continue
        throw err
      }
    }
    return null
  }

  return { read, readFirst }
}
