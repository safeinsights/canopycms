/**
 * Main CanopyConfig Zod schema - composes all sub-schemas.
 */

import { z } from 'zod'

import type { AuthPlugin } from '../../auth/plugin'
import type { EntryLinkUrlResolver } from '../../entry-link-resolver'
import type { SeoFields } from '../../static/seo'
import type { EditorSessionObserverProps, EditorSignInProps, ValidateEntryHook } from '../types'
import { relativePathSchema } from './collection'
import { mdxAllowlistSchema } from './field'
import { mediaSchema } from './media'
import { editorUrlSchema, previewPrefixSchema } from './url'

const defaultBranchAccessSchema = z.enum(['allow', 'deny']).default('deny')
const defaultPathAccessLevelSchema = z.enum(['allow', 'deny'])
// Per-level object form: an omitted level stays undefined after parse (no per-field
// defaults here) so the runtime resolver (resolveDefaultPathAccess) can fail closed to
// 'deny' for any level the config author didn't explicitly scope.
const defaultPathAccessLevelsSchema = z
  .object({
    read: defaultPathAccessLevelSchema.optional(),
    edit: defaultPathAccessLevelSchema.optional(),
    review: defaultPathAccessLevelSchema.optional(),
  })
  .strict()
const defaultPathAccessSchema = z
  .union([defaultPathAccessLevelSchema, defaultPathAccessLevelsSchema])
  .default('deny')
const defaultBaseBranchSchema = z.string().default('main')
const defaultRemoteNameSchema = z.string().default('origin')
const defaultRemoteUrlSchema = z.string().min(1)
const gitBotAuthorNameSchema = z.string().min(1)
const gitBotAuthorEmailSchema = z.string().email()
const githubTokenEnvVarSchema = z.string().default('GITHUB_BOT_TOKEN')
const operatingModeSchema = z.enum(['prod', 'dev'])
const deployedAsSchema = z.enum(['static', 'server']).default('server')
const contentRootSchema = relativePathSchema.default('content')
const sourceRootSchema = z.string().min(1).optional()
// Lenient on shape (leading/trailing slashes, absolute-URL prefixes) -- `joinUrlPrefix`
// normalizes all of that at every use site. Only reject a value that is nothing but
// whitespace, since that can never be a meaningful deployment prefix and most likely
// indicates a copy-paste/templating mistake in the adopter's config.
const basePathSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length > 0, {
    message: 'basePath must not be empty or only whitespace',
  })
  .optional()
const deploymentNameSchema = z.string().default('prod')
const devContentSyncSchema = z.enum(['off', 'warn']).default('warn')

// Dev-mode-only behavior. Ignored when mode !== 'dev'.
const devConfigSchema = z.object({
  contentSync: devContentSyncSchema.optional(),
})

const editorPreviewMessage =
  'editor.preview must be true, false, or { default?: boolean, entryTypes?: { <entry type>: boolean } }'
// Strict, so a type name written beside `entryTypes` rather than in it fails the parse. The message
// is given to both: a union reports a stray key as the object's own error, not as its own.
const editorPreviewSchema = z.union(
  [
    z.boolean(),
    z
      .object({
        default: z.boolean().optional(),
        entryTypes: z.record(z.boolean()).optional(),
      })
      .strict(editorPreviewMessage),
  ],
  { errorMap: () => ({ message: editorPreviewMessage }) },
)

const editorConfigSchema = z.object({
  title: z.string().optional(),
  theme: z.unknown().optional(),
  previewBase: z.record(z.union([z.string(), z.literal(false)])).optional(),
  previewPrefix: previewPrefixSchema.optional(),
  preview: editorPreviewSchema.optional(),
  // UI handler functions (runtime only, don't serialize)
  onAccountClick: z.function().returns(z.void()).optional(),
  onLogoutClick: z.function().returns(z.void()).optional(),
  // Optional: custom account component (e.g., Clerk's UserButton)
  AccountComponent: z.custom<React.ComponentType>().optional(),
  // Optional: provider sign-in UI for signed-out users (see EditorSignInProps)
  SignInComponent: z.custom<React.ComponentType<EditorSignInProps>>().optional(),
  SessionObserver: z.custom<React.ComponentType<EditorSessionObserverProps>>().optional(),
})

const seoFieldNameSchema = z.string().min(1).optional()
// Strict, so a misspelled key (`noIndex`) fails the parse instead of leaving every surface
// reading the default field name.
const seoSchema = z
  .object({
    group: z.string().min(1).optional(),
    fields: z
      .object({
        title: seoFieldNameSchema,
        description: seoFieldNameSchema,
        ogImage: seoFieldNameSchema,
        ogType: seoFieldNameSchema,
        canonical: seoFieldNameSchema,
        noindex: seoFieldNameSchema,
        twitterCard: seoFieldNameSchema,
      } satisfies Record<keyof SeoFields, z.ZodTypeAny>)
      .strict()
      .optional(),
  })
  .strict()

export const CanopyConfigSchema = z
  .object({
    media: mediaSchema.optional(),
    // No outer .optional(): both schemas already .default('deny'), so the field is optional on
    // input but always resolves to 'allow'/'deny' (never undefined) on output — an outer
    // .optional() would short-circuit before the inner default runs, defeating the fail-closed
    // default (SCH-M1). defaultPathAccessSchema's .default('deny') sits on the OUTER union, not
    // inside defaultPathAccessLevelsSchema, so an omitted level in the object form stays
    // undefined (resolved to 'deny' at read time by resolveDefaultPathAccess).
    defaultBranchAccess: defaultBranchAccessSchema,
    defaultPathAccess: defaultPathAccessSchema,
    // .optional() deliberately defeats defaultBaseBranchSchema's .default('main'):
    // unset must stay undefined after parsing so dev and prod can detect the
    // fork point (see resolveBaseBranch in utils/git.ts).
    defaultBaseBranch: defaultBaseBranchSchema.optional(),
    defaultActiveBranch: z.string().min(1).optional(),
    defaultRemoteName: defaultRemoteNameSchema.optional(),
    defaultRemoteUrl: defaultRemoteUrlSchema.optional(),
    gitBotAuthorName: gitBotAuthorNameSchema,
    gitBotAuthorEmail: gitBotAuthorEmailSchema,
    // Unset reads as on for Edited-by and off for Co-authored-by (services.ts submitBranch).
    gitEditedByTrailers: z.boolean().optional(),
    gitCoAuthoredByTrailers: z.boolean().optional(),
    branchSharing: z
      .object({
        whoCanAdd: z.enum(['members', 'owner']).optional(),
        searchable: z.enum(['cms-users', 'all-users', 'nobody']).optional(),
        addableByEmail: z.enum(['all-users', 'cms-users']).optional(),
      })
      .strict()
      .optional(),
    githubTokenEnvVar: githubTokenEnvVarSchema.optional(),
    // Required by design (follow-up to SEC-C1): a prod deploy that omits `mode` must fail
    // validation loudly rather than silently running header-trusting dev auth semantics.
    mode: operatingModeSchema,
    deployedAs: deployedAsSchema, // Has .default('server'), so always present after validation
    // Escape hatch for prod hosts that genuinely have internet access and intentionally
    // run git against a network remote (see GitManager.resolveRemoteUrl's prod-mode guard).
    // Default false/unset — the standard AWS Lambda+worker topology must leave this unset.
    allowNetworkRemoteInProd: z.boolean().optional(),
    settingsBranch: z.string().optional(),
    // `.optional()`, NOT bare `deploymentNameSchema`: its own `.default('prod')` would make
    // `parse(undefined)` resolve to 'prod' instead of staying `undefined`, collapsing the
    // env > config > modeDefault precedence chain `resolveDeploymentName`
    // (operating-mode/deployment-name.ts) implements — config would always "win" over
    // modeDefault, masking dev's real default of 'local'. Do not remove `.optional()`.
    deploymentName: deploymentNameSchema.optional(),
    // Checked where it is resolved (operating-mode/branch-namespace.ts), with the deployment name.
    branchNamespace: z.string().optional(),
    contentRoot: contentRootSchema.default('content'),
    sourceRoot: sourceRootSchema.optional(),
    basePath: basePathSchema,
    editorUrl: editorUrlSchema.optional(),
    unauthenticatedStatus: z.union([z.literal(401), z.literal(419)]).optional(),
    danglingReferences: z.enum(['error', 'warn']).optional(),
    editor: editorConfigSchema.optional(),
    authPlugin: z.custom<AuthPlugin>().optional(),
    entryLinkUrl: z.custom<EntryLinkUrlResolver>().optional(),
    validateEntry: z.custom<ValidateEntryHook>().optional(),
    mdxAllow: mdxAllowlistSchema.optional(),
    seo: seoSchema.optional(),
    dev: devConfigSchema.optional(),
  })
  .strict()

/**
 * Default workspace path for prod mode (used when CANOPYCMS_WORKSPACE_ROOT is not set): where
 * CanopyCmsService mounts the EFS `/workspace` access point in both the Lambda and the worker.
 */
export const DEFAULT_PROD_WORKSPACE = '/mnt/efs'

// Note: `mode` has no default by design (SEC-C1) and is intentionally omitted here —
// operatingModeSchema.parse(undefined) would throw.
//
// `deploymentName` is ALSO omitted: no caller reads `.deploymentName` off this return value
// (only `services.ts` reads `.remoteName`), and its real default is mode-dependent — 'prod' for
// ProdStrategy, 'local' for DevStrategy (see resolveDeploymentName, used by
// operating-mode/client-unsafe-strategy.ts's getSettingsBranchName) — so this accessor has no
// mode to pick between them. Emitting `deploymentNameSchema.parse(undefined)` ('prod') here
// would silently lie for dev mode.
export const getConfigDefaults = () => ({
  baseBranch: defaultBaseBranchSchema.parse(undefined),
  remoteName: defaultRemoteNameSchema.parse(undefined),
  pathAccess: defaultPathAccessSchema.parse(undefined),
  branchAccess: defaultBranchAccessSchema.parse(undefined),
  contentRoot: contentRootSchema.parse(undefined),
  githubTokenEnvVar: githubTokenEnvVarSchema.parse(undefined),
  prodWorkspace: DEFAULT_PROD_WORKSPACE,
})
