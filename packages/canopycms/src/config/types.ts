/**
 * Type definitions for CanopyCMS configuration.
 * These are pure TypeScript types - Zod schemas are in ./schemas/
 */

import type { CanopyGroupId, CanopyUserId } from '../types'
import type { OperatingMode } from '../operating-mode'
import type { AuthPlugin } from '../auth/plugin'
import type { LogicalPath, ContentId } from '../paths/types'
import type { PermissionPath } from '../authorization/types'
import type { EntryLinkUrlResolver } from '../entry-link-resolver'
import type { CropRect } from '../assets/transform-directives'
import type { SeoFieldLocation } from '../static/seo'

const scalarFieldTypes = ['string', 'number', 'boolean', 'date', 'datetime', 'code'] as const

export const markdownFieldTypes = ['markdown', 'mdx'] as const

export const primitiveFieldTypes = [...scalarFieldTypes, ...markdownFieldTypes] as const

// 'image' is not a primitive: it has a structured value (ImageFieldValue) and
// its own per-type config (ImageFieldConfig, below), so it gets a dedicated
// entry rather than sharing PrimitiveFieldConfig's flat shape.
export const fieldTypes = [
  ...primitiveFieldTypes,
  'image',
  'select',
  'reference',
  'object',
  'block',
  'group',
] as const

export type PrimitiveFieldType = (typeof primitiveFieldTypes)[number]
export type FieldType = (typeof fieldTypes)[number]
export type ContentFormat = 'md' | 'mdx' | 'json' | 'yaml'
export type MediaAdapterKind = 'local' | 's3' | 'lfs' | (string & {})

export type PermissionLevel = 'read' | 'edit' | 'review'

export interface PermissionTarget {
  allowedUsers?: CanopyUserId[]
  allowedGroups?: CanopyGroupId[]
}

export interface PathPermission {
  path: PermissionPath
  read?: PermissionTarget
  edit?: PermissionTarget
  review?: PermissionTarget
}

export type SelectOption = string | { label: string; value: string }
export type ReferenceOption = string | { label: string; value: string }

interface BaseFieldConfig {
  name: string
  label?: string
  description?: string
  required?: boolean
  list?: boolean
  /** Mark this field as the display title for entries using this schema. At most one field per schema. */
  isTitle?: boolean
  /**
   * Mark this field as the entry's body. The field must be type 'markdown' or 'mdx'. At most one
   * per schema. On an md/mdx entry, the file's markdown content is mapped to this field, making
   * TypeFromEntrySchema include it without manual `& { body: string }`. On a json/yaml entry, it
   * is the prose a link-only reference omits. Either way a reference carries it only with
   * `includeBody: true`.
   */
  isBody?: boolean
  /**
   * On a `list: true` field or a `block` field: the most items the list may hold. The editor
   * stops adding at the cap, saving over it is refused, and a static build fails on an entry
   * over it, so adding a cap to a list that already holds more fails the build until the
   * content is fixed. `ensureMaxItemsPlacement` (`validation.ts`) refuses it elsewhere in a registry schema.
   */
  maxItems?: number
}

interface PrimitiveFieldConfig extends BaseFieldConfig {
  type: (typeof scalarFieldTypes)[number]
  /**
   * On a top-level, optional, single `datetime` field: Canopy's first submit of an entry new to
   * the base branch sets the field, while it is empty, to the submit's time
   * (`stamp-on-publish.ts`). `ensureStampOnPublishPlacement` (`validation.ts`) refuses it
   * anywhere else.
   */
  stampOnPublish?: boolean
}

/** Content that would run code as it renders is refused at save; see `validation/markdown-safety.ts`. */
export interface MarkdownFieldConfig extends BaseFieldConfig {
  type: (typeof markdownFieldTypes)[number]
  /** Accept code, making every editor of this field a code author for whoever renders it. */
  executable?: boolean
  /** On a `markdown` field the site compiles as MDX: check it as MDX. */
  renderAs?: 'mdx'
  /** Narrow what this field accepts as MDX, key by key over the site's `mdxAllow`. */
  mdxAllow?: MdxAllowlist
}

/**
 * A prop's allowed values. `true`: any value the base policy accepts, a bare attribute (`<X open>`,
 * the value `true`) and `{…}` values included. `'string'`: only a quoted string, `title="…"`; a
 * bare attribute and every `{…}` refused. The object form adds `maxLength`, in characters (code
 * points). A list: those values only; `[true, false]` is a boolean (bare, `{true}`, `{false}`).
 */
export type MdxPropAllow =
  | true
  | 'string'
  | { type: 'string'; maxLength?: number }
  | Array<string | number | boolean>

/** See `MdxAllowlist.propValues`. */
export type MdxPropValues = 'text' | Array<string | number | boolean>

export interface MdxComponentAllow {
  /** Allowed props by name. Omitted: any prop. `{}`: none. */
  props?: Record<string, MdxPropAllow>
}

/**
 * What an MDX body may hold, narrowing the base policy (`validation/mdx-allowlist.ts`). An omitted
 * key keeps the base policy's choice.
 */
export interface MdxAllowlist {
  /** Allowed components by name. Omitted: any plainly named component. `{}`: none. */
  components?: Record<string, MdxComponentAllow>
  /**
   * What a component's prop takes, by component and prop. A list closes that prop to those values:
   * use it for one that picks an element, `{ Heading: { size: ['h2', 'h3'] } }`. `'text'` says the
   * component only shows the prop, so a word such as `Style` is just a word there. The component's
   * other props, and other components, stay as they are. It only narrows what `components` allows.
   * A field's merge into the site's by prop, where its other keys replace the site's; for the same
   * prop the field's replaces the site's, and so can open it.
   */
  propValues?: Record<string, Record<string, MdxPropValues>>
  /** Allowed HTML tags, from the base policy's safe set. Omitted: that whole set. `[]`: none. */
  htmlTags?: string[]
  /** `false` refuses every `{…}`, comments and plain values included. Default `true`. */
  expressions?: boolean
  /** `false` refuses `<>…</>`. Default `true`. */
  fragments?: boolean
}

export interface SelectFieldConfig extends BaseFieldConfig {
  type: 'select'
  options: SelectOption[]
}

/**
 * Runtime reference field config. Note: `resolvedSchema` for type inference
 * lives only on InferableField in entry-schema.ts — do not add it here,
 * as it would flow into validation, serialization, and editor code.
 */
export interface ReferenceFieldConfig extends BaseFieldConfig {
  type: 'reference'
  collections?: string[]
  entryTypes?: string[]
  displayField?: string
  options?: ReferenceOption[]
  /**
   * Include the referenced entry's body in the resolved value, under that entry type's own
   * body field name (`isBody: true`, else `body`). Defaults to `false`. The body is an md/mdx
   * target's markdown content, or a json/yaml target's `isBody` field; a json/yaml field merely
   * named `body` is ordinary data and always resolves.
   *
   * This is the embed-vs-link distinction, declared where it is actually known. A reference
   * that **embeds** its target — a shared call-to-action block rendered inline — needs the
   * target's prose, and without this a resolved md/mdx target arrives as frontmatter only, so
   * a search index built over pages with shared blocks silently contains nothing for them. A
   * reference that merely **links** to its target — related posts, an author byline — wants
   * `urlPath` and a title, and emphatically not the target's full body inlined into every
   * page read.
   *
   * It lives on the field rather than on `read()`/`listEntries()` because one call routinely
   * contains both kinds: a page with a shared CTA *and* a related-posts list cannot be served
   * by a single call-level setting, and a call-level flag would mean the same field resolved
   * to different shapes in different places.
   */
  includeBody?: boolean
  /** Order of the picker's options. Default `'label'`. See {@link ReferenceOptionSort}. */
  optionSort?: ReferenceOptionSort
}

/**
 * How a reference picker orders its options. Every mode runs after the search filter.
 *
 * - `'label'`: alphabetical by label.
 * - `'collection'`: one group per collection, in content-tree order (a collection, then its
 *   subcollections), each in its collection's own order, then by label.
 * - `{ field, direction }`: by the target's value at `field`, a dotted path for a nested field
 *   (`'meta.publishedAt'`). Numbers compare as numbers and sort before strings (`'desc'` reverses that too); strings compare
 *   as plain text, so point it at an ISO date (`YYYY-MM-DD`; unquoted frontmatter dates count):
 *   a display date like `'March 4'` sorts by month name. An entry with no value sorts first
 *   under `'desc'`, last under `'asc'` (the default). Ties go by label.
 *
 * @example
 * // Newest first, with entries not yet given a date at the top.
 * optionSort: { field: 'publishedAt', direction: 'desc' }
 */
export type ReferenceOptionSort =
  | 'label'
  | 'collection'
  | { field: string; direction?: 'asc' | 'desc' }

/**
 * Image field config. The value is a structured object (see `ImageFieldValue`
 * below), not a bare URL string.
 */
export interface ImageFieldConfig extends BaseFieldConfig {
  type: 'image'
  /**
   * "W:H" aspect ratio (e.g. "16:9", "1:1"). Picking an image opens a crop step locked to it,
   * and Crop keeps that shape. Without it, a pick isn't cropped and Crop is free-form.
   * Validated at config-parse time: positive integers on both sides.
   */
  aspect?: string
  /** Allow an empty `alt`. Default: alt text is required (accessibility). */
  altOptional?: boolean
}

/**
 * Structured value stored for an `image` field. `src` is typically a
 * root-relative `/assets/...` URL from the asset pipeline, but any URL string
 * is accepted — adopters may reference external images. `alt` is required
 * unless the field config sets `altOptional: true`. `crop` is a normalized
 * rect using the same constraints as the transform directive parser's `c=`
 * directive (see `assets/transform-directives.ts`).
 */
export interface ImageFieldValue {
  src: string
  alt: string
  width?: number
  height?: number
  crop?: CropRect
}

export interface BlockConfig {
  name: string
  label?: string
  description?: string
  fields: FieldConfig[]
}

export interface BlockFieldConfig extends BaseFieldConfig {
  type: 'block'
  templates: BlockConfig[]
}

export interface ObjectFieldConfig extends BaseFieldConfig {
  type: 'object'
  fields: FieldConfig[]
  /**
   * On a `list: true` object, a direct `string`, `number` or `date` child whose value titles each
   * item's card; a blank or non-finite value falls back to the item's first non-blank `string`
   * field, then "Item N".
   */
  itemTitleField?: string
  /**
   * On a `list: true` object, what one item is called, as it reads mid-sentence ("team member"):
   * the add button reads "Add team member" and an untitled item "Team member 3". Without it,
   * "Add item" and "Item 3". `ensureItemTitleFieldsExist` (`validation.ts`) checks it.
   */
  itemLabel?: string
}

/**
 * Inline group field config: visually groups fields in the editor without creating
 * a nested data key. Fields inside the group are stored flat in the parent content.
 * Use defineInlineFieldGroup() to create these.
 * For data-nested grouping, use ObjectFieldConfig / defineNestedFieldGroup() instead.
 */
export interface InlineGroupFieldConfig {
  type: 'group'
  name: string // React key + duplicate-name validation; NOT a data key
  label?: string
  description?: string
  fields: FieldConfig[] // FieldConfig includes InlineGroupFieldConfig — nested groups work
}

/**
 * Custom field config for user-defined field types.
 * The type must not conflict with built-in types.
 * Note: We use a branded type approach to avoid index signature issues.
 */
export type CustomFieldConfig = BaseFieldConfig & {
  type: Exclude<string, FieldType>
}

export type FieldConfig =
  | PrimitiveFieldConfig
  | MarkdownFieldConfig
  | SelectFieldConfig
  | ReferenceFieldConfig
  | ImageFieldConfig
  | BlockFieldConfig
  | ObjectFieldConfig
  | InlineGroupFieldConfig
  | CustomFieldConfig

// Kept in sync with the discriminated `mediaSchema` in config/schemas/media.ts — only
// implemented adapters get a literal branch here (see BACKLOG.md "Asset adapters").
export type MediaConfig =
  | { adapter: 'local'; directory?: string }
  | {
      adapter: 's3'
      bucket: string
      region: string
      /** POST target for presigned direct uploads; see mediaSchema's s3 branch. */
      uploadUrl?: string
      maxUploadBytes?: number
    }
  | { adapter: 'lfs' }

/**
 * Field definitions for one entry type — the array of FieldConfig that
 * describes which fields an entry of this type contains.
 *
 * Contrast with BranchSchema, which is the full collection tree for a branch.
 */
export type EntrySchema = readonly FieldConfig[]

/**
 * Entry type config: defines a type of content within a collection.
 * Each type has its own entry schema (fields) and can have cardinality constraints.
 *
 * Examples:
 * - { name: 'post', format: 'mdx', schema: postSchema } - unlimited posts
 * - { name: 'settings', format: 'json', schema: settingsSchema, maxItems: 1 } - restricted to one instance
 */
export type EntryTypeConfig = {
  readonly name: string
  readonly format: ContentFormat
  readonly schema: EntrySchema
  /** Entry schema registry key (e.g., "postSchema"). Set during schema resolution. */
  readonly schemaRef?: string
  readonly label?: string
  readonly description?: string
  readonly default?: boolean // Is this the default type for "Add" button?
  readonly maxItems?: number // Limit instances (e.g., 1 = only one entry allowed)
  /**
   * Set when this entry type could not be resolved, and `schema` is then empty. Only a
   * branch workspace's schema carries it (see `BranchSchemaCache`); reading, writing,
   * creating, renaming or deleting an entry of this type is refused.
   */
  readonly unavailable?: EntryTypeUnavailable
}

/**
 * Why an entry type has no schema: its `.collection.json` names an entry schema the running
 * code's registry does not define, as when content synced ahead of the image that adds it.
 */
export type EntryTypeUnavailable = {
  readonly reason: 'unknown-schema'
  /** The registry key the meta file names. */
  readonly schemaRef: string
  /** The meta file naming it, relative to the content root. */
  readonly metaFile: string
}

/**
 * Collection: contains nested collections and typed entries.
 * The entries array defines the types of content allowed in this collection.
 */
export type CollectionConfig = {
  readonly name: string
  readonly path: string
  readonly label?: string
  readonly description?: string
  /** 12-char content ID from the collection's directory name. Optional: absent in static configs. */
  readonly contentId?: ContentId
  /** Array of entry types allowed in this collection */
  readonly entries?: readonly EntryTypeConfig[]
  readonly collections?: readonly CollectionConfig[]
  /** Ordering of items by embedded ID. Items not in order appear at end alphabetically. */
  readonly order?: readonly string[]
}

/**
 * Root schema configuration for CanopyCMS.
 * Contains top-level collections and entries (typed content at the root level).
 */
export type RootCollectionConfig = {
  /** Optional label for the root collection (e.g., "All content", "Content") */
  readonly label?: string
  /** Entry types at the root level */
  readonly entries?: readonly EntryTypeConfig[]
  readonly collections?: readonly CollectionConfig[]
  /** Ordering of root items by embedded ID. Items not in order appear at end alphabetically. */
  readonly order?: readonly string[]
}

/**
 * The full collection structure tree for one branch — the resolved schema
 * describing all collections, entry types, and their fields.
 *
 * Contrast with EntrySchema, which is the field definitions for a single entry type.
 */
export type BranchSchema = RootCollectionConfig

/**
 * Props for an auth provider's `SignInComponent`. The editor decides signed-out from the API's
 * 401s alone; the provider owns the sign-in UI and reports back.
 */
export interface EditorSignInProps {
  /** Call when the provider believes the user is signed in; the editor re-checks with the API. */
  onSignedIn: () => void
  /**
   * The API rejected the credential after `onSignedIn` (e.g. a mismatched JWT key). Offer
   * sign-out; calling `onSignedIn` again in response would loop.
   */
  sessionRejected: boolean
}

/** Props for an auth provider's `SessionObserver`, which renders nothing. */
export interface EditorSessionObserverProps {
  /**
   * Call on every change with the browser session's user: the id the API knows them by, null when
   * nobody is signed in, or undefined while the provider is loading or changing it. Leaving a user,
   * for any of these, removes the editor from the page at once; the API then decides whom to open
   * it for. After null, that takes a new user here or the sign-in UI's `onSignedIn`.
   */
  onUserChange: (userId: string | null | undefined) => void
}

/** Which entries the editor's preview pane shows; see `CanopyEditorConfig.preview`. */
export type EditorPreviewConfig =
  | boolean
  | {
      /** For entries no other rule names. Default `true`. */
      readonly default?: boolean
      /** By entry type name, in whatever collection the type appears. */
      readonly entryTypes?: Readonly<Record<string, boolean>>
    }

export interface CanopyEditorConfig {
  title?: string
  theme?: unknown
  /**
   * Preview-pane routes for sites whose routes don't mirror their content tree; otherwise an entry
   * previews its own `urlPath`. Keyed by a root entry's path (the whole route), else collection
   * path or name (plus the slug). `false` means no page, and the pane says so instead of framing one.
   *
   * Values are **site-relative**, without the deployment `basePath` (applied on top, so including
   * it prefixes it twice), and get `previewPrefix` too. An absolute value (`https://…`) gets no
   * prefix, only the slug (for a collection key) and `?branch=`: for previewing another origin.
   */
  previewBase?: Record<string, string | false>
  /**
   * Where the host mounts the pages the preview pane loads, put in front of every entry's preview
   * URL (`'/preview'` makes `/blog/hello` load `/preview/blog/hello`). Set it when the site's
   * public pages are a static export, which cannot render a requested branch, so the preview
   * must load a route the CMS server renders.
   *
   * A path starting with `/`, without the deployment `basePath` (applied on top, as for
   * `previewBase`), or an absolute `http(s)://` URL, which skips the `basePath`. Pages on another
   * origin accept drafts only with `useCanopyPreview({ editorOrigin })`. An absolute `previewBase`
   * value skips this prefix.
   */
  previewPrefix?: string
  /**
   * Switches the preview pane off, where it says "No preview for this entry." instead of framing
   * a page: `false` for every entry, whatever `previewBase` says, or by entry type.
   * `{ default: false, entryTypes: { post: true } }` previews posts only.
   *
   * The most specific rule wins: a root entry's own `previewBase` key, then `entryTypes`, then the
   * collection's `previewBase` key (a route is on, `false` off), then `default`. A type turned on
   * in a collection whose `previewBase` is `false` previews at its own `urlPath`.
   *
   * Unlike `previewBase: false`, off does not say the entry has no page: the editor still shows
   * its URL. A type missing from `createPreviewPage`'s `views` needs no rule here, and a host's own
   * `renderPreview` ignores this.
   */
  preview?: EditorPreviewConfig
  onAccountClick?: () => void
  onLogoutClick?: () => void
  AccountComponent?: React.ComponentType
  /**
   * Shown instead of the editor on a 401, and over it when a session lapses mid-edit. Supplied
   * by the auth provider; absent, the editor shows a plain notice.
   */
  SignInComponent?: React.ComponentType<EditorSignInProps>
  /**
   * Tells the editor when the provider's user changes or signs out, so it need not wait for a
   * request to be refused. Supplied by the auth provider; absent, only a 401 does.
   */
  SessionObserver?: React.ComponentType<EditorSessionObserverProps>
}

export type DefaultBranchAccess = 'allow' | 'deny'

/**
 * Who may share a branch besides admins. Read through `resolveBranchSharing`
 * (authorization/branch-sharing.ts), which supplies the defaults.
 */
export interface BranchSharingConfig {
  /** The default for a branch's `access.addBy`: its listed members, or its owner only. Default 'members'. */
  whoCanAdd?: 'members' | 'owner'
  /**
   * Whose names a person sharing a branch can search: people who work in this CMS, everyone the
   * sign-in provider knows, or nobody (an exact email only). Default 'cms-users'.
   */
  searchable?: 'cms-users' | 'all-users' | 'nobody'
  /**
   * Whom an exact email address finds: anyone the sign-in provider knows, or only people who work
   * in this CMS, the stricter choice. Default 'all-users'.
   */
  addableByEmail?: 'all-users' | 'cms-users'
}

export type DefaultPathAccessLevel = 'allow' | 'deny'
/** Per-permission-level scoping for `defaultPathAccess`. An omitted level resolves to 'deny' (fail-closed). */
export type DefaultPathAccessLevels = Partial<Record<PermissionLevel, DefaultPathAccessLevel>>
/**
 * Default access policy for content paths when no permission rule matches.
 *
 * Either a single value applied to all levels (existing behavior), or an object scoping
 * the default per permission level (e.g. `{ read: 'allow' }` for public read while
 * edit/review stay deny).
 */
export type DefaultPathAccess = DefaultPathAccessLevel | DefaultPathAccessLevels
export type DefaultBaseBranch = string
export type DefaultRemoteName = string
export type DefaultRemoteUrl = string
export type GitBotAuthorName = string
export type GitBotAuthorEmail = string
export type GithubTokenEnvVar = string
export type CanopyOperatingMode = OperatingMode
export type ContentRoot = string
export type SourceRoot = string | undefined
type DeployedAs = 'static' | 'server'

/**
 * How the dev server surfaces working-tree content edits that diverge from the branch clone it serves.
 * - 'warn' (default): on startup and on content/** changes, log a warning naming files when the
 *   working tree diverges from the dev branch clone (so the staleness is visible, not silent).
 * - 'off': no watcher, no warnings.
 *
 * Note: there is no 'auto' (auto-push) mode. Auto-overwriting the branch clone from the working tree
 * would silently clobber uncommitted editor "Save" state with no Canopy-level recovery path for the
 * editor. Reconcile explicitly via `canopycms sync push` (which has interactive conflict handling).
 */
export type DevContentSyncMode = 'off' | 'warn'

/** Dev-mode-only behavior. Ignored when `mode !== 'dev'`. */
interface DevConfig {
  contentSync?: DevContentSyncMode
}

/** Issue returned by the `validateEntry` hook. `error` rejects the save; `warning` is returned with it. */
export interface EntryValidationIssue {
  level: 'error' | 'warning'
  message: string
  /** Path of the offending field (e.g. 'body'), when known. */
  fieldPath?: string
}

/** Input passed to the `validateEntry` hook on every content save, from the editor or not. */
export interface ValidateEntryInput {
  /** Logical entry path including the content root (e.g. 'content/posts/hello-world'). */
  entryPath: string
  /** The branch's full name, as git holds it (`canopycms/prod/spring-update`). */
  branch: string
  /**
   * The entry type the save is validated and written as: an existing entry's on-disk type, else
   * the requested one, else the collection's default. Absent only when the collection has none.
   */
  entryType?: string
  format: 'md' | 'mdx' | 'json' | 'yaml'
  data: Record<string, unknown>
  /** Markdown body for md/mdx formats. */
  body?: string
}

/**
 * Adopter-defined save-time validation (e.g. "body must compile as MDX" so a bad
 * draft can't break the site's production build). Runs server-side before the
 * entry file is written.
 */
export type ValidateEntryHook = (
  input: ValidateEntryInput,
) => EntryValidationIssue[] | Promise<EntryValidationIssue[]>

/**
 * Validated CanopyConfig - the runtime configuration object.
 */
export interface CanopyConfig {
  media?: MediaConfig | undefined
  defaultBranchAccess?: DefaultBranchAccess
  defaultPathAccess?: DefaultPathAccess
  defaultBaseBranch?: DefaultBaseBranch
  /** Which workspace to serve content from by default — see {@link CanopyConfigInput.defaultActiveBranch}. */
  defaultActiveBranch?: string
  defaultRemoteName?: DefaultRemoteName
  defaultRemoteUrl?: DefaultRemoteUrl
  gitBotAuthorName: GitBotAuthorName
  gitBotAuthorEmail: GitBotAuthorEmail
  gitEditedByTrailers?: boolean
  gitCoAuthoredByTrailers?: boolean
  branchSharing?: BranchSharingConfig
  githubTokenEnvVar?: GithubTokenEnvVar
  mode: CanopyOperatingMode
  /** How this build is deployed — see {@link CanopyConfigInput.deployedAs}. */
  deployedAs: DeployedAs
  /** Escape hatch for a prod host with real internet access — see {@link CanopyConfigInput.allowNetworkRemoteInProd}. */
  allowNetworkRemoteInProd?: boolean
  settingsBranch?: string
  deploymentName?: string
  /** The branch namespace template — see {@link CanopyConfigInput.branchNamespace}. */
  branchNamespace?: string
  contentRoot: ContentRoot
  sourceRoot?: SourceRoot
  /** Deployment prefix the host app is served under — see {@link CanopyConfigInput.basePath}. */
  basePath?: string
  /** The editor page's public URL — see {@link CanopyConfigInput.editorUrl}. */
  editorUrl?: string
  /** HTTP status of an unauthenticated API response — see {@link CanopyConfigInput.unauthenticatedStatus}. */
  unauthenticatedStatus?: 401 | 419
  /** What a production build does on a dangling reference — see {@link CanopyConfigInput.danglingReferences}. */
  danglingReferences?: 'error' | 'warn'
  editor?: CanopyEditorConfig
  authPlugin?: AuthPlugin
  /** Custom URL resolver for entry links — see {@link CanopyConfigInput.entryLinkUrl}. */
  entryLinkUrl?: EntryLinkUrlResolver
  /** Save-time validation hook — see {@link CanopyConfigInput.validateEntry}. */
  validateEntry?: ValidateEntryHook
  /** Site default for every field checked as MDX — see {@link CanopyConfigInput.mdxAllow}. */
  mdxAllow?: MdxAllowlist
  /** Where entries keep their SEO fields — see {@link CanopyConfigInput.seo}. */
  seo?: SeoFieldLocation
  /** Dev-mode-only behavior — see {@link CanopyConfigInput.dev}. */
  dev?: DevConfig
}

/**
 * Input type for config authoring (allows looser types before validation)
 */
export interface CanopyConfigInput {
  media?: MediaConfig | undefined
  defaultBranchAccess?: DefaultBranchAccess
  defaultPathAccess?: DefaultPathAccess
  defaultBaseBranch?: string
  /** Which workspace to serve content from by default. Auto-detected from git HEAD in dev mode. */
  defaultActiveBranch?: string
  defaultRemoteName?: string
  defaultRemoteUrl?: string
  gitBotAuthorName: string
  gitBotAuthorEmail: string
  /**
   * Add `Edited-by: Name (user id)` to submit commits, for the submitter and each user who saved
   * since the last submit commit, and to settings commits for the user making the change. Default true.
   */
  gitEditedByTrailers?: boolean
  /** Also add `Co-authored-by: Name <email>`. Default false: emails in public history are public. */
  gitCoAuthoredByTrailers?: boolean
  branchSharing?: BranchSharingConfig
  githubTokenEnvVar?: string
  /**
   * Operating mode: 'prod' or 'dev'. Required — no default (SEC-C1). A prod deploy that
   * omits this would otherwise silently run header-trusting dev auth semantics; the Zod
   * schema fails validation loudly instead.
   */
  mode: OperatingMode
  /** How this build is deployed. 'static' = no request context, no auth. Default: 'server'. */
  deployedAs?: DeployedAs
  /**
   * Escape hatch: allow git operations in prod mode to target a NETWORK remote
   * (http(s)://, ssh://, git://, or scp-like `user@host:path`) instead of the
   * EFS-local `remote.git` the standard AWS Lambda+worker topology expects.
   * Default false/unset. The standard topology's Lambda has no internet access
   * and would hang trying to reach a network remote directly — only set this
   * for prod hosts that DO have internet (e.g. a single-VM deployment) and
   * intentionally run git against a network remote.
   */
  allowNetworkRemoteInProd?: boolean
  settingsBranch?: string
  deploymentName?: string
  /**
   * The prefix of every branch editors create, which the GitHub gateway confines its writes to,
   * as a template in which `{deployment}` is the deployment name, ending with `/` (default
   * `canopycms/{deployment}/`). `CANOPYCMS_BRANCH_NAMESPACE` wins over it, as the deployment
   * name's variable does; a CDK deployment sets that variable for the CMS and for the GitHub
   * gateway from `CanopyCmsService`'s `branchNamespace`.
   */
  branchNamespace?: string
  contentRoot?: string
  sourceRoot?: string
  /**
   * The deployment prefix the host Next.js app is served under (e.g. `/preview-123`), matching
   * that app's `next.config` `basePath`. CanopyCMS cannot read `next.config` at runtime, so this
   * must be stated here explicitly if the app sets one — without it, editor requests, the preview
   * iframe `src`, and preview↔editor path matching all target the un-prefixed root and 404 or
   * silently stop syncing. Normalized (leading slash added, trailing slashes stripped) via
   * `joinUrlPrefix` at every use site; unset/empty means the app is served at its origin's root.
   *
   * NOT the same option as `collectStaticParams`'s `basePath` in
   * `packages/canopycms-next/src/static.ts` — that one means "the route prefix of a nested
   * catch-all route" (e.g. `/docs` for `app/docs/[[...slug]]`) and *filters* enumerated entries
   * down to that prefix. Passing this deployment basePath to `collectStaticParams` instead would
   * silently filter out every entry (zero static params, a build that goes green with no pages).
   */
  basePath?: string
  /**
   * The absolute URL of the page that mounts the Editor (e.g. `https://cms.example.org/edit`),
   * for the editor links in pull request bodies. Unset, the URL the editor reports on submit is
   * used when its host is the one the request was addressed to (`X-Forwarded-Host`, else `Host`);
   * set this when a proxy in front of the CMS sets neither to the editor's public host.
   */
  editorUrl?: string
  /**
   * HTTP status of an API response to a request with no accepted session. Default 401.
   *
   * Set 419 when the site's own pages sit behind HTTP Basic auth on the same origin as the
   * editor. Chrome, holding a Basic credential entered at the site root, sends it with the
   * editor's API requests and drops it when one answers 401; the next gated request, such as a
   * preview image, then waits on a Basic prompt. 419 rather than 403
   * because a CloudFront custom error response cannot match 419, and one mapping 403 to an error
   * page would replace the body below.
   *
   * The body says `status: 401` either way, and that is what the editor detects sign-out from.
   */
  unauthenticatedStatus?: 401 | 419
  /**
   * What a production build does when a reference names no entry. Default `'error'`: the build
   * fails, listing each entry, field path and missing id, since the page would otherwise ship
   * without what the reference supplied. `'warn'` prints the list, capped at 20, and lets the build pass.
   */
  danglingReferences?: 'error' | 'warn'
  editor?: CanopyEditorConfig
  authPlugin?: AuthPlugin
  /** Custom URL resolver for entry links. Overrides the default URL computation. */
  entryLinkUrl?: EntryLinkUrlResolver
  /** Save-time validation hook. 'error' issues reject the save; 'warning' issues are returned with it. */
  validateEntry?: ValidateEntryHook
  /** What every field checked as MDX accepts; a field's own `mdxAllow` replaces it key by key. */
  mdxAllow?: MdxAllowlist
  /**
   * Where entries keep their SEO fields: `group` when `defineSeoFieldGroup({ group })` nests
   * them, `fields` for renamed ones. Omit for the flat default. Every surface that reads an
   * entry's `noindex` reads it here: the sitemap and page metadata helpers `createNextCanopyContext`
   * returns, AI content and the editor's reference picker.
   */
  seo?: SeoFieldLocation
  /** Dev-mode-only behavior (content-sync divergence detection). Ignored when mode !== 'dev'. */
  dev?: DevConfig
}

export type CanopyConfigFragment = Partial<CanopyConfigInput>

/**
 * Flattened schema item for efficient lookups.
 * Discriminated union of collection or entry type with logical path resolved.
 * Used for O(1) schema lookups via Map<logicalPath, FlatSchemaItem>.
 */
export type FlatSchemaItem =
  | {
      type: 'collection'
      logicalPath: LogicalPath
      name: string
      label?: string
      description?: string
      /** 12-char content ID from the collection's directory name. Optional: absent in static configs. */
      contentId?: ContentId
      parentPath?: LogicalPath
      /** Array of entry types in this collection */
      entries?: readonly EntryTypeConfig[]
      collections?: readonly CollectionConfig[]
      /** Ordering of items by embedded ID. Items not in order appear at end alphabetically. */
      order?: readonly string[]
    }
  | {
      /** An entry type within a collection */
      type: 'entry-type'
      logicalPath: LogicalPath
      /** The entry type name (e.g., 'post', 'doc') */
      name: string
      label?: string
      description?: string
      /** Path of the parent collection */
      parentPath: LogicalPath
      format: ContentFormat
      schema: EntrySchema
      /** Entry schema registry key (e.g., "postSchema"). Set during schema resolution. */
      schemaRef?: string
      default?: boolean
      maxItems?: number
      /** See {@link EntryTypeConfig.unavailable}. */
      unavailable?: EntryTypeUnavailable
    }

/**
 * Client config - subset safe for browser (DRY - derived from CanopyConfig)
 * Use flatSchema for O(1) cached access to the flattened schema structure.
 * Schema is loaded from .collection.json files on the server and provided as flatSchema.
 * It names no branch: the config evaluated in the browser lacks the server's environment, so an
 * editor no `?branch=` or `branchName` pins adopts the branches API's `defaultBranch`.
 */
export type CanopyClientConfig = Pick<
  CanopyConfig,
  'contentRoot' | 'editor' | 'mode' | 'entryLinkUrl' | 'basePath' | 'mdxAllow'
> & {
  flatSchema: FlatSchemaItem[]
}

// Client-only fields that can be provided as overrides (e.g., from auth providers)
export interface ClientOnlyFields {
  editor?: {
    onAccountClick?: () => void
    onLogoutClick?: () => void | Promise<void>
    AccountComponent?: React.ComponentType
    SignInComponent?: React.ComponentType<EditorSignInProps>
    SessionObserver?: React.ComponentType<EditorSessionObserverProps>
  }
}
