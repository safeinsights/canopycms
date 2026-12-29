import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { init, initDeployAws, workerRunOnce } from './init'
import { CDK_DEPENDENCIES } from './project-detect'
import { mockConsole } from '../test-utils/console-spy'
import * as p from '@clack/prompts'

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
  },
  confirm: vi.fn().mockResolvedValue(false),
  select: vi.fn().mockResolvedValue('dev'),
  text: vi.fn(),
  isCancel: vi.fn().mockReturnValue(false),
  cancel: vi.fn(),
}))

function defaultOpts(tmpDir: string, overrides?: Partial<Parameters<typeof init>[0]>) {
  return {
    mode: 'dev' as const,
    appDir: 'app',
    ai: true,
    projectDir: tmpDir,
    force: false,
    nonInteractive: true,
    ...overrides,
  }
}

interface RenderedElement {
  type: unknown
  props: { children?: unknown; publishableKey?: string; afterSignOutUrl?: string }
}

/** Run a generated `layout.server.tsx` with `env`, a stub ClerkProvider, and the real JSX runtime. */
function runEditLayout(source: string, env: Record<string, string>) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  })
  const nodeRequire = createRequire(import.meta.url)
  const exports: {
    dynamic?: string
    default?: (props: { children: string }) => RenderedElement
  } = {}
  vm.runInNewContext(outputText, {
    exports,
    process: { env },
    require: (id: string) =>
      id === '@clerk/nextjs' ? { ClerkProvider: 'ClerkProvider' } : nodeRequire(id),
  })
  if (!exports.default) throw new Error('the layout has no default export')
  return { dynamic: exports.dynamic, element: exports.default({ children: 'editor' }) }
}

describe('canopycms init', () => {
  let tmpDir: string

  beforeEach(async () => {
    mockConsole()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-init-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('creates all expected files', async () => {
    await init(defaultOpts(tmpDir))

    const expectedFiles = [
      'canopycms.config.ts',
      'next.config.ts',
      'middleware.ts',
      'app/lib/canopy.ts',
      'app/schemas.ts',
      'app/api/canopycms/[...canopycms]/route.ts',
      'app/edit/page.tsx',
      'app/ai/config.ts',
      'app/ai/[...path]/route.ts',
    ]

    for (const file of expectedFiles) {
      const filePath = path.join(tmpDir, file)
      const stat = await fs.stat(filePath)
      expect(stat.isFile(), `Expected ${file} to exist`).toBe(true)
    }
  })

  it('generates next.config.ts with withCanopy wrapper', async () => {
    await init(defaultOpts(tmpDir))

    const config = await fs.readFile(path.join(tmpDir, 'next.config.ts'), 'utf-8')
    expect(config).toContain('withCanopy')
    expect(config).toContain("from 'canopycms-next/config'")
  })

  it('generates config with correct mode for dev', async () => {
    await init(defaultOpts(tmpDir, { mode: 'dev' }))

    const config = await fs.readFile(path.join(tmpDir, 'canopycms.config.ts'), 'utf-8')
    expect(config).toContain("mode: 'dev'")
    expect(config).toContain('defineCanopyConfig')
    // The generated literal is dev on purpose (this file is also loaded by
    // `next dev` and by the deployment image's `next build`), so it has to say
    // where the deployed value comes from -- an adopter reading only this file
    // would otherwise conclude a deployment needs a hand-edit here.
    expect(config).toContain('CANOPY_MODE')
  })

  it('scaffolds a fail-closed branch default with public read, not a wall on first run', async () => {
    await init(defaultOpts(tmpDir))

    const config = await fs.readFile(path.join(tmpDir, 'canopycms.config.ts'), 'utf-8')
    // Branch access stays fail-closed -- the actual divergence this default corrected.
    expect(config).toContain("defaultBranchAccess: 'deny'")
    // Path access scaffolds public read (edit/review still closed via the branch layer and the
    // per-path default's own closed sublevels), NOT a bare 'deny': `canopycms init` -> `npm run
    // dev` must not 403 the scaffolding developer (including the dev-auth default user) on
    // every route before they have touched a line of config.
    expect(config).toContain("defaultPathAccess: { read: 'allow' }")
    // Edit stays closed, so the comment says who can create a branch until an admin opens it.
    expect(config).toMatch(
      /admin\s+\/\/\s+must add an edit rule for your editors[^]*before editors can create branches/,
    )
  })

  it('generates API route with correct handler pattern', async () => {
    await init(defaultOpts(tmpDir))

    const route = await fs.readFile(
      path.join(tmpDir, 'app/api/canopycms/[...canopycms]/route.ts'),
      'utf-8',
    )
    expect(route).toContain('export const { GET, POST, PUT, PATCH, DELETE } = routeHandlers')
    const canopy = await fs.readFile(path.join(tmpDir, 'app/lib/canopy.ts'), 'utf-8')
    expect(canopy).toMatch(/export const \{[^}]*\brouteHandlers\b[^}]*\} = createNextCanopy\(/)
  })

  it('generates dev-only edit page by default (non-interactive)', async () => {
    await init(defaultOpts(tmpDir))

    const page = await fs.readFile(path.join(tmpDir, 'app/edit/page.tsx'), 'utf-8')
    expect(page).toContain("'use client'")
    expect(page).toContain('useDevAuthConfig')
    expect(page).toContain('NextCanopyEditorPage')
    expect(page).not.toContain('useClerkAuthConfig')
  })

  it('generates clerk+dev edit page when authProvider is clerk', async () => {
    await init(defaultOpts(tmpDir, { authProvider: 'clerk' }))

    const page = await fs.readFile(path.join(tmpDir, 'app/edit/page.tsx'), 'utf-8')
    expect(page).toContain('useClerkAuthConfig')
    expect(page).toContain('useDevAuthConfig')
    expect(page).toContain('NextCanopyEditorPage')
  })

  it('generates dev-only canopy.ts by default (non-interactive)', async () => {
    await init(defaultOpts(tmpDir))

    const canopy = await fs.readFile(path.join(tmpDir, 'app/lib/canopy.ts'), 'utf-8')
    expect(canopy).toContain('createDevAuthPlugin')
    expect(canopy).not.toContain('createClerkAuthPlugin')
  })

  it('generates clerk+dev canopy.ts when authProvider is clerk', async () => {
    await init(defaultOpts(tmpDir, { authProvider: 'clerk' }))

    const canopy = await fs.readFile(path.join(tmpDir, 'app/lib/canopy.ts'), 'utf-8')
    expect(canopy).toContain('createClerkAuthPlugin')
    expect(canopy).toContain('createDevAuthPlugin')
  })

  it('clerk canopy.ts turns organizations-as-groups off, since a new Clerk instance has none', async () => {
    await init(defaultOpts(tmpDir, { authProvider: 'clerk' }))

    const canopy = await fs.readFile(path.join(tmpDir, 'app/lib/canopy.ts'), 'utf-8')
    expect(canopy).toContain('createClerkAuthPlugin({ useOrganizationsAsGroups: false })')
    expect(canopy).toContain('clerkOrganizationsAsGroups')
  })

  it('clerk canopy.ts fails closed: prod always uses Clerk, never dev auth (SEC-C1)', async () => {
    await init(defaultOpts(tmpDir, { authProvider: 'clerk' }))

    const canopy = await fs.readFile(path.join(tmpDir, 'app/lib/canopy.ts'), 'utf-8')
    // editorAuthMode takes the resolved mode first, so prod picks Clerk even when
    // CANOPY_AUTH_MODE is unset or misspelled (auth/editor-auth-mode.test.ts holds the rule).
    expect(canopy).toContain("import { editorAuthMode } from 'canopycms'")
    expect(canopy).toMatch(
      /editorAuthMode\(config\.server\.mode, process\.env\.CANOPY_AUTH_MODE\) === 'clerk'\s+\? createClerkAuthPlugin\(/,
    )

    const page = await fs.readFile(path.join(tmpDir, 'app/edit/page.tsx'), 'utf-8')
    expect(page).toContain(
      'editorAuthMode(config.client().mode, process.env.NEXT_PUBLIC_CANOPY_AUTH_MODE)',
    )
  })

  it('generates passthrough middleware by default', async () => {
    await init(defaultOpts(tmpDir))

    const mw = await fs.readFile(path.join(tmpDir, 'middleware.ts'), 'utf-8')
    expect(mw).toContain('NextResponse.next()')
    // Clerk middleware appears in comments as a guide, but not as active code
    expect(mw).toContain('export default function middleware()')
  })

  it('generates the same passthrough for clerk auth, with no active clerkMiddleware', async () => {
    // The CMS needs no middleware in any auth mode, so one file serves both and switching
    // CANOPY_AUTH_MODE cannot leave a mismatched middleware.ts behind.
    await init(defaultOpts(tmpDir))
    const devMiddleware = await fs.readFile(path.join(tmpDir, 'middleware.ts'), 'utf-8')
    const clerkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-init-test-clerk-'))
    try {
      await init(defaultOpts(clerkDir, { authProvider: 'clerk' }))
      const clerkMiddleware = await fs.readFile(path.join(clerkDir, 'middleware.ts'), 'utf-8')

      expect(clerkMiddleware).toBe(devMiddleware)
      const activeCode = clerkMiddleware
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n')
      expect(activeCode).toContain('NextResponse.next()')
      expect(activeCode).not.toContain('clerkMiddleware')
      expect(activeCode).not.toMatch(/console\.|emitWarning/)
    } finally {
      await fs.rm(clerkDir, { recursive: true, force: true })
    }
  })

  it('offers a complete, working clerkMiddleware as the commented opt-in (B2)', async () => {
    await init(defaultOpts(tmpDir, { authProvider: 'clerk' }))

    // The commented example is the only place the Clerk variant lives, so pin what makes it work
    // once uncommented, not its indentation.
    const mw = await fs.readFile(path.join(tmpDir, 'middleware.ts'), 'utf-8')
    const example = mw
      .split('\n')
      .filter((line) => line.startsWith('//   '))
      .map((line) => line.slice('//   '.length))
      .join('\n')
    expect(example).toContain(
      "import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server'",
    )
    expect(example).toContain("createRouteMatcher(['/edit(.*)', '/api/canopycms(.*)'])")
    expect(example).toContain('export default clerkMiddleware(')
    expect(example).toContain('await auth.protect()')
    // Without an explicit jwtKey, @clerk/nextjs fetches JWKS from api.clerk.com
    // on cold verification; the prod CMS Lambda has no internet and hangs.
    expect(example).toContain('{ jwtKey: process.env.CLERK_JWT_KEY }')
  })

  it('generates dual-build next.config when staticBuild is true', async () => {
    await init(defaultOpts(tmpDir, { staticBuild: true }))

    const config = await fs.readFile(path.join(tmpDir, 'next.config.ts'), 'utf-8')
    expect(config).toMatch(/^\s+build: process\.env\.CANOPY_BUILD,$/m)
  })

  it('uses .server extensions for CMS-only files when staticBuild is true', async () => {
    await init(defaultOpts(tmpDir, { staticBuild: true }))

    const editPage = path.join(tmpDir, 'app/edit/page.server.tsx')
    const stat = await fs.stat(editPage)
    expect(stat.isFile()).toBe(true)

    const apiRoute = path.join(tmpDir, 'app/api/canopycms/[...canopycms]/route.server.ts')
    const routeStat = await fs.stat(apiRoute)
    expect(routeStat.isFile()).toBe(true)

    // Regular extensions should NOT exist
    await expect(fs.stat(path.join(tmpDir, 'app/edit/page.tsx'))).rejects.toThrow()
    await expect(
      fs.stat(path.join(tmpDir, 'app/api/canopycms/[...canopycms]/route.ts')),
    ).rejects.toThrow()
  })

  describe('the editor layout', () => {
    const layoutPath = () => path.join(tmpDir, 'app/edit/layout.server.tsx')

    it.each([
      { authProvider: 'dev' as const, staticBuild: true },
      { authProvider: 'clerk' as const, staticBuild: false },
    ])('is not written for %o', async (choice) => {
      await init(defaultOpts(tmpDir, choice))

      await expect(fs.stat(layoutPath())).rejects.toThrow()
      await expect(fs.stat(path.join(tmpDir, 'app/edit/layout.tsx'))).rejects.toThrow()
    })

    it('mounts the provider per request with the run-time key, returning to /edit on sign-out', async () => {
      await init(defaultOpts(tmpDir, { authProvider: 'clerk', staticBuild: true }))
      const source = await fs.readFile(layoutPath(), 'utf-8')

      const { dynamic, element } = runEditLayout(source, {
        CLERK_PUBLISHABLE_KEY: 'pk_runtime',
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_build',
      })
      expect(dynamic).toBe('force-dynamic')
      expect(element.type).toBe('ClerkProvider')
      expect(element.props).toEqual({
        publishableKey: 'pk_runtime',
        afterSignOutUrl: '/edit',
        children: 'editor',
      })

      // An empty run-time value counts as unset.
      const fallback = runEditLayout(source, {
        CLERK_PUBLISHABLE_KEY: '',
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_build',
      })
      expect(fallback.element.props.publishableKey).toBe('pk_build')
    })

    it('mounts no provider without a key, so a dev-auth /edit renders', async () => {
      await init(defaultOpts(tmpDir, { authProvider: 'clerk', staticBuild: true }))
      const source = await fs.readFile(layoutPath(), 'utf-8')

      const { element } = runEditLayout(source, {})
      expect(element.type).not.toBe('ClerkProvider')
      expect(element.props.children).toBe('editor')
    })
  })

  it('uses .server extension for the AI route when staticBuild is true', async () => {
    await init(defaultOpts(tmpDir, { staticBuild: true }))

    const aiRoute = path.join(tmpDir, 'app/ai/[...path]/route.server.ts')
    const stat = await fs.stat(aiRoute)
    expect(stat.isFile()).toBe(true)

    // A plain route.ts here would land in the static export build and break output:'export'
    await expect(fs.stat(path.join(tmpDir, 'app/ai/[...path]/route.ts'))).rejects.toThrow()
  })

  it('adds a CANOPY_BUILD-driven deployedAs to the config when staticBuild is true', async () => {
    await init(defaultOpts(tmpDir, { staticBuild: true }))

    const config = await fs.readFile(path.join(tmpDir, 'canopycms.config.ts'), 'utf-8')
    expect(config).toContain(
      "deployedAs: process.env.CANOPY_BUILD === 'static' ? 'static' : 'server',",
    )
  })

  it('omits deployedAs from the config by default', async () => {
    await init(defaultOpts(tmpDir))

    const config = await fs.readFile(path.join(tmpDir, 'canopycms.config.ts'), 'utf-8')
    expect(config).not.toContain('deployedAs')
    expect(config).not.toContain('{{DEPLOYED_AS}}')
  })

  it('skips existing files in non-interactive mode', async () => {
    const configPath = path.join(tmpDir, 'canopycms.config.ts')
    await fs.writeFile(configPath, 'existing content', 'utf-8')

    await init(defaultOpts(tmpDir))

    const content = await fs.readFile(configPath, 'utf-8')
    expect(content).toBe('existing content')
  })

  it('overwrites existing files with --force', async () => {
    const configPath = path.join(tmpDir, 'canopycms.config.ts')
    await fs.writeFile(configPath, 'existing content', 'utf-8')

    await init(defaultOpts(tmpDir, { force: true }))

    const content = await fs.readFile(configPath, 'utf-8')
    expect(content).not.toBe('existing content')
    expect(content).toContain('defineCanopyConfig')
  })

  it('prompts for overwrite when interactive and file exists', async () => {
    const { confirm } = await import('@clack/prompts')
    // First confirm call = static build prompt (false), second = overwrite prompt (true)
    vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    const configPath = path.join(tmpDir, 'canopycms.config.ts')
    await fs.writeFile(configPath, 'existing content', 'utf-8')

    await init(defaultOpts(tmpDir, { nonInteractive: false }))

    expect(confirm).toHaveBeenCalled()
    const content = await fs.readFile(configPath, 'utf-8')
    expect(content).toContain('defineCanopyConfig')
  })

  it('updates .gitignore if present', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'node_modules\n', 'utf-8')

    await init(defaultOpts(tmpDir))

    const gitignore = await fs.readFile(path.join(tmpDir, '.gitignore'), 'utf-8')
    expect(gitignore).toContain('.canopy-dev/')
  })

  it('CREATES .gitignore when absent, instead of silently doing nothing', async () => {
    // Without this, `git init && canopycms init && next dev && git add .`
    // commits the whole .canopy-dev workspace -- full git working trees with
    // their own .git dirs, which git records as GITLINKS, producing broken
    // submodule-like entries with no .gitmodules. Collaborators then clone
    // empty directories where the CMS expects working trees.
    await init(defaultOpts(tmpDir))

    const gitignore = await fs.readFile(path.join(tmpDir, '.gitignore'), 'utf-8')
    expect(gitignore).toContain('.canopy-dev/')
  })

  it('writes middleware.ts beside the app dir, where Next actually loads it', async () => {
    // Next only loads middleware from the PARENT of app/pages. `init`
    // documents --app-dir src/app, so a project-root middleware.ts is never
    // loaded there: the Clerk variant's auth.protect() silently does nothing
    // and /edit loses its edge protection.
    await init(defaultOpts(tmpDir, { appDir: 'src/app' }))

    const stat = await fs.stat(path.join(tmpDir, 'src', 'middleware.ts'))
    expect(stat.isFile()).toBe(true)
    await expect(fs.stat(path.join(tmpDir, 'middleware.ts'))).rejects.toThrow()
  })

  it('keeps middleware.ts at the project root for the plain app dir', async () => {
    await init(defaultOpts(tmpDir))

    const stat = await fs.stat(path.join(tmpDir, 'middleware.ts'))
    expect(stat.isFile()).toBe(true)
  })

  for (const existing of ['next.config.js', 'next.config.mjs']) {
    it(`does not write next.config.ts beside an existing ${existing}`, async () => {
      // Next resolves exactly one config (.js, then .mjs, then .ts) and the
      // first match wins, so a parallel .ts file is silently never loaded --
      // taking withCanopy with it. `CANOPY_BUILD=static` then quietly produces
      // a normal server build WITH the editor in it.
      const existingPath = path.join(tmpDir, existing)
      await fs.writeFile(existingPath, 'module.exports = { reactStrictMode: true }\n', 'utf-8')

      await init(defaultOpts(tmpDir))

      await expect(fs.stat(path.join(tmpDir, 'next.config.ts'))).rejects.toThrow()
      // And the adopter's own config is left exactly as it was.
      expect(await fs.readFile(existingPath, 'utf-8')).toContain('reactStrictMode')
    })
  }

  /** Every note `p.note` has shown, since each manual step is only ever printed. */
  const notes = () =>
    vi
      .mocked(p.note)
      .mock.calls.map(([text]) => String(text))
      .join('\n')

  it('tells a dual-build site with its own next.config to pass `build`, or neither half switches', async () => {
    await fs.writeFile(path.join(tmpDir, 'next.config.mjs'), 'export default {}\n', 'utf-8')
    vi.mocked(p.note).mockClear()
    await init(defaultOpts(tmpDir, { staticBuild: true }))
    expect(notes()).toContain('withCanopy(yourConfig, { build: process.env.CANOPY_BUILD })')

    vi.mocked(p.note).mockClear()
    await init(defaultOpts(tmpDir, { staticBuild: false }))
    expect(notes()).toContain('withCanopy(yourConfig)')
  })

  it('init-deploy suggests the `build` option to a config that never reads CANOPY_BUILD', async () => {
    await init(defaultOpts(tmpDir))
    vi.mocked(p.note).mockClear()
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })
    expect(notes()).toContain('withCanopy(yourConfig, { build: process.env.CANOPY_BUILD })')
    expect(notes()).not.toContain("'export'")
  })

  it('says where ClerkProvider goes for each Clerk shape, and nothing for dev auth', async () => {
    const nextSteps = async (choice: Parameters<typeof defaultOpts>[1]) => {
      vi.mocked(p.note).mockClear()
      await init(defaultOpts(tmpDir, { ...choice, force: true }))
      return notes()
    }
    expect(await nextSteps({ authProvider: 'clerk', staticBuild: false })).toContain(
      'root layout in <ClerkProvider afterSignOutUrl="/edit">',
    )
    expect(await nextSteps({ authProvider: 'clerk', staticBuild: true })).toContain(
      'app/edit/layout.server.tsx',
    )
    expect(await nextSteps({ authProvider: 'dev' })).not.toContain('Clerk')
  })

  it('creates files in custom app-dir', async () => {
    await init(defaultOpts(tmpDir, { appDir: 'src/app' }))

    const expectedFiles = [
      'canopycms.config.ts',
      'next.config.ts',
      'src/app/lib/canopy.ts',
      'src/app/schemas.ts',
      'src/app/api/canopycms/[...canopycms]/route.ts',
      'src/app/edit/page.tsx',
      'src/app/ai/config.ts',
      'src/app/ai/[...path]/route.ts',
    ]

    for (const file of expectedFiles) {
      const filePath = path.join(tmpDir, file)
      const stat = await fs.stat(filePath)
      expect(stat.isFile(), `Expected ${file} to exist`).toBe(true)
    }
  })

  it('adjusts import paths for custom app-dir', async () => {
    await init(defaultOpts(tmpDir, { appDir: 'src/app' }))

    const canopy = await fs.readFile(path.join(tmpDir, 'src/app/lib/canopy.ts'), 'utf-8')
    // src/app/lib/ is 3 levels deep → ../../../canopycms.config
    expect(canopy).toContain('../../../canopycms.config')

    const route = await fs.readFile(
      path.join(tmpDir, 'src/app/api/canopycms/[...canopycms]/route.ts'),
      'utf-8',
    )
    // src/app/api/canopycms/[...canopycms]/ is 6 levels deep → ../../../../../../ but we want the lib/canopy path
    expect(route).toContain('lib/canopy')

    const editPage = await fs.readFile(path.join(tmpDir, 'src/app/edit/page.tsx'), 'utf-8')
    expect(editPage).toContain('../../../canopycms.config')

    const aiRoute = await fs.readFile(path.join(tmpDir, 'src/app/ai/[...path]/route.ts'), 'utf-8')
    // src/app (depth 2) + ai/[...path] (depth 2) = 4 levels to root
    expect(aiRoute).toContain('../../../../canopycms.config')
    expect(aiRoute).toContain("from '../../schemas'")
    expect(aiRoute).toContain("from '../config'")
  })

  it('generates AI route with correct content', async () => {
    await init(defaultOpts(tmpDir))

    const aiConfigFile = await fs.readFile(path.join(tmpDir, 'app/ai/config.ts'), 'utf-8')
    expect(aiConfigFile).toContain('defineAIContentConfig')

    const aiRoute = await fs.readFile(path.join(tmpDir, 'app/ai/[...path]/route.ts'), 'utf-8')
    expect(aiRoute).toContain('createAIContentHandler')
    expect(aiRoute).toContain("from '../../schemas'")
    expect(aiRoute).toContain("from '../config'")
    // app (depth 1) + ai/[...path] (depth 2) = 3 levels to root
    expect(aiRoute).toContain("from '../../../canopycms.config'")
  })

  it('skips AI files when ai option is false', async () => {
    await init(defaultOpts(tmpDir, { ai: false }))

    await expect(fs.stat(path.join(tmpDir, 'app/ai/config.ts'))).rejects.toThrow()
    await expect(fs.stat(path.join(tmpDir, 'app/ai/[...path]/route.ts'))).rejects.toThrow()

    // Other files should still exist
    const stat = await fs.stat(path.join(tmpDir, 'app/edit/page.tsx'))
    expect(stat.isFile()).toBe(true)
  })
})

describe('canopycms init-deploy aws', () => {
  let tmpDir: string

  beforeEach(async () => {
    mockConsole()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-deploy-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('creates Dockerfile.cms', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain('lambda-adapter')
    expect(dockerfile).toContain('CANOPY_BUILD=cms')
    expect(dockerfile).toContain('apt-get install -y git')
  })

  it('Dockerfile.cms references the real aws-lambda-adapter image repo (B3)', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    // public.ecr.aws/awsguru/aws-lambda-web-adapter does not exist -- the real
    // repo is aws-lambda-adapter (no "web-"). Referencing the wrong one fails
    // the COPY --from= at build time.
    expect(dockerfile).toContain('aws-lambda-adapter:1.0.1')
    expect(dockerfile).not.toContain('aws-lambda-web-adapter')
  })

  it('Dockerfile.cms passes NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY into the build stage', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    // Next.js inlines NEXT_PUBLIC_* values into the client bundle at build time,
    // so the Clerk publishable key must be threaded through as a build ARG.
    expect(dockerfile).toContain('ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY')
    expect(dockerfile).toContain(
      'ENV NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY',
    )
  })

  it('Dockerfile.cms stamps CANOPY_SOURCE_SHA in the runner stage only, so it does not bust the build cache', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    const runnerStart = dockerfile.indexOf('AS runner')
    const arg = dockerfile.indexOf('ARG CANOPY_SOURCE_SHA')
    expect(runnerStart).toBeGreaterThan(-1)
    expect(arg).toBeGreaterThan(runnerStart)
    expect(dockerfile.lastIndexOf('ARG CANOPY_SOURCE_SHA')).toBe(arg)
    expect(dockerfile).toContain('ENV CANOPY_SOURCE_SHA=$CANOPY_SOURCE_SHA')
    expect(dockerfile).toContain('LABEL org.opencontainers.image.revision=$CANOPY_SOURCE_SHA')
  })

  it('Dockerfile.cms symlinks .next/cache to /tmp for the read-only Lambda filesystem', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain('rm -rf .next/cache && ln -s /tmp .next/cache')
  })

  it('Dockerfile.cms sets safe.directory in SYSTEM gitconfig (env-based GIT_CONFIG_* is blocked by simple-git)', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain("git config --system safe.directory '*'")
  })

  it('Dockerfile.cms guards against adopter apps with no public/ dir', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain('mkdir -p public')
  })

  it('Dockerfile.cms builds from the copied files with no git in the builder, and never bakes prod mode into the build', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    const [builder, runner] = dockerfile.split(/^FROM .* AS runner$/m)
    expect(runner, 'expected a runner stage').toBeDefined()
    // The split consumes the runner's own FROM line, so check its base separately:
    // `FROM builder AS runner` would inherit the builder's ENV (CANOPY_BUILD_MODE=true)
    // and make the deployed CMS read /app as the synthetic build user.
    const runnerBase = /^FROM (\S+) AS runner$/m.exec(dockerfile)?.[1]
    expect(runnerBase, 'expected a runner stage FROM line').toBeDefined()
    expect(runnerBase).not.toBe('builder')
    // A build reads the working tree (readsFromCheckout in build-mode.ts), so
    // the builder needs neither git nor a synthesized repository. The runner
    // still installs git: the deployed CMS does real branch operations.
    expect(builder).not.toMatch(/apt-get install[^\n]*\bgit\b/)
    expect(builder).not.toContain('git init')
    expect(runner).toMatch(/apt-get install[^\n]*\bgit\b/)
    // Scripts {{DOCKER_BUILD}} runs outside `next build` read the working tree
    // too. Docker ENV is per stage, so this never reaches the runtime image.
    expect(builder).toContain('ENV CANOPY_BUILD_MODE=true')
    expect(runner).not.toContain('CANOPY_BUILD_MODE')
    // Nothing in the build needs prod; prod is run-time only.
    expect(dockerfile).not.toContain('ENV CANOPY_MODE=prod')
  })

  describe('Dockerfile.cms: the browser half of the operating mode', () => {
    // The editor page is a client component that imports canopycms.config.ts,
    // so the browser's copy of `mode` is inlined at build time and can only
    // come from a NEXT_PUBLIC_* build arg -- never from the Lambda's environment.
    async function readDockerfile(): Promise<string> {
      await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })
      return fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    }

    /** The template's own RUN check, joined as Docker joins `\` continuations, run under `sh`. */
    function runModeCheck(dockerfile: string, value: string): number | null {
      const lines = dockerfile.split('\n')
      const start = lines.findIndex((line) =>
        line.startsWith('RUN case "$NEXT_PUBLIC_CANOPY_MODE"'),
      )
      expect(start, 'the RUN step that checks NEXT_PUBLIC_CANOPY_MODE').toBeGreaterThan(-1)
      const script: string[] = []
      for (const line of lines.slice(start)) {
        script.push(line.replace(/\\$/, ''))
        if (!line.endsWith('\\')) break
      }
      const result = spawnSync('sh', ['-c', script.join('').replace(/^RUN /, '')], {
        env: { PATH: process.env.PATH, NEXT_PUBLIC_CANOPY_MODE: value },
        encoding: 'utf-8',
      })
      return result.status
    }

    it('defaults to prod, the mode the deployed CMS server runs in', async () => {
      const dockerfile = await readDockerfile()
      expect(dockerfile).toMatch(/^ARG NEXT_PUBLIC_CANOPY_MODE=prod$/m)
      expect(dockerfile).toContain('ENV NEXT_PUBLIC_CANOPY_MODE=$NEXT_PUBLIC_CANOPY_MODE')
    })

    it('fails the build unless the value is exactly prod or dev', async () => {
      const dockerfile = await readDockerfile()
      expect(runModeCheck(dockerfile, 'prod')).toBe(0)
      expect(runModeCheck(dockerfile, 'dev')).toBe(0)
      // `--build-arg NEXT_PUBLIC_CANOPY_MODE=` would fall back to the config's dev literal.
      expect(runModeCheck(dockerfile, '')).toBe(1)
      expect(runModeCheck(dockerfile, 'production')).toBe(1)
      expect(runModeCheck(dockerfile, 'prod ')).toBe(1)
    })
  })

  it('the generated CDK stack passes NEXT_PUBLIC_CANOPY_MODE=prod as a build arg', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const stack = await fs.readFile(path.join(tmpDir, 'infrastructure/lib/cms-stack.ts'), 'utf-8')
    expect(stack).toContain("NEXT_PUBLIC_CANOPY_MODE: 'prod'")
  })

  it('creates .dockerignore that excludes host node_modules but keeps vendor/', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerignore = await fs.readFile(path.join(tmpDir, '.dockerignore'), 'utf-8')
    expect(dockerignore).toContain('node_modules')
    expect(dockerignore).toContain('.env*')
    expect(dockerignore).toContain('cdk.out')
    // vendor/ must reach the build context -- file: deps resolve from it. No
    // active ignore pattern should exclude it (a comment explaining why is fine).
    const ignoreLines = dockerignore
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
    expect(ignoreLines).not.toContain('vendor')
    expect(ignoreLines).not.toContain('vendor/')
    // infrastructure/ is the CDK app, which the image never runs. In the build context
    // `next build` would type-check it, and fail wherever aws-cdk-lib is not installed.
    expect(ignoreLines).toContain('infrastructure')
    // A private key `init-github-app create --key-out` wrote inside the project would otherwise
    // land in the builder layer. `**/`, because a bare `*.pem` matches only the context root.
    expect(ignoreLines).toContain('**/*.pem')
  })

  it('skips existing .dockerignore in non-interactive mode', async () => {
    const dockerignorePath = path.join(tmpDir, '.dockerignore')
    await fs.writeFile(dockerignorePath, 'existing', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const content = await fs.readFile(dockerignorePath, 'utf-8')
    expect(content).toBe('existing')
  })

  it('overwrites existing .dockerignore with --force', async () => {
    const dockerignorePath = path.join(tmpDir, '.dockerignore')
    await fs.writeFile(dockerignorePath, 'existing', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: true, nonInteractive: false })

    const content = await fs.readFile(dockerignorePath, 'utf-8')
    expect(content).not.toBe('existing')
    expect(content).toContain('node_modules')
  })

  // A Next app's tsconfig.json includes `**/*.ts`, so without an exclude the app's own
  // `next build` type-checks infrastructure/ and fails wherever aws-cdk-lib is not installed.
  // Found by the standalone image smoke test's first real build.
  describe('tsconfig.json exclusion of infrastructure/', () => {
    const tsconfigPath = () => path.join(tmpDir, 'tsconfig.json')
    const runInitDeploy = () =>
      initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })
    const readTsconfig = async (): Promise<unknown> =>
      JSON.parse(await fs.readFile(tsconfigPath(), 'utf-8'))
    const warnings = () => vi.mocked(p.log.warn).mock.calls.map(([message]) => String(message))
    // create-next-app 16.1.7's tsconfig.json, trimmed to a few representative keys.
    const nextAppTsconfig = {
      compilerOptions: { strict: true, jsx: 'react-jsx', plugins: [{ name: 'next' }] },
      include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', '.next/types/**/*.ts'],
      exclude: ['node_modules'],
    }

    beforeEach(() => {
      vi.mocked(p.log.warn).mockClear()
    })

    it('adds infrastructure to exclude and keeps every other key', async () => {
      await fs.writeFile(tsconfigPath(), JSON.stringify(nextAppTsconfig, null, 2), 'utf-8')

      await runInitDeploy()

      expect(await readTsconfig()).toEqual({
        ...nextAppTsconfig,
        exclude: ['node_modules', 'infrastructure'],
      })
    })

    it('keeps node_modules excluded when the tsconfig had no exclude list', async () => {
      // Setting `exclude` replaces TypeScript's default list rather than adding to it.
      const withoutExclude = {
        compilerOptions: nextAppTsconfig.compilerOptions,
        include: nextAppTsconfig.include,
      }
      await fs.writeFile(tsconfigPath(), JSON.stringify(withoutExclude), 'utf-8')

      await runInitDeploy()

      expect(await readTsconfig()).toEqual({
        ...withoutExclude,
        exclude: ['node_modules', 'infrastructure'],
      })
    })

    it('adds the entry once across re-runs', async () => {
      await fs.writeFile(tsconfigPath(), JSON.stringify(nextAppTsconfig), 'utf-8')

      await runInitDeploy()
      await runInitDeploy()

      expect(await readTsconfig()).toEqual({
        ...nextAppTsconfig,
        exclude: ['node_modules', 'infrastructure'],
      })
    })

    it.each(['infrastructure', './infrastructure/', 'infrastructure/**', 'infrastructure/**/*'])(
      'leaves a tsconfig that already excludes %s byte-for-byte untouched',
      async (pattern) => {
        // Unindented, so any rewrite would show as a byte difference.
        const text = JSON.stringify({ ...nextAppTsconfig, exclude: ['node_modules', pattern] })
        await fs.writeFile(tsconfigPath(), text, 'utf-8')

        await runInitDeploy()

        expect(await fs.readFile(tsconfigPath(), 'utf-8')).toBe(text)
      },
    )

    it('does not rewrite a tsconfig.json with comments, and asks for the edit instead', async () => {
      // Legal in a tsconfig.json, rejected by JSON.parse. A rewrite would delete the comment.
      const text =
        '{\n  // strict mode\n  "compilerOptions": { "strict": true },\n  "exclude": ["node_modules"]\n}\n'
      await fs.writeFile(tsconfigPath(), text, 'utf-8')

      await runInitDeploy()

      expect(await fs.readFile(tsconfigPath(), 'utf-8')).toBe(text)
      expect(
        warnings().some((m) => m.includes('not plain JSON') && m.includes('"infrastructure"')),
      ).toBe(true)
    })

    it('leaves a tsconfig that inherits its exclude through extends untouched, and asks for the edit', async () => {
      // An exclude written into this file would replace the base config's list, dropping its entries.
      const text = JSON.stringify({ extends: './tsconfig.base.json', include: ['**/*.ts'] })
      await fs.writeFile(tsconfigPath(), text, 'utf-8')

      await runInitDeploy()

      expect(await fs.readFile(tsconfigPath(), 'utf-8')).toBe(text)
      expect(
        warnings().some((m) => m.includes('"extends"') && m.includes('"infrastructure"')),
      ).toBe(true)
    })

    it('adds to an exclude list that an extending tsconfig writes itself', async () => {
      const withExtends = { extends: './tsconfig.base.json', exclude: ['node_modules', 'dist'] }
      await fs.writeFile(tsconfigPath(), JSON.stringify(withExtends), 'utf-8')

      await runInitDeploy()

      expect(await readTsconfig()).toEqual({
        ...withExtends,
        exclude: ['node_modules', 'dist', 'infrastructure'],
      })
    })

    it('asks for the edit when there is no tsconfig.json', async () => {
      await runInitDeploy()

      await expect(fs.access(tsconfigPath())).rejects.toThrow()
      expect(
        warnings().some(
          (m) => m.includes('No tsconfig.json found') && m.includes('"infrastructure"'),
        ),
      ).toBe(true)
      // The scaffolded infrastructure/tsconfig.json extends the missing file, so the deploy's
      // type-check fails until it exists.
      expect(
        warnings().some(
          (m) => m.includes('No tsconfig.json found') && m.includes('infrastructure/tsconfig.json'),
        ),
      ).toBe(true)
    })
  })

  it('creates GitHub Actions workflow', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    expect(workflow).toContain('Deploy CMS')
    // `cdk deploy` is what actually ships code AND rolls the worker ASG.
    // The previous template stopped at `docker build` and did nothing with
    // the image, so infra changes never left the developer's laptop.
    expect(workflow).toContain('cdk deploy')
    // OIDC, not long-lived keys.
    expect(workflow).toContain('id-token: write')
    expect(workflow).toContain('configure-aws-credentials')
  })

  it('does not pair cdk deploy with a conflicting update-function-code step', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    // Regression guard. The stack supplies the image as a CDK asset
    // (DockerImageCode.fromImageAsset), so `cdk deploy` builds and publishes
    // it. Adding an ECR push + `aws lambda update-function-code` builds the
    // image twice and leaves the function's image URI out of sync with
    // CloudFormation -- the next `cdk deploy` touching the function then
    // silently reverts the code. Only the explanatory comment may mention it.
    const uncommented = workflow
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n')
    expect(uncommented).not.toContain('update-function-code')
    expect(uncommented).not.toContain('amazon-ecr-login')
  })

  // ---------------------------------------------------------------------
  // The CDK app. Without these the generated workflow's `cdk deploy` has
  // nothing to deploy against: `cdk deploy` with no --app requires a cdk.json,
  // and `cdk init` cannot supply one (it refuses to run in a non-empty
  // directory). That is the gap these files close.
  // ---------------------------------------------------------------------

  it('scaffolds a CDK app: cdk.json, bin/app.ts and lib/cms-stack.ts', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const cdkJson = JSON.parse(await fs.readFile(path.join(tmpDir, 'cdk.json'), 'utf-8'))
    // `cdk deploy` resolves the app through this command; if it does not point
    // at a file that exists, every deploy fails on its first step.
    expect(cdkJson.app).toContain('infrastructure/bin/app.ts')

    const appEntry = await fs.readFile(path.join(tmpDir, 'infrastructure/bin/app.ts'), 'utf-8')
    expect(appEntry).toContain('CmsStack')

    const stack = await fs.readFile(path.join(tmpDir, 'infrastructure/lib/cms-stack.ts'), 'utf-8')
    expect(stack).toContain('CanopyCmsService')
    expect(stack).toContain("from 'canopycms-cdk'")
  })

  it('type-checks the CDK app with infrastructure/tsconfig.json before touching AWS', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    // tsx runs the CDK app without type-checking it, and the app's tsconfig.json excludes
    // infrastructure/, so this step is the only check a misspelled CanopyCmsService prop meets.
    // scaffold-synth.test.ts (canopycms-cdk) runs the command; this pins that it exists and when.
    const tsconfig = await fs.readFile(path.join(tmpDir, 'infrastructure/tsconfig.json'), 'utf-8')
    expect(tsconfig).toContain('"noEmit": true')

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    const lines = workflow.split('\n').map((line) => line.trim())
    const typeCheck = lines.indexOf('npx tsc --noEmit -p infrastructure')
    const credentials = lines.findIndex((line) =>
      line.startsWith('uses: aws-actions/configure-aws-credentials'),
    )
    const deploy = lines.findIndex((line) => line.startsWith('run: npx cdk deploy'))
    // All three present, or the ordering below would pass on a missing line.
    expect(typeCheck).toBeGreaterThan(-1)
    expect(credentials).toBeGreaterThan(-1)
    expect(deploy).toBeGreaterThan(-1)
    expect(typeCheck).toBeLessThan(credentials)
    expect(typeCheck).toBeLessThan(deploy)
  })

  it('keeps an existing infrastructure/tsconfig.json unless --force', async () => {
    const tsconfigPath = path.join(tmpDir, 'infrastructure/tsconfig.json')
    await fs.mkdir(path.dirname(tsconfigPath), { recursive: true })
    await fs.writeFile(tsconfigPath, 'existing', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })
    expect(await fs.readFile(tsconfigPath, 'utf-8')).toBe('existing')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: true, nonInteractive: true })
    expect(await fs.readFile(tsconfigPath, 'utf-8')).toContain('"noEmit": true')
  })

  it('ships no CDKv1 feature flags in cdk.json context', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    // CDKv2 hard-rejects flags that only existed in v1 (UnsupportedFeatureFlag
    // at synth). The scaffold therefore ships an empty context deliberately --
    // the canopycms-cdk constructs are tested under default flags.
    const cdkJson = JSON.parse(await fs.readFile(path.join(tmpDir, 'cdk.json'), 'utf-8'))
    expect(cdkJson.context).toEqual({})
  })

  it('deploys the scaffolded stack by name, never --all', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    const appEntry = await fs.readFile(path.join(tmpDir, 'infrastructure/bin/app.ts'), 'utf-8')

    // `--all` on an adopter who kept their own cdk.json would deploy THEIR
    // unrelated stacks on every content merge, with the OIDC role they just
    // created. Deploying by name fails loudly instead.
    const deployLine = workflow
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('run: npx cdk deploy'))
    expect(deployLine).toBeDefined()
    expect(deployLine).not.toContain('--all')

    const deployedStack = deployLine!.replace('run: npx cdk deploy', '').trim().split(/\s+/)[0]
    expect(appEntry).toContain(`new CmsStack(app, '${deployedStack}'`)
  })

  it('passes every variable the scaffolded app requires through the Deploy step', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const appEntry = await fs.readFile(path.join(tmpDir, 'infrastructure/bin/app.ts'), 'utf-8')
    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )

    // Each `required('X')` throws at synth when X is unset, so a variable
    // present in app.ts but absent from the workflow's env block is a
    // guaranteed red first deploy. Derived from the file rather than
    // hardcoded, so the two cannot drift apart silently.
    const requiredVars = [...appEntry.matchAll(/required\('([A-Z0-9_]+)'\)/g)].map((m) => m[1])
    expect(requiredVars.length).toBeGreaterThan(0)

    const deployStep = workflow.slice(workflow.indexOf('- name: Deploy'))
    for (const name of requiredVars) {
      expect(deployStep).toContain(`${name}: \${{`)
    }
  })

  it('triggers on dependency and CDK-config changes, not only content', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    // A dependency bump changes what the image contains; without these the
    // Lambda keeps running the old tree until an unrelated content change
    // happens to ship it.
    expect(workflow).toContain("- 'cdk.json'")
    // infrastructure/tsconfig.json extends it, so a change to it alone can fail the type-check.
    expect(workflow).toContain("- 'tsconfig.json'")
    expect(workflow).toContain("- 'package.json'")
    expect(workflow).toContain("- 'package-lock.json'")
  })

  it('checks every CDK dependency init-deploy tells adopters to install', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    // The two lists drifted once already: the loop covered four packages while
    // the error message it prints named all five, so a missing `aws-cdk` let
    // `npx cdk deploy` float on whatever CLI version it fetched that day.
    // Tokenized, not a substring check: `aws-cdk-lib` contains `aws-cdk`, so
    // `toContain('aws-cdk')` would have passed against the very list this
    // test exists to reject.
    const loop = /for pkg in (.+?); do/.exec(workflow)
    if (!loop) throw new Error('generated workflow has no CDK dependency check loop')
    const checked = loop[1].trim().split(/\s+/)
    expect([...checked].sort()).toEqual([...CDK_DEPENDENCIES].sort())
  })

  it('defaults the trigger branch to main outside a git repository', async () => {
    // tmpDir has no git remote, so detection must fall back rather than throw.
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    expect(workflow).toContain('branches: [main]')
  })

  it('defaults to npm commands in both the workflow and the Dockerfile', async () => {
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')

    expect(workflow).toContain('run: npm ci')
    expect(dockerfile).toContain('RUN npm ci')
    expect(dockerfile).toContain('RUN npm run build')
  })

  it('uses pnpm commands in BOTH files when the project uses pnpm', async () => {
    await fs.writeFile(path.join(tmpDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const workflow = await fs.readFile(
      path.join(tmpDir, '.github/workflows/deploy-cms.yml'),
      'utf-8',
    )
    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')

    // Both, deliberately. Fixing only the workflow moves the failure one step
    // later, into the image build that `cdk deploy` runs -- `npm ci` there
    // fails just as hard with no package-lock.json.
    expect(workflow).toContain('pnpm install --frozen-lockfile')
    expect(workflow).toContain("- 'pnpm-lock.yaml'")
    expect(workflow).not.toContain('run: npm ci')
    // pnpm-workspace.yaml carries pnpm 11's allowBuilds decisions, without which
    // the image's frozen install fails on unapproved dependency build scripts
    // (es5-ext through the editor, sharp through Next). The `[l]` glob keeps it
    // optional for projects that have none.
    expect(dockerfile).toContain('COPY package.json pnpm-lock.yaml pnpm-workspace.yam[l] ./')
    expect(dockerfile).toContain('RUN corepack enable && pnpm install --frozen-lockfile')
    expect(dockerfile).toContain('RUN pnpm run build')
    expect(dockerfile).not.toContain('npm ci')
  })

  it('distinguishes Yarn classic from Berry, which the lockfile name cannot', async () => {
    // The two need different install flags and a different Docker build
    // context, and `yarn.lock` is called the same thing in both. Only the
    // contents tell them apart, so we read them.
    await fs.writeFile(path.join(tmpDir, 'yarn.lock'), '# yarn lockfile v1\n', 'utf-8')
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })
    expect(await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')).toContain(
      'yarn install --frozen-lockfile',
    )

    await fs.writeFile(path.join(tmpDir, 'yarn.lock'), '__metadata:\n  version: 8\n', 'utf-8')
    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: true, nonInteractive: true })
    const berry = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(berry).toContain('yarn install --immutable')
    // Berry reads its linker config at install time, so .yarnrc.yml has to be
    // in the build context before the install layer runs.
    expect(berry).toContain('COPY package.json yarn.lock .yarnrc.yml ./')
  })

  it('honours an explicit packageManager field over the lockfile', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'adopter', packageManager: 'pnpm@10.12.1' }),
      'utf-8',
    )

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain('pnpm install --frozen-lockfile')
  })

  it('skips an existing cdk.json and keeps the adopter CDK app intact', async () => {
    const existing = '{ "app": "npx ts-node bin/their-app.ts" }'
    await fs.writeFile(path.join(tmpDir, 'cdk.json'), existing, 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    expect(await fs.readFile(path.join(tmpDir, 'cdk.json'), 'utf-8')).toBe(existing)
    // Assert the skip is SELECTIVE, not a command that writes no cdk.json at
    // all -- otherwise this test passes just as happily against a build with
    // no CDK scaffolding whatsoever, which is what it is meant to rule out.
    const stack = await fs.readFile(path.join(tmpDir, 'infrastructure/lib/cms-stack.ts'), 'utf-8')
    expect(stack).toContain('CanopyCmsService')
  })

  it('reads the package manager from the workspace root when run in a subpackage', async () => {
    // A monorepo keeps its lockfile and `packageManager` at the repo root
    // while the Next app -- where `canopycms init` tells you to run -- is
    // apps/site. Looking only at the app directory returns npm for a pnpm
    // repo and writes `npm ci` into both generated files: silently wrong, in
    // exactly the way this detection exists to prevent.
    await fs.writeFile(path.join(tmpDir, '.git'), 'fake repo root marker', 'utf-8')
    await fs.writeFile(path.join(tmpDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8')
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"root"}', 'utf-8')

    const appDir = path.join(tmpDir, 'apps/site')
    await fs.mkdir(appDir, { recursive: true })
    await fs.writeFile(path.join(appDir, 'package.json'), '{"name":"site"}', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: appDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(appDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain('pnpm install --frozen-lockfile')
  })

  it('does not inherit a package manager from outside the repository', async () => {
    // The upward walk must stop at the repo root. A project with no evidence
    // of its own must fall back to npm rather than adopt whatever an
    // unrelated ancestor directory happens to use.
    await fs.writeFile(path.join(tmpDir, '.git'), 'fake repo root marker', 'utf-8')
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"root"}', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const dockerfile = await fs.readFile(path.join(tmpDir, 'Dockerfile.cms'), 'utf-8')
    expect(dockerfile).toContain('RUN npm ci')
  })

  it('overwrites the scaffolded CDK files with --force', async () => {
    await fs.mkdir(path.join(tmpDir, 'infrastructure/lib'), { recursive: true })
    await fs.writeFile(path.join(tmpDir, 'infrastructure/lib/cms-stack.ts'), 'existing', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: true, nonInteractive: false })

    const content = await fs.readFile(path.join(tmpDir, 'infrastructure/lib/cms-stack.ts'), 'utf-8')
    expect(content).toContain('CanopyCmsService')
  })

  it('skips existing files in non-interactive mode', async () => {
    const dockerfilePath = path.join(tmpDir, 'Dockerfile.cms')
    await fs.writeFile(dockerfilePath, 'existing', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: false, nonInteractive: true })

    const content = await fs.readFile(dockerfilePath, 'utf-8')
    expect(content).toBe('existing')
  })

  it('overwrites existing files with --force', async () => {
    const dockerfilePath = path.join(tmpDir, 'Dockerfile.cms')
    await fs.writeFile(dockerfilePath, 'existing', 'utf-8')

    await initDeployAws({ cloud: 'aws', projectDir: tmpDir, force: true, nonInteractive: false })

    const content = await fs.readFile(dockerfilePath, 'utf-8')
    expect(content).not.toBe('existing')
    expect(content).toContain('lambda-adapter')
  })
})

describe('workerRunOnce', () => {
  let tmpDir: string
  const originalWorkspaceRoot = process.env.CANOPYCMS_WORKSPACE_ROOT

  beforeEach(async () => {
    mockConsole()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-worker-test-'))
    // Redirect the prod workspace to tmpDir so getTaskQueueDir doesn't point to /mnt/efs
    process.env.CANOPYCMS_WORKSPACE_ROOT = tmpDir
  })

  afterEach(async () => {
    process.env.CANOPYCMS_WORKSPACE_ROOT = originalWorkspaceRoot
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  // Helper: write a config fixture that jiti can actually import.
  // We use a plain-object default export matching the shape `defineCanopyConfig()` produces
  // (`{ server: {...} }`) so tests don't need to resolve the real canopycms package import.
  async function writeConfig(mode: string | null): Promise<void> {
    const modeField = mode === null ? '' : `mode: '${mode}',`
    await fs.writeFile(
      path.join(tmpDir, 'canopycms.config.ts'),
      `export default { server: { ${modeField} } }`,
      'utf-8',
    )
  }

  it('throws when prod mode has pending tasks (prevents silent task loss)', async () => {
    await writeConfig('prod')

    // Enqueue a task in the prod task directory (redirected to tmpDir via env var)
    const { getTaskQueueDir } = await import('../task-queue/task-queue-config')
    const { enqueueTask } = await import('../task-queue/cms-task-queue')
    const taskDir = getTaskQueueDir({ mode: 'prod' })
    await enqueueTask(taskDir, { action: 'push-branch', payload: { branch: 'feature-x' } })

    await expect(workerRunOnce({ projectDir: tmpDir })).rejects.toThrow(
      /prod.*full worker daemon|full worker daemon.*prod/i,
    )

    // Critical: tasks must remain in pending/ — NOT moved to processing/.
    // The original fix called dequeueTask() before throwing, which stranded
    // tasks in processing/ and made them harder to recover than leaving them pending.
    const pendingFiles = await fs.readdir(path.join(taskDir, 'pending'))
    expect(pendingFiles).toHaveLength(1)
    const processingDir = path.join(taskDir, 'processing')
    const processingFiles = await fs.readdir(processingDir).catch(() => [])
    expect(processingFiles).toHaveLength(0)
  })

  it('warns and skips tasks in dev mode (expected behavior for dev-only workflow)', async () => {
    await writeConfig('dev')
    // No tasks enqueued — should complete without error
    await expect(workerRunOnce({ projectDir: tmpDir })).resolves.toBeUndefined()
  })

  it('defaults to dev when canopycms.config.ts is missing', async () => {
    // No config file — unconfigured project should default to dev, not error.
    await expect(workerRunOnce({ projectDir: tmpDir })).resolves.toBeUndefined()
  })

  it('throws when the config file is present but fails to import', async () => {
    // A syntactically broken config must NOT silently default to dev — in a real
    // prod deployment that would cause workerRunOnce to fall through to the dev
    // task-skip path and silently discard pending prod tasks.
    await fs.writeFile(
      path.join(tmpDir, 'canopycms.config.ts'),
      `this is not valid typescript {{{ <- syntax error`,
      'utf-8',
    )
    await expect(workerRunOnce({ projectDir: tmpDir })).rejects.toThrow(
      /Failed to load CanopyCMS config/,
    )
  })

  it('throws when the config has no mode field', async () => {
    // Invalid shape — the detector should not guess.
    await writeConfig(null)
    await expect(workerRunOnce({ projectDir: tmpDir })).rejects.toThrow(
      /expected server\.mode to be a string/,
    )
  })

  it('throws when the config has an unexpected mode value', async () => {
    await writeConfig('staging')
    await expect(workerRunOnce({ projectDir: tmpDir })).rejects.toThrow(
      /mode must be 'prod' or 'dev'/,
    )
  })

  it('reads mode from a dynamically-computed expression (regex-detector would miss this)', async () => {
    // The previous regex-based detector could not see through function calls or
    // conditional expressions. With jiti we actually evaluate the module, so
    // `mode` resolves to its real runtime value regardless of how it was written.
    await fs.writeFile(
      path.join(tmpDir, 'canopycms.config.ts'),
      [
        `const computeMode = () => 'prod' as const`,
        `export default { server: { mode: computeMode() } }`,
      ].join('\n'),
      'utf-8',
    )

    // Enqueue a task so we can observe the prod-mode guard firing.
    const { getTaskQueueDir } = await import('../task-queue/task-queue-config')
    const { enqueueTask } = await import('../task-queue/cms-task-queue')
    const taskDir = getTaskQueueDir({ mode: 'prod' })
    await enqueueTask(taskDir, { action: 'push-branch', payload: { branch: 'feature-x' } })

    // If the detector still used regex, it would match neither `mode: computeMode()`
    // nor any literal 'prod', fall through to dev, and dequeueTask would silently
    // skip the task. The jiti-based detector should resolve the real value and throw.
    await expect(workerRunOnce({ projectDir: tmpDir })).rejects.toThrow(
      /prod.*full worker daemon|full worker daemon.*prod/i,
    )

    const pendingFiles = await fs.readdir(path.join(taskDir, 'pending'))
    expect(pendingFiles).toHaveLength(1)
  })
})
