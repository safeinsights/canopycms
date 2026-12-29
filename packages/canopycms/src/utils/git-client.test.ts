/**
 * The simple-git factory (git-client.ts) and the environments it hands git. A `git` shim first on
 * PATH stands in for git where a test needs its environment, or a git that dies.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createGit, createGitIn, gitChildEnv, gitNetworkChildEnv } from './git-client'

describe('gitChildEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('passes through allowlisted basics (PATH, HOME) and author/tracing families', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin')
    vi.stubEnv('HOME', '/home/probe')
    vi.stubEnv('GIT_AUTHOR_NAME', 'Env Probe')
    vi.stubEnv('GIT_TRACE2', '1')

    const env = gitChildEnv({})

    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/home/probe')
    expect(env.GIT_AUTHOR_NAME).toBe('Env Probe')
    expect(env.GIT_TRACE2).toBe('1')
  })

  it('drops non-allowlisted vars (GIT_SSH_COMMAND, HTTPS_PROXY, GIT_CONFIG_COUNT, GIT_EDITOR)', () => {
    vi.stubEnv('GIT_SSH_COMMAND', 'ssh -oStrictHostKeyChecking=no')
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080')
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_EDITOR', 'vim')

    const env = gitChildEnv({})

    expect(env.GIT_SSH_COMMAND).toBeUndefined()
    expect(env.HTTPS_PROXY).toBeUndefined()
    expect(env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(env.GIT_EDITOR).toBeUndefined()
  })

  it('gitNetworkChildEnv keeps proxy/TLS vars that the local-ops allowlist drops', () => {
    // Regression guard: routing the worker's GitHub fetch/push through
    // gitChildEnv would have silently broken every adopter reaching GitHub
    // through a corporate proxy or custom CA bundle.
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080')
    vi.stubEnv('NO_PROXY', 'internal.example')
    vi.stubEnv('GIT_SSL_CAINFO', '/etc/ssl/corp.pem')
    vi.stubEnv('NODE_EXTRA_CA_CERTS', '/etc/ssl/extra.pem')

    const env = gitNetworkChildEnv()

    expect(env.HTTPS_PROXY).toBe('http://proxy.example:8080')
    expect(env.NO_PROXY).toBe('internal.example')
    expect(env.GIT_SSL_CAINFO).toBe('/etc/ssl/corp.pem')
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/extra.pem')
  })

  it('gitNetworkChildEnv still drops GIT_SSH_COMMAND (it runs a command; GitHub is reached over https)', () => {
    vi.stubEnv('GIT_SSH_COMMAND', 'ssh -i /keys/id')

    expect(gitNetworkChildEnv().GIT_SSH_COMMAND).toBeUndefined()
  })

  it('gitNetworkChildEnv still forces the C locale so rejection text stays matchable', () => {
    vi.stubEnv('LANG', 'fr_FR.UTF-8')
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8')

    const env = gitNetworkChildEnv()

    expect(env.LC_ALL).toBe('C')
    expect(env.LANG).toBe('C')
  })

  it('gitNetworkChildEnv drops editor and GIT_CONFIG_* vars simple-git refuses to spawn with', () => {
    vi.stubEnv('GIT_EDITOR', 'vim')
    vi.stubEnv('EDITOR', 'vim')
    vi.stubEnv('GIT_CONFIG_COUNT', '1')

    const env = gitNetworkChildEnv()

    expect(env.GIT_EDITOR).toBeUndefined()
    expect(env.EDITOR).toBeUndefined()
    expect(env.GIT_CONFIG_COUNT).toBeUndefined()
  })

  it('overrides win over process.env values', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin')

    const env = gitChildEnv({ PATH: '/overridden/path' })

    expect(env.PATH).toBe('/overridden/path')
  })

  it('forces LC_ALL/LANG to C regardless of ambient locale (push-rejection classification depends on stable English git output)', () => {
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8')
    vi.stubEnv('LANG', 'de_DE.UTF-8')

    const env = gitChildEnv({})

    expect(env.LC_ALL).toBe('C')
    expect(env.LANG).toBe('C')
  })

  it('forces LC_ALL/LANG to C even when no ambient locale is set', () => {
    vi.stubEnv('LC_ALL', undefined)
    vi.stubEnv('LANG', undefined)

    const env = gitChildEnv({})

    expect(env.LC_ALL).toBe('C')
    expect(env.LANG).toBe('C')
  })
})

describe('createGit', () => {
  let root: string
  let repo: string
  let bare: string
  let marker: string

  const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe' }).toString()
  const markerExists = () =>
    fs.access(marker).then(
      () => true,
      () => false,
    )

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-git-client-')))
    repo = path.join(root, 'repo')
    bare = path.join(root, 'bare.git')
    marker = path.join(root, 'marker')
    git('init', '-q', '-b', 'main', repo)
    git(
      '-C',
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t.test',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'one',
    )
    git('clone', '-q', '--bare', repo, bare)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(root, { recursive: true, force: true })
  })

  /** Puts a `git` that runs `script` first on PATH. */
  const shimGit = async (script: string) => {
    const bin = path.join(root, 'bin')
    await fs.mkdir(bin)
    await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
  }

  const kinds = [
    ['inheriting the host env', () => createGit({ baseDir: repo })],
    ['with an env of its own', () => createGit({ baseDir: repo, env: gitChildEnv({}) })],
    ['in a named git directory', () => createGitIn(bare)],
    ['allowed pack commands', () => createGit({ baseDir: repo, packCommands: true })],
  ] as const

  describe.each(kinds)('%s', (_label, make) => {
    it('fails when git is killed by a signal, though it wrote nothing', async () => {
      await shimGit('kill -9 $$')
      await expect(make().raw(['rev-parse', 'HEAD'])).rejects.toThrow(/killed by a signal/)
    })

    it('resolves empty when git exits non-zero in silence', async () => {
      expect(await make().raw(['config', '--get', 'no.such-key'])).toBe('')
    })

    it.each([
      'trailer.x.cmd',
      'trailer.x.command',
      'include.path',
      'includeIf.gitdir:.path',
      'core.sshCommand',
      'core.hooksPath',
      'alias.status',
      'filter.x.process',
      'URL.ext::sh.insteadOf',
      'never.heardOf',
    ])('refuses the config key %s however it is given', async (key) => {
      const setting = `${key}=touch ${marker}`
      await expect(make().raw(['-c', setting, 'rev-parse', 'HEAD'])).rejects.toThrow(
        /not permitted/,
      )
      await expect(make().raw(['config', '--local', key, 'x'])).rejects.toThrow(/not permitted/)
      await expect(make().clone(bare, path.join(root, 'clone'), ['-c', setting])).rejects.toThrow(
        /not permitted/,
      )
      expect(await markerExists()).toBe(false)
    })
  })

  it('allows exactly the config keys it is given, pinned or not', async () => {
    const client = createGit({
      baseDir: repo,
      config: ['core.hooksPath=/dev/null'],
      configKeys: ['canopycms.managed'],
    })
    expect((await client.raw(['config', '--get', 'core.hooksPath'])).trim()).toBe('/dev/null')
    await client.addConfig('canopycms.managed', 'true')
    await expect(client.addConfig('core.fsmonitor', 'x')).rejects.toThrow(/not permitted/)
    await expect(client.addConfig('core.hooksPathX', 'x')).rejects.toThrow(/not permitted/)
  })

  it.each([
    ['push', (value: string) => ['push', bare, 'HEAD:refs/heads/x', value]],
    ['fetch', (value: string) => ['fetch', bare, value]],
  ])('runs no command an argument of %s names, spelled out or abbreviated', async (_task, args) => {
    for (const option of [
      '--receive-pack',
      '--receive-p',
      '--exec',
      '--exe',
      '--upload-pack',
      '--upload-p',
    ]) {
      await expect(
        createGit({ baseDir: repo }).raw(args(`${option}=touch ${marker};`)),
      ).rejects.toThrow()
      expect(await markerExists(), option).toBe(false)
    }
  })

  it('runs a pack command only where packCommands allows it, and never an abbreviated one', async () => {
    const client = createGit({ baseDir: repo, packCommands: true })
    const push = (option: string) =>
      client.raw(['push', `${option}=touch ${marker};`, bare, 'HEAD:refs/heads/x'])
    await expect(push('--receive-p')).rejects.toThrow(/abbreviated/)
    expect(await markerExists()).toBe(false)
    await expect(push('--receive-pack')).rejects.toThrow()
    expect(await markerExists()).toBe(true)
  })

  it.each([
    'GIT_SSH_COMMAND',
    'GIT_SSH',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_EXEC_PATH',
    'GIT_EXTERNAL_DIFF',
    'GIT_PROXY_COMMAND',
    'GIT_EDITOR',
    'GIT_NEVER_HEARD_OF',
    'EDITOR',
    'VISUAL',
    'PAGER',
  ])('refuses %s in an env of its own', async (name) => {
    await expect(
      createGit({ baseDir: repo, env: gitChildEnv({ [name]: '0' }) }).raw(['rev-parse', 'HEAD']),
    ).rejects.toThrow(new RegExp(`"${name}"`))
  })

  it("keeps from the host env who commits and the user's config, and drops what runs or redirects", async () => {
    await shimGit('env')
    const kept = {
      GIT_AUTHOR_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: 'dev@t.test',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '*',
      GIT_CEILING_DIRECTORIES: root,
      HTTPS_PROXY: 'http://proxy.example:8080',
    }
    const dropped = {
      GIT_DIR: '/elsewhere/.git',
      GIT_INDEX_FILE: '/elsewhere/index',
      GIT_WORK_TREE: '/elsewhere',
      GIT_SSH_COMMAND: 'x',
      GIT_EDITOR: 'x',
      VISUAL: 'x',
      EDITOR: 'x',
      PAGER: 'x',
    }
    for (const [name, value] of Object.entries({ ...kept, ...dropped })) vi.stubEnv(name, value)
    const seen = (await createGit({ baseDir: repo }).raw(['version'])).split('\n')
    for (const [name, value] of Object.entries(kept)) expect(seen).toContain(`${name}=${value}`)
    for (const name of Object.keys(dropped)) {
      expect(seen.filter((line) => line.startsWith(`${name}=`))).toEqual([])
    }
  })

  it('refuses an empty git directory, which would mean the working directory', () => {
    expect(() => createGitIn('')).toThrow(/needs a git directory/)
  })

  it('reads the git directory named, whatever repository surrounds the working directory', async () => {
    vi.stubEnv('GIT_DIR', path.join(repo, '.git'))
    expect((await createGitIn(bare).raw(['rev-parse', '--absolute-git-dir'])).trim()).toBe(bare)
  })
})
