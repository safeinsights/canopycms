import { describe, expect, it, vi } from 'vitest'
import { RESERVED_GROUPS } from '../authorization'
import type { BranchName } from '../paths/types'
import type { BranchContext, BranchStatus } from '../types'
import type { CanopyUser } from '../user'

const mockMetadataUpdate = vi.fn().mockResolvedValue({
  schemaVersion: 1,
  branch: {
    name: 'feature/x',
    status: 'submitted',
    access: {},
    createdBy: 'u1',
    createdAt: 'now',
    updatedAt: 'now',
  },
})

vi.mock('../branch-metadata', () => ({
  BranchMetadataFileManager: vi.fn().mockImplementation(() => ({
    save: mockMetadataUpdate,
  })),
  getBranchMetadataFileManager: vi.fn().mockImplementation(() => ({
    save: mockMetadataUpdate,
  })),
}))

// Spy on canPerformWorkflowAction (delegating to the real implementation) so
// tests can assert the handler threads `{ isProtectedBranch }` through to it,
// without needing to reach the (guard-blocked) protected-branch case itself.
const canPerformWorkflowActionSpy = vi.fn()
vi.mock('../authorization', async (importOriginal) => {
  const original = await importOriginal<typeof import('../authorization')>()
  return {
    ...original,
    canPerformWorkflowAction: (...args: Parameters<typeof original.canPerformWorkflowAction>) => {
      canPerformWorkflowActionSpy(...args)
      return original.canPerformWorkflowAction(...args)
    },
  }
})

// What the sync reports for a submit, where a test needs an outcome the real one can't reach here.
const submitOutcome = vi.hoisted(() => ({ next: null as Record<string, unknown> | null }))
vi.mock('./github-sync', async (importOriginal) => {
  const original = await importOriginal<typeof import('./github-sync')>()
  return {
    ...original,
    syncSubmitPr: async (...args: Parameters<typeof original.syncSubmitPr>) =>
      submitOutcome.next ?? original.syncSubmitPr(...args),
  }
})

import { WORKFLOW_ROUTES } from './branch-status'
import { ContentWriteLockBusyError, UnfinishedRebaseError } from '../utils/content-write-lock'
import { NothingToSubmitError, type CanopyServices } from '../services'
import { createCheckBranchAccess } from '../authorization/branch'
import {
  createMockApiContext,
  createMockBranchContext,
  createMockGitManager,
  mockConsole,
  noCommitsBetweenError,
} from '../test-utils'

// Extract handlers for testing
const getBranchStatus = WORKFLOW_ROUTES.getStatus.handler
const submitBranchForMerge = WORKFLOW_ROUTES.submit.handler

const baseContext = createMockBranchContext({
  branchName: 'feature/x',
  createdBy: 'u1',
})

const makeCtx = (allowed = true) => {
  const mockGit = createMockGitManager()
  mockGit.status.mockResolvedValue({
    files: [{ path: 'content/home.json' } as any],
    ahead: 0,
    behind: 0,
    current: 'feature/x',
  })

  return createMockApiContext({
    branchContext: baseContext,
    allowBranchAccess: allowed,
    services: {
      createGitManagerFor: vi.fn().mockReturnValue(mockGit),
      config: { defaultBranchAccess: 'allow' } as any,
    },
  })
}

describe('branch status api', () => {
  it('gets status', async () => {
    const res = await getBranchStatus(
      makeCtx(),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
    )
    expect(res.ok).toBe(true)
    expect(res.data?.branch.name).toBe('feature/x')
  })

  it('denies submit when access forbidden', async () => {
    // User 'u2' is not the creator (u1) and has no ACL access
    const res = await submitBranchForMerge(
      makeCtx(false),
      { user: { type: 'authenticated', userId: 'u2', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )
    expect(res.status).toBe(403)
  })

  it('answers someone removed from the branch with BRANCH_ACCESS_DENIED', async () => {
    const ctx = createMockApiContext({
      branchContext: {
        ...baseContext,
        branch: {
          ...baseContext.branch,
          access: {
            // Listed, so only the removal keeps u2 out.
            restricted: true,
            allowedUsers: ['u1', 'u2'],
            excluded: { u2: { by: 'u1', at: 'now', byAdmin: false } },
          },
        },
      },
      services: {
        checkBranchAccess: createCheckBranchAccess('allow'),
        config: { defaultBranchAccess: 'allow' } as unknown as CanopyServices['config'],
      },
    })

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u2', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res).toMatchObject({ ok: false, status: 403, code: 'BRANCH_ACCESS_DENIED' })
  })

  it('submits branch when allowed', async () => {
    const res = await submitBranchForMerge(
      makeCtx(true),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )
    expect(res.ok).toBe(true)
    expect(res.data?.branch).toMatchObject({
      status: 'submitted',
      writeBlocked: true,
      submitBlocked: true,
    })
    expect(res.data).not.toHaveProperty('stamped')
  })

  it("answers a submit with the entries it stamped, for the editor's open forms", async () => {
    const ctx = makeCtx(true)
    const stamped = [
      {
        contentId: 'abcdefghijkm',
        fields: { publishedAt: '2026-10-14T00:00:00.000Z' },
        previousVersion: 1,
        version: 2,
      },
    ]
    ctx.services.submitBranch = vi
      .fn()
      .mockResolvedValue({ changedPaths: ['a.md'], editors: [], stamped })

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(true)
    expect(res.data?.stamped).toEqual(stamped)
  })

  it('rejects submit on the base branch (protected -- submittableBranch guard, prod)', async () => {
    const baseBranchContext = createMockBranchContext({ branchName: 'main', createdBy: 'u1' })
    const ctx = createMockApiContext({
      branchContext: baseBranchContext,
      allowBranchAccess: true,
      services: {
        config: { defaultBranchAccess: 'allow', mode: 'prod', defaultBaseBranch: 'main' } as any,
      },
    })

    // WORKFLOW_ROUTES.submit.handler is the guard-wrapped handler (guards:
    // ['branch', 'submittableBranch']) -- this exercises the guard, not just
    // the raw handler.
    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'main' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe(403)
    expect(res.error).toBe(
      'The base branch cannot be submitted for review. Create a branch and submit that instead.',
    )
  })

  it('rejects submit on the base branch in dev too (submit blocked in both modes)', async () => {
    const baseBranchContext = createMockBranchContext({ branchName: 'main', createdBy: 'u1' })
    const ctx = createMockApiContext({
      branchContext: baseBranchContext,
      allowBranchAccess: true,
      services: {
        config: { defaultBranchAccess: 'allow', mode: 'dev', defaultBaseBranch: 'main' } as any,
      },
    })

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'main' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe(403)
  })

  it('passes isProtectedBranch into canPerformWorkflowAction', async () => {
    // The 'submittableBranch' guard already refuses the protected base branch
    // outright, so the handler only ever runs with isProtectedBranch: false
    // in practice -- this asserts the handler computes and threads it through
    // (defense-in-depth); authorization/__tests__/branch.test.ts covers the
    // isProtectedBranch: true effect on canPerformWorkflowAction directly.
    canPerformWorkflowActionSpy.mockClear()

    const res = await submitBranchForMerge(
      makeCtx(true),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(true)
    expect(canPerformWorkflowActionSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { isProtectedBranch: false },
    )
  })

  it('refuses a branch rewritten on GitHub before committing anything', async () => {
    const ctx = createMockApiContext({
      branchContext: {
        ...baseContext,
        branch: { ...baseContext.branch, rewrittenOnGitHub: 'a'.repeat(40) },
      },
      allowBranchAccess: true,
      services: { config: { defaultBranchAccess: 'allow' } as any },
    })
    ctx.services.submitBranch = vi.fn()

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.status).toBe(409)
    expect(res.error).toContain('"feature/x"')
    expect(res.error).toContain('Ask an admin')
    expect(ctx.services.submitBranch).not.toHaveBeenCalled()

    const asAdmin = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [RESERVED_GROUPS.ADMINS] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )
    expect(asAdmin.error).toContain('"System health"')
    expect(asAdmin.error).not.toContain('Ask an admin')
  })

  it('clears what held the last submit, as the card reads it at once', async () => {
    mockMetadataUpdate.mockClear()

    await submitBranchForMerge(
      makeCtx(true),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(mockMetadataUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: expect.objectContaining({ pullRequestHold: undefined }),
      }),
    )
  })

  it('clears rebaseFailure on submit (PR-W2 M2)', async () => {
    mockMetadataUpdate.mockClear()

    const res = await submitBranchForMerge(
      makeCtx(true),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(true)
    expect(mockMetadataUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: expect.objectContaining({ rebaseFailure: undefined }),
      }),
    )
  })

  it("clears the last round's review on submit, so the next round starts fresh", async () => {
    mockMetadataUpdate.mockClear()

    const res = await submitBranchForMerge(
      makeCtx(true),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(true)
    const saved = mockMetadataUpdate.mock.calls.at(-1)![0].branch
    expect(saved.status).toBe('submitted')
    expect(saved).toHaveProperty('review', undefined)
  })

  describe('the stored review', () => {
    const review = {
      state: 'changes-requested' as const,
      by: { userId: 'rev1' },
      at: '2026-10-28T14:05:00.000Z',
    }
    const user: CanopyUser = { type: 'authenticated', userId: 'u1', groups: [] }
    const params = { branch: 'feature/x' as BranchName }

    it('is cleared in a save of its own before the PR is written, then in the status save', async () => {
      mockMetadataUpdate.mockClear()
      const ctx = makeCtx(true)
      ctx.getBranchContext = vi.fn().mockResolvedValue({
        ...baseContext,
        branch: { ...baseContext.branch, review },
      })

      const res = await submitBranchForMerge(ctx, { user }, params, undefined)

      expect(res.ok).toBe(true)
      expect(mockMetadataUpdate).toHaveBeenCalledTimes(2)
      expect(mockMetadataUpdate).toHaveBeenNthCalledWith(1, {
        branch: { name: 'feature/x', review: undefined },
      })
      expect(mockMetadataUpdate.mock.calls[1]![0].branch.status).toBe('submitted')
    })

    it('costs no extra save when there is none to clear', async () => {
      mockMetadataUpdate.mockClear()

      const res = await submitBranchForMerge(makeCtx(true), { user }, params, undefined)

      expect(res.ok).toBe(true)
      expect(mockMetadataUpdate).toHaveBeenCalledTimes(1)
      expect(mockMetadataUpdate.mock.calls[0]![0].branch.status).toBe('submitted')
    })
  })

  it('never writes the conflict record, leaving it for the reviewer', async () => {
    mockMetadataUpdate.mockClear()

    const res = await submitBranchForMerge(
      makeCtx(true),
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(true)
    expect(mockMetadataUpdate).toHaveBeenCalled()
    for (const [update] of mockMetadataUpdate.mock.calls) {
      expect(update.branch).not.toHaveProperty('conflictStatus')
      expect(update.branch).not.toHaveProperty('conflictFiles')
    }
  })

  it('sanitizes credentials and absolute paths when the push fails (API-H2)', async () => {
    // The push-failure path logs by design; swallow (and assert) it so the
    // sanitized error doesn't clutter the test reporter.
    const consoleSpy = mockConsole()
    const ctx = makeCtx(true)
    ctx.services.submitBranch = vi
      .fn()
      .mockRejectedValue(
        new Error(
          `push failed to https://x-access-token:ghp_leak123@github.com/org/repo.git ` +
            `from /mnt/efs/workspace/feature-x`,
        ),
      )

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe(500)
    expect(res.error).not.toContain('ghp_leak123')
    expect(res.error).not.toContain('/mnt/efs')
    expect(res.error).toContain('***@github.com')
    expect(consoleSpy).toHaveErrored('Failed to push branch changes')
    consoleSpy.restore()
  })

  it('returns 409 with actionable guidance on a non-fast-forward push rejection', async () => {
    const consoleSpy = mockConsole()
    const ctx = makeCtx(true)
    // Real git push-rejection text (--porcelain form, captured from an actual
    // diverging push between two clones of a shared bare repo -- see
    // utils/git.test.ts for how it was generated), not an invented string.
    ctx.services.submitBranch = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'To /tmp/canopy-test/github.git\n' +
            '!\trefs/heads/feature/x:refs/heads/feature/x\t[rejected] (fetch first)\n' +
            'Done\n' +
            'Pushing to /tmp/canopy-test/github.git\n' +
            "error: failed to push some refs to '/tmp/canopy-test/github.git'\n" +
            'hint: Updates were rejected because the remote contains work that you do not\n' +
            'hint: have locally. This is usually caused by another repository pushing to\n' +
            'hint: the same ref. If you want to integrate the remote changes, use\n' +
            "hint: 'git pull' before pushing again.\n",
        ),
      )

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe(409)
    expect(res.error).toContain('feature/x')
    // Says what is true and what happens next. This push targets the deployment's
    // OWN remote.git, which a foreign deployment cannot reach, and it must never
    // advise a rename: a branch that reaches this point has usually been submitted
    // before, so a rename can orphan an open PR.
    expect(res.error).toContain("commits from GitHub that aren't in the editor")
    expect(res.error).toContain('Your saved changes are safe')
    expect(res.error).toContain('submit again')
    expect(res.error).not.toContain('try again shortly')
    expect(res.error).not.toContain('another CanopyCMS deployment')
    expect(res.error).not.toMatch(/rename/i)
    // No raw git output (branch/ref internals, hint text) leaks to the client.
    expect(res.error).not.toContain('rejected')
    expect(res.error).not.toContain('/tmp/canopy-test')
    expect(res.error).toContain('ask an admin to check "System health"')

    const asAdmin = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [RESERVED_GROUPS.ADMINS] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )
    expect(asAdmin.error).toContain('check "System health"')
    expect(asAdmin.error).not.toContain('ask an admin')
    consoleSpy.restore()
  })

  it('returns a retriable 409 when the branch content-write lock is busy, without stamping it submitted', async () => {
    const consoleSpy = mockConsole()
    const ctx = makeCtx(true)
    mockMetadataUpdate.mockClear()
    ctx.services.submitBranch = vi.fn().mockRejectedValue(new ContentWriteLockBusyError())

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe(409)
    expect(res.error).toContain('feature/x')
    expect(res.error).toMatch(/nothing was submitted/i)
    expect(mockMetadataUpdate).not.toHaveBeenCalled()
    consoleSpy.restore()
  })

  it('does not promise a retry in a moment while a rebase is unfinished', async () => {
    const consoleSpy = mockConsole()
    const ctx = makeCtx(true)
    ctx.services.submitBranch = vi.fn().mockRejectedValue(new UnfinishedRebaseError())

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.status).toBe(409)
    expect(res.error).toBe(
      'This branch is still being updated, so "feature/x" was not submitted. This can take a few minutes; then try again.',
    )
    consoleSpy.restore()
  })

  it('says the outcome is unknown when the lock was lost during the submit', async () => {
    const consoleSpy = mockConsole()
    const ctx = makeCtx(true)
    mockMetadataUpdate.mockClear()
    ctx.services.submitBranch = vi
      .fn()
      .mockRejectedValue(new ContentWriteLockBusyError('lost', 'unknown'))

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.status).toBe(409)
    expect(res.error).toMatch(/may not have completed/i)
    expect(mockMetadataUpdate).not.toHaveBeenCalled()
    consoleSpy.restore()
  })

  it('keeps the existing 500 path for an unrelated (non-rejection) push failure', async () => {
    const consoleSpy = mockConsole()
    const ctx = makeCtx(true)
    ctx.services.submitBranch = vi.fn().mockRejectedValue(new Error('socket hang up'))

    const res = await submitBranchForMerge(
      ctx,
      { user: { type: 'authenticated', userId: 'u1', groups: [] } },
      { branch: 'feature/x' as BranchName },
      undefined,
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe(500)
    expect(res.error).toContain('Failed to push branch changes')
    consoleSpy.restore()
  })

  // ==========================================================================
  // Submit status gate
  // ==========================================================================

  describe('submit status gate', () => {
    // Build a context pinned to an arbitrary workflow status, keeping a handle
    // on the injected services so the tests can assert the submit path was
    // abandoned BEFORE it did any work -- a 400 that still pushed and stamped
    // metadata would be no fix at all.
    const makeStatusCtx = (status: BranchStatus | undefined) => {
      const mockGit = createMockGitManager()
      mockGit.status.mockResolvedValue({
        files: [{ path: 'content/home.json' } as any],
        ahead: 0,
        behind: 0,
        current: 'feature/x',
      })

      // Override branch.status after construction rather than through the
      // helper's option: createMockBranchContext coerces an explicit
      // `undefined` back to 'editing' (`options.status ?? 'editing'`), which
      // would make the fail-closed case below silently untestable.
      const built = createMockBranchContext({ branchName: 'feature/x', createdBy: 'u1' })
      const branchContext = {
        ...built,
        branch: { ...built.branch, status },
      } as BranchContext

      const ctx = createMockApiContext({
        branchContext,
        allowBranchAccess: true,
        services: {
          createGitManagerFor: vi.fn().mockReturnValue(mockGit),
          config: { defaultBranchAccess: 'allow' } as any,
        },
      })
      ctx.services.submitBranch = vi
        .fn()
        .mockResolvedValue({ changedPaths: [], editors: [], stamped: [] })
      return { ctx, mockGit }
    }

    const submitAs = (ctx: ReturnType<typeof makeStatusCtx>['ctx']) =>
      submitBranchForMerge(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] } },
        { branch: 'feature/x' as BranchName },
        undefined,
      )

    it.each([
      [
        'archived',
        "Cannot submit branch with status 'archived'. Only 'editing' branches can be submitted.",
      ],
      [
        'approved',
        "Cannot submit branch with status 'approved'. Only 'editing' branches can be submitted.",
      ],
      [
        'submitted',
        "Cannot submit branch with status 'submitted'. Only 'editing' branches can be submitted.",
      ],
    ] as const)('rejects submit on a %s branch', async (status, expectedError) => {
      mockMetadataUpdate.mockClear()
      const { ctx } = makeStatusCtx(status)

      const res = await submitAs(ctx)

      expect(res.ok).toBe(false)
      expect(res.status).toBe(400)
      expect(res.error).toBe(expectedError)

      // Nothing may have happened: no commit/push, and above all no status
      // re-stamp. Re-submitting an archived (merged) branch previously flipped
      // it back to 'submitted' and fired syncSubmitPr at an already-merged PR.
      expect(ctx.services.submitBranch).not.toHaveBeenCalled()
      expect(mockMetadataUpdate).not.toHaveBeenCalled()
    })

    it('fails closed when the status is unreadable', async () => {
      // A context with no status, which getBranchWriteProtection also refuses
      // writes for. From disk, such a branch.json is refused as corrupt
      // (guards.test.ts, "guards over a corrupt branch.json on disk").
      mockMetadataUpdate.mockClear()
      const { ctx } = makeStatusCtx(undefined)

      const res = await submitAs(ctx)

      expect(res.ok).toBe(false)
      expect(res.status).toBe(400)
      expect(res.error).toContain('no readable workflow status')
      expect(ctx.services.submitBranch).not.toHaveBeenCalled()
      expect(mockMetadataUpdate).not.toHaveBeenCalled()
    })

    it('still allows submit on an editing branch', async () => {
      const { ctx } = makeStatusCtx('editing')

      const res = await submitAs(ctx)

      expect(res.ok).toBe(true)
      expect(ctx.services.submitBranch).toHaveBeenCalled()
    })
  })
  describe('nothing to submit', () => {
    const user: CanopyUser = { type: 'authenticated', userId: 'u1', groups: [] }
    const params = { branch: 'feature/x' as BranchName }

    /** A prod context whose githubService answers createOrUpdatePR with `createOrUpdatePR`. */
    function directCtx(createOrUpdatePR: ReturnType<typeof vi.fn>) {
      const ctx = makeCtx(true)
      ctx.services.config = {
        ...ctx.services.config,
        mode: 'prod',
        defaultBaseBranch: 'main',
      }
      ctx.services.githubService = {
        createOrUpdatePR,
      } as unknown as NonNullable<typeof ctx.services.githubService>
      ctx.services.submitBranch = vi
        .fn()
        .mockResolvedValue({ changedPaths: ['a.md'], editors: [], stamped: [] })
      return ctx
    }

    it('answers 400 with the reason and leaves the branch untouched', async () => {
      const ctx = makeCtx(true)
      mockMetadataUpdate.mockClear()
      ctx.services.submitBranch = vi
        .fn()
        .mockRejectedValue(new NothingToSubmitError('feature/x', 'main'))

      const res = await submitBranchForMerge(ctx, { user }, params, undefined)

      expect(res).toMatchObject({ ok: false, status: 400 })
      expect(res.error).toBe(
        'Nothing to submit yet: "feature/x" has no saved changes compared with "main". Save your edits, then submit.',
      )
      expect(mockMetadataUpdate).not.toHaveBeenCalled()
    })

    it('answers 400 when GitHub finds no commits, recording only that the branch was pushed', async () => {
      const consoleSpy = mockConsole()
      const ctx = directCtx(vi.fn().mockRejectedValue(await noCommitsBetweenError()))
      mockMetadataUpdate.mockClear()

      const res = await submitBranchForMerge(ctx, { user }, params, undefined)

      expect(res).toMatchObject({ ok: false, status: 400 })
      expect(res.error).toMatch(/^Nothing to submit yet: "feature\/x"/)
      expect(mockMetadataUpdate).toHaveBeenCalledTimes(1)
      expect(mockMetadataUpdate).toHaveBeenCalledWith({
        branch: { name: 'feature/x', pushedToGitHubAt: expect.any(String) },
      })
      consoleSpy.restore()
    })

    it('quotes a namespace branch by its short name when GitHub finds no commits', async () => {
      const consoleSpy = mockConsole()
      const ctx = directCtx(vi.fn().mockRejectedValue(await noCommitsBetweenError()))
      ctx.getBranchContext = vi
        .fn()
        .mockResolvedValue(
          createMockBranchContext({ branchName: 'canopycms/prod/spring', createdBy: 'u1' }),
        )

      const res = await submitBranchForMerge(
        ctx,
        { user },
        { branch: 'spring' as BranchName },
        undefined,
      )

      expect(res.error).toBe(
        'Nothing to submit yet: "spring" has no saved changes compared with "main". Save your edits, then submit.',
      )
      consoleSpy.restore()
    })

    it('records the reason when a direct PR call fails otherwise', async () => {
      const consoleSpy = mockConsole()
      const ctx = directCtx(
        vi
          .fn()
          .mockRejectedValue(
            new Error('Bad credentials for https://x-access-token:tok@github.com'),
          ),
      )
      mockMetadataUpdate.mockClear()

      const res = await submitBranchForMerge(ctx, { user }, params, undefined)

      expect(res.ok).toBe(true)
      expect(mockMetadataUpdate).toHaveBeenCalledWith({
        branch: expect.objectContaining({
          status: 'submitted',
          syncStatus: 'sync-failed',
          syncFailureReason: 'Bad credentials for https://***@github.com',
          pushedToGitHubAt: expect.any(String),
        }),
      })
      consoleSpy.restore()
    })

    it('records a submit no task will run as unfinished, naming why, and a later one clears it', async () => {
      mockMetadataUpdate.mockClear()
      submitOutcome.next = {
        syncStatus: 'sync-failed',
        syncFailureReason: 'not queued',
        submitNotQueued: true,
      }
      await submitBranchForMerge(makeCtx(true), { user }, params, undefined)
      submitOutcome.next = null

      expect(mockMetadataUpdate.mock.calls[0]?.[0].branch).toMatchObject({
        status: 'submitted',
        syncStatus: 'sync-failed',
        syncFailureReason: 'not queued',
        submitUnfinished: true,
        submitNotQueued: true,
      })

      mockMetadataUpdate.mockClear()
      await submitBranchForMerge(makeCtx(true), { user }, params, undefined)

      const saved = mockMetadataUpdate.mock.calls[0]?.[0].branch
      expect(saved).toHaveProperty('submitUnfinished', undefined)
      expect(saved).toHaveProperty('submitNotQueued', undefined)
    })

    it('stamps submittedAt and clears a stale failure reason on a successful submit', async () => {
      mockMetadataUpdate.mockClear()

      const res = await submitBranchForMerge(makeCtx(true), { user }, params, undefined)

      expect(res.ok).toBe(true)
      const saved = mockMetadataUpdate.mock.calls[0]?.[0].branch
      expect(saved.submittedAt).toEqual(expect.any(String))
      expect(saved).toHaveProperty('syncFailureReason', undefined)
      expect(saved).not.toHaveProperty('pushedToGitHubAt')
    })
  })

  describe('records the submitting user', () => {
    it('passes the authenticated user to submitBranch and the changed paths into the PR body', async () => {
      const createOrUpdatePR = vi.fn().mockResolvedValue({ number: 5, url: 'https://pr/5' })
      const ctx = createMockApiContext({
        branchContext: baseContext,
        allowBranchAccess: true,
        services: {
          config: {
            defaultBranchAccess: 'allow',
            mode: 'prod',
            defaultBaseBranch: 'main',
          } as any,
          githubService: { createOrUpdatePR } as any,
        },
      })
      ctx.services.submitBranch = vi
        .fn()
        .mockResolvedValue({ changedPaths: ['content/pages/home.md'], editors: [], stamped: [] })

      const res = await submitBranchForMerge(
        ctx,
        {
          user: {
            type: 'authenticated',
            userId: 'u1',
            groups: [],
            name: 'Jane Doe',
            email: 'jane@example.com',
          },
        },
        { branch: 'feature/x' as BranchName },
        undefined,
      )

      expect(res.ok).toBe(true)
      expect(ctx.services.submitBranch).toHaveBeenCalledWith({
        context: baseContext,
        submitter: { userId: 'u1', name: 'Jane Doe', email: 'jane@example.com' },
      })
      const body: string = createOrUpdatePR.mock.calls[0]?.[0].body
      expect(body).toContain('Submitted by `Jane Doe` (`u1`) via CanopyCMS.')
      expect(body).toContain('- `content/pages/home.md`')
      expect(body).not.toContain('jane@example.com')
    })
  })

  describe('links the PR body back to the editor', () => {
    const submitWith = async (options: {
      configured?: string
      claimed?: string
      headers: Record<string, string>
    }) => {
      const createOrUpdatePR = vi.fn().mockResolvedValue({ number: 5, url: 'https://pr/5' })
      const ctx = createMockApiContext({
        branchContext: baseContext,
        allowBranchAccess: true,
        services: {
          config: {
            defaultBranchAccess: 'allow',
            mode: 'prod',
            defaultBaseBranch: 'main',
            editorUrl: options.configured,
          } as any,
          githubService: { createOrUpdatePR } as any,
        },
      })
      ctx.services.submitBranch = vi.fn().mockResolvedValue({
        changedPaths: ['content/pages/home.a1b2c3d4e5f6.json'],
        editors: [],
        entryPaths: new Map([['content/pages/home.a1b2c3d4e5f6.json', 'content/pages/home']]),
        stamped: [],
      })
      const rawRequest = {
        method: 'POST',
        url: 'https://abc.lambda-url.aws/api/canopycms/feature/x/submit',
        header: (name: string) => options.headers[name.toLowerCase()] ?? null,
        json: async () => undefined,
        rawBody: async () => new Uint8Array(),
        formData: async () => new FormData(),
      }
      const res = await submitBranchForMerge(
        ctx,
        { user: { type: 'authenticated', userId: 'u1', groups: [] }, rawRequest },
        { branch: 'feature/x' as BranchName },
        options.claimed === undefined ? undefined : { editorUrl: options.claimed },
      )
      expect(res.ok).toBe(true)
      return createOrUpdatePR.mock.calls[0]?.[0].body as string
    }

    it('uses the reported editor URL when the request was addressed to its host', async () => {
      const body = await submitWith({
        claimed: 'https://cms.example.org/edit',
        headers: { 'x-forwarded-host': 'cms.example.org', host: 'abc.lambda-url.aws' },
      })
      expect(body).toContain(
        '[Open this branch in the editor](https://cms.example.org/edit?branch=feature%2Fx)',
      )
      expect(body).toContain(
        '([open in editor](https://cms.example.org/edit?branch=feature%2Fx&entry=content%2Fpages%2Fhome))',
      )
    })

    it('drops the links and warns when the reported URL is on another host', async () => {
      const consoleSpy = mockConsole()
      const body = await submitWith({
        claimed: 'https://evil.example/edit',
        headers: { 'x-forwarded-host': 'cms.example.org' },
      })
      expect(body).not.toContain('evil.example')
      expect(body).not.toContain('](')
      expect(consoleSpy).toHaveWarned(/no editor links/)
      consoleSpy.restore()
    })

    it('still submits, without links, when the reported URL is not usable', async () => {
      const consoleSpy = mockConsole()
      const body = await submitWith({
        claimed: `https://cms.example.org/${'a'.repeat(3000)}`,
        headers: { host: 'cms.example.org' },
      })
      expect(body).not.toContain('](')
      expect(consoleSpy).toHaveWarned(/no editor links/)
      consoleSpy.restore()
      for (const editorUrl of ['x'.repeat(3000), 42, null, { a: 1 }]) {
        const validated = WORKFLOW_ROUTES.submit.validate({
          params: { branch: 'feature/x' },
          body: { editorUrl },
        })
        expect(validated.ok).toBe(true)
        if (validated.ok)
          expect(validated.body?.editorUrl).toBe(
            editorUrl === 'x'.repeat(3000) ? editorUrl : undefined,
          )
      }
    })

    it('records the editor URL the submit resolved, for comment summaries and the worker', async () => {
      const saved = () => mockMetadataUpdate.mock.calls.at(-1)?.[0].branch
      mockMetadataUpdate.mockClear()
      await submitWith({
        claimed: 'https://cms.example.org/edit',
        headers: { 'x-forwarded-host': 'cms.example.org' },
      })
      expect(saved()).toHaveProperty('editorUrl', 'https://cms.example.org/edit')

      // The worker has no config, so the configured URL is recorded too.
      mockMetadataUpdate.mockClear()
      await submitWith({
        configured: 'https://editor.example.org/cms',
        claimed: 'https://evil.example/edit',
        headers: { host: 'evil.example' },
      })
      expect(saved()).toHaveProperty('editorUrl', 'https://editor.example.org/cms')

      // A refused URL keeps whatever was recorded before.
      mockMetadataUpdate.mockClear()
      const consoleSpy = mockConsole()
      await submitWith({
        claimed: 'https://evil.example/edit',
        headers: { host: 'cms.example.org' },
      })
      consoleSpy.restore()
      expect(saved()).not.toHaveProperty('editorUrl')
    })

    it('uses the configured editor URL whatever the request reports', async () => {
      const body = await submitWith({
        configured: 'https://editor.example.org/cms',
        claimed: 'https://evil.example/edit',
        headers: { host: 'evil.example' },
      })
      expect(body).toContain('(https://editor.example.org/cms?branch=feature%2Fx)')
      expect(body).not.toContain('evil.example')
    })
  })
})
