import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { simpleGit } from 'simple-git'
import { sync } from './sync'
import { mockConsole } from '../test-utils/console-spy'
import { pathWithGitFailingOnce } from '../test-utils/git-helpers'
import { tryAcquireContentWriteLock } from '../utils/content-write-lock'
import { MERGE_MARKER, writeSyncMarker } from '../utils/sync-marker'
import { buildInitialBranchMetadata } from '../branch-metadata'

// Mock @clack/prompts to avoid interactive prompts in tests
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  note: vi.fn(),
  log: {
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    step: vi.fn(),
  },
  confirm: vi.fn().mockResolvedValue(false),
  select: vi.fn(),
  text: vi.fn(),
  isCancel: vi.fn().mockReturnValue(false),
  cancel: vi.fn(),
}))

/**
 * Set up a test environment simulating the dev mode workspace:
 *
 * projectDir/
 *   .git/                  <- source repo
 *   content/
 *     index.md
 *     about.md
 *   .canopy-dev/
 *     remote.git/          <- bare remote seeded from source
 *     content-branches/
 *       test-branch/       <- branch workspace cloned from remote
 */
async function setupTestWorkspace(): Promise<{
  projectDir: string
  remotePath: string
  branchPath: string
}> {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-sync-test-'))

  // Initialize source repo
  const sourceGit = simpleGit({ baseDir: projectDir })
  await sourceGit.init(['--initial-branch=main'])
  await sourceGit.addConfig('user.name', 'Test User')
  await sourceGit.addConfig('user.email', 'test@test.com')

  // Create initial content
  const contentDir = path.join(projectDir, 'content')
  await fs.mkdir(contentDir, { recursive: true })
  await fs.writeFile(path.join(contentDir, 'index.md'), '# Hello\n\nOriginal content.\n')
  await fs.writeFile(path.join(contentDir, 'about.md'), '# About\n\nAbout page.\n')

  await sourceGit.add('-A')
  await sourceGit.commit('Initial commit')

  // Create bare remote
  const remotePath = path.join(projectDir, '.canopy-dev', 'remote.git')
  await fs.mkdir(path.dirname(remotePath), { recursive: true })
  await simpleGit().raw(['init', '--bare', '--initial-branch=main', remotePath])

  // Push source to bare remote
  const tempRemote = '__test_init__'
  await sourceGit.addRemote(tempRemote, remotePath)
  await sourceGit.push(tempRemote, 'main:main')
  await sourceGit.removeRemote(tempRemote)

  // Create a branch workspace by cloning from the bare remote
  const branchesDir = path.join(projectDir, '.canopy-dev', 'content-branches')
  const branchPath = path.join(branchesDir, 'test-branch')
  await simpleGit().clone(remotePath, branchPath, ['--branch', 'main', '--single-branch'])

  // Configure the branch workspace
  const branchGit = simpleGit({ baseDir: branchPath })
  await branchGit.addConfig('user.name', 'CMS Bot')
  await branchGit.addConfig('user.email', 'bot@canopycms.local')
  await branchGit.checkoutLocalBranch('test-branch')

  // Mirror production workspaces: GitManager.initializeWorkspace excludes
  // .canopy-meta/ (runtime metadata incl. the content-index generation marker)
  // from git so sync's `add -A` never stages it.
  await fs.mkdir(path.join(branchPath, '.git', 'info'), { recursive: true })
  await fs.appendFile(path.join(branchPath, '.git', 'info', 'exclude'), '.canopy-meta/\n', 'utf-8')

  return { projectDir, remotePath, branchPath }
}

describe('canopycms sync', () => {
  let projectDir: string
  let consoleMock: ReturnType<typeof mockConsole>

  beforeEach(() => {
    consoleMock = mockConsole()
  })

  afterEach(async () => {
    consoleMock.restore()
    if (projectDir) {
      await fs.rm(projectDir, { recursive: true, force: true })
    }
  })

  describe('push', () => {
    it('pushes working-tree content to branch workspace and commits', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Make an uncommitted content change in the source repo
      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nUpdated content!\n',
      )

      const result = await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pushed).toBe(1)

      // Verify the workspace was updated
      const content = await fs.readFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        'utf-8',
      )
      expect(content).toBe('# Hello\n\nUpdated content!\n')

      // Verify it was committed in the workspace
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      const log = await branchGit.log()
      expect(log.latest?.message).toContain('sync: update content from working tree')
    })

    it('defaults to current git branch and auto-creates workspace', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await fs.writeFile(path.join(projectDir, 'content', 'index.md'), '# Hello\n\nUpdated!\n')

      // Don't pass --branch; should detect "main" from git HEAD and auto-create workspace
      const result = await sync({
        projectDir,
        direction: 'push',
        force: true,
      })

      expect(result.pushed).toBeGreaterThan(0)
      // Verify workspace was created for the detected branch (main)
      const mainWsPath = path.join(projectDir, '.canopy-dev', 'content-branches', 'main')
      const stat = await fs.stat(mainWsPath)
      expect(stat.isDirectory()).toBe(true)
    })

    it('reports no changes when content is already up to date', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      const result = await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pushed).toBe(0)
    })

    it('fails hard when content directory does not exist', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await fs.rm(path.join(projectDir, 'content'), { recursive: true, force: true })

      await expect(
        sync({
          projectDir,
          direction: 'push',
          branch: 'test-branch',
          force: true,
        }),
      ).rejects.toThrow(/Content directory not found/)
    })

    it('does not create a branch workspace when the content directory is missing', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await fs.rm(path.join(projectDir, 'content'), { recursive: true, force: true })

      // Push to a branch with no existing workspace: validation must run BEFORE
      // selectBranch's autoCreate so the failed push leaves no side effects.
      await expect(
        sync({
          projectDir,
          direction: 'push',
          branch: 'brand-new-branch',
          force: true,
        }),
      ).rejects.toThrow(/Content directory not found/)

      const wsPath = path.join(projectDir, '.canopy-dev', 'content-branches', 'brand-new-branch')
      await expect(fs.access(wsPath)).rejects.toThrow()
    })

    it('fails hard for sync both when the content directory is missing', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await fs.rm(path.join(projectDir, 'content'), { recursive: true, force: true })

      await expect(
        sync({
          projectDir,
          direction: 'both',
          branch: 'another-new-branch',
          force: true,
        }),
      ).rejects.toThrow(/Content directory not found/)

      const wsPath = path.join(projectDir, '.canopy-dev', 'content-branches', 'another-new-branch')
      await expect(fs.access(wsPath)).rejects.toThrow()
    })

    it('fails hard for an unknown branch when auto-create is not available (pull)', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'pull',
          branch: 'no-such-branch',
          force: true,
        }),
      ).rejects.toThrow(/Branch workspace "no-such-branch" not found/)
    })

    it('auto-commits uncommitted editor changes before push', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Simulate an editor save (uncommitted file in workspace)
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor edit.\n',
      )

      // Make a working-tree change
      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nDeveloper edit.\n',
      )

      const result = await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pushed).toBe(1)

      // Verify editor changes were committed to history
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      const log = await branchGit.log()
      const messages = log.all.map((c) => c.message)
      expect(messages).toContain('sync: save editor state before push')
      expect(messages).toContain('sync: update content from working tree')

      // Verify workspace now has the developer's content
      const content = await fs.readFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        'utf-8',
      )
      expect(content).toBe('# Hello\n\nDeveloper edit.\n')
    })

    describe("canopycms's own state, tracked by the repo", () => {
      const CACHE = '.canopy-meta/schema-cache.json'

      /** Commit a `.canopy-meta/` file into the workspace, then modify it. */
      async function dirtyTrackedCanopyState(branchPath: string): Promise<string> {
        const branchGit = simpleGit({ baseDir: branchPath })
        await fs.mkdir(path.join(branchPath, '.canopy-meta'), { recursive: true })
        await fs.writeFile(path.join(branchPath, CACHE), '{"committed":true}')
        await branchGit.raw(['add', '-f', CACHE])
        await branchGit.commit('repo tracks canopycms state')
        await fs.writeFile(path.join(branchPath, CACHE), '{"rewritten":true}')
        return (await branchGit.revparse(['HEAD'])).trim()
      }

      it('commits editor and working-tree changes without it', async () => {
        const workspace = await setupTestWorkspace()
        projectDir = workspace.projectDir
        const before = await dirtyTrackedCanopyState(workspace.branchPath)
        await fs.writeFile(path.join(workspace.branchPath, 'content', 'about.md'), '# Editor\n')
        await fs.writeFile(path.join(projectDir, 'content', 'index.md'), '# Developer\n')

        const result = await sync({
          projectDir,
          direction: 'push',
          branch: 'test-branch',
          force: true,
        })

        expect(result.pushed).toBeGreaterThan(0)
        const branchGit = simpleGit({ baseDir: workspace.branchPath })
        const log = await branchGit.raw(['log', '--name-only', '--format=%s', `${before}..HEAD`])
        expect(log).toContain('sync: save editor state before push')
        expect(log).toContain('content/about.md')
        expect(log).toContain('content/index.md')
        expect(log).not.toContain('.canopy-meta')
        expect((await branchGit.status()).files.map((f) => f.path)).toEqual([CACHE])
      })

      it('makes no commit when it is the only change', async () => {
        const workspace = await setupTestWorkspace()
        projectDir = workspace.projectDir
        const before = await dirtyTrackedCanopyState(workspace.branchPath)

        const result = await sync({
          projectDir,
          direction: 'push',
          branch: 'test-branch',
          force: true,
        })

        expect(result.pushed).toBe(0)
        const head = await simpleGit({ baseDir: workspace.branchPath }).revparse(['HEAD'])
        expect(head.trim()).toBe(before)
      })
    })

    it('warns about uncommitted workspace changes and cancels when user declines', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Simulate an editor save (uncommitted file in workspace)
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor edit.\n',
      )

      // Make a working-tree change
      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nDeveloper edit.\n',
      )

      // confirm mock returns false by default — user declines
      const result = await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
      })

      expect(result.pushed).toBe(0)

      // Workspace should still have editor edit (not overwritten)
      const content = await fs.readFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        'utf-8',
      )
      expect(content).toBe('# Hello\n\nEditor edit.\n')
    })

    it('refuses push when workspace has merge conflicts', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir
      const pMock = await import('@clack/prompts')

      // Create a merge conflict in the workspace
      const branchGit = simpleGit({ baseDir: workspace.branchPath })

      // Make a change on test-branch and commit
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nBranch A change.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('branch change')

      // Create another branch with a conflicting change
      await branchGit.checkoutLocalBranch('conflict-branch')
      await branchGit.raw(['reset', '--hard', 'HEAD~1'])
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nBranch B change.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('conflicting change')

      // Try to merge — this will create conflicts
      await branchGit.checkout('test-branch')
      try {
        await branchGit.merge(['conflict-branch'])
      } catch {
        // Expected merge conflict
      }

      const result = await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pushed).toBe(0)
      expect(pMock.log.error).toHaveBeenCalledWith(
        expect.stringContaining('unresolved merge conflicts'),
      )
    })

    it('creates canopycms-sync-base tag after push', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await fs.writeFile(path.join(projectDir, 'content', 'index.md'), '# Hello\n\nUpdated!\n')

      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      // Verify tag exists
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      const tagResult = await branchGit.raw(['rev-parse', 'canopycms-sync-base'])
      expect(tagResult.trim()).toBeTruthy()

      // Tag should point to HEAD
      const head = await branchGit.revparse(['HEAD'])
      expect(tagResult.trim()).toBe(head.trim())
    })

    it('rejects --content-root that escapes the project directory on push', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'push',
          branch: 'test-branch',
          contentRoot: '../../etc',
          force: true,
        }),
      ).rejects.toThrow('escapes the expected directory')
    })

    it('rejects --branch that escapes the branches directory', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'push',
          branch: '../../.git',
          force: true,
        }),
      ).rejects.toThrow('cannot name a branch workspace')
    })
  })

  describe('pull', () => {
    it('pulls published content from a branch workspace to working tree', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Simulate a CMS edit: modify content in the branch workspace
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEdited in CMS.\n',
      )

      const result = await sync({
        projectDir,
        direction: 'pull',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pulled).toBeGreaterThan(0)

      // Verify content was copied to working tree
      const content = await fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf-8')
      expect(content).toBe('# Hello\n\nEdited in CMS.\n')
    })

    it('pulls from branch matching current git HEAD', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Create a workspace matching the source repo's HEAD branch (main)
      const mainBranchPath = path.join(projectDir, '.canopy-dev', 'content-branches', 'main')
      await simpleGit().clone(workspace.remotePath, mainBranchPath, [
        '--branch',
        'main',
        '--single-branch',
      ])
      const mainGit = simpleGit({ baseDir: mainBranchPath })
      await mainGit.addConfig('user.name', 'CMS Bot')
      await mainGit.addConfig('user.email', 'bot@canopycms.local')

      // Modify content in the main branch workspace
      await fs.writeFile(
        path.join(mainBranchPath, 'content', 'about.md'),
        '# About\n\nUpdated about.\n',
      )

      // Don't pass --branch; should detect "main" from git HEAD
      const result = await sync({
        projectDir,
        direction: 'pull',
        force: true,
      })

      expect(result.pulled).toBeGreaterThan(0)
      const content = await fs.readFile(path.join(projectDir, 'content', 'about.md'), 'utf-8')
      expect(content).toBe('# About\n\nUpdated about.\n')
    })

    it('aborts when there are uncommitted content changes and user declines', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Make an uncommitted change in the working tree
      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nLocal uncommitted edit.\n',
      )

      // Simulate a CMS edit in the branch workspace
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEdited in CMS.\n',
      )

      // confirm mock returns false by default — user declines
      const result = await sync({
        projectDir,
        direction: 'pull',
        branch: 'test-branch',
      })

      expect(result.pulled).toBe(0)

      // Working tree should still have the local edit
      const content = await fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf-8')
      expect(content).toBe('# Hello\n\nLocal uncommitted edit.\n')
    })

    it('fails hard when branch workspace does not exist', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'pull',
          branch: 'nonexistent-branch',
        }),
      ).rejects.toThrow(/Branch workspace "nonexistent-branch" not found/)
    })

    it('fails hard when no branch workspaces exist', async () => {
      projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-sync-test-'))

      await expect(
        sync({
          projectDir,
          direction: 'pull',
        }),
      ).rejects.toThrow(/No branch workspaces found/)
    })

    it('rejects --content-root that escapes the project directory', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'pull',
          branch: 'test-branch',
          contentRoot: '../../etc',
          force: true,
        }),
      ).rejects.toThrow('escapes the expected directory')
    })

    it('rejects --branch that escapes the branches directory', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'pull',
          branch: '../../.git',
          force: true,
        }),
      ).rejects.toThrow('cannot name a branch workspace')
    })

    it('replaces entire content directory (files absent in branch are deleted)', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Branch workspace has index.md but NOT about.md
      await fs.rm(path.join(workspace.branchPath, 'content', 'about.md'))

      const result = await sync({
        projectDir,
        direction: 'pull',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pulled).toBeGreaterThan(0)

      // about.md should be gone from the working tree
      const aboutExists = await fs
        .stat(path.join(projectDir, 'content', 'about.md'))
        .then(() => true)
        .catch(() => false)
      expect(aboutExists).toBe(false)

      // index.md should still be there
      const indexExists = await fs
        .stat(path.join(projectDir, 'content', 'index.md'))
        .then(() => true)
        .catch(() => false)
      expect(indexExists).toBe(true)
    })
  })

  describe('both (merge)', () => {
    it.each([
      ['killed', /killed by a signal/],
      ['silent', /Could not read the refs/],
    ] as const)(
      "keeps the editor's changes when the look for the sync base fails: %s",
      async (how, error) => {
        const workspace = await setupTestWorkspace()
        projectDir = workspace.projectDir
        await sync({ projectDir, direction: 'push', branch: 'test-branch', force: true })
        const index = path.join(workspace.branchPath, 'content', 'index.md')
        await fs.writeFile(index, 'editor')
        await fs.writeFile(path.join(projectDir, 'content', 'about.md'), 'developer')

        const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-sync-shim-'))
        vi.stubEnv('PATH', await pathWithGitFailingOnce(shimDir, 'canopycms-sync-base', how))
        try {
          await expect(
            sync({ projectDir, direction: 'both', branch: 'test-branch', force: true }),
          ).rejects.toThrow(error)
        } finally {
          vi.unstubAllEnvs()
          await fs.rm(shimDir, { recursive: true, force: true })
        }
        expect(await fs.readFile(index, 'utf8')).toBe('editor')

        await sync({ projectDir, direction: 'both', branch: 'test-branch', force: true })
        expect(await fs.readFile(index, 'utf8')).toBe('editor')
        expect(await fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf8')).toBe(
          'editor',
        )
      },
    )

    it('merges working-tree and editor changes when they edit different files', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Set up sync base: push initial content to establish the tag
      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      // Developer changes about.md in working tree
      await fs.writeFile(
        path.join(projectDir, 'content', 'about.md'),
        '# About\n\nDeveloper updated about.\n',
      )

      // Editor changes index.md in workspace (committed)
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor updated index.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('editor: update index')

      const result = await sync({
        projectDir,
        direction: 'both',
        branch: 'test-branch',
        force: true,
      })

      // Both sides should have changes
      expect(result.pushed).toBeGreaterThan(0)
      expect(result.pulled).toBeGreaterThan(0)

      // Working tree should have both changes
      const index = await fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf-8')
      expect(index).toBe('# Hello\n\nEditor updated index.\n')
      const about = await fs.readFile(path.join(projectDir, 'content', 'about.md'), 'utf-8')
      expect(about).toBe('# About\n\nDeveloper updated about.\n')

      // Workspace should also have both changes
      const wsIndex = await fs.readFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        'utf-8',
      )
      expect(wsIndex).toBe('# Hello\n\nEditor updated index.\n')
      const wsAbout = await fs.readFile(
        path.join(workspace.branchPath, 'content', 'about.md'),
        'utf-8',
      )
      expect(wsAbout).toBe('# About\n\nDeveloper updated about.\n')
    })

    it('detects merge conflicts and leaves workspace in merge state', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir
      const pMock = await import('@clack/prompts')

      // Set up sync base
      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      // Developer changes index.md
      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nDeveloper version.\n',
      )

      // Editor also changes index.md (conflict!)
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor version.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('editor: conflicting change')

      const result = await sync({
        projectDir,
        direction: 'both',
        branch: 'test-branch',
        force: true,
      })

      expect(result.pushed).toBe(0)
      expect(result.pulled).toBe(0)
      expect(pMock.log.error).toHaveBeenCalledWith(
        expect.stringContaining('Merge conflicts detected'),
      )
      // The follow-up commands name the workspace the user named.
      expect(pMock.log.info).toHaveBeenCalledWith(
        expect.stringContaining('canopycms sync pull --branch test-branch'),
      )
      expect(pMock.log.info).toHaveBeenCalledWith(
        expect.stringContaining('canopycms sync abort --branch test-branch'),
      )

      // Workspace should be in merge state
      const status = await branchGit.status()
      expect(status.conflicted.length).toBeGreaterThan(0)
    })

    it('handles first-time sync (no tag) by using HEAD as base', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Don't push first — no canopycms-sync-base tag exists
      // Developer adds a new file
      await fs.writeFile(path.join(projectDir, 'content', 'new-page.md'), '# New\n\nNew page.\n')

      const result = await sync({
        projectDir,
        direction: 'both',
        branch: 'test-branch',
        force: true,
      })

      // Should have pushed the new file
      expect(result.pushed).toBeGreaterThan(0)
      expect(result.pulled).toBeGreaterThan(0)

      // Working tree should have the new file
      const content = await fs.readFile(path.join(projectDir, 'content', 'new-page.md'), 'utf-8')
      expect(content).toBe('# New\n\nNew page.\n')
    })

    it('pulls only when working tree has no changes', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Set up sync base
      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      // Only the editor makes changes (no working tree changes)
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor only change.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('editor change')

      const result = await sync({
        projectDir,
        direction: 'both',
        branch: 'test-branch',
        force: true,
      })

      // No push (working tree unchanged), but pull should get editor changes
      expect(result.pushed).toBe(0)
      expect(result.pulled).toBeGreaterThan(0)

      const content = await fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf-8')
      expect(content).toBe('# Hello\n\nEditor only change.\n')
    })

    it('updates sync-base tag after successful merge', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Set up sync base
      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      const tagBefore = (await branchGit.raw(['rev-parse', 'canopycms-sync-base'])).trim()

      // Make changes on both sides
      await fs.writeFile(path.join(projectDir, 'content', 'about.md'), '# About\n\nDev change.\n')
      const wsGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor change.\n',
      )
      await wsGit.add('-A')
      await wsGit.commit('editor change')

      await sync({
        projectDir,
        direction: 'both',
        branch: 'test-branch',
        force: true,
      })

      const tagAfter = (await branchGit.raw(['rev-parse', 'canopycms-sync-base'])).trim()
      expect(tagAfter).not.toBe(tagBefore)

      // Tag should point to HEAD (the merge commit)
      const head = (await branchGit.revparse(['HEAD'])).trim()
      expect(tagAfter).toBe(head)
    })
  })

  describe('abort', () => {
    it('aborts a merge and restores workspace to pre-merge state', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      // Set up sync base
      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
        force: true,
      })

      // Create a merge conflict via syncBoth
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor version.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('editor: conflicting change')

      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nDeveloper version.\n',
      )

      // This should leave workspace in merge state
      await sync({
        projectDir,
        direction: 'both',
        branch: 'test-branch',
        force: true,
      })

      // Verify workspace is in merge state
      let status = await branchGit.status()
      expect(status.conflicted.length).toBeGreaterThan(0)

      // Abort the merge
      await sync({
        projectDir,
        direction: 'abort',
        branch: 'test-branch',
      })

      // Workspace should be clean (no conflicts)
      status = await branchGit.status()
      expect(status.conflicted.length).toBe(0)

      // Content should be restored to pre-merge (editor's version)
      const content = await fs.readFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        'utf-8',
      )
      expect(content).toBe('# Hello\n\nEditor version.\n')
    })

    it('reports no-op when workspace is not in a merge state', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir
      const pMock = await import('@clack/prompts')

      await sync({
        projectDir,
        direction: 'abort',
        branch: 'test-branch',
      })

      expect(pMock.log.info).toHaveBeenCalledWith(expect.stringContaining('not in a merge state'))
    })

    it('rejects --branch that escapes the branches directory', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir

      await expect(
        sync({
          projectDir,
          direction: 'abort',
          branch: '../../.git',
        }),
      ).rejects.toThrow('cannot name a branch workspace')
    })

    it('offers interactive abort when push encounters merge conflicts', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir
      const pMock = await import('@clack/prompts')

      // Create a merge conflict in the workspace manually
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nBranch A.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('branch change')

      await branchGit.checkoutLocalBranch('conflict-branch')
      await branchGit.raw(['reset', '--hard', 'HEAD~1'])
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nBranch B.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('conflicting change')

      await branchGit.checkout('test-branch')
      try {
        await branchGit.merge(['conflict-branch'])
      } catch {
        // Expected merge conflict
      }

      // Mock confirm to accept abort
      vi.mocked(pMock.confirm).mockResolvedValueOnce(true)

      await sync({
        projectDir,
        direction: 'push',
        branch: 'test-branch',
      })

      // Workspace should be clean after interactive abort
      const status = await branchGit.status()
      expect(status.conflicted.length).toBe(0)
      expect(pMock.log.success).toHaveBeenCalledWith(expect.stringContaining('Merge aborted'))
    })
  })

  describe('[SYNC-C1] content-write lock', () => {
    /** HEAD, branch and working-tree state: everything a sync could have changed. */
    async function workspaceState(branchPath: string) {
      const git = simpleGit({ baseDir: branchPath })
      const status = await git.status()
      return {
        head: (await git.revparse(['HEAD'])).trim(),
        branch: status.current,
        files: status.files.map((f) => `${f.index}${f.working_dir} ${f.path}`).sort(),
        index: await fs.readFile(path.join(branchPath, 'content', 'index.md'), 'utf-8'),
      }
    }

    /** An editor save in the workspace and a developer edit in the source tree. */
    async function setupDivergedEdits(): Promise<string> {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'about.md'),
        '# About\n\nEditor save.\n',
      )
      await fs.writeFile(path.join(projectDir, 'content', 'index.md'), '# Hello\n\nDeveloper.\n')
      return workspace.branchPath
    }

    it.each(['push', 'both'] as const)(
      '%s leaves the workspace untouched while the lock is held, then syncs once it is free',
      async (direction) => {
        const branchPath = await setupDivergedEdits()
        const before = await workspaceState(branchPath)

        const release = await tryAcquireContentWriteLock(branchPath)
        try {
          await expect(
            sync({ projectDir, direction, branch: 'test-branch', force: true }),
          ).rejects.toThrow(/busy/i)
          expect(await workspaceState(branchPath)).toEqual(before)
        } finally {
          await release()
        }

        const result = await sync({ projectDir, direction, branch: 'test-branch', force: true })
        expect(result.pushed).toBeGreaterThan(0)
        expect(await workspaceState(branchPath)).not.toEqual(before)
      },
    )

    it.each(['push', 'both', 'pull'] as const)(
      '%s changes nothing over an interrupted sync',
      async (direction) => {
        const branchPath = await setupDivergedEdits()
        const source = () => fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf-8')
        const before = [await workspaceState(branchPath), await source()]
        const tip = (await simpleGit(branchPath).revparse(['HEAD'])).trim()
        const marker = { branch: 'test-branch', tip, onto: 'a'.repeat(40) }
        await writeSyncMarker(branchPath, MERGE_MARKER, marker)
        await expect(
          sync({ projectDir, direction, branch: 'test-branch', force: true }),
        ).rejects.toThrow(/busy/i)
        expect([await workspaceState(branchPath), await source()]).toEqual(before)
      },
    )

    it('abort leaves the merge in place while the lock is held, then aborts once it is free', async () => {
      const workspace = await setupTestWorkspace()
      projectDir = workspace.projectDir
      await sync({ projectDir, direction: 'push', branch: 'test-branch', force: true })
      const branchGit = simpleGit({ baseDir: workspace.branchPath })
      await fs.writeFile(
        path.join(workspace.branchPath, 'content', 'index.md'),
        '# Hello\n\nEditor version.\n',
      )
      await branchGit.add('-A')
      await branchGit.commit('editor: conflicting change')
      await fs.writeFile(
        path.join(projectDir, 'content', 'index.md'),
        '# Hello\n\nDeveloper version.\n',
      )
      await sync({ projectDir, direction: 'both', branch: 'test-branch', force: true })
      expect((await branchGit.status()).conflicted.length).toBeGreaterThan(0)

      const release = await tryAcquireContentWriteLock(workspace.branchPath)
      try {
        await expect(
          sync({ projectDir, direction: 'abort', branch: 'test-branch' }),
        ).rejects.toThrow(/busy/i)
        expect((await branchGit.status()).conflicted.length).toBeGreaterThan(0)
      } finally {
        await release()
      }

      await sync({ projectDir, direction: 'abort', branch: 'test-branch' })
      expect((await branchGit.status()).conflicted).toEqual([])
    })
  })

  describe('a branch named with a slash, as the dev server names its workspace', () => {
    const branchesDir = () => path.join(projectDir, '.canopy-dev', 'content-branches')
    const exists = (p: string) =>
      fs.access(p).then(
        () => true,
        () => false,
      )
    const readIndex = (key: string) =>
      fs.readFile(path.join(branchesDir(), key, 'content', 'index.md'), 'utf-8')
    const editIndex = (text: string) =>
      fs.writeFile(path.join(projectDir, 'content', 'index.md'), `# Hello\n\n${text}\n`)

    /** A workspace at directory `key` whose git branch is `ref`, with a branch.json naming `name`. */
    const addWorkspace = async (key: string, ref: string, name: string | null = ref) => {
      const branchPath = path.join(branchesDir(), key)
      await simpleGit().clone(path.join(projectDir, '.canopy-dev', 'remote.git'), branchPath, [
        '--branch',
        'main',
        '--single-branch',
      ])
      const branchGit = simpleGit({ baseDir: branchPath })
      await branchGit.addConfig('user.name', 'CMS Bot')
      await branchGit.addConfig('user.email', 'bot@canopycms.local')
      await branchGit.checkoutLocalBranch(ref)
      await fs.appendFile(path.join(branchPath, '.git', 'info', 'exclude'), '.canopy-meta/\n')
      if (name !== null) {
        await fs.mkdir(path.join(branchPath, '.canopy-meta'), { recursive: true })
        await fs.writeFile(
          path.join(branchPath, '.canopy-meta', 'branch.json'),
          JSON.stringify(
            buildInitialBranchMetadata({
              branch: { name, status: 'editing', access: {}, createdBy: 'canopycms-context' },
            }),
          ),
        )
      }
      return branchPath
    }

    beforeEach(async () => {
      vi.stubEnv('CANOPYCMS_DEPLOYMENT_NAME', '')
      vi.stubEnv('CANOPYCMS_BRANCH_NAMESPACE', '')
      projectDir = (await setupTestWorkspace()).projectDir
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('pushes the checked-out branch into its sanitized workspace, creating nothing nested', async () => {
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('From fix/x.')

      await sync({ projectDir, direction: 'push', force: true })

      expect(await readIndex('fix-x')).toContain('From fix/x.')
      expect(await exists(path.join(branchesDir(), 'fix'))).toBe(false)
      const wsGit = simpleGit({ baseDir: path.join(branchesDir(), 'fix-x') })
      expect((await wsGit.revparse(['--abbrev-ref', 'HEAD'])).trim()).toBe('fix/x')
    })

    it('pushes into the workspace the dev server already provisioned for the branch', async () => {
      await addWorkspace('fix-x', 'fix/x')
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('Into the served workspace.')

      const result = await sync({ projectDir, direction: 'push', force: true })

      expect(result.pushed).toBeGreaterThan(0)
      expect(await readIndex('fix-x')).toContain('Into the served workspace.')
      expect(await exists(path.join(branchesDir(), 'fix'))).toBe(false)
    })

    it('reuses a workspace sync built on a later push', async () => {
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('First.')
      await sync({ projectDir, direction: 'push', force: true })
      await editIndex('Second.')

      await sync({ projectDir, direction: 'push', force: true })

      expect(await readIndex('fix-x')).toContain('Second.')
      expect((await fs.readdir(branchesDir())).sort()).toEqual(['fix-x', 'test-branch'])
    })

    it('reaches a namespace branch by its full ref, its short name and its workspace key', async () => {
      await addWorkspace('canopycms-local-spring', 'canopycms/local/spring')

      for (const branch of ['canopycms/local/spring', 'spring', 'canopycms-local-spring']) {
        await editIndex(`Via ${branch}.`)
        await sync({ projectDir, direction: 'push', branch, force: true })
        expect(await readIndex('canopycms-local-spring')).toContain(`Via ${branch}.`)
      }
      expect((await fs.readdir(branchesDir())).sort()).toEqual([
        'canopycms-local-spring',
        'test-branch',
      ])
    })

    it('pulls from the sanitized workspace', async () => {
      const branchPath = await addWorkspace('fix-x', 'fix/x')
      await fs.writeFile(path.join(branchPath, 'content', 'index.md'), '# Hello\n\nEditor.\n')

      await sync({ projectDir, direction: 'pull', branch: 'fix/x', force: true })

      expect(await fs.readFile(path.join(projectDir, 'content', 'index.md'), 'utf-8')).toContain(
        'Editor.',
      )
    })

    it('aborts a merge in the sanitized workspace', async () => {
      const branchPath = await addWorkspace('fix-x', 'fix/x')
      const wsGit = simpleGit({ baseDir: branchPath })
      const index = path.join(branchPath, 'content', 'index.md')
      await wsGit.checkoutLocalBranch('other')
      await fs.writeFile(index, '# Hello\n\nOther.\n')
      await wsGit.add('-A')
      await wsGit.commit('other')
      await wsGit.checkout('fix/x')
      await fs.writeFile(index, '# Hello\n\nMine.\n')
      await wsGit.add('-A')
      await wsGit.commit('mine')
      await wsGit.merge(['other']).catch(() => undefined)
      expect((await wsGit.status()).conflicted.length).toBeGreaterThan(0)

      await sync({ projectDir, direction: 'abort', branch: 'fix/x' })

      expect((await wsGit.status()).conflicted).toEqual([])
    })

    it('merges both ways through the sanitized workspace', async () => {
      await addWorkspace('fix-x', 'fix/x')
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('Merged.')

      const result = await sync({ projectDir, direction: 'both', force: true })

      expect(result.pushed).toBeGreaterThan(0)
      expect(await readIndex('fix-x')).toContain('Merged.')
      expect(await exists(path.join(branchesDir(), 'fix'))).toBe(false)
    })

    it('resolves the checked-out branch as the active branch, before a namespace short name', async () => {
      // The dev server serves HEAD's own workspace, never an editor branch whose short name it is.
      await addWorkspace('spring', 'spring')
      await addWorkspace('canopycms-local-spring', 'canopycms/local/spring')
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('spring')
      await editIndex('Developer on spring.')

      await sync({ projectDir, direction: 'push', force: true })

      expect(await readIndex('spring')).toContain('Developer on spring.')
      expect(await readIndex('canopycms-local-spring')).not.toContain('Developer on spring.')
    })

    it('resolves the checked-out branch by ref when the config pins base and active branch', async () => {
      await fs.writeFile(
        path.join(projectDir, 'canopycms.config.ts'),
        "export default { server: { mode: 'dev', defaultBaseBranch: 'main', defaultActiveBranch: 'main' } }\n",
      )
      await addWorkspace('canopycms-local-spring', 'canopycms/local/spring')
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('spring')
      await editIndex('Developer on spring.')

      await sync({ projectDir, direction: 'push', force: true })

      expect(await readIndex('spring')).toContain('Developer on spring.')
      expect(await readIndex('canopycms-local-spring')).not.toContain('Developer on spring.')
    })

    it("refuses the checked-out branch's own key when another ref's sync-built workspace holds it", async () => {
      const projectGit = simpleGit({ baseDir: projectDir })
      await projectGit.checkoutLocalBranch('fix/x')
      await editIndex('On fix/x.')
      await sync({ projectDir, direction: 'push', force: true })
      await projectGit.add('-A')
      await projectGit.commit('fix/x content')
      await projectGit.checkoutLocalBranch('fix-x')
      await editIndex('On fix-x.')

      await expect(sync({ projectDir, direction: 'push', force: true })).rejects.toThrow(
        'holds branch "fix/x", not "fix-x"',
      )
      expect(await readIndex('fix-x')).toContain('On fix/x.')
    })

    it('refuses --branch naming the checked-out ref when another ref sharing its key holds the workspace', async () => {
      // The active branch resolves by directory alone; sync must not write fix/x's content there.
      await addWorkspace('fix-x', 'fix-x')
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('Should not land.')

      await expect(
        sync({ projectDir, direction: 'push', branch: 'fix/x', force: true }),
      ).rejects.toThrow('holds branch "fix-x", not "fix/x"')
      expect(await readIndex('fix-x')).not.toContain('Should not land.')
    })

    it('refuses a branch name too long for a workspace directory', async () => {
      await expect(
        sync({ projectDir, direction: 'pull', branch: `x/${'a'.repeat(300)}`, force: true }),
      ).rejects.toThrow('cannot name a branch workspace')
    })

    it('tells how to recover a workspace an interrupted sync both left on its temporary branch', async () => {
      await addWorkspace('fix-x', 'sync-incoming-123', null)
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')

      await expect(sync({ projectDir, direction: 'abort' })).rejects.toThrow(
        'run "git checkout fix/x" in that workspace',
      )
    })

    it('refuses a directory with no git repository of its own, committing nothing in the project', async () => {
      await fs.mkdir(path.join(branchesDir(), 'fix-x'), { recursive: true })
      const projectGit = simpleGit({ baseDir: projectDir })
      await projectGit.checkoutLocalBranch('fix/x')
      await editIndex('Must not be committed here.')
      const before = (await projectGit.revparse(['HEAD'])).trim()

      await expect(sync({ projectDir, direction: 'push', force: true })).rejects.toThrow(
        'is not a branch workspace',
      )

      expect((await projectGit.revparse(['HEAD'])).trim()).toBe(before)
      expect((await projectGit.tags()).all).toEqual([])
    })

    it('refuses a sync-built workspace on another branch that shares the key', async () => {
      await addWorkspace('fix-x', 'fix-x', null)
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('Should not land.')

      await expect(sync({ projectDir, direction: 'push', force: true })).rejects.toThrow(
        'holds branch "fix-x", not "fix/x"',
      )
      expect(await readIndex('fix-x')).not.toContain('Should not land.')
    })

    it('reaches a sync-built workspace by the exact form of its ref', async () => {
      await simpleGit({ baseDir: projectDir }).checkoutLocalBranch('fix/x')
      await editIndex('First.')
      await sync({ projectDir, direction: 'push', force: true })
      await editIndex('Via the exact form.')

      await sync({ projectDir, direction: 'push', branch: '~fix~x', force: true })

      expect(await readIndex('fix-x')).toContain('Via the exact form.')
    })

    it('uses a workspace picked at the prompt as that directory, not as a branch name', async () => {
      await addWorkspace('fix-x', 'fix/x')
      await addWorkspace('canopycms-local-fix-x', 'canopycms/local/fix-x')
      await simpleGit({ baseDir: projectDir }).raw(['checkout', '--detach'])
      await editIndex('Picked fix-x.')
      const pMock = await import('@clack/prompts')
      vi.mocked(pMock.select).mockResolvedValueOnce('fix-x')

      await sync({ projectDir, direction: 'push', force: true })

      expect(await readIndex('fix-x')).toContain('Picked fix-x.')
      expect(await readIndex('canopycms-local-fix-x')).not.toContain('Picked fix-x.')
    })

    it('refuses a workspace whose branch.json names another branch sharing the key', async () => {
      await addWorkspace('fix-x', 'fix-x')
      await editIndex('Should not land.')

      await expect(
        sync({ projectDir, direction: 'push', branch: 'fix/x', force: true }),
      ).rejects.toThrow('holds branch "fix-x", not "fix/x"')
      expect(await readIndex('fix-x')).not.toContain('Should not land.')
    })

    it("resolves a short name in the site config's branch namespace", async () => {
      await fs.writeFile(
        path.join(projectDir, 'canopycms.config.ts'),
        "export default { server: { mode: 'dev', branchNamespace: 'team/' } }\n",
      )
      await addWorkspace('team-spring', 'team/spring')
      await editIndex('Via the configured namespace.')

      await sync({ projectDir, direction: 'push', branch: 'spring', force: true })

      expect(await readIndex('team-spring')).toContain('Via the configured namespace.')
      expect(await exists(path.join(branchesDir(), 'spring'))).toBe(false)
    })

    it('warns on a config whose branch settings cannot be read', async () => {
      await fs.writeFile(
        path.join(projectDir, 'canopycms.config.ts'),
        'export default () => ({})\n',
      )
      const pMock = await import('@clack/prompts')
      vi.mocked(pMock.log.warn).mockClear()

      await sync({ projectDir, direction: 'push', branch: 'test-branch', force: true })

      expect(pMock.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not use canopycms.config.ts'),
      )
    })

    it('warns and still resolves a full ref when the site config cannot load', async () => {
      await fs.writeFile(path.join(projectDir, 'canopycms.config.ts'), 'export default {\n')
      await addWorkspace('fix-x', 'fix/x')
      await editIndex('Despite the config.')
      const pMock = await import('@clack/prompts')
      vi.mocked(pMock.log.warn).mockClear()

      await sync({ projectDir, direction: 'push', branch: 'fix/x', force: true })

      expect(await readIndex('fix-x')).toContain('Despite the config.')
      expect(pMock.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not use canopycms.config.ts'),
      )
    })
  })
})
