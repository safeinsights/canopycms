import { Construct } from 'constructs'
import {
  Annotations,
  ArnFormat,
  CfnParameter,
  Duration,
  Names,
  RemovalPolicy,
  Stack,
  Token,
  Tokenization,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cloudwatchActions,
  aws_ec2 as ec2,
  aws_efs as efs,
  aws_cloudfront as cloudfront,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_autoscaling as autoscaling,
  aws_s3 as s3,
  aws_logs as logs,
} from 'aws-cdk-lib'
import type { IBucket } from 'aws-cdk-lib/aws-s3'
import type * as sns from 'aws-cdk-lib/aws-sns'
import { attachLambdaExecutionPolicies } from './lambda-execution-role'
import {
  INSTANCE_FILES_DOWNLOAD_PATH,
  WORKER_BUNDLE_DOWNLOAD_PATH,
  workerBundleSource,
} from './worker-bundle'
import type { WorkerCode } from './worker-bundle'
import { attachEditorBehaviors } from './editor-routing'
import type { CanopyCmsAttachOptions } from './editor-routing'
import {
  GATEWAY_SPLIT_CONTRACT,
  WORKER_CAPACITY_ENV,
  WORKER_CONTRACT_BANNER_PREFIX,
  WORKER_DRAIN_HOOK_NAME,
  WORKER_SYNC_DONE_LOG_PHRASE,
  WORKER_SYNC_LOG_PHRASE,
} from './worker-lifecycle'
import {
  CANOPY_INSPECT,
  EFS_MOUNT_PATH,
  GATEWAY_LOG,
  GATEWAY_LOG_DIR,
  GATEWAY_USER,
  INSPECT_CHECKS,
  INSPECT_RC,
  INSTANCE_FILES_DIR,
  WORKER_INSTALL_DIR,
  WORKER_LOG,
  WORKER_LOG_DIR,
} from './worker-units'

/**
 * Synth-time mirror of `resolveDeploymentName`'s rule in the `canopycms`
 * package (packages/canopycms/src/operating-mode/deployment-name.ts).
 *
 * Duplicated rather than imported so a CONSTRUCT-only consumer does not pay for
 * the core package's module graph. Whether that still justifies duplicating is
 * an open question, tracked alongside the same question about the S3 prefix
 * constants in safeinsights/canopycms#608.
 *
 * Drift between the two copies is caught by a test, not by this comment:
 * cms-deploy.test.ts drives both this construct and the runtime predicate over
 * the shared fixture in
 * packages/canopycms/src/operating-mode/deployment-name-fixtures.ts and
 * requires them to agree. Add a case there when you change either copy.
 *
 * Scoped to `deploymentName` ONLY. `baseBranch` and `settingsBranch` are whole
 * branch names rather than single ref components, so they get
 * `assertValidGitBranchName` instead — see that function's doc comment for why
 * reusing this charset there would refuse a legitimate `release/2026`.
 */
const isValidDeploymentName = (name: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) &&
  !name.includes('..') &&
  !name.endsWith('.') &&
  !name.endsWith('.lock')

/**
 * The text of the worker.log line user data writes when the boot's package
 * upgrade failed and the worker runs on the AMI's packages. The unpatched
 * alarm's metric filter counts it.
 */
const WORKER_UNPATCHED_LOG_PHRASE = 'running unpatched on the AMI packages until the next boot'

/**
 * The heredoc delimiter user-data uses to write the worker's `.env` and the
 * gateway's `gateway.env` (see the `cat > … << 'ENVEOF'` blocks below).
 */
const ENV_HEREDOC_DELIMITER = 'ENVEOF'

/** Which of the split's processes reads an environment variable (the single process reads all). */
type EnvReader = 'worker' | 'gateway' | 'both'

/**
 * Guard every value interpolated into an env file (`.env` or `gateway.env`).
 *
 * This is robustness, not a security boundary: the heredoc delimiter is
 * quoted, so the shell performs no expansion on the body, and these values
 * come from the adopter's own CDK code rather than from an attacker. What it
 * catches is a malformed value silently producing a broken instance — a value
 * carrying a newline injects an arbitrary extra line into the worker's
 * environment, and a value containing the delimiter ends the heredoc early, so
 * the rest of the value is executed as user-data shell commands. Both would
 * deploy clean and fail at boot, or worse, boot with a subtly wrong
 * environment.
 *
 * Applied to EVERY entry in `envEntries` below by construction, not by
 * remembering to call it at each site.
 */
function assertEnvSafe(name: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(
      `CanopyCmsService: ${name} must not contain a newline (got ${JSON.stringify(value)}). ` +
        `It is written into an env file (.env or gateway.env), where a newline injects an arbitrary ` +
        `extra environment line.`,
    )
  }
  // systemd (EnvironmentFile=, see the unit below) treats a value whose FIRST
  // character is a quote as a quoted value and keeps consuming until the
  // matching quote -- across newlines. So a single leading quote does not
  // corrupt one line, it swallows every line after it: the deployment name,
  // AWS_REGION, the secret ARNs. A quote anywhere else is literal and fine,
  // which is why this checks position 0 rather than banning the character.
  if (value.startsWith('"') || value.startsWith("'")) {
    throw new Error(
      `CanopyCmsService: ${name} must not start with a quote character ` +
        `(got ${JSON.stringify(value)}). It is written into an env file (.env or gateway.env), which ` +
        `systemd reads as EnvironmentFile -- a leading quote opens a quoted value that ` +
        `consumes every following line until a matching quote, silently emptying the rest ` +
        `of the environment.`,
    )
  }
  if (value.includes(ENV_HEREDOC_DELIMITER)) {
    throw new Error(
      `CanopyCmsService: ${name} must not contain ${JSON.stringify(ENV_HEREDOC_DELIMITER)} ` +
        `(got ${JSON.stringify(value)}). It is written into an env file (.env or gateway.env) with a ` +
        `<< '${ENV_HEREDOC_DELIMITER}' heredoc, which that value would terminate early.`,
    )
  }
  // The same systemd `EnvironmentFile=` parser the leading-quote rule above is
  // about also treats a backslash as an escape: `a\b` arrives as `ab`, and a
  // value ENDING in a backslash continues onto the next line, swallowing the
  // .env entry that follows it. That is the quote hazard again in a quieter
  // form -- it corrupts a neighbouring variable rather than the one it appears
  // in -- so it is refused here rather than debugged on an instance.
  if (value.includes('\\')) {
    throw new Error(
      `CanopyCmsService: ${name} must not contain a backslash (got ${JSON.stringify(value)}). ` +
        `It is written into an env file (.env or gateway.env), which systemd reads as EnvironmentFile -- ` +
        `there a backslash escapes the next character, and a trailing one continues the value ` +
        `onto the following line, consuming the next variable entirely.`,
    )
  }
  // Leading/trailing whitespace is stripped by that same parser, so a value
  // that is only whitespace reaches the worker as an empty string and every
  // caller downstream treats it as unset -- the silent-discard case, arriving
  // by a route no charset check upstream can see.
  if (value !== value.trim()) {
    throw new Error(
      `CanopyCmsService: ${name} must not start or end with whitespace ` +
        `(got ${JSON.stringify(value)}). systemd strips it when reading the env file, so ` +
        `the value the service sees would differ from the one configured here.`,
    )
  }
  return value
}

/**
 * `lines` without their shell comment lines, outside heredoc bodies, so the comments stay in this
 * file and out of the 16 KiB EC2 allows user data. A `#!` line is kept, and every line of a
 * heredoc is kept as written. Only the quoted form, a line ending `<< 'DELIM'`, may open one: any
 * other `<<` is refused, since its body would be read as commands and comments here.
 * @internal Exported for tests.
 */
export function withoutShellComments(...lines: string[]): string[] {
  let heredocEnd: string | undefined
  return lines.filter((line) => {
    if (heredocEnd !== undefined) {
      if (line === heredocEnd) heredocEnd = undefined
      return true
    }
    if (/^\s*#(?!!)/.test(line)) return false
    if (line.includes('<<')) {
      heredocEnd = /<< '(\w+)'$/.exec(line)?.[1]
      if (heredocEnd === undefined) throw new Error(`user data: unquoted heredoc in ${line}`)
    }
    return true
  })
}

/** EC2's limit on user data, in bytes, before base64. */
const USER_DATA_MAX_BYTES = 16_384

/**
 * The most bytes a deploy-time value the construct itself puts in user data resolves to: a bucket
 * name is at most 63, an asset key or a sha256 under 80, a file system or access point id under 25.
 */
const USER_DATA_TOKEN_MAX_BYTES = 128

/**
 * The most bytes a deploy-time env value from a prop resolves to: a Secrets Manager ARN with a
 * 512-character name is about 600. A longer token (an SSM parameter's value) is the adopter's to
 * keep short.
 */
const ENV_TOKEN_MAX_BYTES = 640

/** The most bytes a CloudWatch log group's name can be. */
const LOG_GROUP_NAME_MAX_BYTES = 512

/** How long a deploy-time value in user data can be, by the token string it renders as. */
interface TokenBound {
  token: string
  bytes: number
}

/**
 * Add `lines` to `userData`, refusing at synth a configuration whose user data could exceed what
 * EC2 accepts (EC2 would refuse the launch template, or every launch, and the group would never
 * get a worker). Each token counts as its `bounds` entry's bytes, or
 * {@link USER_DATA_TOKEN_MAX_BYTES}; an env value from a token longer than
 * {@link ENV_TOKEN_MAX_BYTES} is not caught.
 */
function addUserData(
  userData: ec2.UserData,
  bounds: TokenBound[],
  counts: { protectedBranches: number; legacyBranches: number },
  ...lines: string[]
): void {
  userData.addCommands(...lines)
  const bytesOf = new Map(
    bounds.flatMap(({ token, bytes }) =>
      Tokenization.reverseString(token).tokens.map((resolvable) => [resolvable, bytes] as const),
    ),
  )
  const longest: unknown = Tokenization.reverseString(userData.render())
    .mapTokens({
      mapToken: (token) => 'x'.repeat(bytesOf.get(token) ?? USER_DATA_TOKEN_MAX_BYTES),
    })
    .join({ join: (left: unknown, right: unknown) => `${String(left)}${String(right)}` })
  const bytes = Buffer.byteLength(String(longest))
  if (bytes > USER_DATA_MAX_BYTES) {
    throw new Error(
      `CanopyCmsService: the worker's user data could reach ${bytes} bytes, over the ` +
        `${USER_DATA_MAX_BYTES} EC2 accepts; protectedBranches has ${counts.protectedBranches} ` +
        `entries and legacyBranches has ${counts.legacyBranches}. Protect branches with fewer, ` +
        `wider * patterns, list fewer legacyBranches, or shorten the other names passed in ` +
        `(secret ARNs and fields, branches, the repository, the worker log group).`,
    )
  }
}

/**
 * Refuse a `baseBranch`/`settingsBranch` that git itself would reject, at
 * synth rather than at worker boot.
 *
 * Both values are interpolated into a git ref AND into a line of the worker's
 * `.env` that user-data writes with a shell heredoc. `assertEnvSafe` covers the
 * `.env` half; this covers the ref half, because a value git refuses does not
 * fail at `cdk deploy` -- it fails inside the worker, where
 * `verifyBaseBranchExists` throws, `worker/index.ts` exits 1, and systemd's
 * `Restart=always` turns it into a crash loop with no signal at the deploy that
 * caused it.
 *
 * DELIBERATELY NOT `isValidDeploymentName`, which governs a single ref
 * COMPONENT and so forbids `/`. These two props are whole branch names, where
 * `/` is conventional (`release/2026`, `epic/foo`); reusing the component rule
 * would refuse `cdk synth` for an adopter whose default branch is `release/v2`,
 * and the worker handles such names fine - it keeps the raw name for git refs
 * and runs it through `sanitizeBranchName` only for workspace DIRECTORY names.
 * This implements git's `check-ref-format` rules for a branch name instead,
 * plus the GitHub gateway's 255-character cap: the gateway refuses a longer
 * pull request base. A settings branch is pushed through the gateway, so it
 * takes the gateway's narrower name rules too (`assertGatewayBranchName`).
 */
function assertValidGitBranchName(propName: string, value: string): string {
  const reject = (why: string): never => {
    throw new Error(
      `CanopyCmsService: invalid ${propName} ${JSON.stringify(value)} -- ${why}. ` +
        `It is used as a git branch name and written into the worker's .env, so it must be a ` +
        `name git accepts: slash-separated components (a '/' is fine, and conventional), no ` +
        `component starting with '.' or ending with '.lock', no '..', '~', '^', ':', '?', '*', ` +
        `'[', '\\', '@{', no whitespace or control characters, no leading '-', and it may not ` +
        `start or end with '/' or end with '.'.`,
    )
  }

  if (value.length === 0) reject('it is empty')
  if (value.length > 255) reject('it is longer than 255 characters')
  if (value === '@') reject("a lone '@' is reserved by git")
  // `git check-ref-format --branch` rejects HEAD: it names the symbolic ref,
  // not a branch. Accepting it produces the exact crash loop this guard
  // exists to prevent -- verifyBaseBranchExists looks up refs/heads/HEAD,
  // which never exists.
  if (value === 'HEAD') reject("'HEAD' names the symbolic ref, not a branch")
  if (value.startsWith('-')) reject("a leading '-' parses as a git option")
  if (value.startsWith('/') || value.endsWith('/')) reject("it starts or ends with '/'")
  if (value.endsWith('.')) reject("it ends with '.'")
  if (value.includes('..')) reject("it contains '..'")
  if (value.includes('//')) reject("it contains an empty path component ('//')")
  if (value.includes('@{')) reject("it contains '@{', which git reads as a reflog selector")

  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) reject('it contains a control character')
    if (char === ' ') reject('it contains whitespace')
    if ('~^:?*[\\'.includes(char))
      reject(`it contains the git-forbidden character ${JSON.stringify(char)}`)
  }

  for (const component of value.split('/')) {
    if (component.startsWith('.'))
      reject(`its path component ${JSON.stringify(component)} starts with '.'`)
    if (component.endsWith('.lock'))
      reject(`its path component ${JSON.stringify(component)} ends with '.lock'`)
  }

  return value
}

/**
 * Refuse a name the GitHub gateway would refuse to push (`branchNameProblem`,
 * packages/canopycms/src/worker/branch-policy.ts), on top of git's rules: printable ASCII, no
 * `"`, `%`, `{` or `}`, no leading `refs/`, `heads/`, `tags/` or `remotes/`.
 */
function assertGatewayBranchName(propName: string, value: string): string {
  const reject = (why: string): never => {
    throw new Error(`CanopyCmsService: invalid ${propName} ${JSON.stringify(value)} -- ${why}.`)
  }
  if (!/^[\x20-\x7e]*$/.test(value)) reject('it is not printable ASCII')
  if (/["%{}]/.test(value)) reject('it contains ", %, { or }')
  if (/^(?:refs|heads|tags|remotes)\//i.test(value)) {
    reject("it starts with 'refs/', 'heads/', 'tags/' or 'remotes/'")
  }
  return value
}

/**
 * The most `protectedBranches` entries the gateway takes
 * (`MAX_PROTECTED_BRANCHES`, packages/canopycms/src/worker/branch-policy.ts). A local constant:
 * this module imports nothing from core.
 */
const MAX_PROTECTED_BRANCHES = 1024

/**
 * Refuse `protectedBranches` the GitHub gateway would refuse at boot, which would crash-loop it
 * (`protectedPatternProblem`, packages/canopycms/src/worker/branch-policy.ts): more than
 * {@link MAX_PROTECTED_BRANCHES} entries, and any entry that is not a branch name in which `*` is
 * a wildcard, held to git's rules and the gateway's (`assertGatewayBranchName`). No entry may
 * start with the reserved settings prefix: a glob there matches nothing, and a name there would
 * stop the deployment's settings reaching GitHub, since a settings branch is pushed plainly every
 * sync. A comma separates entries in the env file, so none may hold one.
 */
function assertValidProtectedBranches(entries: readonly string[]): string[] {
  if (entries.length > MAX_PROTECTED_BRANCHES) {
    throw new Error(
      `CanopyCmsService: protectedBranches has ${entries.length} entries; the most it takes is ${MAX_PROTECTED_BRANCHES}.`,
    )
  }
  return entries.map((entry) => {
    const reject = (why: string): never => {
      throw new Error(
        `CanopyCmsService: invalid protectedBranches entry ${JSON.stringify(entry)} -- ${why}.`,
      )
    }
    if (entry.includes(',')) reject('it contains a comma, which separates entries')
    assertGatewayBranchName('protectedBranches entry', entry)
    if (entry.startsWith('canopycms-settings-')) {
      reject(
        entry.includes('*')
          ? 'the worker never lets a glob match a settings branch, so this one would match nothing'
          : "a settings branch is pushed plainly every sync, so protecting it would stop this deployment's settings reaching GitHub",
      )
    }
    const asName = entry.replace(/\*/g, 'x')
    try {
      assertValidGitBranchName('protectedBranches entry', asName)
    } catch (err) {
      // Name the entry as written, not with its wildcards replaced.
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(message.replace(JSON.stringify(asName), JSON.stringify(entry)))
    }
    return entry
  })
}

/** The one placeholder a `branchNamespace` template may hold. */
const DEPLOYMENT_PLACEHOLDER = '{deployment}'

/** The `branchNamespace` template used when the prop is unset. */
const DEFAULT_BRANCH_NAMESPACE_TEMPLATE = `canopycms/${DEPLOYMENT_PLACEHOLDER}/`

/**
 * The branch namespace `template` names for `deploymentName`, refused at synth when the GitHub
 * gateway or the policy would refuse it at boot, which would crash-loop the gateway.
 *
 * A local copy of `resolveBranchNamespaceTemplate` and `branchNamespaceProblem`
 * (packages/canopycms/src/operating-mode/branch-namespace.ts), which this module cannot import.
 * cms-deploy.test.ts holds the two to the fixtures in
 * packages/canopycms/src/operating-mode/branch-namespace-fixtures.ts; add a case there when you
 * change either copy. `{deployment}` is the only placeholder. `baseBranch` and `settingsBranch`
 * may not lie inside the namespace, share a workspace directory with a branch in it, or be named
 * after part of it, which the policy refuses at boot too.
 */
export function resolveBranchNamespaceProp(
  template: string,
  deploymentName: string,
  branches: { baseBranch?: string; settingsBranch?: string } = {},
): string {
  const reject = (why: string): never => {
    throw new Error(
      `CanopyCmsService: invalid branchNamespace ${JSON.stringify(template)} -- ${why}.`,
    )
  }
  const unknown = template.replaceAll(DEPLOYMENT_PLACEHOLDER, '').match(/\{[^}]*\}?/)
  if (unknown) {
    reject(
      `${JSON.stringify(unknown[0])} is not a placeholder; the only one is ${DEPLOYMENT_PLACEHOLDER}`,
    )
  }
  const namespace = template.replaceAll(DEPLOYMENT_PLACEHOLDER, deploymentName)
  const sample = `${namespace}x`
  if (!namespace.endsWith('/')) reject('it must end with "/"')
  if (!/^[\x21-\x7e]+$/.test(namespace)) reject('it is not printable ASCII without spaces')
  if (/["%{}]/.test(namespace)) reject('it contains ", %, { or }')
  if (/^(?:refs|heads|tags|remotes)\//i.test(namespace)) {
    reject("it starts with 'refs/', 'heads/', 'tags/' or 'remotes/'")
  }
  if (sample.length > 250) reject('a branch in it would be over 250 characters')
  if (sample.includes('..')) reject("it contains '..'")
  if (sample.startsWith('/') || sample.includes('//')) reject('it has an empty path component')
  if (sample.startsWith('-')) reject("a leading '-' parses as a git option")
  if (/[~^:?*[\\]/.test(sample)) reject('it contains a character git forbids in a branch name')
  if (sample.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))) {
    reject("a part of it starts with '.' or ends with '.lock'")
  }
  const sanitized = sample
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^\.+/, '')
    .replace(/(?<!\.)\.+$/, '')
  const directoryPrefix = namespace
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^\.+/, '')
    .replace(/(?<!\.)\.+$/, '')
  if (
    'canopycms-settings-'.startsWith(directoryPrefix) ||
    sanitized.startsWith('canopycms-settings-')
  ) {
    reject('some branches in it would be canopycms-settings-* settings branches')
  }
  for (const [propName, branch] of [
    ['baseBranch', branches.baseBranch],
    ['settingsBranch', branches.settingsBranch],
  ] as const) {
    const sanitize = (name: string) =>
      name
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^\.+/, '')
        .replace(/(?<!\.)\.+$/, '')
    if (
      branch !== undefined &&
      (branch.startsWith(namespace) || sanitize(branch).startsWith(sanitize(namespace)))
    ) {
      reject(
        `the ${propName} ${JSON.stringify(branch)} is inside it, or shares a workspace directory ` +
          'with a branch in it, and the namespace holds only the branches editors create',
      )
    }
    if (branch !== undefined && namespace.startsWith(`${branch}/`)) {
      reject(
        `the ${propName} ${JSON.stringify(branch)} is a branch named after part of it, so git can hold no branch in it`,
      )
    }
  }
  return namespace
}

/**
 * The most `legacyBranches` entries the gateway takes (`MAX_LEGACY_BRANCHES`,
 * packages/canopycms/src/worker/branch-policy.ts). A local constant: this module imports nothing
 * from core.
 */
const MAX_LEGACY_BRANCHES = 1024

/**
 * Refuse `legacyBranches` the GitHub gateway would refuse at boot in `namespace`, which would
 * crash-loop it (`legacyBranchProblem` and the `BranchPolicy` constructor,
 * packages/canopycms/src/worker/branch-policy.ts): more than {@link MAX_LEGACY_BRANCHES} entries,
 * a repeated entry, and any entry that is not an exact branch name held to git's rules and the
 * gateway's (`assertGatewayBranchName`), so none holds a `*`. No entry may be a settings branch,
 * which the gateway pushes unlisted, start with the namespace, which it already writes, or be
 * named after part of it, since git then holds no branch in it. A comma separates entries in the
 * env file, so none may hold one. cms-deploy.test.ts holds this copy and core's to
 * packages/canopycms/src/worker/legacy-branch-fixtures.ts; add a case there when you change
 * either copy.
 * @internal Exported for tests.
 */
export function assertValidLegacyBranches(entries: readonly string[], namespace: string): string[] {
  if (entries.length > MAX_LEGACY_BRANCHES) {
    throw new Error(
      `CanopyCmsService: legacyBranches has ${entries.length} entries; the most it takes is ${MAX_LEGACY_BRANCHES}.`,
    )
  }
  const seen = new Set<string>()
  return entries.map((entry) => {
    const reject = (why: string): never => {
      throw new Error(
        `CanopyCmsService: invalid legacyBranches entry ${JSON.stringify(entry)} -- ${why}.`,
      )
    }
    if (entry.includes(',')) reject('it contains a comma, which separates entries')
    if (entry.includes('*'))
      reject('an entry is an exact branch name, and * is not a wildcard here')
    assertGatewayBranchName('legacyBranches entry', entry)
    assertValidGitBranchName('legacyBranches entry', entry)
    if (entry.startsWith('canopycms-settings-')) {
      reject('it is a settings branch, which the gateway pushes without being listed')
    }
    if (entry.startsWith(namespace)) {
      reject(`it starts with the branch namespace ${namespace}, so it is already in the namespace`)
    }
    if (namespace.startsWith(`${entry}/`)) {
      reject(
        `it is a branch named after part of the branch namespace ${namespace}, so git can hold no branch in it`,
      )
    }
    if (seen.has(entry)) reject('it is listed twice')
    seen.add(entry)
    return entry
  })
}

/**
 * A Secrets Manager ARN carrying the ECS/CloudFormation JSON-field suffix,
 * i.e. `arn:…:secret:name-AbCdEf:MY_KEY::` rather than `arn:…:secret:name-AbCdEf`.
 *
 * Keyed on "a colon anywhere after `:secret:`", because a secret NAME cannot
 * contain one: Secrets Manager's documented name charset is ASCII letters,
 * digits and `/_+=.@-`. So everything after `:secret:` in a secret ARN is the
 * name -- plus the six random characters AWS appends, when the ARN is a
 * complete one rather than the partial form this guard deliberately accepts --
 * and a further colon can only begin the `:json-key:version-stage:version-id`
 * tail. Anchoring on the six-character suffix instead would MISS the name-only
 * form `arn:…:secret:name:MY_KEY::`, which is the shape ECS's own documentation
 * shows and so the one adopters copy.
 */
const SECRET_ARN_WITH_FIELD_SUFFIX = /:secret:[^:]*:/

/**
 * The last two characters of the `…:json-key::` spelling -- the ECS suffix with
 * `version-stage` and `version-id` left empty, which is how AWS's own examples
 * show it.
 *
 * Checked in ADDITION to the regex above, for one case the regex cannot see: an
 * unresolved CDK token, `${Token[TOKEN.42]}:MY_KEY::`, carries no `:secret:` to
 * anchor on because the ARN has not been rendered yet. No well-formed secret
 * ARN, token or literal, ends in two colons, so this is safe to refuse.
 *
 * KNOWN LIMIT: a token ARN with NON-empty version parts
 * (`${Token[…]}:MY_KEY:AWSCURRENT:v1`) is caught by neither check and is stamped
 * verbatim. Recognising it needs `Token.isUnresolved` plus a guess at where the
 * token ends; the spelling adopters actually copy has the empty parts, and every
 * LITERAL ARN is caught by the regex whatever its version parts say.
 */
const SECRET_ARN_WITH_EMPTY_VERSION_TAIL = '::'

/**
 * Guards one (secret ARN, JSON field) prop pair at synth.
 *
 * Both checks exist because the failure they replace is SILENT, and both
 * failures land on the worker at boot -- where systemd's `Restart=always` turns
 * a misconfiguration into an indefinite 5-second restart loop rather than
 * anything `cdk deploy` reports.
 *
 * 1. A JSON-field prop with no ARN prop. The field env var is stamped, the ARN
 *    is not, and the credential is read from nowhere: for Clerk that leaves
 *    `refreshAuthCache` undefined, disabling auth-cache refresh with NO log line
 *    at all; for GitHub the worker reports "CANOPYCMS_GITHUB_TOKEN or
 *    CANOPYCMS_GITHUB_TOKEN_SECRET_ARN is required" while the adopter looks at a
 *    stack that plainly configures a GitHub secret.
 * 2. An ARN carrying the ECS `:KEY::` suffix, a CloudFormation-dynamic-reference
 *    and ECS `secrets.valueFrom` convention the `GetSecretValue` API does not
 *    parse. Through the scaffolded stack the adopter gets CDK's own cryptic
 *    complaint ("does not appear to be complete; missing 6-character suffix");
 *    hand-rolling the stack, the string lands verbatim in the worker's IAM
 *    `Resource`, where it can never match the real secret, and the worker gets
 *    AccessDenied. The message names the JSON-field prop, because the adopter's
 *    intent is supported - just spelled differently here.
 *
 * An empty JSON field is rejected for the same reason `settingsBranch: ''` is:
 * the worker reads a blank env var as "not configured" (`|| undefined` at both
 * call sites in worker/index.ts), so stamping it would discard an explicitly
 * set prop without a word.
 */
function assertSecretPropPair(
  arnPropName: string,
  arn: string | undefined,
  jsonFieldPropName: string,
  jsonField: string | undefined,
): void {
  if (jsonField !== undefined) {
    // `.trim()`, not `=== ''`: systemd's EnvironmentFile parser strips leading
    // and trailing whitespace from a value, so `" "` reaches the worker as `""`
    // and takes the same silently-ignored path an empty string would.
    if (jsonField.trim() === '') {
      throw new Error(
        `CanopyCmsService: ${jsonFieldPropName} must name a key, but it is ` +
          `${JSON.stringify(jsonField)}. The worker reads a blank value as "no field configured" ` +
          `and falls back to using the secret's whole value, silently ignoring this prop -- name ` +
          `the key you want, or omit the prop entirely.`,
      )
    }
    if (!arn) {
      throw new Error(
        `CanopyCmsService: ${jsonFieldPropName} is set but ${arnPropName} is not. ` +
          `The JSON field names a key INSIDE a secret, so it does nothing without the secret's ` +
          `ARN -- the worker would be told which key to read and never told where to read it ` +
          `from. Set ${arnPropName}, or drop ${jsonFieldPropName}.`,
      )
    }
  }

  if (arn !== undefined) {
    assertSecretArnHasNoFieldSuffix(arnPropName, arn, jsonFieldPropName)
  }
}

/**
 * Rejects the ECS `:KEY::` ARN suffix on any prop that carries a secret ARN.
 *
 * Separate from `assertSecretPropPair` because `secretsArns` has no JSON-field
 * prop of its own and still needs the check: its values go verbatim into the
 * worker's IAM policy, where a suffixed ARN is an unmatchable `Resource` and
 * produces exactly the AccessDenied restart-loop described above.
 */
function assertSecretArnHasNoFieldSuffix(
  propName: string,
  arn: unknown,
  jsonFieldPropName?: string,
): void {
  // `unknown`, and narrowed here, because the types are not the whole story:
  // `secretsArns: [process.env.EXTRA_SECRET_ARN!]` is the idiom a CDK app that
  // reads its config from the environment reaches for -- the scaffolded
  // `bin/app.ts` does exactly that everywhere else -- and `!` turns an unset
  // variable into `undefined` with the compiler none the wiser. Throwing, not
  // skipping: the `typeof arn === 'string'` filter on the IAM union below drops
  // such an entry silently, leaving a worker told to read a secret it has no
  // grant for, which is AccessDenied at boot.
  if (typeof arn !== 'string' || arn.length === 0) {
    throw new Error(
      `CanopyCmsService: ${propName} must be a non-empty secret ARN string, but it is ` +
        `${JSON.stringify(arn) ?? String(arn)}. An unset environment variable asserted with '!' ` +
        `arrives here as undefined; it would otherwise be dropped from the worker's IAM policy ` +
        `in silence, leaving a worker that knows which secret to read and cannot read it.`,
    )
  }
  if (!SECRET_ARN_WITH_FIELD_SUFFIX.test(arn) && !arn.endsWith(SECRET_ARN_WITH_EMPTY_VERSION_TAIL))
    return
  const alternative = jsonFieldPropName
    ? `Pass the plain secret ARN (everything up to and including the six-character suffix) and ` +
      `name the key with ${jsonFieldPropName} instead.`
    : `Pass the plain secret ARN, ending at the six-character suffix.`
  throw new Error(
    `CanopyCmsService: ${propName} ${JSON.stringify(arn)} carries a ':KEY::' JSON-field suffix. ` +
      `That is the ECS / CloudFormation dynamic-reference convention; the worker reads secrets ` +
      `with the GetSecretValue API, which does not parse it -- the suffixed string would be ` +
      `written into the worker's IAM policy, where it can never match the real secret, and the ` +
      `worker would fail with AccessDenied at boot. ${alternative}`,
  )
}

/** The three props that together configure GitHub App authentication. */
const GITHUB_APP_PROP_NAMES = [
  'githubAppId',
  'githubAppInstallationId',
  'githubAppPrivateKeySecretArn',
] as const

/**
 * The props that mean "this deployment authenticates with a personal access
 * token". The JSON field belongs here as well as the ARN: on its own it cannot
 * authenticate anything, but its PRESENCE still says which credential the
 * adopter thinks they are configuring, which is what the exclusivity rule needs
 * to know.
 */
const GITHUB_TOKEN_PROP_NAMES = ['githubTokenSecretArn', 'githubTokenSecretJsonField'] as const

/**
 * Rejects a PEM private key passed where a prop expects an identifier or an ARN.
 *
 * There is no plaintext private-key prop, and there cannot be one: the value
 * would be written into `gateway.env`, which systemd reads as
 * `EnvironmentFile=` where a newline begins a new variable. So the realistic
 * mistake is to paste the key into `githubAppPrivateKeySecretArn` -- the prop
 * whose name contains "PrivateKey" -- instead of the ARN of a secret holding it.
 * Without this, that lands on `assertEnvSafe`'s generic rule and reports "must
 * not contain a newline" about an ARN, explaining the mechanism and not the
 * mistake.
 *
 * Checked on each of `GITHUB_APP_PROP_NAMES`, since the same misunderstanding
 * puts the key in any of them. `githubAppPrivateKeySecretJsonField` is
 * deliberately not checked: a JSON key NAME is not somewhere anyone mistakes a
 * PEM for, and this stays aligned with the one list defining "the App props".
 *
 * **Reached only by a hand-written stack**, since the generated
 * `infrastructure/lib/cms-stack.ts` resolves the ARN with
 * `Secret.fromSecretCompleteArn` BEFORE constructing `CanopyCmsService`, so a
 * scaffolded adopter gets CDK's own "does not appear to be complete" complaint
 * first. The hand-written path has nothing else.
 *
 * A one-line key (a base64-wrapped PEM, say) is NOT caught here and cannot be -
 * it is indistinguishable from a malformed ARN at synth. It fails at boot in
 * `normalizeGitHubAppPrivateKey`, or for the ARN prop as a Secrets Manager error
 * naming the string it tried to fetch.
 */
function assertNotInlinePrivateKey(propName: string, value: string | undefined): void {
  if (value === undefined || !value.includes('-----BEGIN')) return
  throw new Error(
    `CanopyCmsService: ${propName} looks like a PEM private key, not ${
      propName === 'githubAppPrivateKeySecretArn' ? 'a secret ARN' : 'an identifier'
    }. ` +
      `The GitHub App private key can ONLY be supplied as a Secrets Manager ARN -- it is ` +
      `multi-line, and every value this construct configures goes into an env file (.env or gateway.env), ` +
      `which systemd reads as EnvironmentFile where a newline starts a new variable. Store the ` +
      `PEM in Secrets Manager and pass that secret's full ARN as githubAppPrivateKeySecretArn ` +
      `(optionally with githubAppPrivateKeySecretJsonField if it lives inside a JSON document).`,
  )
}

/**
 * Rejects a GitHub App identifier that is not a whole number.
 *
 * Both identifiers are numeric, and the two wrong values an adopter reaches for
 * are the App's *slug* and its `Iv1.…` OAuth client id — both are on the same
 * settings page as the number, and neither works.
 *
 * Both fail worse at boot. `createAppAuth` refuses a non-numeric `appId` at
 * construction (`@octokit/auth-app@6.1.4`: `Number.isFinite(+options.appId)`),
 * so the app id at least produces a named error; the installation id is checked
 * only for falsiness there, so a non-numeric one is interpolated into
 * `/app/installations/NaN/access_tokens` and comes back as a 404 that reads as
 * "the app is not installed", sending the operator to re-install a good App.
 * Stricter than `createAppAuth`'s own `+value` coercion, deliberately: that
 * accepts `' 12 '`, `12.5` and `0x1f`, and none of them is an id.
 *
 * Two values pass through untouched, both of which would otherwise be reported
 * as the wrong problem:
 *
 * - **Empty**, which is what `process.env.GITHUB_APP_ID ?? ''` and an Actions
 *   `vars.` reference to a variable nobody created both produce. That is an
 *   ABSENT id, not a malformed one, and `assertGitHubAuthProps` says so by name.
 * - **An unresolved CDK token**, e.g. `Fn.importValue(…)`, whose value does not
 *   exist until deploy. Refusing it would make a legitimate configuration
 *   unrepresentable, and it is unverifiable here either way.
 *   `githubAppPrivateKeySecretArn` already accepts a token, so this keeps the
 *   App props consistent with each other.
 */
function assertNumericId(propName: string, value: string | undefined): void {
  if (value === undefined || value === '' || /^\d+$/.test(value)) return
  if (Token.isUnresolved(value)) return
  throw new Error(
    `CanopyCmsService: ${propName} must be the numeric id GitHub shows for the app ` +
      `(got ${JSON.stringify(value)}). The app's slug and its 'Iv1.…' client id both appear on ` +
      `the same settings page and neither works here — githubAppId is the number labelled ` +
      `"App ID", and githubAppInstallationId is the trailing number in the URL of the app's ` +
      `install page under your organisation's settings.`,
  )
}

/**
 * Guards the GitHub credential props at synth: exactly one shape, fully given.
 *
 * 1. **All three App props or none.** Two of the three cannot work at all:
 *    `createAppAuth` needs the App ID, the installation ID and the key, and the
 *    message names the missing ones.
 * 2. **Not both an App and a token.** Rejected rather than resolved by
 *    precedence, because it would otherwise be undefined which identity a push
 *    or a pull request acts as -- and a PR opened by the wrong identity is not
 *    something an adopter notices quickly.
 *
 * Rule 2 also lives in `resolveWorkerGitHubAuth`
 * (packages/canopycms/src/worker/github-auth.ts), which core keeps because core
 * is reachable without this construct; rule 1 has no counterpart there, since
 * core takes one already-built `githubAppAuth` object. Checking at synth matters
 * because a worker that throws at boot is restarted by systemd every 5 seconds
 * indefinitely while `cdk deploy` reports success.
 *
 * Configuring NEITHER is deliberately not an error here. The worker also reads
 * `CANOPYCMS_GITHUB_TOKEN` directly from its environment, which an adopter can
 * supply outside this construct, and core refuses the genuinely empty case at
 * boot with a message naming both options.
 */
function assertGitHubAuthProps(props: CanopyCmsServiceProps): void {
  for (const name of GITHUB_APP_PROP_NAMES) {
    assertNotInlinePrivateKey(name, props[name])
  }
  assertNumericId('githubAppId', props.githubAppId)
  assertNumericId('githubAppInstallationId', props.githubAppInstallationId)

  const missing = GITHUB_APP_PROP_NAMES.filter((name) => !props[name])
  const provided = GITHUB_APP_PROP_NAMES.filter((name) => props[name])

  if (provided.length > 0 && missing.length > 0) {
    throw new Error(
      `CanopyCmsService: GitHub App authentication needs all of ` +
        `${GITHUB_APP_PROP_NAMES.join(', ')}, but ${missing.join(' and ')} ` +
        `${missing.length === 1 ? 'is' : 'are'} not set (${provided.join(' and ')} ` +
        `${provided.length === 1 ? 'is' : 'are'}). An App's installation token is minted from ` +
        `all three together, so a partial set cannot authenticate at all -- supply the rest, or ` +
        `drop them and use githubTokenSecretArn.`,
    )
  }

  // The JSON field counts as "a token is configured", not just the ARN. An
  // adopter following CHANGELOG.md removes `githubTokenSecretArn`
  // and overlooks `githubTokenSecretJsonField`; left out of this check, that
  // lands on `assertSecretPropPair` instead, which answers "Set
  // githubTokenSecretArn, or drop githubTokenSecretJsonField" -- pointing them
  // back at the credential they were just told to delete, and at a
  // configuration this rule would then refuse anyway.
  const tokenPropsSet = GITHUB_TOKEN_PROP_NAMES.filter((name) => props[name])
  if (provided.length > 0 && tokenPropsSet.length > 0) {
    throw new Error(
      `CanopyCmsService: configure either the githubToken* props or the githubApp* props, not ` +
        `both (${tokenPropsSet.join(' and ')} ${tokenPropsSet.length === 1 ? 'is' : 'are'} set ` +
        `alongside ${provided.join(' and ')}). Two credentials would leave it undefined which ` +
        `identity the worker's pushes and pull requests act as. A personal access token is the ` +
        `default and needs no App props; GitHub App auth replaces it, so drop ` +
        `${tokenPropsSet.join(' and ')} when you adopt it.`,
    )
  }
}

/**
 * Default CMS Lambda timeout.
 *
 * Shared with `CanopyCmsDistribution`, which uses it as its default origin
 * read timeout: CloudFront's own default is **30 seconds**, so leaving the
 * origin unset silently caps this Lambda at half its budget. Requests in the
 * gap are answered 504 at the edge while the invocation runs to completion
 * behind them — first-touch branch provisioning does a full `git clone` onto
 * EFS inside the request, so this is a real path, not a hypothetical one.
 *
 * One constant rather than two matching literals, so the pair cannot drift;
 * `cms-deploy.test.ts` asserts the emitted template keeps them equal.
 *
 * NOTE: the Lambda timeout may not exceed `MAX_CLOUDFRONT_ORIGIN_READ_TIMEOUT`
 * (120s, CloudFront's default origin response timeout quota):
 * `CanopyCmsDistribution` and `attachTo` fail at synth rather than deploying a
 * configuration that would 504.
 */
export const DEFAULT_CMS_LAMBDA_TIMEOUT = Duration.seconds(60)

/**
 * The cap below which synth warns. With nothing cached, a cold editor load on
 * the example app sends the Lambda about 25 requests, 14 of them chunks
 * requested together, and each invocation holds an execution environment
 * through its cold start.
 */
export const MIN_CMS_RESERVED_CONCURRENCY = 20

/** Default `reservedConcurrency`; see that prop for what it caps and costs. */
export const DEFAULT_CMS_RESERVED_CONCURRENCY = 50

export interface CanopyCmsServiceProps {
  /** Docker image for the CMS Lambda function */
  cmsDockerImage: lambda.DockerImageCode

  /** Optional: use an existing VPC instead of creating one */
  vpc?: ec2.IVpc

  /** Lambda memory in MB (default: 2048) */
  memorySize?: number

  /** Lambda timeout (default: 60 seconds; at most 120 seconds, see {@link DEFAULT_CMS_LAMBDA_TIMEOUT}) */
  timeout?: Duration

  /**
   * Cap on the CMS Lambda's concurrent invocations (default: 50).
   *
   * Everything the Lambda serves counts against it, including the editor's
   * static chunks (`editorAssetPrefix` on `attachTo`, `/_next/static/*` on
   * `CanopyCmsDistribution`) whenever CloudFront misses them. CloudFront caches
   * per regional edge cache, so after a deploy the first editor load behind
   * each one requests every chunk together, and an invocation over the cap is
   * answered 429: the
   * browser refuses that as a script and the editor fails with
   * `ChunkLoadError`. Synth warns below {@link MIN_CMS_RESERVED_CONCURRENCY}.
   *
   * A reservation costs nothing while idle; it is a ceiling, and a share of
   * the account's concurrency set aside so other functions cannot use it.
   * Lambda keeps 100 of the account's limit unreserved, so this plus every
   * other reservation (AssetSupport's lazy transform Lambda reserves 10) must fit
   * within the account limit minus 100.
   */
  reservedConcurrency?: number

  /**
   * Lambda architecture (default: `Architecture.ARM_64`, matching the EC2
   * worker and AssetSupport's lazy transform Lambda).
   *
   * This also decides the image's architecture for
   * `DockerImageCode.fromImageAsset`: the construct always passes a resolved
   * architecture to the function, and CDK derives the Docker build platform
   * from it. So omit `platform` on `fromImageAsset`. An explicit `platform`
   * overrides the derived one, and an image built for the other architecture
   * cannot run on the function: an arm64 image on an x86_64 function fails at
   * invoke with `Runtime.InvalidEntrypoint` (see "Where the image is built" in
   * docs/deploying-to-aws.md). A prebuilt image (`DockerImageCode.fromEcr`) has
   * no build for CDK to steer, so it must already be built for this architecture.
   */
  architecture?: lambda.Architecture

  /**
   * What the single worker instance runs on. Default: one on-demand t4g.nano.
   *
   * `{ type: 'spot' }` costs less but can leave the deployment with NO worker:
   * when no spot capacity is available in either zone the group keeps
   * retrying, `/edit` answers 500 on a first deploy (nothing has created
   * `remote.git`) and later publishes wait, while `cdk deploy` reports success. An Auto Scaling group
   * has no automatic fallback from spot to on-demand. Spot uses a
   * mixed-instances policy over several Graviton sizes, price-capacity-optimized,
   * which makes a shortage less likely but cannot rule it out.
   */
  workerCapacity?: WorkerCapacity

  /**
   * How long a terminating worker instance may wait for its worker to drain
   * before termination continues anyway (default 5 minutes, at least
   * {@link MIN_WORKER_TERMINATION_HEARTBEAT}, at most 2 hours). The worker
   * completes the hook as soon as it has drained, normally within seconds, so
   * this bounds only a worker that hangs.
   */
  workerTerminationHeartbeat?: Duration

  /**
   * How long a worker instance may run before Auto Scaling replaces it
   * (default 7 days; between 1 and 365 days; `null` never replaces it on
   * age). Each replacement boots on the latest Amazon Linux packages, the
   * kernel excepted, which is how a worker no deploy has touched still gets
   * patched.
   *
   * A replacement pauses only the worker's half: saves keep working, while
   * publishing, pull requests and sync wait for the new instance to boot.
   */
  workerMaxInstanceLifetime?: Duration | null

  /**
   * Where the worker's bundle comes from (default `{ source: 'asset' }`).
   * `{ source: 'parameter' }` lets a parameter-only change set roll the
   * worker; see "Rolling the worker from CI" in docs/deploying-to-aws.md.
   */
  workerCode?: WorkerCode

  /**
   * ADDITIONAL Secrets Manager ARNs the worker instance's role may read.
   *
   * You do NOT need to repeat `githubTokenSecretArn` or
   * `clerkSecretKeySecretArn` here — those are unioned into the instance
   * role's policy automatically. Use this only for secrets the construct does not
   * know about.
   */
  secretsArns?: string[]

  /**
   * Environment variables for the Lambda function.
   *
   * Three keys are not free-form here, because the construct configures the
   * worker from the same values and the two halves must agree:
   * `CANOPYCMS_DEPLOYMENT_NAME` is folded into `deploymentName` (validated,
   * and mirrored into the worker's `.env`), `CANOPY_MODE` accepts only
   * `'prod'`, and `CANOPYCMS_WORKSPACE_ROOT` accepts only the shared EFS mount
   * path, `/mnt/efs`. Everything else is passed through untouched.
   */
  environment?: Record<string, string>

  /** EFS removal policy (default: RETAIN) */
  efsRemovalPolicy?: RemovalPolicy

  /**
   * Daily AWS Backup of the EFS file system, kept 35 days (default true).
   * Branches nobody has submitted yet exist only on EFS. Backup storage is
   * billed per GB-month on top of EFS itself, and recovery points outlive the
   * stack: their vault refuses deletes until its access policy is changed.
   */
  efsBackup?: boolean

  /**
   * Give the file system a policy that refuses clients without TLS or without
   * IAM authorization (default true). The worker and the Lambda mount with
   * both, through the access point their roles are granted.
   *
   * A stack deployed before the worker mounted with IAM upgrades in two
   * deploys, `false` first: CloudFormation updates the file system before it
   * replaces the worker, so in one deploy the policy lands while the outgoing
   * worker still holds an anonymous mount. See CHANGELOG.md.
   */
  efsEnforceIamAndTls?: boolean

  /** GitHub owner for worker git operations (e.g., 'safeinsights') */
  githubOwner: string

  /** GitHub repo name for worker git operations (e.g., 'docs-site') */
  githubRepo: string

  /** Secrets Manager ARN for the GitHub bot token */
  githubTokenSecretArn?: string

  /**
   * The key within a JSON secret document at `githubTokenSecretArn`; omit when
   * the secret's whole value is the credential.
   *
   * Stamped into the worker's `CANOPYCMS_GITHUB_TOKEN_SECRET_JSON_FIELD`, which
   * `getSecret` (packages/canopycms-cdk/worker/secrets.ts) reads to pull one
   * field out of the document instead of using the whole string. Omitting it is
   * the default and the common case — a secret holding a bare `ghp_…` needs
   * nothing here.
   *
   * This is NOT the ECS/CloudFormation `arn:…:secret:name-AbCdEf:KEY::`
   * convention. The worker calls the `GetSecretValue` API, which does not parse
   * that suffix; a literal ARN carrying one is refused at synth (see
   * `assertSecretArnHasNoFieldSuffix` below, and the known limit recorded on
   * `SECRET_ARN_WITH_EMPTY_VERSION_TAIL` for the one token spelling that gets
   * through) and the field belongs here instead.
   */
  githubTokenSecretJsonField?: string

  /**
   * GitHub App ID, to authenticate the worker as a GitHub App installation
   * instead of as a personal access token.
   *
   * **The token is the default and stays first-class.** Registering a GitHub
   * App under an organisation takes an owner of that organisation (or a GitHub
   * App manager for all its Apps), which many adopters are not, so this is the
   * "if your organisation requires it" option, not a direction of travel.
   * Nothing about
   * `githubTokenSecretArn` is deprecated or warned about.
   *
   * All three App props (`githubAppId`, `githubAppInstallationId`,
   * `githubAppPrivateKeySecretArn`) are set together or not at all, and App
   * auth is mutually exclusive with `githubTokenSecretArn` — both are refused
   * at synth. That mirrors `resolveWorkerGitHubAuth` in core
   * (packages/canopycms/src/worker/github-auth.ts), which refuses the same two
   * shapes at boot; checking here turns a 5-second systemd restart loop into a
   * failed `cdk synth`.
   *
   * Stamped into the worker's `CANOPYCMS_GITHUB_APP_ID`.
   */
  githubAppId?: string

  /**
   * The App's installation ID on your repository — NOT the App ID above.
   *
   * An App can be installed on several accounts, and a token is minted per
   * installation, so both numbers are needed. It is the trailing number in the
   * URL of the App's install page under your organisation's settings.
   *
   * Stamped into the worker's `CANOPYCMS_GITHUB_APP_INSTALLATION_ID`.
   */
  githubAppInstallationId?: string

  /**
   * Secrets Manager ARN for the App's PEM private key.
   *
   * **ARN-only: there is deliberately no plaintext prop for this key**, and the
   * reason is mechanical. Every value the construct puts in the worker's
   * environment is written into a `.env` file systemd reads as
   * `EnvironmentFile=`, where a newline starts a new variable, so `assertEnvSafe`
   * refuses one and a PEM is inherently multi-line: a plaintext key could not be
   * delivered to the worker intact by this path at all. Passing the PEM itself
   * here is caught by name at synth (`assertNotInlinePrivateKey`) rather than
   * surfacing as a puzzling "an ARN must not contain a newline".
   *
   * The ARN is unioned into the worker's IAM policy alongside the other secret
   * ARN props; you do not need to repeat it in `secretsArns`.
   */
  githubAppPrivateKeySecretArn?: string

  /**
   * The key within a JSON secret document at `githubAppPrivateKeySecretArn`;
   * omit when the secret's whole value is the PEM.
   *
   * Stamped into the worker's
   * `CANOPYCMS_GITHUB_APP_PRIVATE_KEY_SECRET_JSON_FIELD`. See
   * `githubTokenSecretJsonField` above — same mechanism, same non-relationship
   * to the ECS `:KEY::` ARN suffix.
   *
   * A PEM stored as a JSON string value carries its newlines as `\n` escapes,
   * which `JSON.parse` turns back into real newlines — and the worker
   * additionally runs whatever it reads through
   * `normalizeGitHubAppPrivateKey`, which unescapes and base64-unwraps, so a
   * key mangled by a single-line config field still works.
   */
  githubAppPrivateKeySecretJsonField?: string

  /** Secrets Manager ARN for the Clerk secret key */
  clerkSecretKeySecretArn?: string

  /**
   * The key within a JSON secret document at `clerkSecretKeySecretArn`; omit
   * when the secret's whole value is the credential.
   *
   * Stamped into the worker's `CLERK_SECRET_KEY_SECRET_JSON_FIELD`. See
   * `githubTokenSecretJsonField` above — same mechanism, same non-relationship
   * to the ECS `:KEY::` ARN suffix.
   *
   * Note that this covers `CLERK_SECRET_KEY` only. A Clerk JSON document
   * typically also holds `CLERK_JWT_KEY` and the publishable key, and NEITHER
   * can be sourced from Secrets Manager at all: `CLERK_JWT_KEY` reaches the
   * Lambda as a plain value through `environment`, and the publishable key is a
   * Docker build arg inlined into the client bundle. Both are public material
   * (docs/deploying-to-aws.md, "Security Model"), so that is by design rather
   * than an omission — but it means pointing this prop at your document does
   * not relieve you of supplying those two separately.
   */
  clerkSecretKeySecretJsonField?: string

  /**
   * Whether the worker maps Clerk Organizations onto Canopy groups (default
   * true). Stamped into the GitHub gateway's
   * `CANOPYCMS_CLERK_ORGANIZATIONS_AS_GROUPS` only when set.
   *
   * In a deployment this, not `createClerkAuthPlugin`'s
   * `useOrganizationsAsGroups`, decides what groups the editor sees: the
   * Lambda serves auth from the cache the worker writes. Set it to match the
   * plugin option. Set it `false` when Organizations is disabled on the Clerk
   * instance; otherwise every refresh logs a warning and writes no groups. A
   * worker bundle from before this prop existed ignores it.
   */
  clerkOrganizationsAsGroups?: boolean

  /**
   * The branch editing branches fork from (default: unset, so the worker
   * detects it: the branch remote.git's HEAD names, or before remote.git exists
   * GitHub's default branch).
   *
   * Interpolated straight into a git ref (`refs/heads/{baseBranch}`) and into
   * the worker's `.env` heredoc, so an invalid value is rejected at synth (see
   * `assertValidGitBranchName` above). A branch that git accepts but the repo
   * does not have fails permanently at boot instead: `verifyBaseBranchExists`
   * (packages/canopycms/src/worker/cms-worker.ts) throws, `worker/index.ts`
   * exits 1, and systemd's `Restart=always` repeats that forever.
   *
   * MUST match the shared repo's `canopycms.config.ts`'s `defaultBaseBranch`
   * whenever that is set. Leaving `defaultBaseBranch` unset is safe whether or
   * not this is set: the worker points remote.git's HEAD at the branch it uses,
   * and the Lambda reads that HEAD. Setting `defaultBaseBranch` alone is not:
   * the two are resolved by different processes, and a Lambda configured with
   * one name against a worker that detected another forks and rebases against
   * different lineages. `infrastructure/lib/cms-stack.ts`, as scaffolded by
   * `canopycms init-deploy aws`, derives this prop FROM that config file so the
   * two cannot drift.
   */
  baseBranch?: string

  /**
   * Explicit settings-branch name, stamped into the worker's
   * `CANOPYCMS_SETTINGS_BRANCH` environment variable (default: unset, in which
   * case the worker falls through to the same computed name the Lambda uses,
   * `canopycms-settings-<deploymentName>` — see `deploymentName` below).
   *
   * Only set this to mirror an adopter-configured `config.settingsBranch` in
   * `canopycms.config.ts`. Leaving both unset is safe: Lambda and worker resolve
   * the SAME computed name independently, with nothing to keep in sync. But if
   * the shared config sets `settingsBranch` and this prop does not, the worker
   * keeps resolving the computed name while the Lambda's `getSettingsBranchName`
   * short-circuits on `config.settingsBranch`, so the two own different
   * branches: the PRIMARY settings-push path still reaches GitHub (its task
   * payload carries the Lambda-resolved name), but the worker's per-cycle
   * backstop push (`pushSettingsBranches`) targets the wrong branch and its
   * "foreign settings branch" warning misfires against the deployment's own.
   *
   * Interpolated into a git ref and the worker's `.env` heredoc, so validated at
   * synth like `baseBranch` (see `assertValidGitBranchName`).
   * `infrastructure/lib/cms-stack.ts`, as scaffolded by `canopycms init-deploy
   * aws`, derives it from the same `canopycms.config.ts` so the two cannot
   * drift.
   */
  settingsBranch?: string

  /**
   * Branches the worker never pushes, deletes or opens a pull request from, beside `baseBranch`
   * and GitHub's default branch, which it always protects (default: none). Each entry is a branch
   * name or a glob in which `*` matches any run of characters, `/` included (`release/*`),
   * matched case-sensitively, as GitHub names refs. No entry may start with `canopycms-settings-`:
   * a glob never matches a settings branch, and protecting one by name would stop the deployment's
   * settings reaching GitHub. At most 1024 entries, and fewer when long: synth refuses any set
   * that could take the worker's user data past EC2's 16 KiB. Stamped, comma-separated, into the
   * GitHub gateway's `CANOPYCMS_PROTECTED_BRANCHES` (the worker's, for a bundle older than the
   * split), and validated at synth.
   */
  protectedBranches?: string[]

  /**
   * Delete a merged branch's editor copy this many days after it was archived: its workspace,
   * metadata and comments, never its GitHub branch (default: unset, which keeps archived branches).
   * A positive whole number, validated at synth. A branch archived without merging, or that may
   * hold commits a merge left out, is left for a person to delete. The worker sweeps once per git
   * sync. Stamped into the worker's `CANOPYCMS_ARCHIVED_BRANCH_RETENTION_DAYS`.
   */
  archivedBranchRetentionDays?: number

  /**
   * The prefix of every branch editors create, which the GitHub gateway confines its writes to
   * (default: `canopycms/{deployment}/`). A template in which `{deployment}` is this stack's
   * deployment name (`deploymentName`, including an `environment.CANOPYCMS_DEPLOYMENT_NAME`
   * override: exactly the value stamped as `CANOPYCMS_DEPLOYMENT_NAME`) and the only placeholder
   * allowed. It must end with `/`, and neither `baseBranch` nor `settingsBranch` may lie inside it,
   * share a workspace directory with a branch in it, or be named after part of it.
   * Resolved at synth, and stamped into both the CMS Lambda's environment and the gateway's
   * `CANOPYCMS_BRANCH_NAMESPACE`, always, so the halves agree even when this prop is unset.
   * Set the same value in `canopycms.config.ts`'s `branchNamespace` for local development; the
   * environment wins. Use the same template in every stack sharing a repository, keeping
   * `{deployment}` in it, so their namespaces never nest.
   */
  branchNamespace?: string

  /**
   * Exact names of branches from before the branch namespace that editors are still working on,
   * which the gateway may still push, delete and open pull requests from (default: none). Every
   * other branch outside the namespace is refused, bar the settings branch. No entry may hold a
   * `*` or a comma, start with the resolved `branchNamespace` or be named after part of it, or
   * repeat. At most 1024 entries, and fewer when long: synth refuses any set that could take the
   * worker's user data past EC2's 16 KiB. Stamped, comma-separated, into the GitHub gateway's
   * `CANOPYCMS_LEGACY_BRANCHES`, and validated at synth. Remove an entry once its branch is
   * merged or deleted.
   */
  legacyBranches?: string[]

  /**
   * Deployment name (default: 'prod'). Namespaces the settings branch
   * (`canopycms-settings-{deploymentName}`) so this stack's CMS Lambda/worker
   * don't fight another CanopyCMS deployment over the same orphan settings
   * branch. Stamped into the Lambda's `CANOPYCMS_DEPLOYMENT_NAME` environment
   * variable and the worker's `.env`; both resolve it through
   * `resolveDeploymentName` (packages/canopycms/src/operating-mode/deployment-name.ts),
   * which lets this env value win over any `deploymentName` baked into the
   * shared repo's `canopycms.config.ts` — the point of this prop.
   *
   * `environment.CANOPYCMS_DEPLOYMENT_NAME` still overrides this prop, but it
   * is now folded in at synth: the winner is validated by the same rule and
   * written to BOTH halves, so the Lambda and the worker can never resolve
   * different settings branches.
   *
   * Two `CanopyCmsService` stacks pointed at the SAME GitHub repo MUST set
   * distinct values here, or both resolve to `canopycms-settings-prod` and
   * fight over the same branch (permissions/groups changes reviewed on one PR
   * clobber the other). Changing this value later, on a stack that already
   * has a populated settings workspace, is refused at boot (see
   * settings-workspace.ts's rename guard) rather than silently reset — plan
   * the value up front for any stack that shares a repo.
   */
  deploymentName?: string

  /**
   * The asset bucket (from `AssetSupport`, or any bucket following its
   * prefix layout) the CMS Lambda's role should be granted access to. When
   * provided, grants the exact prefix-scoped put/get/delete permissions
   * `S3AssetStore` calls for (packages/canopycms/src/assets/store-s3.ts) -
   * mirrors `AssetSupport.grantUploadAccess()` rather than depending on that
   * construct directly, so `canopycms-cdk`'s two constructs stay decoupled.
   */
  assetBucket?: IBucket

  /**
   * Retention for the EC2 worker's CloudWatch log group (default: three
   * months).
   */
  workerLogRetention?: logs.RetentionDays

  /**
   * Name for the worker's CloudWatch log group (default:
   * `/canopycms/<stackName>/worker`). Override to follow an org naming
   * convention, or when instantiating this construct twice in one stack (the
   * default name would collide).
   */
  workerLogGroupName?: string

  /**
   * SNS topic notified when the worker has stopped syncing git (and again when
   * it recovers). Creating the topic and subscribing to it (email, Slack,
   * PagerDuty) is the adopter's job. Default: none, and then no metric filter,
   * alarm or alarm action is created.
   *
   * The alarm fires when the worker's log shows no git-sync cycle for 30
   * minutes, which covers a crash loop, a boot loop, a worker that never
   * started and a worker whose loops have stopped. A deploy or a spot
   * replacement does not trip it. See `workerDownAlarm`.
   *
   * It is also notified when a live worker's git-sync cycles have all failed
   * for an hour, and on recovery. See `workerSyncFailingAlarm`. And it is
   * notified when a worker boot could not upgrade its packages and started on
   * the AMI's. See `workerUnpatchedAlarm`.
   */
  alarmTopic?: sns.ITopic

  /**
   * Execution role for the CMS Lambda (default: CDK creates one).
   *
   * Set this when the role's ARN has to be computable WITHOUT a reference to
   * this construct - typically a cross-account asset bucket. See
   * `AssetSupportProps.transformRole` for why `Fn::GetStackOutput` does not give
   * you that, and what a deterministically NAMED role costs
   * (`CAPABILITY_NAMED_IAM`, no in-place replacement without a rename).
   *
   * This Lambda is VPC-attached, which makes the compensation in
   * `attachLambdaExecutionPolicies` (./lambda-execution-role) load-bearing
   * rather than cosmetic: CDK discards `AWSLambdaVPCAccessExecutionRole` for a
   * passed role, and without it the function cannot create ENIs and so cannot
   * start - after synthesizing and deploying clean. The construct re-attaches
   * it, which is also why this is `iam.Role` and not `iam.IRole` (an imported
   * role would drop it again, silently). Everything else survives a passed role
   * untouched: the EFS access-point statements, the `cmsLogGroup` write grant
   * and the `assetBucket` grants all land on it.
   *
   * The EC2 worker has its own instance role and is unaffected by this prop.
   */
  lambdaRole?: iam.Role

  /**
   * Retention for the CMS Lambda's CloudWatch log group (default: three
   * months / 90 days).
   */
  cmsLogRetention?: logs.RetentionDays

  /**
   * Name for the CMS Lambda's CloudWatch log group (default:
   * `/canopycms/<stackName>/cms`). Deliberately NOT
   * `/aws/lambda/<function-name>` - see the constructor's `cmsLogGroup`
   * comment for why a CDK-managed group must avoid that exact name once the
   * function has ever been deployed without one (CloudFormation's
   * `CreateLogGroup` call fails "already exists" against a group Lambda
   * itself auto-created outside CloudFormation). Override to follow an org
   * naming convention, or when instantiating this construct twice in one
   * stack (the default name would collide).
   */
  cmsLogGroupName?: string
}

/**
 * The worker instance's capacity: one on-demand instance, or spot through a
 * mixed-instances policy. Every instance type must be Graviton (arm64), since
 * the launch template's AMI is.
 */
export type WorkerCapacity =
  | {
      type: 'on-demand'
      /** Default t4g.nano. */
      instanceType?: ec2.InstanceType
    }
  | {
      type: 'spot'
      /** The pools to choose from, most preferred first. Default t4g.nano, t4g.micro, t4g.small. */
      instanceTypes?: readonly ec2.InstanceType[]
      /** USD per hour. Default: each type's on-demand price. */
      maxPrice?: string
      /**
       * Auto Scaling Capacity Rebalancing: replace a spot instance EC2 marks at
       * elevated risk of interruption (default true). A replacement that starts
       * before the old instance stops cannot run a worker until the old one
       * releases the worker lock.
       */
      capacityRebalance?: boolean
    }

const DEFAULT_SPOT_INSTANCE_TYPES = ['t4g.nano', 't4g.micro', 't4g.small']

/** The worker's internal drain deadline (core's DEFAULT_DRAIN_DEADLINE_MS) plus two minutes. */
export const MIN_WORKER_TERMINATION_HEARTBEAT = Duration.seconds(210)
const MAX_WORKER_TERMINATION_HEARTBEAT = Duration.hours(2)

/** Graviton families: `a1`, or a generation digit followed by `g` (t4g, c7gn, m8gd). */
function assertGravitonInstanceType(instanceType: ec2.InstanceType): void {
  const name = instanceType.toString()
  if (Token.isUnresolved(name)) return
  if (!/^(a1|[a-z]+\d+g[a-z]*)\./.test(name)) {
    throw new Error(
      `workerCapacity: instance type "${name}" is not Graviton (arm64). The worker's AMI is ` +
        'Amazon Linux 2023 for arm64, so an x86 instance cannot boot it.',
    )
  }
}

function assertWorkerTerminationHeartbeat(heartbeat: Duration): void {
  if (Token.isUnresolved(heartbeat.toSeconds({ integral: false }))) return
  const seconds = heartbeat.toSeconds()
  if (
    seconds < MIN_WORKER_TERMINATION_HEARTBEAT.toSeconds() ||
    seconds > MAX_WORKER_TERMINATION_HEARTBEAT.toSeconds()
  ) {
    throw new Error(
      `workerTerminationHeartbeat must be between ${MIN_WORKER_TERMINATION_HEARTBEAT.toSeconds()} ` +
        `and ${MAX_WORKER_TERMINATION_HEARTBEAT.toSeconds()} seconds (got ${seconds}): shorter ` +
        "cuts off the worker's 90-second drain, and Auto Scaling allows at most two hours.",
    )
  }
}

/**
 * Core CDK construct for CanopyCMS deployment.
 *
 * Creates:
 * - VPC (2 AZs, public + private subnets, NO NAT)
 * - EFS filesystem with access point at /workspace
 * - Lambda function (Docker image, EFS mount, private subnet, no internet)
 * - Lambda Function URL (for CloudFront origin)
 * - EC2 Worker (on-demand t4g.nano by default, in an ASG, public subnet, EFS
 *   mount, systemd, a terminating lifecycle hook it completes once drained) -
 *   rolled via the ASG's UpdatePolicy by every deploy that changes its launch
 *   template, so a changed worker bundle reaches the instance instead of
 *   sitting unused in a launch template until the next spot interruption (see
 *   the UpdatePolicy below)
 * - Dedicated CloudWatch log groups for the CMS Lambda and the worker's
 *   stdout/stderr (the worker's is shipped via the amazon-cloudwatch-agent -
 *   journald is not agent-readable), each with a custom name/retention/
 *   removal policy instead of the CloudFormation-implicit
 *   `/aws/lambda/<function-name>` group (infinite retention, survives
 *   `cdk destroy`)
 * - Security groups (least-privilege)
 * - IAM roles (Lambda: EFS + CloudWatch Logs write scoped to its own log
 *   group; EC2: EFS + Secrets Manager + CloudWatch Logs write, scoped to its
 *   own log group)
 */
export class CanopyCmsService extends Construct {
  /** Lambda Function URL — use as CloudFront origin */
  public readonly functionUrl: lambda.FunctionUrl

  /**
   * The CMS Lambda's resolved timeout — `props.timeout` or
   * {@link DEFAULT_CMS_LAMBDA_TIMEOUT}.
   *
   * Exposed so a distribution in front of this service can set its origin read
   * timeout to the SAME value. CloudFront's own default is 30s, which silently
   * caps a longer Lambda: every request landing in the gap is answered 504 at
   * the edge while the invocation runs to completion behind it (see
   * `CanopyCmsDistribution`'s `originReadTimeout`).
   */
  public readonly timeout: Duration

  /** The EFS filesystem */
  public readonly fileSystem: efs.FileSystem

  /** The VPC */
  public readonly vpc: ec2.IVpc

  /** The Lambda function */
  public readonly lambdaFunction: lambda.Function

  /** The CMS Lambda's CloudWatch log group (Lambda stdout/stderr) */
  public readonly cmsLogGroup: logs.LogGroup

  /** The EC2 worker Auto Scaling Group */
  public readonly workerAsg: autoscaling.AutoScalingGroup

  /** The EC2 worker's CloudWatch log group (worker stdout/stderr) */
  public readonly workerLogGroup: logs.LogGroup

  /** Alarms when the worker logs no git-sync cycle for 30 minutes. Set only with `alarmTopic`. */
  public readonly workerDownAlarm?: cloudwatch.Alarm

  /**
   * Alarms when the worker's git-sync cycles start but none completes for an hour. Set only with
   * `alarmTopic`.
   */
  public readonly workerSyncFailingAlarm?: cloudwatch.Alarm

  /** Alarms when a worker boot started without its package upgrade. Set only with `alarmTopic`. */
  public readonly workerUnpatchedAlarm?: cloudwatch.Alarm

  /**
   * With `workerCode: { source: 'parameter' }`: the bucket worker bundles are
   * uploaded to, as `canopy-worker/<sha256>.js`.
   */
  public readonly workerBundleBucket?: s3.Bucket

  /**
   * With `workerCode: { source: 'parameter' }`: the template parameter naming
   * the bundle to run by its sha256; its logical id is also a stack output.
   */
  public readonly workerBundleSha256Parameter?: CfnParameter

  constructor(scope: Construct, id: string, props: CanopyCmsServiceProps) {
    super(scope, id)

    // Deployment name: ONE effective value, validated once, used by both halves.
    // `props.environment` is spread into the Lambda's environment, so an adopter
    // can set CANOPYCMS_DEPLOYMENT_NAME there directly; that escape hatch is
    // resolved HERE so it cannot bypass the synth guard below, and so the same
    // validated string is stamped on the Lambda AND written into the worker's
    // `.env`. Two halves resolving different settings branches is what
    // `pushSettingsBranches`'s "foreign settings branch" warning detects.
    const envDeploymentNameOverride = props.environment?.['CANOPYCMS_DEPLOYMENT_NAME']
    const deploymentName = envDeploymentNameOverride ?? props.deploymentName ?? 'prod'
    const deploymentNameSource =
      envDeploymentNameOverride !== undefined
        ? 'environment.CANOPYCMS_DEPLOYMENT_NAME'
        : 'deploymentName'

    // Fail at synth, not at boot. deploymentName is interpolated BOTH into a git
    // ref (`canopycms-settings-{deploymentName}`) and into a line of the worker's
    // `.env`, which user-data writes with a shell heredoc — a value carrying a
    // newline or quote would corrupt the worker's environment file before any
    // runtime validation could run.
    if (!isValidDeploymentName(deploymentName)) {
      throw new Error(
        `CanopyCmsService: invalid deploymentName ${JSON.stringify(deploymentName)} ` +
          `(from ${deploymentNameSource}). ` +
          `It must start with a letter or digit, contain only letters, digits, '.', '_' or '-', ` +
          `and must not contain '..' or end with '.' or '.lock'.`,
      )
    }

    // Both are interpolated into a git ref and the worker's `.env` heredoc, so
    // both are guarded at synth - see their doc comments for the failure each
    // prevents. Each stays `undefined` (not stamped at all) unless the adopter
    // explicitly set it, so the worker detects the base branch and computes the
    // settings branch name. For the settings branch an absent env var and an
    // empty one are NOT the same: the worker computes the name only when
    // `CANOPYCMS_SETTINGS_BRANCH` is unset entirely.
    const baseBranch =
      props.baseBranch !== undefined
        ? assertValidGitBranchName('baseBranch', props.baseBranch)
        : undefined
    const settingsBranch =
      props.settingsBranch !== undefined
        ? assertValidGitBranchName('settingsBranch', props.settingsBranch)
        : undefined

    const protectedBranches = assertValidProtectedBranches(props.protectedBranches ?? [])
    const retentionDays = props.archivedBranchRetentionDays
    if (retentionDays !== undefined && !(Number.isInteger(retentionDays) && retentionDays > 0)) {
      throw new Error(
        `CanopyCmsService: archivedBranchRetentionDays must be a positive whole number of days, not ${retentionDays}.`,
      )
    }
    // The construct stamps the namespace into both halves; an override in `environment` would reach
    // the Lambda alone and be replaced there, so it is refused rather than silently ignored.
    if (props.environment?.['CANOPYCMS_BRANCH_NAMESPACE'] !== undefined) {
      throw new Error(
        'CanopyCmsService: set the branch namespace with the branchNamespace prop, not ' +
          'environment.CANOPYCMS_BRANCH_NAMESPACE: the prop reaches both the Lambda and the GitHub gateway.',
      )
    }
    const branchNamespace = resolveBranchNamespaceProp(
      props.branchNamespace ?? DEFAULT_BRANCH_NAMESPACE_TEMPLATE,
      deploymentName,
      { baseBranch, settingsBranch },
    )
    // The gateway alone reads the list, from its own env file; `environment` reaches the Lambda.
    if (props.environment?.['CANOPYCMS_LEGACY_BRANCHES'] !== undefined) {
      throw new Error(
        'CanopyCmsService: set legacy branches with the legacyBranches prop, not ' +
          'environment.CANOPYCMS_LEGACY_BRANCHES: the prop reaches the GitHub gateway, and the environment only the Lambda.',
      )
    }
    const legacyBranches = assertValidLegacyBranches(props.legacyBranches ?? [], branchNamespace)

    const workerCapacity: WorkerCapacity = props.workerCapacity ?? { type: 'on-demand' }
    const workerInstanceTypes =
      workerCapacity.type === 'spot'
        ? (workerCapacity.instanceTypes ??
          DEFAULT_SPOT_INSTANCE_TYPES.map((name) => new ec2.InstanceType(name)))
        : [
            workerCapacity.instanceType ??
              ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.NANO),
          ]
    if (workerInstanceTypes.length === 0) {
      throw new Error('workerCapacity.instanceTypes must name at least one instance type')
    }
    workerInstanceTypes.forEach(assertGravitonInstanceType)
    if (workerCapacity.type === 'spot' && workerCapacity.maxPrice !== undefined) {
      const price = Number(workerCapacity.maxPrice)
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error(
          `workerCapacity.maxPrice must be a positive USD-per-hour amount (got "${workerCapacity.maxPrice}")`,
        )
      }
    }
    const workerTerminationHeartbeat = props.workerTerminationHeartbeat ?? Duration.minutes(5)
    assertWorkerTerminationHeartbeat(workerTerminationHeartbeat)

    // Checked at the top so a misconfigured pair fails `cdk synth` rather than
    // `cdk deploy`-then-restart-loop.
    //
    // WHICH CREDENTIAL first, then whether each is well formed: the order is
    // load-bearing. Reversed, an adopter following CHANGELOG.md who
    // removes `githubTokenSecretArn` and overlooks `githubTokenSecretJsonField`
    // is told "Set githubTokenSecretArn, or drop githubTokenSecretJsonField" --
    // pointing them back at the credential they were just told to delete, and at
    // a configuration the exclusivity rule would refuse anyway.
    // `assertGitHubAuthProps` is silent when no App prop is set, so this costs
    // the token-only path nothing.
    assertGitHubAuthProps(props)
    assertSecretPropPair(
      'githubTokenSecretArn',
      props.githubTokenSecretArn,
      'githubTokenSecretJsonField',
      props.githubTokenSecretJsonField,
    )
    assertSecretPropPair(
      'clerkSecretKeySecretArn',
      props.clerkSecretKeySecretArn,
      'clerkSecretKeySecretJsonField',
      props.clerkSecretKeySecretJsonField,
    )
    assertSecretPropPair(
      'githubAppPrivateKeySecretArn',
      props.githubAppPrivateKeySecretArn,
      'githubAppPrivateKeySecretJsonField',
      props.githubAppPrivateKeySecretJsonField,
    )
    // `secretsArns` gets the suffix half of the same guard: it has no
    // JSON-field prop, but its entries are written verbatim into the worker's
    // IAM policy below, so a suffixed ARN fails there in precisely the way the
    // policy's own comment describes.
    for (const [index, arn] of (props.secretsArns ?? []).entries()) {
      assertSecretArnHasNoFieldSuffix(`secretsArns[${index}]`, arn)
    }

    // The adopter's `canopycms.config.ts` is shared by local dev, the image
    // build and this deployment, and it says `dev`. That is right for both of
    // the others: build-time reads come from the working tree in either mode
    // (`readsFromCheckout` in canopycms's build-mode.ts), while prod would hold
    // the image builder to checks it has no reason to meet (gitBotAuthorName/
    // gitBotAuthorEmail, a credential-verifying auth plugin). So the deployed
    // mode is supplied at run time instead: `resolveOperatingMode`
    // (packages/canopycms/src/operating-mode/mode-env.ts) reads CANOPY_MODE and
    // it wins over the config literal. Without it the Lambda runs dev mode,
    // resolves its workspace to `<cwd>/.canopy-dev`, and fails EROFS on Lambda's
    // read-only filesystem.
    //
    // Only 'prod' is accepted from `props.environment`: this construct deploys
    // the prod topology (EFS workspace, no internet, read-only container), so a
    // synth error beats an EROFS crash-loop. The browser half of `mode` cannot
    // come from here at all; it is inlined at image-build time from the
    // NEXT_PUBLIC_CANOPY_MODE build arg (Dockerfile.cms.template).
    const envModeOverride = props.environment?.['CANOPY_MODE']
    if (envModeOverride !== undefined && envModeOverride !== 'prod') {
      throw new Error(
        `CanopyCmsService: invalid environment.CANOPY_MODE ${JSON.stringify(envModeOverride)}. ` +
          `This construct deploys the prod topology, so the only supported value is "prod" ` +
          `(dev mode resolves its workspace to <cwd>/.canopy-dev, which is read-only on Lambda). ` +
          `Omit it to get the default.`,
      )
    }

    const envWorkspaceRootOverride = props.environment?.['CANOPYCMS_WORKSPACE_ROOT']
    if (envWorkspaceRootOverride !== undefined && envWorkspaceRootOverride !== EFS_MOUNT_PATH) {
      throw new Error(
        `CanopyCmsService: invalid environment.CANOPYCMS_WORKSPACE_ROOT ` +
          `${JSON.stringify(envWorkspaceRootOverride)}. The Lambda and the worker both mount the ` +
          `workspace at ${EFS_MOUNT_PATH}, and git paths one writes on EFS must resolve for the ` +
          `other, so the only supported value is ${JSON.stringify(EFS_MOUNT_PATH)}. ` +
          `Omit it to get the default.`,
      )
    }

    this.vpc =
      props.vpc ??
      new ec2.Vpc(this, 'Vpc', {
        maxAzs: 2,
        natGateways: 0, // No NAT — Lambda has no internet access
        subnetConfiguration: [
          {
            name: 'Public',
            subnetType: ec2.SubnetType.PUBLIC,
            cidrMask: 24,
          },
          {
            name: 'Private',
            subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
            cidrMask: 24,
          },
        ],
      })

    // Gateway VPC endpoint for S3 (free - no hourly/data charge, unlike an
    // interface endpoint). Without this the PRIVATE_ISOLATED subnet has NO route
    // to S3 at all (no NAT, no IGW) and the CMS Lambda's S3AssetStore calls
    // (presigned POST generation, finalize's originals/meta writes) hang or fail
    // outright. `addGatewayEndpoint` is on `IVpc` itself, so this works whether
    // `this.vpc` was created here or supplied via `props.vpc`.
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    })

    // EFS — persistent filesystem for content, git repos, cache
    const efsSg = new ec2.SecurityGroup(this, 'EfsSg', {
      vpc: this.vpc,
      description: 'CanopyCMS EFS',
      allowAllOutbound: false,
    })

    // With any policy in effect, EFS evaluates a client that mounts without
    // `iam` against the Principal "*" statements alone, so a policy granting
    // "*" nothing is what requires IAM: the worker and the Lambda get their
    // access from their roles' grants (below, and CDK's for the Lambda's access
    // point). Lambda uses TLS for every file-system connection
    // (docs.aws.amazon.com/lambda/latest/dg/security-dataprotection.html). `allowAnonymousAccess: true` keeps CDK from adding its own
    // "*" ClientWrite/ClientRootAccess statement, which it does under the
    // `@aws-cdk/aws-efs:denyAnonymousAccess` flag or after a `grant*` call.
    const efsClientActions = [
      'elasticfilesystem:ClientMount',
      'elasticfilesystem:ClientWrite',
      'elasticfilesystem:ClientRootAccess',
    ]
    this.fileSystem = new efs.FileSystem(this, 'FileSystem', {
      vpc: this.vpc,
      encrypted: true,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      removalPolicy: props.efsRemovalPolicy ?? RemovalPolicy.RETAIN,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroup: efsSg,
      enableAutomaticBackups: props.efsBackup ?? true,
      allowAnonymousAccess: true,
      fileSystemPolicy:
        (props.efsEnforceIamAndTls ?? true)
          ? new iam.PolicyDocument({
              statements: [
                new iam.PolicyStatement({
                  effect: iam.Effect.DENY,
                  principals: [new iam.AnyPrincipal()],
                  actions: efsClientActions,
                  conditions: { Bool: { 'aws:SecureTransport': 'false' } },
                }),
              ],
            })
          : undefined,
    })

    const accessPoint = this.fileSystem.addAccessPoint('WorkspaceAP', {
      path: '/workspace',
      createAcl: {
        ownerGid: '1000',
        ownerUid: '1000',
        permissions: '755',
      },
      posixUser: {
        gid: '1000',
        uid: '1000',
      },
    })

    const lambdaSg = new ec2.SecurityGroup(this, 'LambdaSg', {
      vpc: this.vpc,
      description: 'CanopyCMS Lambda',
      allowAllOutbound: false, // No internet access
    })

    // The Lambda SG is allowAllOutbound: false, so without the explicit EGRESS
    // rule as well as the EFS ingress rule the NFS mount is blocked and every
    // Lambda request fails to reach /mnt/efs. Same pair for the worker below.
    efsSg.addIngressRule(lambdaSg, ec2.Port.tcp(2049), 'Lambda NFS access')
    lambdaSg.addEgressRule(efsSg, ec2.Port.tcp(2049), 'NFS to EFS')

    // Lambda -> S3 via the gateway endpoint above, HTTPS only. The tight option,
    // `ec2.Peer.prefixList(<S3 managed prefix list id>)`, needs a
    // region-specific literal id: no CFN attribute exposes it off
    // `GatewayVpcEndpoint`, and `PrefixList.fromLookup` is a real AWS
    // context-provider lookup, which would make this construct's synth require
    // live AWS credentials.
    //
    // `anyIpv4()` on 443 is safe HERE SPECIFICALLY because this
    // PRIVATE_ISOLATED subnet's route table has no route to 0.0.0.0/0 at all
    // (no NAT, no IGW) - only the VPC CIDR and configured endpoints' prefix-list
    // routes - so the rule cannot reach the general internet. The route table,
    // not the security group, is the real boundary. Narrow this to
    // `Peer.prefixList(...)` if a region-agnostic reference to the S3 managed
    // prefix list lands in CDK, or if this VPC ever gains a NAT/IGW route.
    lambdaSg.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS to S3 (via gateway endpoint)',
    )

    // Dedicated CloudWatch log group for the CMS Lambda's stdout/stderr,
    // custom-named and NOT the CloudFormation-implicit `/aws/lambda/<function
    // name>`, for two reasons: CDK does not manage that implicit group at all
    // (infinite retention, and `cdk destroy` leaves it behind), and Lambda
    // auto-creates it on first invoke OUTSIDE CloudFormation, after which a CDK
    // `LogGroup` using that exact name fails `CreateLogGroup` with "already
    // exists" and blocks every future `cdk deploy`. Same convention as
    // `workerLogGroup` below.
    this.cmsLogGroup = new logs.LogGroup(this, 'CmsFunctionLogs', {
      logGroupName: props.cmsLogGroupName ?? `/canopycms/${Stack.of(this).stackName}/cms`,
      retention: props.cmsLogRetention ?? logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    })

    this.timeout = props.timeout ?? DEFAULT_CMS_LAMBDA_TIMEOUT

    // Re-attach what CDK silently drops for a caller-supplied role. MUST run
    // for every passed role, and `vpc: true` here is the load-bearing part:
    // this function is VPC-attached, so a role without
    // AWSLambdaVPCAccessExecutionRole cannot create ENIs and the Lambda cannot
    // start, having deployed clean. See that function's doc comment.
    if (props.lambdaRole) {
      attachLambdaExecutionPolicies(props.lambdaRole, { vpc: true })
    }

    // Always resolved, never passed through as `undefined`. DockerImageFunction
    // hands it to the image code's `_bind`, and for `fromImageAsset` that is
    // what sets the Docker build platform. Unset, CDK sets no platform at all:
    // Docker builds for whatever machine runs `cdk deploy` (arm64 on Apple
    // Silicon, amd64 on an x86 CI runner) while the function stays x86_64, and
    // the mismatch only shows at invoke. See `architecture`'s doc comment.
    const architecture = props.architecture ?? lambda.Architecture.ARM_64

    const reservedConcurrency = props.reservedConcurrency ?? DEFAULT_CMS_RESERVED_CONCURRENCY
    if (
      !Token.isUnresolved(reservedConcurrency) &&
      reservedConcurrency < MIN_CMS_RESERVED_CONCURRENCY
    ) {
      Annotations.of(this).addWarningV2(
        'canopycms:cms-reserved-concurrency-low',
        `reservedConcurrency is ${reservedConcurrency}, below ${MIN_CMS_RESERVED_CONCURRENCY}. ` +
          `The editor's static chunks are served by this Lambda until CloudFront caches them, ` +
          `and a cold editor load requests them together, so a throttled chunk fails the ` +
          `editor with ChunkLoadError. See the reservedConcurrency prop.`,
      )
    }

    this.lambdaFunction = new lambda.DockerImageFunction(this, 'CmsFunction', {
      code: props.cmsDockerImage,
      // Default (unset) leaves CDK to create the execution role, with its own
      // managed policies intact. See `lambdaRole`'s doc comment.
      role: props.lambdaRole,
      memorySize: props.memorySize ?? 2048,
      timeout: this.timeout,
      reservedConcurrentExecutions: reservedConcurrency,
      architecture,
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [lambdaSg],
      filesystem: lambda.FileSystem.fromEfsAccessPoint(accessPoint, EFS_MOUNT_PATH),
      // Pass the pre-created group via `logGroup`, NOT `logRetention` (CDK
      // throws LogRetentionLogGroupConflict/ConflictingLogPolicyOptions if
      // both are set on the same function) - the removal policy lives on the
      // LogGroup construct above instead.
      logGroup: this.cmsLogGroup,
      environment: {
        // The worker's `.env` gets the same root; see EFS_MOUNT_PATH.
        CANOPYCMS_WORKSPACE_ROOT: EFS_MOUNT_PATH,
        CANOPY_AUTH_CACHE_PATH: `${EFS_MOUNT_PATH}/.cache`,
        // git >= 2.35.2 refuses repos owned by another uid (the access point
        // forces uid 1000; Lambda containers run as a different user).
        // Env-based GIT_CONFIG_* CANNOT fix this - canopycms never passes it to
        // the git it runs in a workspace. The fix lives in the image: Dockerfile.cms.template runs
        // `git config --system safe.directory '*'`.
        ...props.environment,
        // AFTER the spread, deliberately. The values are already the adopter's
        // own choice (an `environment` override is folded into `deploymentName`
        // above and validated; `branchNamespace` is resolved and validated
        // above; CANOPY_MODE is restricted to 'prod'), so nothing is taken
        // away - the placement is what stops the Lambda and the gateway's
        // env file holding different strings.
        CANOPYCMS_DEPLOYMENT_NAME: deploymentName,
        CANOPYCMS_BRANCH_NAMESPACE: branchNamespace,
        CANOPY_MODE: 'prod',
      },
    })

    // Explicit, scoped grant - NOT a reliance on the auto-created execution
    // role's AWSLambdaBasicExecutionRole managed policy, which CDK attaches
    // regardless of `logGroup` and never adjusts for it (passing `logGroup` only
    // points the function's LoggingConfig at this group; it grants no IAM). That
    // policy's logs:CreateLogStream/logs:PutLogEvents statement is scoped to
    // `arn:aws:logs:*:*:log-group:/aws/lambda/*:*`, so it grants nothing for a
    // custom-named group. Without this grantWrite the function creates log
    // streams into the void: CloudWatch Logs delivery failures never reach the
    // invocation, so logs simply vanish with no error anywhere.
    this.cmsLogGroup.grantWrite(this.lambdaFunction)

    // AWS_IAM (not NONE): the Function URL must only be reachable through
    // CloudFront, which signs origin requests via Origin Access Control (see
    // CanopyCmsDistribution). With NONE, anyone who learns the URL hits the CMS
    // directly, bypassing CloudFront. Adopters wiring their own CloudFront must
    // configure an OAC and grant it lambda:InvokeFunctionUrl.
    this.functionUrl = this.lambdaFunction.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    })

    // The same prefix-scoped put/get/delete grants as
    // `AssetSupport.grantUploadAccess()`, duplicated rather than shared so the
    // two constructs stay independently usable - a consumer wires them together
    // in their own stack, and `AssetSupport` has no CMS-service dependency
    // either.
    if (props.assetBucket) {
      const prefixes = {
        staging: 'asset-staging',
        originals: 'asset-originals',
        meta: 'asset-meta',
        hidden: 'asset-hidden',
        public: 'assets',
      }
      props.assetBucket.grantPut(this.lambdaFunction, `${prefixes.staging}/*`)
      props.assetBucket.grantRead(this.lambdaFunction, `${prefixes.staging}/*`)
      props.assetBucket.grantRead(this.lambdaFunction, `${prefixes.originals}/*`)
      props.assetBucket.grantRead(this.lambdaFunction, `${prefixes.meta}/*`)
      props.assetBucket.grantRead(this.lambdaFunction, `${prefixes.public}/*`)
      props.assetBucket.grantPut(this.lambdaFunction, `${prefixes.originals}/*`)
      props.assetBucket.grantPut(this.lambdaFunction, `${prefixes.meta}/*`)
      props.assetBucket.grantPut(this.lambdaFunction, `${prefixes.hidden}/*`)
      props.assetBucket.grantPut(this.lambdaFunction, `${prefixes.public}/*`)
      props.assetBucket.grantDelete(this.lambdaFunction, `${prefixes.staging}/*`)
      props.assetBucket.grantDelete(this.lambdaFunction, `${prefixes.hidden}/*`)
    }

    const workerSg = new ec2.SecurityGroup(this, 'WorkerSg', {
      vpc: this.vpc,
      description: 'CanopyCMS EC2 Worker',
      allowAllOutbound: false,
    })

    efsSg.addIngressRule(workerSg, ec2.Port.tcp(2049), 'Worker NFS access')
    workerSg.addEgressRule(efsSg, ec2.Port.tcp(2049), 'NFS to EFS')

    workerSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS outbound')

    // Worker → DNS (needed for EFS DNS-based mount targets)
    workerSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(53), 'DNS TCP')
    workerSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.udp(53), 'DNS UDP')

    const workerRole = new iam.Role(this, 'WorkerRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'CanopyCMS EC2 Worker role',
    })

    // The worker's secret grant MUST be the UNION of `secretsArns` and every
    // individual ARN prop. Anything the construct stamps into the worker's
    // `.env` and omits here is a worker that knows WHICH secret to read and has
    // no permission to read it: `cdk deploy` succeeds, the worker boots, gets
    // AccessDenied from GetSecretValue, exits, and systemd restart-loops it
    // every 5s forever, with nothing flagged at synth.
    //
    // Deduped for the reader, NOT for the emitted template: `PolicyStatement`
    // already collapses a repeated `resources` entry (aws-cdk-lib 2.265), so
    // removing this `new Set` changes no synthesized output.
    const secretsArns = [
      ...new Set(
        [
          ...(props.secretsArns ?? []),
          props.githubTokenSecretArn,
          // Read by the same `getSecret` call path as the token it replaces,
          // from the same instance profile, so omitting it here reproduces that
          // AccessDenied restart-loop exactly.
          props.githubAppPrivateKeySecretArn,
          props.clerkSecretKeySecretArn,
        ].filter((arn): arn is string => typeof arn === 'string' && arn.length > 0),
      ),
    ]
    if (secretsArns.length > 0) {
      workerRole.addToPolicy(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: secretsArns,
        }),
      )
    }

    // The worker's `iam` mount, through the shared access point only. The
    // describe calls serve amazon-efs-utils' fallback to a mount target's IP
    // address when the file system's DNS name does not resolve (it needs
    // botocore too).
    workerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [this.fileSystem.fileSystemArn],
        conditions: {
          StringEquals: { 'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn },
        },
      }),
    )
    workerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['elasticfilesystem:DescribeMountTargets'],
        resources: [this.fileSystem.fileSystemArn],
      }),
    )
    workerRole.addToPolicy(
      new iam.PolicyStatement({
        // Supports no resource-level permissions.
        actions: ['ec2:DescribeAvailabilityZones'],
        resources: ['*'],
      }),
    )

    // Observation channel for a NAT-less deploy (SSM Session Manager / send-command);
    // worker SG already allows 443 egress.
    workerRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
    )

    // Dedicated CloudWatch log group for the worker's stdout/stderr (shipped by
    // the CloudWatch agent in user-data below - the agent cannot read journald,
    // so the systemd unit is switched to file output further down).
    this.workerLogGroup = new logs.LogGroup(this, 'WorkerLogs', {
      logGroupName: props.workerLogGroupName ?? `/canopycms/${Stack.of(this).stackName}/worker`,
      retention: props.workerLogRetention ?? logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    })
    // CreateLogStream + PutLogEvents scoped to this group only (least privilege;
    // the group is pre-created by CFN so the agent never needs CreateLogGroup).
    this.workerLogGroup.grantWrite(workerRole)

    if (props.alarmTopic) {
      // Metrics are keyed by namespace and name alone, so the name carries this
      // construct's unique id: two services in one account and region must not
      // share one count. Capped at CloudWatch's 255 characters.
      const metricPrefix = 'WorkerGitSyncCycles-'
      const syncCycles = new logs.MetricFilter(this, 'WorkerSyncCycles', {
        logGroup: this.workerLogGroup,
        filterPattern: logs.FilterPattern.literal(`"${WORKER_SYNC_LOG_PHRASE}"`),
        metricNamespace: 'CanopyCMS',
        metricName: `${metricPrefix}${Names.uniqueResourceName(this, { maxLength: 255 - metricPrefix.length })}`,
        metricValue: '1',
      })

      // Fires when 3 consecutive 10-minute periods hold no git-sync cycle line.
      // The worker logs one every cycle (default 5 minutes), even while the
      // schema gate holds the base branch. 30 minutes leaves room for a normal
      // replacement: the terminating hook's drain
      // (`workerTerminationHeartbeat`, 5 minutes by default), a boot of a few
      // minutes plus its package upgrade, and the first sync. So a deploy or a
      // spot replacement does not page, while a crash loop, a boot loop, a worker that never started and a
      // worker whose loops have stopped all go silent and do. Missing data
      // counts as a breach because a boot loop dies before the CloudWatch agent
      // is installed and so writes no events at all. The construct does not
      // expose CANOPYCMS_GIT_SYNC_INTERVAL; an adopter who sets it above about
      // 10 minutes on the instance needs a wider window.
      this.workerDownAlarm = new cloudwatch.Alarm(this, 'WorkerDownAlarm', {
        metric: syncCycles.metric({ statistic: 'Sum', period: Duration.minutes(10) }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
        alarmDescription:
          `The CMS worker has not run a git sync for 30 minutes, so publishing and branch syncing ` +
          `are stalled. Check System health in the editor's admin panel and the worker log group ` +
          `${this.workerLogGroup.logGroupName}.`,
      })
      const topicAction = new cloudwatchActions.SnsAction(props.alarmTopic)
      this.workerDownAlarm.addAlarmAction(topicAction)
      this.workerDownAlarm.addOkAction(topicAction)

      const completionsPrefix = 'WorkerGitSyncCompletions-'
      const syncCompletions = new logs.MetricFilter(this, 'WorkerSyncCompletions', {
        logGroup: this.workerLogGroup,
        filterPattern: logs.FilterPattern.literal(`"${WORKER_SYNC_DONE_LOG_PHRASE}"`),
        metricNamespace: 'CanopyCMS',
        metricName: `${completionsPrefix}${Names.uniqueResourceName(this, { maxLength: 255 - completionsPrefix.length })}`,
        metricValue: '1',
        // Every other event in the group emits 0, the cycle-start line included, so a period
        // with a start always has a completion count, and the expression below never compares
        // a missing one: a worker that has never completed a cycle still alarms.
        defaultValue: 0,
      })

      // A period with a cycle start is 1 when no cycle completed in it and 0 when one did; a
      // period with no start has no data point at all (IF drops it). CloudWatch judges the two
      // most recent real points, reaching back past such gaps within its evaluation range, and
      // `ignore` keeps the state when fewer remain. So a worker that is down neither pages here
      // (the down alarm owns that case, and one outage pages once) nor reads as recovered.
      // Every 30-minute window holds a start whenever cycles start less than 30 minutes apart,
      // which is where the down alarm takes over: cycles start the sync interval after the last
      // one ends, so a slow failing cycle or a longer interval cannot leave a gap between the
      // two. Two in a row, an hour or more, keeps a short GitHub incident from paging. The
      // schema gate's hold completes its cycle, and a drain is minutes long.
      this.workerSyncFailingAlarm = new cloudwatch.Alarm(this, 'WorkerSyncFailingAlarm', {
        metric: new cloudwatch.MathExpression({
          expression: 'IF(started, completed == 0)',
          usingMetrics: {
            started: syncCycles.metric({ statistic: 'Sum', period: Duration.minutes(30) }),
            completed: syncCompletions.metric({ statistic: 'Sum', period: Duration.minutes(30) }),
          },
          period: Duration.minutes(30),
          label: 'Periods with git-sync cycles and no completed one',
        }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: cloudwatch.TreatMissingData.IGNORE,
        alarmDescription:
          `The CMS worker is running, but none of its git syncs has completed for an hour, so ` +
          `publishing and branch syncing are stalled. Check GitHub's status first: an outage ` +
          `fails every sync, and this clears on its own when syncs succeed again. Otherwise read ` +
          `the last git sync error in System health in the editor's admin panel, and the worker ` +
          `log group ${this.workerLogGroup.logGroupName}. In workerCode parameter mode, a ` +
          `template deployed ahead of its bundle also fires this until the bundle rolls.`,
      })
      this.workerSyncFailingAlarm.addAlarmAction(topicAction)
      this.workerSyncFailingAlarm.addOkAction(topicAction)

      const unpatchedPrefix = 'WorkerUnpatchedBoots-'
      const unpatchedBoots = new logs.MetricFilter(this, 'WorkerUnpatchedBoots', {
        logGroup: this.workerLogGroup,
        filterPattern: logs.FilterPattern.literal(`"${WORKER_UNPATCHED_LOG_PHRASE}"`),
        metricNamespace: 'CanopyCMS',
        metricName: `${unpatchedPrefix}${Names.uniqueResourceName(this, { maxLength: 255 - unpatchedPrefix.length })}`,
        metricValue: '1',
      })
      // One line per unpatched boot, so the alarm returns to OK one period
      // later on its own; an OK notification would only repeat the alarm.
      this.workerUnpatchedAlarm = new cloudwatch.Alarm(this, 'WorkerUnpatchedAlarm', {
        metric: unpatchedBoots.metric({ statistic: 'Sum', period: Duration.minutes(10) }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription:
          `A CMS worker boot could not upgrade its packages and started on the AMI's. It is ` +
          `working, and the next boot retries the upgrade. The boot's console output ` +
          `(aws ec2 get-console-output) and the worker log group ` +
          `${this.workerLogGroup.logGroupName} name the failure.`,
      })
      this.workerUnpatchedAlarm.addAlarmAction(topicAction)
    }

    const workerBundle = workerBundleSource(
      this,
      props.workerCode ?? { source: 'asset' },
      workerRole,
    )
    this.workerBundleBucket = workerBundle.bundleBucket
    this.workerBundleSha256Parameter = workerBundle.sha256Parameter

    // Name/value PAIRS rather than pre-formatted lines: every value then flows
    // through `assertEnvSafe` in the single `map` below, so a value added here
    // later is guarded whether or not whoever adds it remembers to.
    //
    // Each also names the process that reads it under the split. The worker
    // gets only what it needs to find the repository and the workspace; every
    // secret, every name of one (ARNs, JSON fields, the App's ids), what
    // reaches AWS, and what only the gateway enforces go to gateway.env, which
    // the worker cannot read. The single-process unit reads both files.
    const envEntries: Array<[string, string, EnvReader]> = [
      ['CANOPYCMS_WORKSPACE_ROOT', EFS_MOUNT_PATH, 'worker'],
      ['CANOPYCMS_GITHUB_OWNER', props.githubOwner, 'both'],
      ['CANOPYCMS_GITHUB_REPO', props.githubRepo, 'both'],
      // The SAME string the Lambda's environment gets above, including an
      // `environment.CANOPYCMS_DEPLOYMENT_NAME` override - the two halves
      // resolve one settings branch (`canopycms-settings-<name>`) between them,
      // and disagreeing here is what the runtime warning detects. The gateway resolves the same
      // settings branch from it, the only settings branch it pushes.
      ['CANOPYCMS_DEPLOYMENT_NAME', deploymentName, 'both'],
      // The gateway enforces it and a split worker refuses it; the Lambda gets the same string.
      ['CANOPYCMS_BRANCH_NAMESPACE', branchNamespace, 'gateway'],
      // The AWS SDK JS v3 cannot resolve a region from IMDS on its own - without
      // this a bare `SecretsManagerClient({})` crash-loops with "Region is
      // missing".
      ['AWS_REGION', Stack.of(this).region, 'gateway'],
    ]
    if (baseBranch !== undefined) {
      // The worker syncs it; the gateway never pushes it.
      envEntries.push(['CANOPYCMS_BASE_BRANCH', baseBranch, 'both'])
    }
    if (props.githubTokenSecretArn) {
      envEntries.push(['CANOPYCMS_GITHUB_TOKEN_SECRET_ARN', props.githubTokenSecretArn, 'gateway'])
    }
    // The JSON-field vars need NO IAM change, and that is not an oversight: a
    // field is a key inside a secret's value, not a separately grantable
    // resource. `secretsmanager:GetSecretValue` on the secret -- already granted
    // above from the same ARN prop -- returns the whole document, and the gateway
    // picks the field out of it in `getSecret` (worker/secrets.ts).
    if (props.githubTokenSecretJsonField) {
      envEntries.push([
        'CANOPYCMS_GITHUB_TOKEN_SECRET_JSON_FIELD',
        props.githubTokenSecretJsonField,
        'gateway',
      ])
    }
    // GitHub App credentials, stamped individually even though
    // `assertGitHubAuthProps` has established they are all set or all unset: a
    // future prop added to the App set then cannot be silently dropped by a
    // condition that names only its siblings.
    if (props.githubAppId) {
      envEntries.push(['CANOPYCMS_GITHUB_APP_ID', props.githubAppId, 'gateway'])
    }
    if (props.githubAppInstallationId) {
      envEntries.push([
        'CANOPYCMS_GITHUB_APP_INSTALLATION_ID',
        props.githubAppInstallationId,
        'gateway',
      ])
    }
    if (props.githubAppPrivateKeySecretArn) {
      envEntries.push([
        'CANOPYCMS_GITHUB_APP_PRIVATE_KEY_SECRET_ARN',
        props.githubAppPrivateKeySecretArn,
        'gateway',
      ])
    }
    if (props.githubAppPrivateKeySecretJsonField) {
      envEntries.push([
        'CANOPYCMS_GITHUB_APP_PRIVATE_KEY_SECRET_JSON_FIELD',
        props.githubAppPrivateKeySecretJsonField,
        'gateway',
      ])
    }
    if (props.clerkSecretKeySecretArn) {
      envEntries.push(['CLERK_SECRET_KEY_SECRET_ARN', props.clerkSecretKeySecretArn, 'gateway'])
    }
    if (props.clerkSecretKeySecretJsonField) {
      envEntries.push([
        'CLERK_SECRET_KEY_SECRET_JSON_FIELD',
        props.clerkSecretKeySecretJsonField,
        'gateway',
      ])
    }
    if (props.clerkOrganizationsAsGroups !== undefined) {
      envEntries.push([
        'CANOPYCMS_CLERK_ORGANIZATIONS_AS_GROUPS',
        String(props.clerkOrganizationsAsGroups),
        'gateway',
      ])
    }
    if (workerCapacity.type === 'spot') {
      // The termination watch is the gateway's.
      envEntries.push([WORKER_CAPACITY_ENV, 'spot', 'gateway'])
    }
    if (settingsBranch !== undefined) {
      // Only when explicitly set: unset, the worker and the gateway both compute
      // `canopycms-settings-<name>`, and an empty value would name no branch. Both read it: the
      // gateway pushes no settings branch but the one the worker resolves.
      envEntries.push(['CANOPYCMS_SETTINGS_BRANCH', settingsBranch, 'both'])
    }
    if (protectedBranches.length > 0) {
      // Only the gateway enforces it, and a split worker refuses it.
      envEntries.push(['CANOPYCMS_PROTECTED_BRANCHES', protectedBranches.join(','), 'gateway'])
    }
    if (legacyBranches.length > 0) {
      // Only the gateway enforces it, and a split worker refuses it.
      envEntries.push(['CANOPYCMS_LEGACY_BRANCHES', legacyBranches.join(','), 'gateway'])
    }
    if (retentionDays !== undefined) {
      envEntries.push(['CANOPYCMS_ARCHIVED_BRANCH_RETENTION_DAYS', String(retentionDays), 'worker'])
    }
    const envFile = (readers: readonly EnvReader[]) =>
      envEntries
        .filter(([, , reader]) => readers.includes(reader))
        .map(([name, value]) => `${name}=${assertEnvSafe(name, value)}`)
        .join('\n')
    const workerEnv = envFile(['worker', 'both'])
    const gatewayEnv = envFile(['gateway', 'both'])
    // After assertEnvSafe, whose leading-quote refusal is the more specific.
    if (settingsBranch !== undefined) assertGatewayBranchName('settingsBranch', settingsBranch)

    const efsMountOptions = `tls,iam,accesspoint=${accessPoint.accessPointId}`
    const userData = ec2.UserData.forLinux()
    const logGroupName = props.workerLogGroupName ?? `/canopycms/${Stack.of(this).stackName}/worker`
    addUserData(
      userData,
      [
        {
          token: this.workerLogGroup.logGroupName,
          bytes: Token.isUnresolved(logGroupName)
            ? LOG_GROUP_NAME_MAX_BYTES
            : Buffer.byteLength(logGroupName),
        },
        ...envEntries
          .filter(([, value]) => Token.isUnresolved(value))
          .map(([, value]) => ({ token: value, bytes: ENV_TOKEN_MAX_BYTES })),
      ],
      { protectedBranches: protectedBranches.length, legacyBranches: legacyBranches.length },
      ...withoutShellComments(
        '#!/bin/bash',
        'set -euo pipefail',
        '',
        '# FAIL-FAST. Every step below is required for the worker to exist at',
        '# all, except the swap and the package upgrade, which are written as',
        '# conditions so that they cannot trip it. Until this trap existed, a',
        '# failure in any required step aborted user-data BEFORE the systemd unit was written -- leaving an instance',
        "# that runs, passes the ASG's EC2-only health check indefinitely, and",
        '# does nothing. cfn-signal is deliberately not used here (it would',
        '# prove nothing about READINESS, which is the argument recorded below),',
        '# but that argument never covered a boot-SCRIPT failure: `cdk deploy`',
        '# reported success while publishes queued on EFS, the auth cache went',
        '# stale and PRs stopped being created, until a human noticed the admin',
        '# panel showing the worker absent.',
        '#',
        '# Shutting down makes the instance fail its EC2 health check, so the ASG',
        '# replaces it -- which is the only automatic recovery available in this',
        '# topology. The echo lands in the console log, readable via',
        '# `aws ec2 get-console-output`, because the CloudWatch agent is itself',
        '# configured further down and cannot be relied on to exist yet.',
        'trap \'echo "canopy-worker user-data FAILED at line $LINENO (exit $?)" >&2; shutdown -h now\' ERR',
        '',
        '# Bounded retry for the network-dependent steps. Package mirrors and S3',
        '# have transient failures; a single flake should cost seconds, not an',
        '# instance replacement. The first argument names the step in the message',
        '# an exhausted step leaves on the console.',
        'retry() {',
        '  local step=$1 n=0',
        '  shift',
        '  until "$@"; do',
        '    n=$((n + 1))',
        '    if [ "$n" -ge 5 ]; then',
        `      echo "canopy-worker boot: '$step' failed after $n attempts" >&2`,
        '      return 1',
        '    fi',
        '    sleep $((n * 5))',
        '  done',
        '}',
        '',
        '# Swap, before the first dnf: loading the repository metadata takes more',
        '# memory than a t4g.nano has free after boot, and the kernel OOM-kills',
        '# dnf. It stays on afterwards at low swappiness, as headroom for git and',
        '# the CloudWatch agent rather than working memory. It is on the encrypted',
        '# root volume, so memory paged out of the worker is encrypted at rest.',
        '# fallocate is safe here: XFS, the root file system, supports',
        '# preallocated swap files. A failure only warns, because dnf may still fit',
        '# and a boot that stopped here would put the group into a replacement',
        '# loop. Each command carries `|| return 1` because errexit does not apply',
        '# inside a function called as a condition.',
        'setup_swap() {',
        '  swapon --show=NAME --noheadings | grep -qx /swapfile && return 0',
        '  if [ "$(stat -c %s /swapfile 2>/dev/null)" != 1073741824 ]; then',
        '    # The file, plus 2 GiB for packages, logs and the GitHub mirror.',
        '    local avail_mib',
        `    avail_mib=$(df --output=avail -m / | tail -n 1 | tr -d ' ')`,
        '    case "$avail_mib" in ""|*[!0-9]*) return 1 ;; esac',
        '    if [ "$avail_mib" -lt 3072 ]; then',
        '      echo "canopy-worker boot: under 3 GiB free on /, so no swap file" >&2',
        '      return 1',
        '    fi',
        '    rm -f /swapfile || return 1',
        '    fallocate -l 1G /swapfile || return 1',
        '  fi',
        '  chmod 600 /swapfile || return 1',
        '  mkswap /swapfile || return 1',
        '  # swapon last, so that swap is never on when this returns 1.',
        "  grep -qs '^/swapfile ' /etc/fstab || echo '/swapfile none swap defaults 0 0' >> /etc/fstab || return 1",
        '  mkdir -p /etc/sysctl.d || return 1',
        "  echo 'vm.swappiness = 10' > /etc/sysctl.d/90-canopy-worker-swap.conf || return 1",
        '  sysctl -q -w vm.swappiness=10 || return 1',
        '  swapon /swapfile',
        '}',
        'if ! setup_swap; then',
        `  echo "canopy-worker boot: 'swap' setup failed; continuing without swap" >&2`,
        'fi',
        '',
        '# Patch first. AL2023 locks dnf to the repository release its AMI was',
        '# built from, so a relaunch from the AMI resolved at the last deploy',
        '# would otherwise install nothing newer than that AMI. Moving to the',
        '# latest release also makes it the one every install below resolves',
        '# from. The kernel is left out: a new one applies only at a reboot,',
        '# which nothing here performs, so it would cost boot time and change',
        '# nothing. Kernel fixes arrive with the AMI a deploy resolves.',
        '#',
        "# A failed upgrade does not stop the boot: the worker starts on the AMI's",
        '# packages and the next boot (by default the weekly recycle at the',
        '# latest) tries again. Failing here would put the group into a',
        '# replacement loop with no worker at all. The installs below then',
        '# resolve from the AMI release: 2023.7.20250428 carries all of them,',
        '# 2023.7.20250331 lacks nodejs22. The failure is written to worker.log',
        '# below, for the unpatched alarm.',
        'WORKER_UNPATCHED=0',
        "if ! retry 'dnf upgrade' dnf upgrade --releasever=latest --exclude='kernel*' -y; then",
        '  WORKER_UNPATCHED=1',
        `  echo "canopy-worker boot: ${WORKER_UNPATCHED_LOG_PHRASE}" >&2`,
        'fi',
        '',
        "retry 'dnf install git' dnf install -y git",
        "# Node comes from AL2023's own repos, NOT a piped third-party installer.",
        '# The previous boot curled the NodeSource RPM setup script straight into',
        '# bash, so every instance replacement -- which the ASG performs on every',
        '# `cdk deploy`, plus every spot interruption -- depended on a third party',
        '# being reachable. cms-deploy.test.ts asserts that URL never comes back,',
        '# which is why it is not spelled out here.',
        '#',
        '# nodejs22, not 20: Node 20 reached upstream EOL on 2026-04-30, and this',
        '# repo declares `engines.node: ">=22"` with .nvmrc `v22`, so the worker',
        '# was running an EOL runtime BELOW the floor its own code is tested at.',
        "# 22 (EOL 2027-04-30) matches .nvmrc, CI, and the transform Lambda's",
        '# NODEJS_22_X, so one runtime is tested everywhere.',
        '#',
        '# ExecStart uses the NAMESPACED /usr/bin/node-22 (see workerUnit in',
        '# worker-units.ts), not the bare `node`: AL2023 installs versioned binaries and',
        '# points `/usr/bin/node` at one of them through `alternatives`, whose',
        '# selection AWS documents as able to change at any time.',
        "retry 'dnf install nodejs22' dnf install -y nodejs22",
        '',
        '# Mount EFS through the same access point, at the same path, as the',
        '# Lambda (see EFS_MOUNT_PATH). amazon-efs-utils refuses an access-point',
        '# mount without tls (efs_utils_common/mount_options.py).',
        "retry 'dnf install amazon-efs-utils' dnf install -y amazon-efs-utils",
        `mkdir -p ${EFS_MOUNT_PATH}`,
        '# Retried: an `iam` mount also fetches instance-role credentials.',
        `retry 'EFS mount' mount -t efs -o ${efsMountOptions} ${this.fileSystem.fileSystemId}:/ ${EFS_MOUNT_PATH}`,
        '# Persist the mount across instance reboots: user-data runs once per',
        '# instance, so without an fstab entry a plain reboot leaves /mnt/efs an',
        '# empty local dir and the worker would clone a divergent remote.git',
        '# onto the instance disk, invisible to the Lambda.',
        `echo '${this.fileSystem.fileSystemId}:/ ${EFS_MOUNT_PATH} efs _netdev,${efsMountOptions} 0 0' >> /etc/fstab`,
        '',
        '# The bundle runs only if its sha256 is the one given here (synthesized,',
        '# or the workerCode parameter); a mismatch fails the boot under the trap',
        '# above.',
        `retry 'worker bundle download' aws s3 cp s3://${workerBundle.bucketName}/${workerBundle.objectKey} ${WORKER_BUNDLE_DOWNLOAD_PATH}`,
        `echo '${workerBundle.sha256}  ${WORKER_BUNDLE_DOWNLOAD_PATH}' | sha256sum -c -`,
        '# Root-owned, and read-only to the services (ProtectSystem=strict in worker-units.ts).',
        `install -D -m 0644 ${WORKER_BUNDLE_DOWNLOAD_PATH} /opt/canopy-worker/index.js`,
        '# The worker bundle is ESM (esbuild --format=esm). Without this marker a',
        '# .js file is CommonJS by default and the import statement fails.',
        '# Node >=22.7 auto-detects module syntax and would mask its absence, and',
        '# this instance now runs node-22 -- so the marker is kept BECAUSE that',
        '# auto-detection is a fallback we should not depend on, not because the',
        '# runtime here still needs it.',
        `echo '{"type":"module"}' > /opt/canopy-worker/package.json`,
        '',
        '# The units and scripts below install from, checked as the bundle is and',
        '# unpacked where only root can read or write.',
        `retry 'worker instance files download' aws s3 cp s3://${workerBundle.instanceFiles.bucketName}/${workerBundle.instanceFiles.objectKey} ${INSTANCE_FILES_DOWNLOAD_PATH}`,
        `echo '${workerBundle.instanceFiles.sha256}  ${INSTANCE_FILES_DOWNLOAD_PATH}' | sha256sum -c -`,
        `install -d -o root -g root -m 0700 ${INSTANCE_FILES_DIR}`,
        `(cd ${INSTANCE_FILES_DIR} && bash ${INSTANCE_FILES_DOWNLOAD_PATH})`,
        '',
        "# The worker's environment: nothing secret.",
        `cat > ${WORKER_INSTALL_DIR}/.env << '${ENV_HEREDOC_DELIMITER}'`,
        workerEnv,
        ENV_HEREDOC_DELIMITER,
        "# The secrets' names, root's alone until the split gives the gateway's",
        '# group read below: created with its mode before anything is written to',
        '# it, so it is never world-readable. The single unit reads both files.',
        `install -m 0600 -o root -g root /dev/null ${WORKER_INSTALL_DIR}/gateway.env`,
        `cat > ${WORKER_INSTALL_DIR}/gateway.env << '${ENV_HEREDOC_DELIMITER}'`,
        gatewayEnv,
        ENV_HEREDOC_DELIMITER,
        '',
        '# The units, chosen by the contract the bundle states in its first',
        `# lines (\`${WORKER_CONTRACT_BANNER_PREFIX}<n>\`), read after the sha256 check above,`,
        '# so it is as trusted as the bundle. A bundle at the split contract or',
        '# later gets the split: a worker with no network and no secret, and the',
        '# GitHub gateway holding them. An older one gets the single unit it was',
        '# built for: the split would cut it off from GitHub. Every bundle roll',
        '# replaces the instance, so each boot matches its own bundle.',
        'WORKER_BUNDLE_CONTRACT=$(head -n 5 /opt/canopy-worker/index.js |',
        `  sed -n 's|^${WORKER_CONTRACT_BANNER_PREFIX}\\([0-9]\\{1,4\\}\\)$|\\1|p' | head -n 1 || true)`,
        `if [ "\${WORKER_BUNDLE_CONTRACT:-0}" -ge ${GATEWAY_SPLIT_CONTRACT} ]; then`,
        '  WORKER_SPLIT=1',
        '',
        '  # No core dumps on this instance. A piped core_pattern hands a crashing',
        "  # process's memory and environment to a root helper, which journals",
        "  # the environment where the worker's groups can read it; the gateway",
        '  # refuses to start unless this holds. systemd-sysctl has already run',
        '  # by now, so the file is applied here as well as at every boot.',
        '  # fb_tunnels_only_for_init_net keeps fallback tunnel devices out of',
        "  # the worker's network namespace, which must hold only lo. -e skips a",
        '  # key this kernel lacks: the gateway refuses to start under a piped',
        '  # core_pattern, and the worker with any interface but lo.',
        '  mkdir -p /etc/sysctl.d',
        "  cat > /etc/sysctl.d/99-canopy.conf << 'SYSCTLEOF'",
        'kernel.core_pattern = core',
        'fs.suid_dumpable = 0',
        'net.core.fb_tunnels_only_for_init_net = 1',
        'SYSCTLEOF',
        '  sysctl -q -e -p /etc/sysctl.d/99-canopy.conf',
        '  # PID 1 otherwise gives every service an unlimited core limit',
        '  # (DefaultLimitCORE=, systemd-system.conf(5)), so',
        '  # core_pattern=core would leave core files from any crashing daemon.',
        '  mkdir -p /etc/systemd/system.conf.d',
        "  printf '[Manager]\\nDefaultLimitCORE=0\\n' > /etc/systemd/system.conf.d/canopy.conf",
        '',
        "  # The gateway's user: a system account, so its uid is stable and",
        "  # gateway.env can be its group's before the service first runs.",
        `  getent passwd ${GATEWAY_USER} >/dev/null ||`,
        `    useradd --system --no-create-home --shell /sbin/nologin ${GATEWAY_USER}`,
        `  chown root:${GATEWAY_USER} ${WORKER_INSTALL_DIR}/gateway.env`,
        `  chmod 0640 ${WORKER_INSTALL_DIR}/gateway.env`,
        '',
        ...['canopy-worker.service', 'canopy-github.service', 'canopy-github.socket'].map(
          (unit) => `  install -m 0644 ${INSTANCE_FILES_DIR}/${unit} /etc/systemd/system/${unit}`,
        ),
        '',
        '  # The gateway log, root-owned (LOG_RULE, worker-units.ts), and readable',
        '  # by root alone.',
        `  install -d -o root -g root -m 0755 ${GATEWAY_LOG_DIR}`,
        `  install -o root -g root -m 0640 /dev/null ${GATEWAY_LOG}`,
        '',
        '  # canopy-inspect, for an operator on EFS: see canopyInspectScript',
        '  # (worker-units.ts).',
        `  install -m 0755 ${INSTANCE_FILES_DIR}/canopy-inspect ${CANOPY_INSPECT}`,
        `  install -m 0755 ${INSTANCE_FILES_DIR}/inspect-checks ${INSPECT_CHECKS}`,
        `  install -m 0644 ${INSTANCE_FILES_DIR}/inspect.rc ${INSPECT_RC}`,
        'else',
        '  WORKER_SPLIT=0',
        `  install -m 0644 ${INSTANCE_FILES_DIR}/canopy-worker-single-process.service /etc/systemd/system/canopy-worker.service`,
        'fi',
        '',
        '# The worker log, root-owned and created before the first start (LOG_RULE,',
        '# worker-units.ts). 0644, so it stays',
        '# readable without sudo.',
        `install -d -o root -g root -m 0755 ${WORKER_LOG_DIR}`,
        `install -o root -g root -m 0644 /dev/null ${WORKER_LOG}`,
        '',
        '# In the worker log format (canopycms worker/log.ts), so the CloudWatch',
        '# agent ships it as its own event: the agent reads a file it has no saved',
        '# position for from the start (its `from_beginning` defaults to true).',
        'if [ "$WORKER_UNPATCHED" = 1 ]; then',
        `  echo "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ) ERROR canopy-worker boot: 'dnf upgrade' failed; ${WORKER_UNPATCHED_LOG_PHRASE}" >> ${WORKER_LOG}`,
        'fi',
        '',
        '# Start the units; daemon-reload also reads the core-limit drop-in. The',
        '# gateway first, so its secret reads and first GitHub fetch start before',
        "# the worker's first call.",
        'systemctl daemon-reload',
        'if [ "$WORKER_SPLIT" = 1 ]; then',
        '  systemctl enable --now canopy-github.socket canopy-github.service',
        'fi',
        'systemctl enable canopy-worker',
        'systemctl start canopy-worker',
        '',
        '# ---- CloudWatch log shipping ----',
        '# Placed AFTER worker start: with set -euo pipefail, a package/agent',
        '# failure here must not prevent the worker from running (shipping is',
        '# best-effort).',
        '#',
        '# DISARM THE FAIL-FAST TRAP AND errexit FIRST. Everything above this line',
        '# is required for the worker to exist at all, so a failure there should',
        '# replace the instance. Nothing below it is: the worker is already',
        '# running and healthy by this point. Leaving the trap armed would let a',
        '# package-mirror outage during the agent install shut down a perfectly',
        '# good worker -- and the ASG would relaunch straight into the same',
        '# outage, turning degraded log shipping into a replacement loop with the',
        '# worker down for its duration. That is strictly worse than the',
        '# best-effort behaviour this section has always documented.',
        'trap - ERR',
        'set +e',
        "retry 'dnf install amazon-cloudwatch-agent logrotate' dnf install -y amazon-cloudwatch-agent logrotate",
        '',
        '# Bound on-disk growth; copytruncate keeps the fd the CW agent tails valid',
        '# (tiny copy->truncate loss window is acceptable for diagnostic logs).',
        `cat > /etc/logrotate.d/canopy-worker << 'ROTEOF'`,
        `${WORKER_LOG} ${GATEWAY_LOG} {`,
        '    size 10M',
        '    rotate 5',
        '    compress',
        '    copytruncate',
        '    missingok',
        '    notifempty',
        '}',
        'ROTEOF',
        '# The config above only fires when logrotate actually runs; AL2023',
        '# presets may leave logrotate.timer disabled, and without it the size',
        '# cap never triggers and worker.log grows until the nano disk fills.',
        '# --now is idempotent if the timer is already enabled/running.',
        'systemctl enable --now logrotate.timer',
        '',
        '# No retention_in_days here: CDK owns retention on the pre-created group.',
        `cat > /opt/aws/amazon-cloudwatch-agent/etc/canopy-worker-logs.json << 'CWEOF'`,
        '{',
        '  "logs": {',
        '    "logs_collected": {',
        '      "files": {',
        '        "collect_list": [',
        ...[
          { file: WORKER_LOG, stream: '{instance_id}' },
          // The gateway's own record of what reached GitHub, which the worker
          // cannot write.
          { file: GATEWAY_LOG, stream: '{instance_id}-gateway' },
        ].flatMap(({ file, stream }, i, all) => [
          '          {',
          `            "file_path": "${file}",`,
          `            "log_group_name": "${this.workerLogGroup.logGroupName}",`,
          `            "log_stream_name": "${stream}",`,
          // Both prefix every line with an ISO-8601 timestamp
          // (packages/canopycms/src/worker/log.ts). Parsing it here is what makes
          // CloudWatch show the time the process emitted a line rather than the
          // time the agent shipped it - those diverge exactly when it matters
          // (agent hiccup, buffered burst, post-restart backlog).
          '            "timestamp_format": "%Y-%m-%dT%H:%M:%S.%f",',
          // The prefix ends in `Z`, so the parsed time is UTC. Without this the
          // agent would interpret it in the instance's local zone.
          '            "timezone": "UTC",',
          // "{timestamp_format}" reuses the pattern above as the multi-line start
          // marker: a line WITHOUT the timestamp prefix continues the previous
          // event instead of becoming its own. That is what keeps a stack trace as
          // one CloudWatch event, and why every writer to these files must go
          // through the worker log helpers.
          '            "multi_line_start_pattern": "{timestamp_format}"',
          i < all.length - 1 ? '          },' : '          }',
        ]),
        '        ]',
        '      }',
        '    }',
        '  }',
        '}',
        'CWEOF',
        '# fetch-config -s starts AND systemctl-enables the agent (reboot-persistent).',
        '/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:/opt/aws/amazon-cloudwatch-agent/etc/canopy-worker-logs.json',
      ),
    )

    // Launch template (not the deprecated AutoScalingGroup instanceType/
    // machineImage/... shorthand): that shorthand synthesizes an
    // AWS::AutoScaling::LaunchConfiguration, which AWS accounts created after
    // ~mid-2023 cannot create at all — `cdk deploy` would hard-fail for any
    // fresh adopter account. An explicit LaunchTemplate synthesizes
    // AWS::EC2::LaunchTemplate instead, which every account can use.
    const launchTemplate = new ec2.LaunchTemplate(this, 'WorkerLaunchTemplate', {
      instanceType: workerInstanceTypes[0],
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
      role: workerRole,
      securityGroup: workerSg,
      userData,
      requireImdsv2: true,
      // 1, not AL2023's 2: everything that reads metadata runs on the host,
      // and a second hop only serves containers.
      httpPutResponseHopLimit: 1,
      blockDevices: [
        {
          // AL2023's root device. Its size is removed below.
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(8, {
            encrypted: true,
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            deleteOnTermination: true,
          }),
        },
      ],
    })

    // Unset, the root volume takes the AMI snapshot's size, so an AMI that
    // grows cannot fail every launch as "smaller than snapshot".
    // `BlockDeviceVolume.ebs` requires a size.
    ;(launchTemplate.node.defaultChild as ec2.CfnLaunchTemplate).addPropertyDeletionOverride(
      'LaunchTemplateData.BlockDeviceMappings.0.Ebs.VolumeSize',
    )

    this.workerAsg = new autoscaling.AutoScalingGroup(this, 'WorkerAsg', {
      vpc: this.vpc,
      // Public, deliberately: it reaches GitHub and AWS APIs through the
      // internet gateway instead of a NAT gateway that would cost more than
      // the rest of the stack. Its security group admits no inbound traffic.
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      // Spot goes through a mixed-instances policy rather than spot options on
      // the launch template, so the group can choose among several pools.
      ...(workerCapacity.type === 'spot'
        ? {
            mixedInstancesPolicy: {
              launchTemplate,
              launchTemplateOverrides: workerInstanceTypes.map((instanceType) => ({
                instanceType,
              })),
              instancesDistribution: {
                onDemandBaseCapacity: 0,
                onDemandPercentageAboveBaseCapacity: 0,
                spotAllocationStrategy: autoscaling.SpotAllocationStrategy.PRICE_CAPACITY_OPTIMIZED,
                spotMaxPrice: workerCapacity.maxPrice,
              },
            },
            capacityRebalance: workerCapacity.capacityRebalance ?? true,
          }
        : { launchTemplate }),
      minCapacity: 1,
      maxCapacity: 1,
      maxInstanceLifetime:
        props.workerMaxInstanceLifetime === null
          ? undefined
          : (props.workerMaxInstanceLifetime ?? Duration.days(7)),
      // `healthChecks`, not the deprecated `healthCheck`/`HealthCheck.ec2({ grace })`:
      // both synthesize the same HealthCheckType/HealthCheckGracePeriod, but the
      // deprecated form prints a jsii warning on every synth -- in adopters'
      // `cdk synth` output, not just ours -- and is slated for removal in v3.
      healthChecks: autoscaling.HealthChecks.ec2({
        gracePeriod: Duration.minutes(5),
      }),
      // Without an updatePolicy, CloudFormation's default behavior for an ASG
      // behind a changed launch template is to update the template resource
      // and do NOTHING else - the running instance keeps its old user-data
      // (and therefore the old worker code: the bundle's key and sha256,
      // from the CDK asset or the workerCode parameter, are interpolated into
      // user data) until an interruption or a manual terminate happens to
      // replace it. `cdk deploy` would then silently deploy everything
      // EXCEPT the worker. `rollingUpdate` makes CloudFormation actually
      // terminate-and-relaunch the instance on every deploy that changes the
      // launch template, so a worker code change actually reaches it.
      //
      // minInstancesInService: 0 is REQUIRED, not just accepted, because
      // minCapacity/maxCapacity are both 1: nothing can stay "in service" out of
      // a max of 1 while its replacement is created. The update is therefore
      // terminate-then-relaunch, with a short worker outage while the
      // replacement boots (2-4 minutes of package installs and the EFS mount).
      // That outage is acceptable: the task queue and branch workspaces live on
      // EFS, not on the instance, so the new instance picks up where the old one
      // left off, and the Lambda's Save/Publish paths only enqueue task files
      // onto EFS and never talk to the worker directly. The old worker drains
      // first, behind the terminating lifecycle hook below. Orphan recovery on
      // every task-queue cycle (CmsWorker.processTaskQueue) covers a worker
      // that died without draining.
      //
      // Single-writer does not rest on this ordering: the worker lock on EFS
      // keeps a second worker from starting until the first has released it,
      // which a draining worker does last.
      //
      // `waitOnResourceSignals` therefore defaults to false here - see the
      // no-cfn-signal note below.
      updatePolicy: autoscaling.UpdatePolicy.rollingUpdate({ minInstancesInService: 0 }),
    })

    // Deliberately NO cfn-signal, for two reasons:
    //
    // 1. User-data runs under `set -euo pipefail` and the CloudWatch-agent block
    //    sits at the very end ON PURPOSE, so an agent failure cannot kill the
    //    boot. A cfn-signal after it would never run when that block fails, and
    //    CloudFormation would wait out its timeout and roll back the ENTIRE
    //    deploy - the opposite of "agent shipping is best-effort".
    // 2. Placed earlier (right after `systemctl start canopy-worker`) a signal
    //    proves almost nothing: the unit is `Type=simple` with `Restart=always`,
    //    so `systemctl start` returns 0 the instant the process execs and a
    //    worker that immediately crash-loops still signals SUCCESS. A real
    //    readiness gate would have to poll `worker-status.json` or
    //    `systemctl is-active` in a loop first.
    //
    // recoverOrphanedTasks()'s per-cycle recovery (see above) covers the actual
    // problem - a stranded task surviving an instance replacement - regardless
    // of WHY the instance was replaced, and without depending on the new one
    // ever proving "ready".

    // Boot ordering: the ASG can launch before EFS mount targets are
    // available; user-data runs with `set -euo pipefail`, so an early
    // `mount -t efs` failure kills the whole bootstrap and the
    // EC2-health-checked ASG never notices.
    this.workerAsg.node.addDependency(this.fileSystem.mountTargetsAvailable)

    // Holds a terminating instance in Terminating:Wait until its worker has
    // drained and completed the action (worker/termination-watch.ts). CONTINUE
    // on timeout, so a hung worker delays termination by at most the heartbeat.
    //
    // A separate resource that depends on the group, so an upgrade that adds it
    // rolls the group first: the outgoing instance, whose worker predates the
    // drain, is never held for a heartbeat it cannot complete.
    this.workerAsg.addLifecycleHook('WorkerDrainHook', {
      lifecycleHookName: WORKER_DRAIN_HOOK_NAME,
      lifecycleTransition: autoscaling.LifecycleTransition.INSTANCE_TERMINATING,
      heartbeatTimeout: workerTerminationHeartbeat,
      defaultResult: autoscaling.DefaultResult.CONTINUE,
    })
    // A standalone policy rather than the role's default one: it names the
    // group, and the group depends (through the launch template) on the role.
    new iam.Policy(this, 'WorkerLifecyclePolicy', {
      roles: [workerRole],
      statements: [
        new iam.PolicyStatement({
          // Describe actions support no resource-level permissions.
          actions: ['autoscaling:DescribeAutoScalingInstances'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          actions: ['autoscaling:CompleteLifecycleAction'],
          resources: [
            Stack.of(this).formatArn({
              service: 'autoscaling',
              resource: 'autoScalingGroup',
              resourceName: `*:autoScalingGroupName/${this.workerAsg.autoScalingGroupName}`,
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
      ],
    })
  }

  /**
   * Serve the editor from a CloudFront distribution you already own, such as
   * the site's: adds `/edit`, `/edit/*` and `/api/canopycms/*` behaviors
   * (plus any `previewPrefix` and `editorAssetPrefix` routes) to this
   * service's Function URL, behind OAC, with
   * an origin read timeout equal to {@link timeout}, no caching, the whole
   * viewer request forwarded, an `x-forwarded-host` viewer-request function and
   * the editor's response headers policy (framing protection, `noindex`).
   *
   * The behaviors are appended. Synth fails if a behavior listed before them
   * matches an editor route, since CloudFront would never reach the editor's.
   * It warns when the distribution has custom error responses, which also
   * rewrite the API's errors.
   *
   * Pass `editorAssetPrefix` with the CMS build's Next `assetPrefix`, so the
   * editor's chunks stay out of the site's `/_next/static/*`, and
   * `previewPrefix` with a static-export site's preview route.
   * `AssetSupport.attachTo` adds `/assets/*`. Use `CanopyCmsDistribution`
   * instead when the CMS gets a domain of its own.
   */
  public attachTo(distribution: cloudfront.Distribution, options?: CanopyCmsAttachOptions): void {
    attachEditorBehaviors(distribution, this.functionUrl, this.timeout, options)
  }
}
