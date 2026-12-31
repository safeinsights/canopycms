import { describe, expect, it, vi } from 'vitest'

import { CONTENT_ROUTES } from './content'
import { ENTRY_CHANGED_MESSAGE, ENTRY_GONE_MESSAGE } from './entries-constants'
import type { ApiContext } from './types'
import { unsafeAsBranchName, unsafeAsLogicalPath, unsafeAsSlug } from '../paths/test-utils'
import { createMockApiContext } from '../test-utils'
import { createCheckBranchAccess } from '../authorization/branch'
import { SchemaUnavailableError } from '../schema/schema-unavailable-error'

// Extract handlers for testing
const readContent = CONTENT_ROUTES.read.handler
const writeContent = CONTENT_ROUTES.write.handler
/** Version an update of an existing (mocked) entry sends; the API refuses a version-less one. */
const EXISTING_VERSION = 1
const renameEntry = CONTENT_ROUTES.renameEntry.handler
const validateReferences = CONTENT_ROUTES.validateReferences.handler

vi.mock('../content-store', () => {
  // [SYNC-C1] BranchSyncingError really is a ContentConflictError subclass in
  // the module under mock -- keep that relationship here, or the handlers'
  // `instanceof ContentConflictError` guard would not cover it.
  const MockContentConflictError = class ContentConflictError extends Error {}
  return {
    ContentStore: vi.fn().mockImplementation(function () {
      return {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: {
            logicalPath: 'content/posts',
            type: 'collection',
            entries: [{ name: 'post', format: 'json', schema: [], schemaRef: 'postSchema' }],
          },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({
          relativePath: 'content/posts/hello',
          absolutePath: '/abs/content/posts/hello',
        }),
        read: vi.fn().mockResolvedValue({
          collection: 'posts',
          format: 'md',
          data: {},
          body: 'Hello',
        }),
        write: vi.fn().mockResolvedValue({
          collection: 'posts',
          format: 'md',
          data: {},
          body: 'Hello',
        }),
        renameEntry: vi.fn().mockResolvedValue({ newPath: 'content/posts/new-slug' }),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(false),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
    }),
    ContentStoreError: class ContentStoreError extends Error {},
    ContentConflictError: MockContentConflictError,
    BranchSyncingError: class BranchSyncingError extends MockContentConflictError {
      constructor(
        message: string,
        readonly outcome: 'not-run' | 'unknown' = 'not-run',
      ) {
        super(message)
      }
    },
    // [F1] Same reasoning as BranchSyncingError above: a real
    // ContentConflictError subclass, so the handler's `instanceof` chain
    // behaves here the way it does in production. The constructor mirrors the
    // real one's shape (id + paths -> a message naming the administrator
    // who fixes it) so the handler test can assert on a realistic
    // message; the exact wording is asserted against the real class in
    // content-store.test.ts.
    DuplicateContentIdError: class DuplicateContentIdError extends MockContentConflictError {
      constructor(contentId: string, paths: readonly string[]) {
        super(
          `Content ID ${contentId} is on more than one file (${paths.join(', ')}); ` +
            `an administrator can fix this in System health.`,
        )
      }
    },
    // [URL] Same reasoning again: a real ContentConflictError subclass so the
    // handler's instanceof chain behaves as it does in production.
    UrlPathConflictError: class UrlPathConflictError extends MockContentConflictError {
      readonly conflictingPath: string
      constructor(message: string, conflictingPath: string) {
        super(message)
        this.conflictingPath = conflictingPath
      }
    },
    // A real ContentConflictError subclass too, listed before the generic conflict mapping.
    EntryGoneError: class EntryGoneError extends MockContentConflictError {},
    getDefaultEntryType: (entries: Array<{ default?: boolean }> | undefined) =>
      entries && entries.length > 0 ? entries.find((e) => e.default) || entries[0] : undefined,
  }
})

const mockFlatSchema = [
  {
    type: 'collection',
    logicalPath: 'content/posts',
    name: 'posts',
    label: 'Posts',
    contentId: 'a1b2c3d4e5f6',
    entries: [{ name: 'post', format: 'json', schema: [], schemaRef: 'postSchema' }],
  },
]

// Branch context the content handlers resolve via getBranchContext — carries the
// flatSchema they read. Access control is mocked separately via allowContentAccess.
const branchContextWithSchema = {
  baseRoot: '/tmp/base',
  branchRoot: '/tmp/base/feature-x',
  flatSchema: mockFlatSchema,
  branch: {
    name: 'feature/x',
    status: 'editing',
    access: {},
    createdBy: 'u1',
    createdAt: 'now',
    updatedAt: 'now',
  },
}

const allowedCtx = (): ApiContext =>
  createMockApiContext({
    allowContentAccess: true,
    getBranchContext: vi.fn().mockResolvedValue(branchContextWithSchema),
  })

describe('content api', () => {
  it('forbids when access denied', async () => {
    const ctx = createMockApiContext({
      allowContentAccess: false,
      getBranchContext: vi.fn().mockResolvedValue(branchContextWithSchema),
    })
    const res = await readContent(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      {
        branch: unsafeAsBranchName('feature/x'),
        path: unsafeAsLogicalPath('posts/hello'),
      },
    )
    expect(res.status).toBe(403)
    expect(res.ok).toBe(false)
  })

  it('reads content when allowed', async () => {
    const ctx = allowedCtx()
    const res = await readContent(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      {
        branch: unsafeAsBranchName('feature/x'),
        path: unsafeAsLogicalPath('posts/hello'),
      },
    )
    expect(res.ok).toBe(true)
  })

  it('writes content with correct format handling', async () => {
    const ctx = allowedCtx()
    const res = await writeContent(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      {
        branch: unsafeAsBranchName('feature/x'),
        path: unsafeAsLogicalPath('posts/hello'),
      },
      { format: 'json', data: { title: 'hi' } },
    )
    expect(res.ok).toBe(true)
  })

  it('forbids writing content on a submitted branch (review lock)', async () => {
    const ctx = createMockApiContext({
      allowContentAccess: true,
      getBranchContext: vi.fn().mockResolvedValue({
        ...branchContextWithSchema,
        branch: { ...branchContextWithSchema.branch, status: 'submitted' },
      }),
    })
    const res = await writeContent(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      {
        branch: unsafeAsBranchName('feature/x'),
        path: unsafeAsLogicalPath('posts/hello'),
      },
      { format: 'json', data: { title: 'hi' } },
    )
    expect(res.ok).toBe(false)
    expect(res.status).toBe(403)
  })

  it('returns 409 when store.write throws ContentConflictError', async () => {
    const ctx = allowedCtx()
    const { ContentStore, ContentConflictError } = await import('../content-store')

    const mockStore = {
      resolvePath: vi.fn().mockReturnValue({
        schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
        slug: 'hello',
      }),
      resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
      write: vi.fn().mockRejectedValue(new ContentConflictError()),
      idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
      documentExists: vi.fn().mockResolvedValue(true),
      getExistingEntryType: vi.fn().mockResolvedValue(undefined),
      countEntriesOfType: vi.fn().mockResolvedValue(0),
    }
    vi.mocked(ContentStore).mockImplementationOnce(function () {
      return mockStore as any
    })

    const res = await writeContent(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
      { format: 'json', data: { title: 'hi' }, expectedVersion: 999 },
    )
    expect(res.ok).toBe(false)
    expect(res.status).toBe(409)
  })

  // C2 (August 2026 baseline review): store.write() rejecting with an
  // unrecognized error (ENOSPC, EACCES, a bug) is a genuine server fault,
  // not the client's mistake, and must surface as a 500 - not get flattened
  // to a 400 alongside real client faults (ContentStoreError).
  describe('someone the branch shuts out', () => {
    const ben = { type: 'authenticated' as const, userId: 'ben', groups: [] }
    const shutOut = (access: Record<string, unknown>) =>
      createMockApiContext({
        services: { checkBranchAccess: createCheckBranchAccess('deny') },
        getBranchContext: vi.fn().mockResolvedValue({
          ...branchContextWithSchema,
          branch: { ...branchContextWithSchema.branch, access },
        }),
      })
    // Listed, so only the removal keeps ben out.
    const removed = {
      restricted: true,
      allowedUsers: ['u1', 'ben'],
      excluded: { ben: { by: 'u1', at: 'now', byAdmin: false } },
    }
    const params = {
      branch: unsafeAsBranchName('feature/x'),
      path: unsafeAsLogicalPath('posts/hello'),
    }

    it("answers a removed person's save, read, rename and reference check with BRANCH_ACCESS_DENIED", async () => {
      const ctx = shutOut(removed)
      const responses = [
        await writeContent(ctx, { user: ben }, params, { format: 'json', data: { title: 'hi' } }),
        await readContent(ctx, { user: ben }, params),
        await renameEntry(ctx, { user: ben }, params, { newSlug: unsafeAsSlug('new-slug') }),
        await validateReferences(ctx, { user: ben }, params, { data: {} }),
      ]
      for (const res of responses) {
        expect(res).toMatchObject({ ok: false, status: 403, code: 'BRANCH_ACCESS_DENIED' })
      }
      expect(ctx.services.checkContentAccess).not.toHaveBeenCalled()
    })

    it('names a lockdown only to someone the list would otherwise admit', async () => {
      const listed = shutOut({
        restricted: true,
        allowedUsers: ['u1', 'ben'],
        managerOrAdminAllowed: true,
      })
      expect(
        await writeContent(listed, { user: ben }, params, { format: 'json', data: {} }),
      ).toMatchObject({ status: 403, code: 'BRANCH_LOCKED_DOWN' })

      const unlisted = shutOut({
        restricted: true,
        allowedUsers: ['u1'],
        excluded: { ben: { by: 'u1', at: 'now', byAdmin: false } },
        managerOrAdminAllowed: true,
      })
      expect(
        await writeContent(unlisted, { user: ben }, params, { format: 'json', data: {} }),
      ).toMatchObject({ status: 403, code: 'BRANCH_ACCESS_DENIED' })
    })
  })

  describe('C2: write error classification', () => {
    it('returns 500 (not 400) when store.write throws an error that is not a known ContentStoreError', async () => {
      const ctx = allowedCtx()
      const { ContentStore } = await import('../content-store')

      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
        write: vi.fn().mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      await expect(
        writeContent(
          ctx,
          { user: { type: 'authenticated', userId: 'u1', groups: [] } },
          { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
          { format: 'json', data: { title: 'hi' }, expectedVersion: 1 },
        ),
      ).rejects.toThrow('ENOSPC')
    })

    it('still returns 400 when store.write throws a ContentStoreError (unchanged client-fault behavior)', async () => {
      const ctx = allowedCtx()
      const { ContentStore, ContentStoreError } = await import('../content-store')

      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
        write: vi
          .fn()
          .mockRejectedValue(
            new ContentStoreError('Slugs cannot contain forward slashes', 'VALIDATION'),
          ),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
        { format: 'json', data: { title: 'hi' }, expectedVersion: 1 },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(400)
      if (!res.ok) {
        expect(res.error).toContain('Slugs cannot contain forward slashes')
      }
    })
  })

  // Create-intent guard (August 2026 baseline review, Critical finding): a
  // create (expectedVersion: null) against a slug that already has content
  // must never silently overwrite it.
  describe('create-intent guard (expectedVersion: null)', () => {
    it('returns 409 before validation or store.write when the slug already exists, even with no required fields', async () => {
      const ctx = allowedCtx()
      const { ContentStore } = await import('../content-store')

      const writeSpy = vi.fn()
      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          // The destructive arm: an entry type with an EMPTY schema, so a
          // stale required-fields validation would never have caught this.
          schemaItem: {
            logicalPath: 'content/posts',
            type: 'collection',
            entries: [{ name: 'post', format: 'json', schema: [] }],
          },
          slug: 'existing-post',
        }),
        resolveDocumentPath: vi
          .fn()
          .mockReturnValue({ relativePath: 'content/posts/existing-post' }),
        write: writeSpy,
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/existing-post'),
        },
        { format: 'json', data: {}, expectedVersion: null },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      if (!res.ok) {
        expect(res.error).toContain('already exists')
      }
      // The whole point of the fix: the destructive write must never be attempted.
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('returns 409 (not the generic conflict message) when the slug already exists and the entry type HAS required fields', async () => {
      // Guards the previous failure mode: with required fields, the old code
      // returned a 422 ("title: This field is required") that never
      // mentioned the real problem. The create-intent guard must short
      // circuit before validation, regardless of the entry type's fields.
      const ctx = allowedCtx()
      const { ContentStore } = await import('../content-store')

      const writeSpy = vi.fn()
      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: {
            logicalPath: 'content/posts',
            type: 'collection',
            entries: [
              {
                name: 'post',
                format: 'json',
                schema: [{ name: 'title', type: 'text', required: true }],
              },
            ],
          },
          slug: 'existing-post',
        }),
        resolveDocumentPath: vi
          .fn()
          .mockReturnValue({ relativePath: 'content/posts/existing-post' }),
        write: writeSpy,
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/existing-post'),
        },
        { format: 'json', data: {}, expectedVersion: null },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      if (!res.ok) {
        expect(res.error).toContain('already exists')
        expect(res.error).not.toContain('required')
      }
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('allows a create-intent write when the slug does not exist yet', async () => {
      const ctx = allowedCtx()
      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
        { format: 'json', data: {}, expectedVersion: null },
      )
      expect(res.ok).toBe(true)
    })

    it.each([
      ['not-run', 'BRANCH_SYNCING'],
      ['unknown', 'WRITE_OUTCOME_UNKNOWN'],
    ] as const)(
      "[SYNC-C1] passes a syncing refusal's message through, coded by whether the write may have landed (%s)",
      async (outcome, code) => {
        const ctx = allowedCtx()
        const { ContentStore, BranchSyncingError } = await import('../content-store')
        const mockStore = {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
            slug: 'hello',
          }),
          resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
          write: vi.fn().mockRejectedValue(new BranchSyncingError('branch syncing', outcome)),
          idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
          documentExists: vi.fn().mockResolvedValue(true),
          getExistingEntryType: vi.fn().mockResolvedValue(undefined),
          countEntriesOfType: vi.fn().mockResolvedValue(0),
        }
        vi.mocked(ContentStore).mockImplementationOnce(function () {
          return mockStore as any
        })

        const res = await writeContent(
          ctx,
          { user: { type: 'authenticated', userId: 'u1', groups: [] } },
          { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
          { format: 'json', data: {}, expectedVersion: 123 },
        )
        expect(res).toMatchObject({ ok: false, status: 409, error: 'branch syncing' })
        expect(res.code).toBe(code)
      },
    )

    it('returns a slug-collision message (not the generic conflict message) when store.write races into a create-intent conflict', async () => {
      const ctx = allowedCtx()
      const { ContentStore, ContentConflictError } = await import('../content-store')

      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
        write: vi.fn().mockRejectedValue(new ContentConflictError()),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        // Pre-write check sees no document (the race window), so the early
        // short circuit doesn't fire; store.write's in-lock check is what
        // catches it.
        documentExists: vi.fn().mockResolvedValue(false),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
        { format: 'json', data: {}, expectedVersion: null },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      if (!res.ok) {
        expect(res.error).toContain('already exists')
        expect(res.error).not.toContain('modified by another editor')
      }
    })

    it('[URL] surfaces the contested-URL refusal, NOT the false "slug already exists"', async () => {
      // The create path's fallback for `expectedVersion: null` reports that an entry with this
      // slug already exists. For a URL conflict that is factually WRONG -- no entry with this
      // slug is in this collection, which is why the handler's early `exists` check passed. The
      // offender is a different entry claiming the same URL, and only this message names it.
      const ctx = allowedCtx()
      const { ContentStore, UrlPathConflictError } = await import('../content-store')

      const urlError = new UrlPathConflictError(
        'An entry with slug "guides" would share a URL with the index entry of the "guides" ' +
          'collection beside it ("content/posts/guides/doc.index.aB3cD4eF5gH6.json").',
        'content/posts/guides/doc.index.aB3cD4eF5gH6.json',
      )
      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
          slug: 'guides',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/guides' }),
        write: vi.fn().mockRejectedValue(urlError),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(false),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as unknown as InstanceType<typeof ContentStore>
      })

      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/guides') },
        // expectedVersion: null is create intent -- the exact case whose fallback lies.
        { format: 'json', data: {}, expectedVersion: null },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      if (!res.ok) {
        expect(res.error).toBe(urlError.message)
        expect(res.error).toContain('share a URL')
        expect(res.error).not.toContain('already exists')
        expect(res.error).not.toContain('modified by another editor')
      }
    })

    it('[F1] surfaces the duplicate-content-ID refusal instead of the generic conflict message', async () => {
      const ctx = allowedCtx()
      const { ContentStore, DuplicateContentIdError } = await import('../content-store')

      const duplicateError = new DuplicateContentIdError('a1b2c3d4e5f6', [
        'content/posts/post.hello.a1b2c3d4e5f6.json',
        'content/posts/post.other.a1b2c3d4e5f6.json',
      ])
      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
        write: vi.fn().mockRejectedValue(duplicateError),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue(undefined),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as unknown as InstanceType<typeof ContentStore>
      })

      const res = await writeContent(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
        { format: 'json', data: {}, expectedVersion: 123 },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      if (!res.ok) {
        // The editor must be told what is actually wrong and who fixes it --
        // "reload and retry" is advice that cannot work here.
        expect(res.error).toBe(duplicateError.message)
        expect(res.error).toContain('a1b2c3d4e5f6')
        expect(res.error).toContain('administrator')
        expect(res.error).not.toContain('modified by another editor')
        // Must NOT name an action the editor's admin cannot actually run:
        // no UI triggers repair-content-duplicates.
        expect(res.error).not.toContain('repair-content-duplicates')
      }
    })
  })

  // A write with no expectedVersion is a create, never a blind update: an editor that lost its
  // OCC token must get a 409, not an unchecked overwrite of someone else's save.
  describe('version-less write', () => {
    const mockStoreOnce = async (opts: { exists: boolean; write?: ReturnType<typeof vi.fn> }) => {
      const { ContentStore } = await import('../content-store')
      const writeSpy =
        opts.write ?? vi.fn().mockResolvedValue({ collection: 'posts', format: 'json', data: {} })
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: {
              logicalPath: 'content/posts',
              type: 'collection',
              entries: [{ name: 'post', format: 'json', schema: [] }],
            },
            slug: 'hello',
          }),
          resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
          write: writeSpy,
          idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
          documentExists: vi.fn().mockResolvedValue(opts.exists),
          getExistingEntryType: vi.fn().mockResolvedValue(opts.exists ? 'post' : undefined),
          countEntriesOfType: vi.fn().mockResolvedValue(0),
        } as never
      })
      return writeSpy
    }
    const write = (body: {
      format: 'json'
      data: Record<string, unknown>
      expectedVersion?: number
    }) =>
      writeContent(
        allowedCtx(),
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/hello') },
        body,
      )

    it('refuses to update an existing entry without a version, before store.write', async () => {
      const writeSpy = await mockStoreOnce({ exists: true })

      const res = await write({ format: 'json', data: { title: 'overwrite' } })

      expect(res.status).toBe(409)
      expect(res.ok ? undefined : res.error).toBe(
        'An entry with slug "hello" already exists; an update must send the expectedVersion from its last read',
      )
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('creates a missing entry, asking the store to refuse it if one appears first', async () => {
      const writeSpy = await mockStoreOnce({ exists: false })

      const res = await write({ format: 'json', data: { title: 'new' } })

      expect(res.status).toBe(200)
      expect(writeSpy).toHaveBeenCalledTimes(1)
      expect(writeSpy.mock.calls[0][2]).toEqual(
        expect.objectContaining({ expectedVersion: null, data: { title: 'new' } }),
      )
    })

    it('reports the in-lock refusal of a racing create as a version-less update conflict', async () => {
      const { ContentConflictError } = await import('../content-store')
      await mockStoreOnce({
        exists: false,
        write: vi.fn().mockRejectedValue(new ContentConflictError()),
      })

      const res = await write({ format: 'json', data: { title: 'new' } })

      expect(res.status).toBe(409)
      expect(res.ok ? undefined : res.error).toContain('must send the expectedVersion')
    })

    it('passes a numeric version through to the store unchanged', async () => {
      const writeSpy = await mockStoreOnce({ exists: true })

      const res = await write({ format: 'json', data: { title: 'edit' }, expectedVersion: 42 })

      expect(res.status).toBe(200)
      expect(writeSpy.mock.calls[0][2]).toEqual(expect.objectContaining({ expectedVersion: 42 }))
    })
  })

  // An update (numeric expectedVersion) of an entry that is no longer on disk is refused, never
  // re-created: only a create (`expectedVersion: null`) brings an entry back.
  describe('update of an entry that is gone (ENTRY_GONE)', () => {
    const gone = { ok: false, status: 409, error: ENTRY_GONE_MESSAGE, code: 'ENTRY_GONE' }

    const mockStoreOnce = async (opts: {
      exists: boolean
      slug?: string
      schema?: unknown[]
      maxItems?: number
      /** Marks the collection's only entry type unavailable, as a degraded schema resolve does. */
      unavailable?: boolean
      write?: ReturnType<typeof vi.fn>
    }) => {
      const { ContentStore } = await import('../content-store')
      const writeSpy =
        opts.write ?? vi.fn().mockResolvedValue({ collection: 'posts', format: 'json', data: {} })
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: {
              logicalPath: 'content/posts',
              type: 'collection',
              entries: [
                {
                  name: 'post',
                  format: 'json',
                  schema: opts.schema ?? [],
                  maxItems: opts.maxItems,
                  ...(opts.unavailable
                    ? {
                        unavailable: {
                          reason: 'unknown-schema',
                          schemaRef: 'postSchema',
                          metaFile: 'posts/.collection.json',
                        },
                      }
                    : {}),
                },
              ],
            },
            slug: opts.slug ?? 'hello',
          }),
          resolveDocumentPath: vi
            .fn()
            .mockReturnValue({ relativePath: `content/posts/${opts.slug ?? 'hello'}` }),
          write: writeSpy,
          idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
          documentExists: vi.fn().mockResolvedValue(opts.exists),
          getExistingEntryType: vi.fn().mockResolvedValue(opts.exists ? 'post' : undefined),
          countEntriesOfType: vi.fn().mockResolvedValue(opts.maxItems ?? 0),
        } as never
      })
      return writeSpy
    }
    const write = (
      body: {
        format: 'json'
        data: Record<string, unknown>
        expectedVersion: number | null
      },
      entryType?: string,
    ) =>
      writeContent(
        allowedCtx(),
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/hello'),
          ...(entryType ? { entryType } : {}),
        },
        body,
      )

    it('refuses an update whose file was deleted since the read, without calling store.write', async () => {
      const writeSpy = await mockStoreOnce({ exists: false })

      const res = await write({ format: 'json', data: { title: 'edit' }, expectedVersion: 42 })

      expect(res).toEqual(gone)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('reports a gone entry with a non-routable slug as gone, not as a 400 create refusal', async () => {
      const writeSpy = await mockStoreOnce({ exists: false, slug: 'my_post' })

      const res = await write({ format: 'json', data: { title: 'edit' }, expectedVersion: 42 })

      expect(res).toEqual(gone)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('reports a gone entry as gone before maxItems and field validation judge it as a create', async () => {
      const writeSpy = await mockStoreOnce({
        exists: false,
        maxItems: 1,
        schema: [{ name: 'title', type: 'text', required: true }],
      })

      const res = await write({ format: 'json', data: {}, expectedVersion: 42 })

      expect(res).toEqual(gone)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('reports a gone entry as gone when its entryType names a type the collection lacks, not as a 400', async () => {
      const writeSpy = await mockStoreOnce({ exists: false })

      const res = await write(
        { format: 'json', data: { title: 'edit' }, expectedVersion: 42 },
        'no-such-type',
      )

      expect(res).toEqual(gone)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('reports a gone entry as gone when its entry type is unavailable, not as a schema error', async () => {
      const writeSpy = await mockStoreOnce({ exists: false, unavailable: true })

      const res = await write({ format: 'json', data: { title: 'edit' }, expectedVersion: 42 })

      expect(res).toEqual(gone)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('still refuses a create naming a type the collection lacks with a 400', async () => {
      const writeSpy = await mockStoreOnce({ exists: false })

      const res = await write({ format: 'json', data: {}, expectedVersion: null }, 'no-such-type')

      expect(res).toEqual({ ok: false, status: 400, error: "Entry type 'no-such-type' not found" })
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('still refuses a write to an unavailable entry type for an entry that exists', async () => {
      const writeSpy = await mockStoreOnce({ exists: true, unavailable: true })

      await expect(
        write({ format: 'json', data: { title: 'edit' }, expectedVersion: 42 }),
      ).rejects.toBeInstanceOf(SchemaUnavailableError)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('maps store.write throwing EntryGoneError (file gone after the exists check) to the same 409', async () => {
      const { EntryGoneError } = await import('../content-store')
      const writeSpy = await mockStoreOnce({
        exists: true,
        write: vi.fn().mockRejectedValue(new EntryGoneError()),
      })

      const res = await write({ format: 'json', data: { title: 'edit' }, expectedVersion: 42 })

      expect(writeSpy).toHaveBeenCalledTimes(1)
      expect(res).toEqual(gone)
    })

    it('keeps a stale version on an existing file as the ordinary changed-since-opened conflict', async () => {
      const { ContentConflictError } = await import('../content-store')
      const writeSpy = await mockStoreOnce({
        exists: true,
        write: vi.fn().mockRejectedValue(new ContentConflictError()),
      })

      const res = await write({ format: 'json', data: { title: 'edit' }, expectedVersion: 41 })

      expect(writeSpy).toHaveBeenCalledTimes(1)
      expect(res).toEqual({ ok: false, status: 409, error: ENTRY_CHANGED_MESSAGE })
      expect(res.code).toBeUndefined()
    })

    it('keeps a create of an existing slug as the create conflict, not as gone', async () => {
      const writeSpy = await mockStoreOnce({ exists: true })

      const res = await write({ format: 'json', data: {}, expectedVersion: null })

      expect(res).toEqual({
        ok: false,
        status: 409,
        error: 'An entry with slug "hello" already exists',
      })
      expect(res.code).toBeUndefined()
      expect(writeSpy).not.toHaveBeenCalled()
    })
  })

  describe('validateEntry hook', () => {
    const writeReq = { user: { type: 'authenticated' as const, userId: 'u1', groups: [] } }
    const writeParams = {
      branch: unsafeAsBranchName('feature/x'),
      path: unsafeAsLogicalPath('posts/hello'),
    }

    it('passes the expected input to the hook', async () => {
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([])
      ctx.services.config.validateEntry = hook

      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        {
          format: 'mdx',
          data: { title: 'hi' },
          body: '# Hello',
        },
      )
      expect(res.ok).toBe(true)
      expect(hook).toHaveBeenCalledWith({
        entryPath: 'content/posts/hello',
        branch: 'feature/x',
        entryType: 'post',
        format: 'mdx',
        data: { title: 'hi' },
        body: '# Hello',
      })
    })

    it('refuses an entry with more values than a save may hold, before the hook sees it', async () => {
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([])
      ctx.services.config.validateEntry = hook
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        data: { items: Array.from({ length: 50_000 }, () => 'a') },
      })
      expect(res).toMatchObject({ ok: false, status: 422 })
      expect(res.error).toMatch(
        /holds more than 50,000 values.*several entries\. Your changes are kept\.$/,
      )
      expect(hook).not.toHaveBeenCalled()
    })

    it('rejects the save with 422 before writing when the hook returns errors', async () => {
      const ctx = allowedCtx()
      ctx.services.config.validateEntry = () => [
        { level: 'error', message: 'MDX failed to compile', fieldPath: 'body' },
      ]
      const { ContentStore } = await import('../content-store')
      const writeSpy = vi.fn()
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
            slug: 'hello',
          }),
          resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
          write: writeSpy,
          idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
          documentExists: vi.fn().mockResolvedValue(false),
          getExistingEntryType: vi.fn().mockResolvedValue(undefined),
          countEntriesOfType: vi.fn().mockResolvedValue(0),
        } as any
      })

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        data: {},
        body: '# Hello',
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.error).toContain('body: MDX failed to compile')
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('returns warning issues alongside a successful save', async () => {
      const ctx = allowedCtx()
      ctx.services.config.validateEntry = () => [
        { level: 'warning', message: 'Heading levels skip from h1 to h3' },
      ]

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        data: { title: 'hi' },
      })
      expect(res.ok).toBe(true)
      expect(res.data?.validationWarnings).toEqual([
        { level: 'warning', message: 'Heading levels skip from h1 to h3' },
      ])
    })

    it('returns 500 when the hook itself throws', async () => {
      const ctx = allowedCtx()
      ctx.services.config.validateEntry = () => {
        throw new Error('boom')
      }

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        data: {},
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(500)
      expect(res.error).toContain('validateEntry hook failed: boom')
    })
  })

  describe('markdown safety at the write boundary', () => {
    const writeReq = { user: { type: 'authenticated' as const, userId: 'u1', groups: [] } }
    const writeParams = {
      branch: unsafeAsBranchName('feature/x'),
      path: unsafeAsLogicalPath('posts/hello'),
    }

    const mockStoreOnce = async (
      existingEntryType: 'article' | 'trusted',
      storedBody = '',
      readError?: Error,
      storedData: Record<string, unknown> = {},
    ) => {
      const { ContentStore } = await import('../content-store')
      const writeSpy = vi
        .fn()
        .mockResolvedValue({ collection: 'content/posts', format: 'mdx', data: {} })
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: {
              logicalPath: 'content/posts',
              type: 'collection',
              entries: [
                {
                  name: 'article',
                  format: 'mdx',
                  default: true,
                  schema: [{ name: 'content', type: 'mdx', isBody: true }],
                },
                {
                  name: 'trusted',
                  format: 'mdx',
                  schema: [{ name: 'content', type: 'mdx', isBody: true, executable: true }],
                },
              ],
            },
            slug: 'hello',
          }),
          resolveDocumentPath: vi.fn().mockResolvedValue({ relativePath: 'content/posts/hello' }),
          documentExists: vi.fn().mockResolvedValue(true),
          getExistingEntryType: vi.fn().mockResolvedValue(existingEntryType),
          countEntriesOfType: vi.fn().mockResolvedValue(0),
          idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
          read: readError
            ? vi.fn().mockRejectedValue(readError)
            : vi.fn().mockResolvedValue({
                format: 'mdx',
                data: storedData,
                body: storedBody,
                bodyFieldName: 'content',
              }),
          write: writeSpy,
        } as any
      })
      return { writeSpy }
    }

    const codeBody = '# Post\n\n{fetch("/api/canopycms/x", { method: "POST" })}\n'

    it('refuses a body that runs code, before the validateEntry hook or the write', async () => {
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([])
      ctx.services.config.validateEntry = hook
      const { writeSpy } = await mockStoreOnce('article')

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: {},
        body: codeBody,
      })

      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        {
          fieldPath: 'content',
          message: expect.stringMatching(/expressions are not allowed.*line 3/),
        },
      ])
      expect(hook).not.toHaveBeenCalled()
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('keeps code in a body saved as the entry already held it, with a warning', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article', codeBody)

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: {},
        body: codeBody,
      })

      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalledTimes(1)
      expect(res.data?.validationWarnings).toEqual([
        {
          level: 'warning',
          fieldPath: 'content',
          message: expect.stringMatching(/kept because the saved entry already had it/),
        },
      ])
    })

    it.each([
      ['code', codeBody, /\. Ask a developer to move it into a component, or to allow it\.$/],
      [
        'a part too long to read',
        'word '.repeat(5_000),
        /already had it: the part that starts .*\. Fix this the next time you edit it\.$/,
      ],
    ])('advises on the %s it kept', async (_label, stored, advice) => {
      const ctx = allowedCtx()
      await mockStoreOnce('article', stored)

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: {},
        body: stored,
      })

      expect(res.data?.validationWarnings).toEqual([
        { level: 'warning', fieldPath: 'content', message: expect.stringMatching(advice) },
      ])
    })

    it('refuses any change to a body holding code the entry already held', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article', codeBody)

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: {},
        body: `${codeBody}\n{more()}\n`,
      })

      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'content', message: expect.stringMatching(/line 3.*and 1 more problem\)/) },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it.each([
      ['another text', { content: '{globalThis.probe}' }, 'Safe text'],
      ['an edit sent with no body', { content: 'Edited' }, undefined],
      ['a value that is not text', { content: null }, 'Safe text'],
    ])('refuses a frontmatter key that disagrees with the body: %s', async (_, data, bodyText) => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article')

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data,
        body: bodyText,
      })

      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'content', message: expect.stringMatching(/two different values/) },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it("drops the file's own frontmatter key named like the body field, sent back as read", async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article', 'Safe text', undefined, {
        content: 'left over',
      })

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: { content: 'left over' },
        body: 'Safe text',
      })

      expect(res.ok).toBe(true)
      expect(writeSpy.mock.calls[0][2].data).not.toHaveProperty('content')
    })

    it('refuses an edit to that key, which the save would drop', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article', 'Safe text', undefined, {
        content: 'left over',
      })

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: { content: 'Edited' },
        body: 'Safe text',
      })

      expect(res.status).toBe(422)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('never stores a frontmatter key named like the body field', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article')

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: { content: 'Safe text' },
        body: 'Safe text',
      })

      expect(res.ok).toBe(true)
      expect(writeSpy.mock.calls[0][2]).toMatchObject({ body: 'Safe text' })
      expect(writeSpy.mock.calls[0][2].data).not.toHaveProperty('content')
    })

    it('refuses new code with a 422 when the stored entry cannot be read', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('article', '', new Error('bad frontmatter'))

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: {},
        body: codeBody,
      })

      expect(res.status).toBe(422)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('saves the same body when its field is executable', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce('trusted')

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'mdx',
        expectedVersion: EXISTING_VERSION,
        data: {},
        body: codeBody,
      })

      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalledTimes(1)
    })

    describe('with a site mdxAllow', () => {
      const legacyBody = '# Post\n\n<Legacy />\n'

      it('refuses a component the site does not allow, naming the allowed ones', async () => {
        const ctx = allowedCtx()
        ctx.services.config.mdxAllow = { components: { Callout: {} } }
        const { writeSpy } = await mockStoreOnce('article')

        const res = await writeContent(ctx, writeReq, writeParams, {
          format: 'mdx',
          expectedVersion: EXISTING_VERSION,
          data: {},
          body: legacyBody,
        })

        expect(res.status).toBe(422)
        expect(res.fieldErrors).toEqual([
          {
            fieldPath: 'content',
            message: 'Component <Legacy> is not allowed here; allowed: Callout (line 3)',
          },
        ])
        expect(writeSpy).not.toHaveBeenCalled()
      })

      it('keeps such a component in a body saved as the entry already held it', async () => {
        const ctx = allowedCtx()
        ctx.services.config.mdxAllow = { components: { Callout: {} } }
        const { writeSpy } = await mockStoreOnce('article', legacyBody)

        const res = await writeContent(ctx, writeReq, writeParams, {
          format: 'mdx',
          expectedVersion: EXISTING_VERSION,
          data: {},
          body: legacyBody,
        })

        expect(res.ok).toBe(true)
        expect(writeSpy).toHaveBeenCalledTimes(1)
        expect(res.data?.validationWarnings).toHaveLength(1)
      })
    })
  })

  describe('renameEntry', () => {
    it('renames entry when allowed', async () => {
      const ctx = allowedCtx()
      const res = await renameEntry(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/old-slug'),
        },
        { newSlug: unsafeAsSlug('new-slug') },
      )
      expect(res.ok).toBe(true)
      if (res.ok && res.data) {
        expect(res.data.newPath).toBe('content/posts/new-slug')
      }
    })

    it('[URL] surfaces the contested-URL refusal instead of "modified by another editor"', async () => {
      // The worst of the three sites before this was wired: a contested-URL rename was flattened
      // into the generic conflict message, whose advice is "reload and retry" -- a loop that
      // cannot succeed, since the rename stays refused until the author picks a different slug
      // or removes the other claimant. That loop is the exact thing UrlPathConflictError's doc
      // comment says the distinct type exists to prevent.
      const ctx = allowedCtx()
      const { ContentStore, UrlPathConflictError } = await import('../content-store')

      const urlError = new UrlPathConflictError(
        'An entry with slug "guides" would share a URL with the index entry of the "guides" ' +
          'collection beside it ("content/posts/guides/doc.index.aB3cD4eF5gH6.json").',
        'content/posts/guides/doc.index.aB3cD4eF5gH6.json',
      )
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: { logicalPath: 'content/posts', type: 'collection', entries: [] },
            slug: 'old-slug',
          }),
          resolveDocumentPath: vi
            .fn()
            .mockResolvedValue({ relativePath: 'content/posts/old-slug' }),
          renameEntry: vi.fn().mockRejectedValue(urlError),
        } as unknown as InstanceType<typeof ContentStore>
      })

      const res = await renameEntry(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: unsafeAsBranchName('feature/x'), path: unsafeAsLogicalPath('posts/old-slug') },
        { newSlug: unsafeAsSlug('guides') },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      if (!res.ok) {
        expect(res.error).toBe(urlError.message)
        expect(res.error).not.toContain('modified by another editor')
      }
    })

    it('forbids rename when access denied', async () => {
      const ctx = createMockApiContext({
        allowContentAccess: false,
        getBranchContext: vi.fn().mockResolvedValue(branchContextWithSchema),
      })
      const res = await renameEntry(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/old-slug'),
        },
        { newSlug: unsafeAsSlug('new-slug') },
      )
      expect(res.status).toBe(403)
      expect(res.ok).toBe(false)
    })

    it('returns 404 when branch not found', async () => {
      const ctx = createMockApiContext({ branchContext: null })
      const res = await renameEntry(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('nonexistent'),
          path: unsafeAsLogicalPath('posts/old-slug'),
        },
        { newSlug: unsafeAsSlug('new-slug') },
      )
      expect(res.status).toBe(404)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toBe('Branch not found')
      }
    })

    it('returns 400 when entry not found', async () => {
      const ctx = allowedCtx()
      const { ContentStore, ContentStoreError } = await import('../content-store')

      // Override the mock for this test
      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection' },
          slug: 'nonexistent',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/nonexistent' }),
        renameEntry: vi
          .fn()
          .mockRejectedValue(new ContentStoreError('Entry not found: nonexistent', 'NOT_FOUND')),
      }

      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      const res = await renameEntry(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/nonexistent'),
        },
        { newSlug: unsafeAsSlug('new-slug') },
      )
      expect(res.status).toBe(400)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toContain('Entry not found')
      }
    })

    it('returns 400 when slug already exists', async () => {
      const ctx = allowedCtx()
      const { ContentStore, ContentStoreError } = await import('../content-store')

      // Override the mock for this test
      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection' },
          slug: 'old-slug',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/old-slug' }),
        renameEntry: vi
          .fn()
          .mockRejectedValue(
            new ContentStoreError(
              'Entry with slug "existing-slug" already exists in collection "content/posts"',
              'VALIDATION',
            ),
          ),
      }

      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      const res = await renameEntry(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        {
          branch: unsafeAsBranchName('feature/x'),
          path: unsafeAsLogicalPath('posts/old-slug'),
        },
        { newSlug: unsafeAsSlug('existing-slug') },
      )
      expect(res.status).toBe(400)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toContain('already exists')
      }
    })

    // C2 (August 2026 baseline review): mirrors the write-path fix above -
    // an unrecognized store.renameEntry() error is a server fault and must
    // surface as a 500, not get flattened to "Rename failed" / 400.
    it('returns 500 (not 400) when store.renameEntry throws an error that is not a known ContentStoreError', async () => {
      const ctx = allowedCtx()
      const { ContentStore } = await import('../content-store')

      const mockStore = {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: { logicalPath: 'content/posts', type: 'collection' },
          slug: 'old-slug',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/old-slug' }),
        renameEntry: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' })),
      }
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return mockStore as any
      })

      await expect(
        renameEntry(
          ctx,
          { user: { type: 'authenticated', userId: 'u1', groups: [] } },
          {
            branch: unsafeAsBranchName('feature/x'),
            path: unsafeAsLogicalPath('posts/old-slug'),
          },
          { newSlug: unsafeAsSlug('new-slug') },
        ),
      ).rejects.toThrow('EACCES')
    })
  })

  describe('payload size bounds (API-M1)', () => {
    const params = { branch: 'main', path: 'content/posts/hello' }

    it('rejects an oversized markdown body', () => {
      const oversized = 'a'.repeat(2_000_001)
      const result = CONTENT_ROUTES.write.validate({
        params,
        body: { format: 'md', body: oversized },
      })
      expect(result.ok).toBe(false)
    })

    it('accepts a body right at the size limit', () => {
      const atLimit = 'a'.repeat(2_000_000)
      const result = CONTENT_ROUTES.write.validate({
        params,
        body: { format: 'md', body: atLimit },
      })
      expect(result.ok).toBe(true)
    })

    it('rejects oversized structured data', () => {
      const bigValue = 'x'.repeat(2_100_000)
      const result = CONTENT_ROUTES.write.validate({
        params,
        body: { format: 'json', data: { field: bigValue } },
      })
      expect(result.ok).toBe(false)
    })

    it('rejects oversized data on the validate-references endpoint too', () => {
      const bigValue = 'x'.repeat(2_100_000)
      const result = CONTENT_ROUTES.validateReferences.validate({
        params,
        body: { data: { field: bigValue } },
      })
      expect(result.ok).toBe(false)
    })
  })

  // ==========================================================================
  // Write-boundary schema validation (COMPOUND-2) + maxItems (SCH-H3)
  // ==========================================================================
  describe('write boundary schema validation', () => {
    const writeReq = { user: { type: 'authenticated' as const, userId: 'u1', groups: [] } }
    const writeParams = {
      branch: unsafeAsBranchName('feature/x'),
      path: unsafeAsLogicalPath('posts/hello'),
    }

    const AUTHOR_ID = '5NVkkrB1MJUv' // exists in the mocked id index when listed in knownIds
    const DANGLING_ID = 'Dang1ingRef2' // valid format, never in the index

    const postSchema = [
      { name: 'title', type: 'string', required: true },
      { name: 'author', type: 'reference', required: true },
      { name: 'related', type: 'reference', list: true, maxItems: 2 },
      {
        name: 'blocks',
        type: 'block',
        templates: [
          {
            name: 'quote',
            fields: [
              { name: 'text', type: 'string', required: true },
              { name: 'source', type: 'reference' },
            ],
          },
        ],
      },
    ]

    // A second, non-default entry type sharing the 'posts' collection — used
    // to prove validation resolves the entry's REAL on-disk type rather than
    // params.entryType / the default (post-review M2).
    const settingsSchema = [{ name: 'siteName', type: 'string', required: true }]

    /** Install a one-shot ContentStore mock with a real post schema. */
    const mockStoreOnce = async (opts: {
      exists?: boolean
      count?: number
      knownIds?: string[]
      maxItems?: number
      /** On-disk entry type of the existing entry (only meaningful when exists !== false). Defaults to 'post'. */
      existingEntryType?: string
      /** The existing entry's raw on-disk data, as a `resolveReferences: false` read returns it. */
      storedData?: Record<string, unknown>
      /** Marks the 'settings' type unavailable, as a degraded schema resolve does. */
      settingsUnavailable?: boolean
    }) => {
      const { ContentStore } = await import('../content-store')
      const writeSpy = vi
        .fn()
        .mockResolvedValue({ collection: 'content/posts', format: 'json', data: {} })
      const findById = vi.fn((id: string) =>
        (opts.knownIds ?? []).includes(id)
          ? {
              type: 'entry',
              relativePath: `authors.q52DCVPuH4ga/author.alice.${id}.json`,
              collection: 'content/authors',
              slug: 'alice',
            }
          : null,
      )
      const exists = opts.exists ?? true
      const existingEntryType = exists ? (opts.existingEntryType ?? 'post') : undefined
      vi.mocked(ContentStore).mockImplementationOnce(function () {
        return {
          resolvePath: vi.fn().mockReturnValue({
            schemaItem: {
              logicalPath: 'content/posts',
              type: 'collection',
              entries: [
                {
                  name: 'post',
                  format: 'json',
                  schema: postSchema,
                  default: true,
                  ...(opts.maxItems !== undefined ? { maxItems: opts.maxItems } : {}),
                },
                {
                  name: 'settings',
                  format: 'json',
                  schema: settingsSchema,
                  ...(opts.settingsUnavailable
                    ? {
                        unavailable: {
                          reason: 'unknown-schema',
                          schemaRef: 'settingsSchema',
                          metaFile: 'posts/.collection.json',
                        },
                      }
                    : {}),
                },
              ],
            },
            slug: 'hello',
          }),
          resolveDocumentPath: vi.fn().mockResolvedValue({ relativePath: 'content/posts/hello' }),
          documentExists: vi.fn().mockResolvedValue(exists),
          getExistingEntryType: vi.fn().mockResolvedValue(existingEntryType),
          countEntriesOfType: vi.fn().mockResolvedValue(opts.count ?? 0),
          resolveReferences: vi.fn(async (data: unknown) => data),
          idIndex: vi.fn().mockResolvedValue({ findById }),
          read: vi.fn().mockResolvedValue({ data: opts.storedData ?? {} }),
          write: writeSpy,
        } as any
      })
      return { writeSpy }
    }

    it('persists reference fields as bare IDs when the editor posts resolved objects', async () => {
      // The editor's own GET reads through `store.read()`, whose `resolveReferences` defaults
      // to TRUE, so its form state holds fully resolved objects and a save posts them straight
      // back. Unnormalized, that blob landed in the content file verbatim — and since
      // resolution only re-resolves a `typeof value === 'string'`, every later read passed the
      // frozen snapshot through, permanently severing the reference from its target.
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Hello',
          // Exactly what `buildResolvedReference` returns, including an embedded body.
          author: {
            name: 'Alice',
            body: 'THE WHOLE TARGET DOCUMENT',
            id: AUTHOR_ID,
            slug: 'alice',
            collection: 'content/authors',
            urlPath: '/authors/alice',
          },
        },
      })

      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalledTimes(1)
      expect(writeSpy.mock.calls[0][2].data.author).toBe(AUTHOR_ID)
    })

    it('normalizes a resolved reference nested inside a block template', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Hello',
          author: AUTHOR_ID,
          blocks: [
            {
              template: 'quote',
              value: {
                text: 'Quoted',
                source: { name: 'Alice', id: AUTHOR_ID, slug: 'alice', urlPath: '/authors/alice' },
              },
            },
          ],
        },
      })

      expect(res.ok).toBe(true)
      const written = writeSpy.mock.calls[0][2].data as Record<string, unknown>
      const blocks = written.blocks as Array<{ value: { source: unknown } }>
      expect(blocks[0].value.source).toBe(AUTHOR_ID)
    })

    it('leaves an already-bare reference ID untouched (normalization is idempotent)', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: AUTHOR_ID },
      })

      expect(res.ok).toBe(true)
      expect(writeSpy.mock.calls[0][2].data.author).toBe(AUTHOR_ID)
    })

    it('shows the validateEntry hook the shape that will be persisted', async () => {
      // The hook validates what is being saved, so it must see what is saved. Before the
      // normalization moved above it, an adopter hook inspecting a reference field saw a
      // resolved object while the file received an ID string -- and saw it only when the post
      // came from the editor, since any client posting bare IDs already gave the hook bare IDs.
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([])
      ctx.services.config.validateEntry = hook
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })

      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Hello',
          author: { name: 'Alice', id: AUTHOR_ID, slug: 'alice', urlPath: '/authors/alice' },
        },
      })

      expect(res.ok).toBe(true)
      expect(hook).toHaveBeenCalledTimes(1)
      expect(hook.mock.calls[0][0].data.author).toBe(AUTHOR_ID)
      expect(writeSpy.mock.calls[0][2].data.author).toBe(AUTHOR_ID)
    })

    it('rejects a save missing a required field with a per-field error', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { author: AUTHOR_ID },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([{ fieldPath: 'title', message: 'This field is required' }])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('rejects a save with a wrong-typed field', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 42, author: AUTHOR_ID },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([{ fieldPath: 'title', message: 'Expected text' }])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('rejects a save with an empty required reference', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: '' },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([{ fieldPath: 'author', message: 'This field is required' }])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('rejects a save whose list holds more than its maxItems, naming the list', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: AUTHOR_ID, related: [AUTHOR_ID, AUTHOR_ID, AUTHOR_ID] },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        {
          fieldPath: 'related',
          message: 'At most 2 items; this list has 3',
          maxItems: { count: 3, cap: 2 },
        },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('accepts a save whose list holds exactly its maxItems', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: AUTHOR_ID, related: [AUTHOR_ID, AUTHOR_ID] },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('rejects a save that introduces a dangling (nonexistent) reference', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({
        knownIds: [AUTHOR_ID],
        storedData: { title: 'Hello', author: AUTHOR_ID },
      })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: DANGLING_ID },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'author', message: 'Referenced entry does not exist' },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('keeps a dangling id the stored entry already holds, saving with a warning', async () => {
      // The editor's GET resolved the deleted target to a MissingReference; posting it back must
      // write the id, not refuse an unrelated edit and not erase the reference.
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({
        knownIds: [AUTHOR_ID],
        storedData: { title: 'Old title', author: DANGLING_ID },
      })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'New title',
          author: { id: DANGLING_ID, unavailable: true, reason: 'missing' },
        },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy.mock.calls[0][2].data).toEqual({ title: 'New title', author: DANGLING_ID })
      expect(res.data?.validationWarnings).toEqual([
        {
          level: 'warning',
          fieldPath: 'author',
          message: `references a missing entry (${DANGLING_ID}). It is kept as it was; repoint or clear it.`,
        },
      ])
    })

    it('keeps a block-nested dangling id already on disk, still refusing a new one beside it', async () => {
      const ctx = allowedCtx()
      const NEW_DANGLING_ID = 'NewDang1ing3' // valid format, never in the index
      const stored = {
        title: 'Hello',
        author: AUTHOR_ID,
        blocks: [{ template: 'quote', value: { text: 'quoted', source: DANGLING_ID } }],
      }
      const kept = await mockStoreOnce({ knownIds: [AUTHOR_ID], storedData: stored })
      const ok = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: stored,
      })
      expect(ok.ok).toBe(true)
      expect(kept.writeSpy).toHaveBeenCalled()

      const refused = await mockStoreOnce({ knownIds: [AUTHOR_ID], storedData: stored })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          ...stored,
          blocks: [
            ...stored.blocks,
            { template: 'quote', value: { text: 'more', source: NEW_DANGLING_ID } },
          ],
        },
      })
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'blocks[1].source', message: 'Referenced entry does not exist' },
      ])
      expect(refused.writeSpy).not.toHaveBeenCalled()
    })

    it('refuses a stored dangling id moved into another field', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({
        knownIds: [AUTHOR_ID],
        storedData: { title: 'Hello', author: DANGLING_ID },
      })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Hello',
          author: AUTHOR_ID,
          blocks: [{ template: 'quote', value: { text: 'quoted', source: DANGLING_ID } }],
        },
      })
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'blocks[0].source', message: 'Referenced entry does not exist' },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('keeps a stored dangling id when its block moves to another position', async () => {
      const ctx = allowedCtx()
      const quote = { template: 'quote', value: { text: 'quoted', source: DANGLING_ID } }
      const other = { template: 'quote', value: { text: 'other' } }
      const { writeSpy } = await mockStoreOnce({
        knownIds: [AUTHOR_ID],
        storedData: { title: 'Hello', author: AUTHOR_ID, blocks: [quote, other] },
      })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: AUTHOR_ID, blocks: [other, quote] },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
      expect(res.data?.validationWarnings?.[0].fieldPath).toBe('blocks[1].source')
    })

    it('keeps a malformed id the stored entry already holds, saving with a warning', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({
        knownIds: [AUTHOR_ID],
        storedData: { title: 'Hello', author: 'not-an-id' },
      })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Edited',
          author: { id: 'not-an-id', unavailable: true, reason: 'missing' },
        },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy.mock.calls[0][2].data).toEqual({ title: 'Edited', author: 'not-an-id' })
      expect(res.data?.validationWarnings?.map((w) => w.fieldPath)).toEqual(['author'])
    })

    it('saves a valid entry', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: AUTHOR_ID },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('accepts a resolved reference object carried over from a read', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { title: 'Hello', author: { id: AUTHOR_ID, slug: 'alice', name: 'Alice' } },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('rejects a block-nested missing required field (D1 traversal + D4 validation)', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Hello',
          author: AUTHOR_ID,
          blocks: [{ template: 'quote', value: { text: '' } }],
        },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'blocks[0].text', message: 'This field is required' },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('rejects a block-nested dangling reference', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {
          title: 'Hello',
          author: AUTHOR_ID,
          blocks: [{ template: 'quote', value: { text: 'quoted', source: DANGLING_ID } }],
        },
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'blocks[0].source', message: 'Referenced entry does not exist' },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('allows the editor create scaffold (new entry, completely empty payload)', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ exists: false })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: {} },
      )
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('type-checks a create that carries data (no scaffold bypass)', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ exists: false })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: { title: 42 } },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors?.map((e) => e.fieldPath)).toEqual(['title'])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('allows a create carrying only a title although other fields are required', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ exists: false })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: { title: 'Hello' } },
      )
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('still requires every required field when saving an existing entry', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ exists: true })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: { title: 'Hello' }, expectedVersion: EXISTING_VERSION },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors?.map((e) => e.fieldPath)).toContain('author')
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('rejects a create that would exceed maxItems (SCH-H3)', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({
        exists: false,
        maxItems: 1,
        count: 1,
        knownIds: [AUTHOR_ID],
      })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: {} },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.error).toContain('allows at most 1 entry')
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('allows a create within the maxItems cap', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ exists: false, maxItems: 1, count: 0 })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: {} },
      )
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('does not apply maxItems to edits of an existing entry', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({
        exists: true,
        maxItems: 1,
        count: 1,
        knownIds: [AUTHOR_ID],
      })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        {
          format: 'json',
          expectedVersion: EXISTING_VERSION,
          data: { title: 'Hello', author: AUTHOR_ID },
        },
      )
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('returns 400 for an unknown entryType param', async () => {
      const ctx = allowedCtx()
      await mockStoreOnce({})
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'nope' },
        { format: 'json', data: { title: 'Hello', author: AUTHOR_ID } },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(400)
    })

    // ---------------------------------------------------------------------
    // Existing entry type resolution (post-review M2): ContentStore.write
    // preserves an existing entry's on-disk type regardless of what's
    // requested, so validation must resolve the SAME type before writing —
    // otherwise a direct API caller could bypass required-field validation
    // for the entry's real schema, or have a valid payload wrongly rejected.
    // ---------------------------------------------------------------------

    it('validates an existing non-default-type entry against its real type when entryType is omitted', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ existingEntryType: 'settings' })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: {}, // missing required 'siteName' for the settings schema
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(422)
      expect(res.fieldErrors).toEqual([
        { fieldPath: 'siteName', message: 'This field is required' },
      ])
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('accepts a valid payload for an existing non-default-type entry when entryType is omitted', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ existingEntryType: 'settings' })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { siteName: 'My Site' },
      })
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })

    it('shows the validateEntry hook the existing entry type when the request omits it', async () => {
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([{ level: 'error', message: 'settings rule' }])
      ctx.services.config.validateEntry = hook
      const { writeSpy } = await mockStoreOnce({ existingEntryType: 'settings' })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: EXISTING_VERSION,
        data: { siteName: 'My Site' },
      })
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ entryType: 'settings' }))
      expect(res.status).toBe(422)
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('shows the validateEntry hook the default entry type on a create that omits it', async () => {
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([])
      ctx.services.config.validateEntry = hook
      const { writeSpy } = await mockStoreOnce({ exists: false, knownIds: [AUTHOR_ID] })
      const res = await writeContent(ctx, writeReq, writeParams, {
        format: 'json',
        expectedVersion: null,
        data: { title: 'Hello', author: AUTHOR_ID },
      })
      expect(res.ok).toBe(true)
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ entryType: 'post' }))
      // The store writes as the same type the hook was shown.
      expect(writeSpy.mock.calls[0][3]).toBe('post')
    })

    it('refuses a write to an unavailable entry type before the validateEntry hook runs', async () => {
      const ctx = allowedCtx()
      const hook = vi.fn().mockResolvedValue([])
      ctx.services.config.validateEntry = hook
      const { writeSpy } = await mockStoreOnce({
        existingEntryType: 'settings',
        settingsUnavailable: true,
      })
      await expect(
        writeContent(ctx, writeReq, writeParams, {
          format: 'json',
          expectedVersion: EXISTING_VERSION,
          data: { siteName: 'My Site' },
        }),
      ).rejects.toBeInstanceOf(SchemaUnavailableError)
      expect(hook).not.toHaveBeenCalled()
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('rejects a conflicting entryType param against an existing entry with 409', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ existingEntryType: 'settings' })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'post' },
        { format: 'json', data: { siteName: 'My Site' } },
      )
      expect(res.ok).toBe(false)
      expect(res.status).toBe(409)
      expect(res.error).toContain('settings')
      expect(res.error).toContain('post')
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('does not conflict when entryType matches the existing entry (editor path unchanged)', async () => {
      const ctx = allowedCtx()
      const { writeSpy } = await mockStoreOnce({ existingEntryType: 'settings' })
      const res = await writeContent(
        ctx,
        writeReq,
        { ...writeParams, entryType: 'settings' },
        { format: 'json', expectedVersion: EXISTING_VERSION, data: { siteName: 'My Site' } },
      )
      expect(res.ok).toBe(true)
      expect(writeSpy).toHaveBeenCalled()
    })
  })
})

/**
 * `validateEntryData` iterates the schema, so nothing ever reported the inverse: a key in the
 * data with no schema counterpart. Renaming or reshaping a field left the old key on disk
 * forever — the editor round-trips the whole record — and the only symptom was a component
 * receiving `undefined`. Adopter request log item 29.
 */
describe('unknown content keys', () => {
  const writeReq = { user: { type: 'authenticated' as const, userId: 'u1', groups: [] } }
  const writeParams = {
    branch: unsafeAsBranchName('feature/x'),
    path: unsafeAsLogicalPath('posts/hello'),
  }

  const storeWithSchema = async (fields: unknown[]) => {
    const { ContentStore } = await import('../content-store')
    vi.mocked(ContentStore).mockImplementationOnce(function () {
      return {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: {
            logicalPath: 'content/posts',
            type: 'collection',
            entries: [{ name: 'post', format: 'json', schema: fields }],
          },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
        write: vi.fn().mockResolvedValue({ collection: 'posts', format: 'json', data: {} }),
        idIndex: vi.fn().mockResolvedValue({ findById: vi.fn().mockReturnValue(null) }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue('post'),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
        resolveReferences: vi.fn(async (data: unknown) => data),
        resolveCollectionItem: vi.fn().mockReturnValue(undefined),
      } as never
    })
  }

  it('warns about a stale key but still saves', async () => {
    await storeWithSchema([{ name: 'title', type: 'string' }])
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data: { title: 'hi', subtitle: 'renamed away three releases ago' },
    })

    expect(res.ok).toBe(true)
    expect(res.status).toBe(200)
    // ONE warning naming the keys, not one warning per key: the editor renders them all into a
    // single non-auto-closing notification.
    expect(res.data?.validationWarnings).toHaveLength(1)
    expect(res.data?.validationWarnings?.[0].level).toBe('warning')
    expect(res.data?.validationWarnings?.[0].message).toContain('subtitle')
    expect(res.data?.validationWarnings?.[0].message).toContain('schema')
    expect(res.data?.validationWarnings?.[0].message).toContain('One field is')
  })

  it('names every stale key in one warning rather than repeating itself', async () => {
    await storeWithSchema([{ name: 'title', type: 'string' }])
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data: { title: 'hi', alpha: 1, beta: 2, gamma: 3 },
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings).toHaveLength(1)
    const message = res.data?.validationWarnings?.[0].message ?? ''
    expect(message).toContain('alpha')
    expect(message).toContain('beta')
    expect(message).toContain('gamma')
    expect(message).toContain('3 fields are')
    // The explanatory sentence appears once, not once per key.
    expect(message.split('nothing').length - 1).toBe(1)
  })

  it('summarises the tail when a schema-wide rename leaves many stale keys', async () => {
    await storeWithSchema([{ name: 'title', type: 'string' }])
    const data: Record<string, unknown> = { title: 'hi' }
    for (let i = 0; i < 25; i++) data[`stale${i}`] = i
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data,
    })

    expect(res.ok).toBe(true)
    const message = res.data?.validationWarnings?.[0].message ?? ''
    expect(message).toContain('25 fields are')
    expect(message).toContain('(and 15 more)')
    expect(message).not.toContain('stale24')
  })

  it('reports a nested stale key with its full path', async () => {
    await storeWithSchema([
      { name: 'hero', type: 'object', fields: [{ name: 'headline', type: 'string' }] },
    ])
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data: { hero: { headline: 'Hi', kicker: 'stale' } },
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings?.[0].message).toContain('hero.kicker')
  })

  it('says nothing when every key matches the schema', async () => {
    await storeWithSchema([{ name: 'title', type: 'string' }])
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data: { title: 'hi' },
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings).toBeUndefined()
  })

  it('does not mistake a resolved reference for a set of unknown keys', async () => {
    // Reads resolve references by default, so the editor posts back
    // `{ ...target data, id, slug, collection, urlPath }` for a reference field. Two independent
    // reasons this is clean, and this pins the end-to-end result rather than either one: the scan
    // runs on the normalized (id-string) shape, AND a schema-driven walk never descends into a
    // reference value in the first place.
    const { ContentStore } = await import('../content-store')
    vi.mocked(ContentStore).mockImplementationOnce(function () {
      return {
        resolvePath: vi.fn().mockReturnValue({
          schemaItem: {
            logicalPath: 'content/posts',
            type: 'collection',
            entries: [
              {
                name: 'post',
                format: 'json',
                schema: [{ name: 'author', type: 'reference', collections: ['authors'] }],
              },
            ],
          },
          slug: 'hello',
        }),
        resolveDocumentPath: vi.fn().mockReturnValue({ relativePath: 'content/posts/hello' }),
        write: vi.fn().mockResolvedValue({ collection: 'posts', format: 'json', data: {} }),
        idIndex: vi.fn().mockResolvedValue({
          findById: vi.fn().mockReturnValue({
            type: 'entry',
            relativePath: 'content/authors/author.jane.5NVkkrB1MJUv.json',
            collection: 'content/authors',
            slug: 'jane',
          }),
        }),
        documentExists: vi.fn().mockResolvedValue(true),
        getExistingEntryType: vi.fn().mockResolvedValue('post'),
        countEntriesOfType: vi.fn().mockResolvedValue(0),
        resolveReferences: vi.fn(async (data: unknown) => data),
        resolveCollectionItem: vi.fn().mockReturnValue({ logicalPath: 'content/authors' }),
      } as never
    })
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data: {
        author: {
          id: '5NVkkrB1MJUv',
          slug: 'jane',
          collection: 'content/authors',
          urlPath: '/authors/jane',
          name: 'Jane',
        },
      },
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings).toBeUndefined()
  })

  it('keeps the adopter hook’s own warnings alongside its findings', async () => {
    await storeWithSchema([{ name: 'title', type: 'string' }])
    const ctx = allowedCtx()
    ctx.services.config.validateEntry = () => [{ level: 'warning', message: 'Hook says hi' }]

    const res = await writeContent(ctx, writeReq, writeParams, {
      format: 'json',
      expectedVersion: EXISTING_VERSION,
      data: { title: 'hi', subtitle: 'stale' },
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings?.map((issue) => issue.message)).toEqual([
      expect.stringContaining('subtitle'),
      'Hook says hi',
    ])
  })
})

/**
 * A broken `entry:ID` link in body/markdown content used to come back as a separate
 * `entryLinkWarnings` field on the write response with zero consumers anywhere in the editor
 * (useEntryManager.ts only ever rendered `validationWarnings`) -- so this was the one save-time
 * warning that was silently discarded. It is now folded into `validationWarnings` so it reaches
 * the same notification as every other warning.
 */
describe('entry link warnings', () => {
  const writeReq = { user: { type: 'authenticated' as const, userId: 'u1', groups: [] } }
  const writeParams = {
    branch: unsafeAsBranchName('feature/x'),
    path: unsafeAsLogicalPath('posts/hello'),
  }

  it('folds a broken entry link into validationWarnings instead of a separate discarded field', async () => {
    // The default mocked ContentStore's idIndex.findById returns null, i.e. "not found".
    const res = await writeContent(allowedCtx(), writeReq, writeParams, {
      format: 'mdx',
      data: {},
      body: 'See entry:AbCdEfGh1234 for details.',
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings).toEqual([
      expect.objectContaining({
        level: 'warning',
        fieldPath: 'body',
        message: expect.stringContaining('entry:AbCdEfGh1234'),
      }),
    ])
    // The dead channel is gone, not merely unused -- nothing should reintroduce it.
    expect(res.data).not.toHaveProperty('entryLinkWarnings')
  })

  it('appends the broken-link warning alongside other validation warnings rather than replacing them', async () => {
    const ctx = allowedCtx()
    ctx.services.config.validateEntry = () => [{ level: 'warning', message: 'Hook says hi' }]

    const res = await writeContent(ctx, writeReq, writeParams, {
      format: 'mdx',
      data: {},
      body: 'See entry:AbCdEfGh1234 for details.',
    })

    expect(res.ok).toBe(true)
    expect(res.data?.validationWarnings?.map((issue) => issue.message)).toEqual([
      'Hook says hi',
      expect.stringContaining('entry:AbCdEfGh1234'),
    ])
  })
})
