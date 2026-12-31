import path from 'node:path'
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- the factory the rule points to
import { simpleGit, type SimpleGit, type SimpleGitOptions } from 'simple-git'

import { getErrorMessage } from './error'

/**
 * The one place a simple-git instance is made, and the environment its git runs in. ESLint's
 * `no-restricted-imports` rejects a value import of `simple-git` anywhere else outside tests.
 *
 * Every instance is `strict`: a config key or supplied `GIT_*` variable not named for it is an error
 * before git starts, unless simple-git's own list calls the key harmless, and an inherited one is
 * dropped.
 * What an instance may do beyond that is its caller's to ask for, option by option; nothing is
 * granted to all of them because one needs it.
 */

/**
 * Child environment for spawned git processes: a deterministic ALLOWLIST of
 * process basics plus the author/tracing families. simple-git's `.env()`
 * REPLACES the child env entirely, so whatever git needs from the host is named here.
 *
 * GIT_CONFIG_* stays out, since it can inject arbitrary settings. Host
 * config such as the safe.directory workaround for uid-mismatched EFS clones
 * belongs in the image's SYSTEM gitconfig — Dockerfile.cms.template's
 * `git config --system` line.
 */
const GIT_ENV_PASSTHROUGH =
  /^(PATH|HOME|USER|LANG|LC_[A-Z]+|TZ|TMPDIR|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|GIT_TERMINAL_PROMPT|GIT_TRACE[0-9A-Z_]*)$/
/**
 * Forces the "C" locale on every `gitChildEnv` caller. Push-rejection
 * classification (`utils/git.ts`'s `isNonFastForwardRejection`) matches git's
 * literal English rejection strings (`[rejected]`, `non-fast-forward`, the
 * "Updates were rejected because" hint), all of them gettext-translated: a host
 * that sets a LANG/LC_* of its own would silently turn that classifier into a
 * permanent no-op. LC_ALL outranks LANG and every other LC_* category in
 * gettext's resolution order, so both are pinned. Applied AFTER the passthrough
 * loop so it beats any LANG/LC_* carried through from process.env, and BEFORE
 * `overrides` so an explicit override still wins.
 */
const FORCE_C_LOCALE = { LC_ALL: 'C', LANG: 'C' }
export function gitChildEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && GIT_ENV_PASSTHROUGH.test(key)) env[key] = value
  }
  return { ...env, ...FORCE_C_LOCALE, ...overrides }
}

/**
 * Child env for git commands that talk to a NETWORK remote (the worker's
 * GitHub fetch/push).
 *
 * Deliberately NOT `gitChildEnv`: that allowlist is for LOCAL operations and
 * drops `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`/`GIT_SSL_*`,
 * which on the GitHub calls would break every adopter who reaches GitHub
 * through a corporate proxy or a custom CA bundle.
 *
 * `GIT_SSH_COMMAND` stays out even though it is a "network" variable: it runs a
 * command, and the worker's GitHub gateway builds an `https://` URL, so the
 * worker never reaches GitHub over SSH.
 */
const GIT_NETWORK_ENV_PASSTHROUGH =
  /^((HTTPS?|ALL)_PROXY|(https?|all)_proxy|NO_PROXY|no_proxy|GIT_SSL_(CAINFO|CAPATH|NO_VERIFY|VERSION)|CURL_CA_BUNDLE|SSL_CERT_(FILE|DIR)|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/

export function gitNetworkChildEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (GIT_ENV_PASSTHROUGH.test(key) || GIT_NETWORK_ENV_PASSTHROUGH.test(key)) env[key] = value
  }
  return { ...env, ...FORCE_C_LOCALE }
}

/** The `GIT_*` variables this package gives a child env of its own. None names a program to run. */
const SUPPLIED_GIT_ENV =
  /^GIT_((AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|TERMINAL_PROMPT|TRACE[0-9A-Z_]*|SSL_(CAINFO|CAPATH|NO_VERIFY|VERSION)|CEILING_DIRECTORIES|DIR|WORK_TREE|INDEX_FILE|NO_LAZY_FETCH|OPTIONAL_LOCKS|NO_REPLACE_OBJECTS)$/

/**
 * The `GIT_*` variables git keeps from the host when an instance has no env of its own: who
 * commits, where the user's config is, how far git looks for a repository, and tracing. simple-git
 * drops every other one, and `EDITOR`, `PAGER` and the like. `GIT_DIR` and `GIT_INDEX_FILE` are
 * left out on purpose: a git hook sets them, and they would aim a command at the hook's repository
 * instead of the one it names.
 */
const INHERITED_GIT_ENV =
  /^GIT_((AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|TERMINAL_PROMPT|TRACE[0-9A-Z_]*|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG_(GLOBAL|SYSTEM|NOSYSTEM|COUNT|KEY_\d+|VALUE_\d+))$/

const KILLED_BY_SIGNAL = 'git was killed by a signal before it finished'

/**
 * Whether `err` is a git that a signal killed, so it answered nothing. A `catch` that reads a git
 * failure as "no such repository" or "no such ref", and then deletes or overwrites on that answer,
 * must rethrow this one. By message, since simple-git rejects with an error of its own.
 */
export function isGitKilled(err: unknown): boolean {
  return getErrorMessage(err).includes(KILLED_BY_SIGNAL)
}

/**
 * simple-git reads a git that exited by signal (exit code null, often with no stderr) as success,
 * so a clone, merge or push the OOM killer stopped would pass for complete. A git that exits
 * non-zero with nothing on stderr still resolves, with empty output: callers that care check for it.
 */
function failOnSignalExit(
  error: Buffer | Error | undefined,
  result: { exitCode: number },
): Buffer | Error | undefined {
  if (error) return error
  if ((result.exitCode as number | null) === null) {
    return new Error(KILLED_BY_SIGNAL)
  }
  return undefined
}

export interface GitClientOptions extends Partial<
  Pick<SimpleGitOptions, 'baseDir' | 'timeout' | 'abort'>
> {
  /** Git's whole environment. Without one it inherits the host's, `GIT_*` only as {@link INHERITED_GIT_ENV} allows. */
  env?: Record<string, string>
  /** `key=value` settings given to every command as `-c`. Their keys are allowed. */
  config?: readonly string[]
  /** Further config keys its commands may set, by `-c` or `git config`. */
  configKeys?: readonly string[]
  /** Allow `--upload-pack` and `--receive-pack`, which name a command git runs. */
  packCommands?: boolean
}

/** A simple-git instance that can do what `options` name and no more. See the module comment. */
export function createGit(options: GitClientOptions = {}): SimpleGit {
  const { env, config = [], configKeys = [], packCommands = false, ...rest } = options
  const allowed = env ? SUPPLIED_GIT_ENV : INHERITED_GIT_ENV
  const git = simpleGit({
    ...rest,
    strict: true,
    errors: failOnSignalExit,
    config: [...config],
    allowConfig: [...config.map((setting) => setting.split('=', 1)[0]), ...configKeys],
    allowEnvironment: Object.keys(env ?? process.env).filter((name) => allowed.test(name)),
    unsafe: { allowUnsafePack: packCommands },
  })
  return env ? git.env(env) : git
}

/**
 * {@link createGit} for the repository whose git directory is `gitDir`, named outright by `GIT_DIR`:
 * `safe.bareRepository=explicit` refuses a bare repository found from the working directory.
 */
export function createGitIn(
  gitDir: string,
  options: Omit<GitClientOptions, 'env'> = {},
): SimpleGit {
  // Resolved, an empty path would be the working directory: some other repository.
  if (gitDir === '') throw new Error('createGitIn needs a git directory')
  return createGit({ ...options, env: gitChildEnv({ GIT_DIR: path.resolve(gitDir) }) })
}
