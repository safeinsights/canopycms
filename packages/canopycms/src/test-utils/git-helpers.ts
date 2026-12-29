import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

import { simpleGit, type SimpleGit } from 'simple-git'

/**
 * Initialize a test git repository with CanopyCMS marker and user config.
 * This ensures the repo can be used with GitManager.ensureAuthor().
 *
 * @param baseDir - Directory to initialize git repo in
 * @param options - Optional configuration
 * @returns SimpleGit instance for the initialized repo
 *
 * @example
 * const git = await initTestRepo(tmpDir)
 * await git.add(['.'])
 * await git.commit('Initial commit')
 */
export async function initTestRepo(
  baseDir: string,
  options?: {
    /** Git user name (default: 'Test Bot') */
    userName?: string
    /** Git user email (default: 'test@canopycms.test') */
    userEmail?: string
  },
): Promise<SimpleGit> {
  const git = simpleGit({ baseDir, allowConfig: ['canopycms.managed'] })
  await git.init()
  await git.addConfig('canopycms.managed', 'true')
  await git.addConfig('user.name', options?.userName ?? 'Test Bot')
  await git.addConfig('user.email', options?.userEmail ?? 'test@canopycms.test')
  return git
}

/**
 * Open a simple-git client for inspecting or configuring a **bare** repository
 * (e.g. a test's simulated remote) by its path.
 *
 * Git refuses to discover a bare repo from a cwd inside it when
 * `safe.bareRepository=explicit` is set — sandboxed/CI git environments inject this
 * (via `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`), so a plain `simpleGit({ baseDir: bare })`
 * fails with "cannot use bare repository". This client sets `safe.bareRepository=all`
 * for its own git invocations, which is safe because the path is one the test created —
 * the same reason GitManager inspects bare remotes with an explicit `GIT_DIR`.
 */
export function openBareRepo(remotePath: string): SimpleGit {
  return simpleGit({
    baseDir: remotePath,
    config: ['safe.bareRepository=all'],
    allowConfig: ['safe.bareRepository'],
  })
}

/**
 * A `PATH` whose `git` dies by SIGKILL, silently, on the first run whose arguments contain `match`,
 * and is the real git otherwise. The shim lives in `dir`, which must exist and hold no `bin`.
 */
export async function pathWithGitKilledOnce(dir: string, match: string): Promise<string> {
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const bin = path.join(dir, 'bin')
  await fs.mkdir(bin)
  const spent = path.join(bin, 'spent')
  await fs.writeFile(
    path.join(bin, 'git'),
    `#!/bin/sh\ncase "$*" in *'${match}'*) [ -e '${spent}' ] || { : > '${spent}'; kill -9 $$; } ;; esac\n` +
      `exec '${real}' "$@"\n`,
    { mode: 0o755 },
  )
  return `${bin}:${process.env.PATH}`
}
