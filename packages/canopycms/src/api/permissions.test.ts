import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ApiContext, ApiRequest } from './types'
import type { PathPermission, CanopyConfig } from '../config'
import type { AuthPlugin } from '../auth/plugin'
import type { UserSearchResult, GroupMetadata, PermissionGroupOption } from '../auth/types'
import { RESERVED_GROUPS, SettingsFileConflictError } from '../authorization'
import {
  createMockApiContext,
  createMockBranchContext,
  createMockGitManager,
  createMockSettingsMutation,
  mockConsole,
} from '../test-utils'

// Mock authorization module (specifically the permissions loader/mutator, plus
// the groups loader that listGroups now reads to merge internal groups into the
// permission picker). `deriveInternalGroups` stays real -- it's pure, and it's
// exactly what the handler runs.
vi.mock('../authorization', async (importOriginal) => {
  const { vi } = await import('vitest')
  const original = await importOriginal<typeof import('../authorization')>()
  return {
    ...original,
    loadPermissionsFile: vi.fn().mockResolvedValue(null),
    mutatePermissionsFile: vi.fn().mockResolvedValue(null),
    loadGroupsFile: vi.fn().mockResolvedValue(null),
  }
})

import { PERMISSION_ROUTES } from './permissions'
import * as authorization from '../authorization'
import { unsafeAsPermissionPath } from '../authorization/test-utils'
import { MAX_USER_METADATA_BATCH } from './users-constants'

// Alias for convenience (tests reference permissionsLoader)
const permissionsLoader = {
  loadPermissionsFile: authorization.loadPermissionsFile,
  mutatePermissionsFile: authorization.mutatePermissionsFile,
}

// Extract handlers for testing
const getPermissions = PERMISSION_ROUTES.get.handler
const updatePermissions = PERMISSION_ROUTES.update.handler
const searchUsers = PERMISSION_ROUTES.searchUsers.handler
const listGroups = PERMISSION_ROUTES.listGroups.handler
const getUserMetadata = PERMISSION_ROUTES.getUserMetadata.handler
const batchGetUserMetadata = PERMISSION_ROUTES.batchGetUserMetadata.handler

describe('permissions API', () => {
  let mockContext: ApiContext
  let mockAuthPlugin: AuthPlugin
  let mockGit: ReturnType<typeof createMockGitManager>

  beforeEach(() => {
    vi.clearAllMocks()
    // clearAllMocks wipes call history but keeps implementations, so restore
    // the "no groups file yet" default -- otherwise a test that makes
    // loadGroupsFile reject leaks that into every test after it.
    vi.mocked(authorization.loadGroupsFile).mockResolvedValue(null)

    mockAuthPlugin = {
      authenticate: vi.fn(),
      searchUsers: vi.fn(),
      getUserMetadata: vi.fn(),
      getGroupMetadata: vi.fn(),
      listGroups: vi.fn(),
    }

    mockGit = createMockGitManager()

    const mockConfig: Partial<CanopyConfig> = {
      defaultBaseBranch: 'main',
      mode: 'dev',
      gitBotAuthorName: 'Test Bot',
      gitBotAuthorEmail: 'bot@test.com',
    }

    mockContext = createMockApiContext({
      services: {
        config: mockConfig as CanopyConfig,
        createGitManagerFor: vi.fn(() => mockGit) as any,
      },
      authPlugin: mockAuthPlugin,
    })
  })

  describe('getPermissions', () => {
    it('returns permissions and version for admin user', async () => {
      const mockPermissions: PathPermission[] = [
        { path: unsafeAsPermissionPath('content/admin/**'), edit: {} },
        {
          path: unsafeAsPermissionPath('content/public/**'),
          edit: { allowedUsers: ['user-1'] },
        },
      ]

      mockContext.getBranchContext = vi.fn().mockResolvedValue(
        createMockBranchContext({
          branchName: 'main',
          createdBy: 'admin-1',
          access: { allowedUsers: [], allowedGroups: [] },
          baseRoot: '/test/repo',
          branchRoot: '/test/repo',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        }),
      )

      vi.mocked(permissionsLoader.loadPermissionsFile).mockResolvedValue({
        version: 3,
        updatedAt: '2024-01-01T00:00:00Z',
        updatedBy: 'admin-1',
        pathPermissions: mockPermissions,
      })

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getPermissions(mockContext, req)

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(result.data?.permissions).toEqual(mockPermissions)
      expect(result.data?.version).toBe(3)
    })

    it('returns version 0 when no permissions file exists yet', async () => {
      mockContext.getBranchContext = vi.fn().mockResolvedValue(
        createMockBranchContext({
          branchName: 'main',
          createdBy: 'admin-1',
          baseRoot: '/test/repo',
          branchRoot: '/test/repo',
        }),
      )
      vi.mocked(permissionsLoader.loadPermissionsFile).mockResolvedValue(null)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getPermissions(mockContext, req)

      expect(result.ok).toBe(true)
      expect(result.data?.permissions).toEqual([])
      expect(result.data?.version).toBe(0)
    })

    it('denies access for non-admin users', async () => {
      const req: ApiRequest<undefined> = {
        user: { type: 'authenticated', userId: 'user-1', groups: [] },
      }

      const result = await getPermissions(mockContext, req)

      expect(result.ok).toBe(false)
      expect(result.status).toBe(403)
      expect(result.error).toBe('Admin access required')
    })
  })

  describe('updatePermissions', () => {
    it('updates permissions for admin user', async () => {
      const newPermissions: PathPermission[] = [
        {
          path: unsafeAsPermissionPath('content/updated/**'),
          edit: { allowedGroups: ['new-group'] },
        },
      ]

      const settingsMutation = createMockSettingsMutation({ currentFile: null })
      vi.mocked(permissionsLoader.mutatePermissionsFile).mockImplementation(
        settingsMutation.impl as typeof authorization.mutatePermissionsFile,
      )

      mockContext.getBranchContext = vi.fn().mockResolvedValue(
        createMockBranchContext({
          branchName: 'main',
          createdBy: 'admin-1',
          access: { allowedUsers: [], allowedGroups: [] },
          baseRoot: '/test/repo',
          branchRoot: '/test/repo',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        }),
      )

      const localMockGit = {
        add: vi.fn(),
        commit: vi.fn(),
        ensureAuthor: vi.fn(),
      }
      mockContext.services.createGitManagerFor = vi.fn().mockReturnValue(localMockGit)

      const req: ApiRequest = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await updatePermissions(mockContext, req, {
        permissions: newPermissions,
      })

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(settingsMutation.getPayload()).toMatchObject({
        updatedBy: 'admin-1',
        pathPermissions: newPermissions,
      })

      // In dev mode (default), no git operations are performed
      expect(mockContext.services.commitFiles).not.toHaveBeenCalled()
    })

    describe('a rule that cannot be saved', () => {
      const admin: ApiRequest = {
        user: { type: 'authenticated', userId: 'admin-1', groups: [RESERVED_GROUPS.ADMINS] },
      }
      const rule = (path: string): PathPermission => ({
        path: unsafeAsPermissionPath(path),
        edit: { allowedGroups: ['g'] },
      })
      const save = async (stored: PathPermission[], permissions: PathPermission[]) => {
        const settingsMutation = createMockSettingsMutation({
          currentFile: { version: 1, pathPermissions: stored },
        })
        vi.mocked(permissionsLoader.mutatePermissionsFile).mockImplementation(
          settingsMutation.impl as unknown as typeof authorization.mutatePermissionsFile,
        )
        mockContext.getBranchContext = vi
          .fn()
          .mockResolvedValue(createMockBranchContext({ branchName: 'main' }))
        const result = await updatePermissions(mockContext, admin, { permissions })
        return { result, saved: settingsMutation.getPayload() }
      }

      it('is refused by name, and nothing is saved', async () => {
        const { result, saved } = await save(
          [rule('content/docs/**')],
          [rule('content/docs/**'), rule('content/{hr,legal}/**')],
        )
        expect(result).toMatchObject({ ok: false, status: 400 })
        expect(result.error).toContain('"content/{hr,legal}/**"')
        expect(result.error).toContain('Add one rule for each path')
        expect(saved).toBeNull()
      })

      it('does not block a save when it is stored already', async () => {
        const permissions = [rule('content/{hr,legal}/**'), rule('content/docs/**')]
        const { result, saved } = await save([rule('content/{hr,legal}/**')], permissions)
        expect(result.ok).toBe(true)
        expect(saved).toMatchObject({ pathPermissions: permissions })
      })

      it('is refused when only a different stored rule has the same problem', async () => {
        const { result } = await save(
          [rule('content/{hr,legal}/**')],
          [rule('content/{hr,legal}/**'), rule('content/{hr,finance}/**')],
        )
        expect(result).toMatchObject({ ok: false, status: 400 })
        expect(result.error).toContain('finance')
      })
    })

    it('denies access for non-admin users', async () => {
      const req: ApiRequest = {
        user: { type: 'authenticated', userId: 'user-1', groups: [] },
      }

      const result = await updatePermissions(mockContext, req, {
        permissions: [],
      })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(403)
      expect(result.error).toBe('Admin access required')
    })

    it('surfaces a non-200 failure when the settings commit is saved but not pushed (API-H1)', async () => {
      // The "committed but not pushed" path warns by design; swallow (and
      // assert) it so it doesn't clutter the test reporter.
      const consoleSpy = mockConsole()
      const settingsMutation = createMockSettingsMutation({ currentFile: null })
      vi.mocked(permissionsLoader.mutatePermissionsFile).mockImplementation(
        settingsMutation.impl as typeof authorization.mutatePermissionsFile,
      )

      mockContext.getBranchContext = vi.fn().mockResolvedValue(
        createMockBranchContext({
          branchName: 'main',
          createdBy: 'admin-1',
          access: { allowedUsers: [], allowedGroups: [] },
          baseRoot: '/test/repo',
          branchRoot: '/test/repo',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        }),
      )
      mockContext.services.commitToSettingsBranch = vi.fn().mockResolvedValue({
        committed: true,
        pushed: false,
        error: 'network unreachable',
      })

      const req: ApiRequest = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await updatePermissions(mockContext, req, { permissions: [] })

      // permissions.json was written, but the client must be told the push
      // failed - it is NOT durably persisted and could be lost on redeploy.
      expect(result.ok).toBe(false)
      expect(result.status).toBe(502)
      expect(result.error).toContain('network unreachable')
      // The bot authors settings commits, so the trailer, not the author, names the actor.
      expect(mockContext.services.commitToSettingsBranch).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Update permissions\n\nEdited-by: admin-1' }),
      )
      expect(consoleSpy).toHaveWarned('committed but not pushed')
      consoleSpy.restore()
    })

    it('requires permissions array in body', async () => {
      // Type as Partial to test runtime validation
      const req: ApiRequest = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await updatePermissions(mockContext, req, {} as any)

      expect(result.ok).toBe(false)
      expect(result.status).toBe(400)
      expect(result.error).toBe('permissions array required')
    })
  })

  describe('searchUsers', () => {
    it('searches users for admin', async () => {
      const mockUsers: UserSearchResult[] = [
        { id: 'user-1', name: 'Alice', email: 'alice@example.com' },
        { id: 'user-2', name: 'Bob', email: 'bob@example.com' },
      ]

      vi.mocked(mockAuthPlugin.searchUsers).mockResolvedValue(mockUsers)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
        query: { q: 'alice' },
      }

      const result = await searchUsers(mockContext, req, { q: 'alice' })

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      if (result.ok && result.data) {
        expect((result.data as { users: UserSearchResult[] }).users).toEqual(mockUsers)
      }
      expect(mockAuthPlugin.searchUsers).toHaveBeenCalledWith('alice', undefined)
    })

    it('searches users for reviewer', async () => {
      const mockUsers: UserSearchResult[] = []
      vi.mocked(mockAuthPlugin.searchUsers).mockResolvedValue(mockUsers)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'reviewer-1',
          groups: [RESERVED_GROUPS.REVIEWERS],
        },
        query: { q: 'test', limit: '5' },
      }

      const result = await searchUsers(mockContext, req, {
        q: 'test',
        limit: 5,
      })

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(mockAuthPlugin.searchUsers).toHaveBeenCalledWith('test', 5)
    })

    it('denies access for regular users', async () => {
      const req: ApiRequest<undefined> = {
        user: { type: 'authenticated', userId: 'user-1', groups: [] },
        query: { q: 'test' },
      }

      const result = await searchUsers(mockContext, req, { q: 'test' })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(403)
      expect(result.error).toBe('Privileged access required')
    })

    it('returns error when auth plugin not configured', async () => {
      mockContext.authPlugin = undefined

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
        query: { q: 'test' },
      }

      const result = await searchUsers(mockContext, req, { q: 'test' })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(501)
      expect(result.error).toBe('Auth plugin not configured')
    })

    it('handles search errors gracefully', async () => {
      vi.mocked(mockAuthPlugin.searchUsers).mockRejectedValue(new Error('API error'))

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
        query: { q: 'test' },
      }

      const result = await searchUsers(mockContext, req, { q: 'test' })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(500)
      expect(result.error).toBe('API error')
    })

    it('validates that q parameter is required', () => {
      // Test that the endpoint has proper validation schema
      const endpoint = PERMISSION_ROUTES.searchUsers

      // Validate with missing 'q' parameter
      const validationResult = endpoint.validate({ params: {} })

      expect(validationResult.ok).toBe(false)
      if (!validationResult.ok) {
        expect(validationResult.error).toContain('q')
      }
    })

    it('rejects a non-numeric limit instead of silently becoming NaN (API-M2)', () => {
      const endpoint = PERMISSION_ROUTES.searchUsers

      const validationResult = endpoint.validate({ params: { q: 'test', limit: 'not-a-number' } })

      expect(validationResult.ok).toBe(false)
    })
  })

  describe('listGroups', () => {
    /** Read the picker options off a listGroups result. */
    const optionsOf = (result: Awaited<ReturnType<typeof listGroups>>): PermissionGroupOption[] =>
      (result.data as { groups: PermissionGroupOption[] }).groups

    const adminReq: ApiRequest<undefined> = {
      user: {
        type: 'authenticated',
        userId: 'admin-1',
        groups: [RESERVED_GROUPS.ADMINS],
      },
    }

    it('lists groups for admin, tagging the auth provider’s groups as external', async () => {
      const mockGroups: GroupMetadata[] = [
        { id: 'group-1', name: 'Engineering', memberCount: 10 },
        { id: 'group-2', name: 'Marketing', memberCount: 5 },
      ]

      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue(mockGroups)

      const result = await listGroups(mockContext, adminReq)

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(optionsOf(result)).toEqual(
        expect.arrayContaining([
          { id: 'group-1', name: 'Engineering', memberCount: 10, source: 'external' },
          { id: 'group-2', name: 'Marketing', memberCount: 5, source: 'external' },
        ]),
      )
      expect(mockAuthPlugin.listGroups).toHaveBeenCalled()
    })

    it('merges internal groups from groups.json alongside the external ones', async () => {
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue([
        { id: 'group-1', name: 'Engineering' },
      ])
      vi.mocked(authorization.loadGroupsFile).mockResolvedValue({
        version: 3,
        updatedAt: '2024-01-01T00:00:00.000Z',
        updatedBy: 'admin-1',
        groups: [{ id: 'docs-team', name: 'Docs Team', description: 'Docs', members: ['u1'] }],
      } as never)

      const result = await listGroups(mockContext, adminReq)

      expect(optionsOf(result)).toEqual(
        expect.arrayContaining([
          { id: 'docs-team', name: 'Docs Team', description: 'Docs', source: 'internal' },
          { id: 'group-1', name: 'Engineering', source: 'external' },
        ]),
      )
    })

    it('orders internal options ahead of external ones', async () => {
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue([
        { id: 'group-1', name: 'Engineering' },
      ])
      vi.mocked(authorization.loadGroupsFile).mockResolvedValue(null)

      const sources = optionsOf(await listGroups(mockContext, adminReq)).map((g) => g.source)

      // deriveInternalGroups synthesizes Admins/Reviewers when the file is
      // absent, so the internal block is never empty.
      expect(sources.indexOf('external')).toBeGreaterThan(sources.lastIndexOf('internal'))
    })

    it('never leaks internal group membership (endpoint is privileged, not admin-only)', async () => {
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue([])
      vi.mocked(authorization.loadGroupsFile).mockResolvedValue({
        version: 1,
        updatedAt: '2024-01-01T00:00:00.000Z',
        updatedBy: 'admin-1',
        groups: [{ id: 'docs-team', name: 'Docs Team', members: ['u1', 'u2', 'u3'] }],
      } as never)

      for (const option of optionsOf(await listGroups(mockContext, adminReq))) {
        expect(option).not.toHaveProperty('members')
        expect(option).not.toHaveProperty('memberCount')
      }
    })

    it('collapses an internal/external ID collision into one option marked as both', async () => {
      // The two ID spaces are not namespaced against each other, and
      // checkPathPermission matches a single flattened user.groups list by ID
      // string -- so a shared ID is ONE permission target, not two. But the
      // grant reaches BOTH memberships, so the option must not be labelled
      // merely 'internal': that would understate its blast radius to the admin
      // making the grant.
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue([
        { id: 'docs-team', name: 'Provider Docs Team', memberCount: 99 },
      ])
      vi.mocked(authorization.loadGroupsFile).mockResolvedValue({
        version: 1,
        updatedAt: '2024-01-01T00:00:00.000Z',
        updatedBy: 'admin-1',
        groups: [{ id: 'docs-team', name: 'Docs Team', members: ['u1'] }],
      } as never)

      const matching = optionsOf(await listGroups(mockContext, adminReq)).filter(
        (g) => g.id === 'docs-team',
      )

      expect(matching).toEqual([{ id: 'docs-team', name: 'Docs Team', source: 'both' }])
    })

    it('leaves a non-colliding internal group tagged internal', async () => {
      // Guards the collision marking above from over-firing.
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue([
        { id: 'group-1', name: 'Engineering' },
      ])
      vi.mocked(authorization.loadGroupsFile).mockResolvedValue({
        version: 1,
        updatedAt: '2024-01-01T00:00:00.000Z',
        updatedBy: 'admin-1',
        groups: [{ id: 'docs-team', name: 'Docs Team', members: ['u1'] }],
      } as never)

      const options = optionsOf(await listGroups(mockContext, adminReq))

      expect(options.find((g) => g.id === 'docs-team')?.source).toBe('internal')
      expect(options.find((g) => g.id === 'group-1')?.source).toBe('external')
    })

    it('fails loudly when groups.json cannot be read rather than serving a partial list', async () => {
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue([
        { id: 'group-1', name: 'Engineering' },
      ])
      vi.mocked(authorization.loadGroupsFile).mockRejectedValue(new Error('EIO: disk on fire'))

      const result = await listGroups(mockContext, adminReq)

      // Degrading to external-only here would silently reproduce the very bug
      // the merge exists to fix, so this must surface as an error.
      expect(result.ok).toBe(false)
      expect(result.status).toBe(500)
    })

    it('lists groups for reviewer', async () => {
      const mockGroups: GroupMetadata[] = []
      vi.mocked(mockAuthPlugin.listGroups).mockResolvedValue(mockGroups)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'reviewer-1',
          groups: [RESERVED_GROUPS.REVIEWERS],
        },
      }

      const result = await listGroups(mockContext, req)

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
    })

    it('denies access for regular users', async () => {
      const req: ApiRequest<undefined> = {
        user: { type: 'authenticated', userId: 'user-1', groups: [] },
      }

      const result = await listGroups(mockContext, req)

      expect(result.ok).toBe(false)
      expect(result.status).toBe(403)
      expect(result.error).toBe('Privileged access required')
    })

    it('returns error when auth plugin not configured', async () => {
      mockContext.authPlugin = undefined

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await listGroups(mockContext, req)

      expect(result.ok).toBe(false)
      expect(result.status).toBe(501)
      expect(result.error).toBe('Auth plugin not configured')
    })

    it('handles list errors gracefully', async () => {
      vi.mocked(mockAuthPlugin.listGroups).mockRejectedValue(new Error('Network error'))

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await listGroups(mockContext, req)

      expect(result.ok).toBe(false)
      expect(result.status).toBe(500)
      expect(result.error).toBe('Network error')
    })
  })

  describe('getUserMetadata', () => {
    it('gets user metadata for admin', async () => {
      const mockUser: UserSearchResult = {
        id: 'user-1',
        name: 'Alice Smith',
        email: 'alice@example.com',
        avatarUrl: 'https://example.com/avatar.jpg',
      }

      vi.mocked(mockAuthPlugin.getUserMetadata).mockResolvedValue(mockUser)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getUserMetadata(mockContext, req, {
        userId: 'user-1',
      })

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      if (result.ok && result.data) {
        expect((result.data as { user: UserSearchResult }).user).toEqual(mockUser)
      }
      expect(mockAuthPlugin.getUserMetadata).toHaveBeenCalledWith('user-1')
    })

    it('gets user metadata for reviewer', async () => {
      const mockUser: UserSearchResult = {
        id: 'user-2',
        name: 'Bob Jones',
        email: 'bob@example.com',
      }

      vi.mocked(mockAuthPlugin.getUserMetadata).mockResolvedValue(mockUser)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'reviewer-1',
          groups: [RESERVED_GROUPS.REVIEWERS],
        },
      }

      const result = await getUserMetadata(mockContext, req, {
        userId: 'user-2',
      })

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(mockAuthPlugin.getUserMetadata).toHaveBeenCalledWith('user-2')
    })

    it('denies access for regular users', async () => {
      const req: ApiRequest<undefined> = {
        user: { type: 'authenticated', userId: 'user-1', groups: [] },
      }

      const result = await getUserMetadata(mockContext, req, {
        userId: 'user-2',
      })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(403)
      expect(result.error).toBe('Privileged access required')
      expect(mockAuthPlugin.getUserMetadata).not.toHaveBeenCalled()
    })

    it('returns error when auth plugin not configured', async () => {
      mockContext.authPlugin = undefined

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getUserMetadata(mockContext, req, {
        userId: 'user-1',
      })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(501)
      expect(result.error).toBe('Auth plugin not configured')
    })

    it('handles errors gracefully', async () => {
      vi.mocked(mockAuthPlugin.getUserMetadata).mockRejectedValue(new Error('Database error'))

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getUserMetadata(mockContext, req, {
        userId: 'user-1',
      })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(500)
      expect(result.error).toBe('Database error')
    })

    it('returns null for non-existent user', async () => {
      vi.mocked(mockAuthPlugin.getUserMetadata).mockResolvedValue(null)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getUserMetadata(mockContext, req, {
        userId: 'non-existent',
      })

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      if (result.ok && result.data) {
        expect((result.data as { user: UserSearchResult | null }).user).toBeNull()
      }
      expect(mockAuthPlugin.getUserMetadata).toHaveBeenCalledWith('non-existent')
    })
  })

  describe('batchGetUserMetadata', () => {
    const admin: ApiRequest<undefined> = {
      user: { type: 'authenticated', userId: 'admin-1', groups: [RESERVED_GROUPS.ADMINS] },
    }
    const userFor = (id: string): UserSearchResult => ({
      id,
      name: `Name ${id}`,
      email: `${id}@x.test`,
    })

    it('answers from getUsersMetadata in one plugin call, omitting unknown ids', async () => {
      mockAuthPlugin.getUsersMetadata = vi.fn(async (ids: string[]) =>
        ids.filter((id) => id !== 'ghost').map(userFor),
      )

      const result = await batchGetUserMetadata(mockContext, admin, {
        userIds: ['a', 'b', 'ghost', 'a'],
      })

      expect(result).toMatchObject({ ok: true, status: 200 })
      expect(result.ok && result.data?.users).toEqual([userFor('a'), userFor('b')])
      expect(mockAuthPlugin.getUsersMetadata).toHaveBeenCalledTimes(1)
      expect(mockAuthPlugin.getUsersMetadata).toHaveBeenCalledWith(['a', 'b', 'ghost'])
      expect(mockAuthPlugin.getUserMetadata).not.toHaveBeenCalled()
    })

    it('falls back to single lookups when the plugin has no getUsersMetadata', async () => {
      vi.mocked(mockAuthPlugin.getUserMetadata).mockImplementation(async (id) =>
        id === 'ghost' ? null : userFor(id),
      )

      const result = await batchGetUserMetadata(mockContext, admin, { userIds: ['a', 'ghost'] })

      expect(result.ok && result.data?.users).toEqual([userFor('a')])
      expect(mockAuthPlugin.getUserMetadata).toHaveBeenCalledTimes(2)
    })

    it('allows reviewers and denies regular users, as getUserMetadata does', async () => {
      vi.mocked(mockAuthPlugin.getUserMetadata).mockResolvedValue(null)
      const reviewer: ApiRequest<undefined> = {
        user: { type: 'authenticated', userId: 'r-1', groups: [RESERVED_GROUPS.REVIEWERS] },
      }
      const regular: ApiRequest<undefined> = {
        user: { type: 'authenticated', userId: 'u-1', groups: [] },
      }

      expect((await batchGetUserMetadata(mockContext, reviewer, { userIds: ['a'] })).status).toBe(
        200,
      )
      const denied = await batchGetUserMetadata(mockContext, regular, { userIds: ['b'] })
      expect(denied).toMatchObject({ ok: false, status: 403 })
      expect(mockAuthPlugin.getUserMetadata).not.toHaveBeenCalledWith('b')
    })

    it('returns 501 without an auth plugin and 500 when the provider fails', async () => {
      mockAuthPlugin.getUsersMetadata = vi.fn().mockRejectedValue(new Error('Clerk down'))
      expect(await batchGetUserMetadata(mockContext, admin, { userIds: ['a'] })).toMatchObject({
        ok: false,
        status: 500,
        error: 'Clerk down',
      })

      mockContext.authPlugin = undefined
      expect(await batchGetUserMetadata(mockContext, admin, { userIds: ['a'] })).toMatchObject({
        ok: false,
        status: 501,
      })
    })

    it('validates the id list: non-empty, capped, and each id a bounded non-empty string', () => {
      const validate = (userIds: unknown) =>
        PERMISSION_ROUTES.batchGetUserMetadata.validate({ body: { userIds } }).ok
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `user-${i}`)

      expect(validate(ids(MAX_USER_METADATA_BATCH))).toBe(true)
      expect(validate(ids(MAX_USER_METADATA_BATCH + 1))).toBe(false)
      expect(validate([])).toBe(false)
      expect(validate([''])).toBe(false)
      expect(validate(['x'.repeat(257)])).toBe(false)
      expect(validate([42])).toBe(false)
      expect(validate('user-1')).toBe(false)
    })
  })

  describe('settings branch auto-creation', () => {
    it('should auto-create settings branch in prod mode when it does not exist', async () => {
      // Note: In prod and dev modes, settings use a separate settings branch
      // In dev mode, settings use the main branch

      // Create a new context with prod mode
      const prodConfig: Partial<CanopyConfig> = {
        defaultBaseBranch: 'main',
        mode: 'prod',
        settingsBranch: 'canopycms-settings',
        gitBotAuthorName: 'Test Bot',
        gitBotAuthorEmail: 'bot@test.com',
      }

      const prodContext = createMockApiContext({
        services: {
          config: prodConfig as CanopyConfig,
          createGitManagerFor: vi.fn(() => mockGit) as any,
        },
        authPlugin: mockAuthPlugin,
      })

      // Mock getSettingsBranchRoot to simulate settings workspace
      prodContext.services.getSettingsBranchRoot = vi.fn().mockResolvedValue('/test/repo/settings')

      vi.mocked(permissionsLoader.loadPermissionsFile).mockResolvedValue(null)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getPermissions(prodContext, req)

      // Should succeed because getSettingsBranchRoot returns settings path
      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(prodContext.services.getSettingsBranchRoot).toHaveBeenCalled()
    })

    it('should auto-create settings branch in dev mode when it does not exist', async () => {
      // Create a new context with dev mode
      const devConfig: Partial<CanopyConfig> = {
        defaultBaseBranch: 'main',
        mode: 'dev',
        settingsBranch: 'canopycms-settings',
        gitBotAuthorName: 'Test Bot',
        gitBotAuthorEmail: 'bot@test.com',
      }

      const devContext = createMockApiContext({
        services: {
          config: devConfig as CanopyConfig,
          createGitManagerFor: vi.fn(() => mockGit) as any,
        },
        authPlugin: mockAuthPlugin,
      })

      // Mock getSettingsBranchRoot to simulate settings workspace
      devContext.services.getSettingsBranchRoot = vi
        .fn()
        .mockResolvedValue('/test/repo/.canopy-dev/settings')

      vi.mocked(permissionsLoader.loadPermissionsFile).mockResolvedValue(null)

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await getPermissions(devContext, req)

      // Should succeed because getSettingsBranchRoot returns settings path
      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(devContext.services.getSettingsBranchRoot).toHaveBeenCalled()
    })
  })

  describe('optimistic locking with expectedContentVersion', () => {
    it('returns 409 when expectedContentVersion does not match the current version', async () => {
      // The mutator sees the file's real version (5) and throws
      // SettingsVersionConflictError when it doesn't match the client's
      // expectedContentVersion (3) — exactly like the real
      // mutatePermissionsFile-backed handler does.
      const settingsMutation = createMockSettingsMutation({
        currentFile: {
          version: 5,
          updatedAt: '2024-01-01T00:00:00Z',
          updatedBy: 'other-admin',
          pathPermissions: [],
        },
      })
      vi.mocked(permissionsLoader.mutatePermissionsFile).mockImplementation(
        settingsMutation.impl as typeof authorization.mutatePermissionsFile,
      )

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const body = {
        permissions: [],
        expectedContentVersion: 3, // Client thinks version is 3, but it's actually 5
      }

      const result = await updatePermissions(mockContext, req, body)

      expect(result.ok).toBe(false)
      expect(result.status).toBe(409)
      expect(result.error).toBe(
        'Permissions were modified by another user. Please reload and try again.',
      )
      expect(result.code).toBe('SETTINGS_CHANGED')
      // The version mismatch is detected inside the mutator BEFORE any
      // payload is computed for a write.
      expect(settingsMutation.getPayload()).toBeNull()
    })

    it('succeeds when expectedContentVersion matches the current version', async () => {
      const settingsMutation = createMockSettingsMutation({
        currentFile: {
          version: 5,
          updatedAt: '2024-01-01T00:00:00Z',
          updatedBy: 'admin-1',
          pathPermissions: [],
        },
      })
      vi.mocked(permissionsLoader.mutatePermissionsFile).mockImplementation(
        settingsMutation.impl as typeof authorization.mutatePermissionsFile,
      )

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const body = {
        permissions: [],
        expectedContentVersion: 5, // Matches current version
      }

      const result = await updatePermissions(mockContext, req, body)

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
      expect(settingsMutation.getPayload()).toMatchObject({
        updatedBy: 'admin-1',
        pathPermissions: [],
      })
    })

    it('allows the update when expectedContentVersion is not provided (backward compatible)', async () => {
      const settingsMutation = createMockSettingsMutation({
        currentFile: {
          version: 5,
          updatedAt: '2024-01-01T00:00:00Z',
          updatedBy: 'admin-1',
          pathPermissions: [],
        },
      })
      vi.mocked(permissionsLoader.mutatePermissionsFile).mockImplementation(
        settingsMutation.impl as typeof authorization.mutatePermissionsFile,
      )

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const body = {
        permissions: [],
        // No expectedContentVersion provided
      }

      const result = await updatePermissions(mockContext, req, body)

      expect(result.ok).toBe(true)
      expect(result.status).toBe(200)
    })

    it('returns 409 with a busy message when the file lock is contended', async () => {
      vi.mocked(permissionsLoader.mutatePermissionsFile).mockRejectedValueOnce(
        new SettingsFileConflictError(),
      )

      const req: ApiRequest<undefined> = {
        user: {
          type: 'authenticated',
          userId: 'admin-1',
          groups: [RESERVED_GROUPS.ADMINS],
        },
      }

      const result = await updatePermissions(mockContext, req, { permissions: [] })

      expect(result.ok).toBe(false)
      expect(result.status).toBe(409)
      expect(result.error).toBe('Settings are busy, please try again.')
      expect(result.code).toBeUndefined()
    })
  })
})
