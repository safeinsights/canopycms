<!-- This file is maintained by the update-codebase-guide agent (.claude/agents/update-codebase-guide.md). -->

<!-- Do not edit manually — changes will be overwritten. -->

A map: which file does what, one line each. Why a thing is designed that way lives in
[ARCHITECTURE.md](ARCHITECTURE.md); a module's invariants live in that module's own `AGENTS.md`; and
the code comment at the point of a rule is authoritative over all of them.

## Package Structure

Published packages, under `packages/`:

- `packages/canopycms/` — core CMS library
- `packages/canopycms-next/` — Next.js adapter: config wrapper, catch-all handler, context, client components
- `packages/canopycms-auth-clerk/` — Clerk auth plugin
- `packages/canopycms-auth-dev/` — dev auth plugin, cache writer, dev JWT verifier
- `packages/canopycms-cdk/` — AWS CDK constructs: VPC, EFS, Lambda, EC2 worker

Apps, under `apps/`, never published:

- `apps/example1/` — reference Next.js app showing the adopter integration
- `apps/test-app/` — Playwright end-to-end target
- `apps/dual-build-fixture/` — CI-only fixture running real `next build`s for both deploy shapes; see [Test Organization](#test-organization)

Repo-level tooling, under `scripts/`:

- `scripts/add-js-extensions.mjs` — rewrites a built `dist/`'s extensionless relative imports to explicit `.js`
- `scripts/check-esm-imports.mjs` — imports every published `exports` subpath under plain Node ESM; see [DEVELOPING.md](DEVELOPING.md#published-package-esm-import-check)
- `scripts/bump-version.mjs` — writes one explicit version to all five publishable packages in lockstep
- `scripts/prerelease-version.mjs` — computes an integration publish's `X.Y.Z-int.N` version
- `scripts/release-stable.mjs` — `--prepare` turns pending changesets into a stable release's changes
- `scripts/npm-attested-commit.mjs` — the commit a published version's provenance names
- `scripts/migration-notes.mjs` — assembles `CHANGELOG.md` from `.changeset/`
- `scripts/check-docs.mjs` — doc word budgets, list-item length, backticked-path and link resolution
- `scripts/check-comment-budget.mjs` — source-comment volume ratchet, budgets in `scripts/comment-budget.json`
- `scripts/check-ux-copy.mjs` — `pnpm lint:ux-copy`: editor copy rules over `editor/` and every `src/` file it imports
- `scripts/tasks-privacy-screen.mjs`, `scripts/tasks-sync.mjs` — issue screening and offline cache; see [DEVELOPING.md](DEVELOPING.md#backlog-github-issues)
- `scripts/check-action-pins.mjs` — fails on a third-party Action pinned by a mutable tag
- `scripts/check-account-ids.mjs` — fails on AWS account ids
- `scripts/diff-comments-only.mjs` — proves a git range changed only comments in TypeScript files
- `scripts/wait-for-pr-checks.mjs` — polls a PR's checks to a definite verdict; see [DEVELOPING.md](DEVELOPING.md#waiting-on-pr-checks)
- `scripts/docs-budgets.json` — the per-doc ceilings `check-docs.mjs` enforces
- `.changeset/` — changelog entries, see its `README.md`
- `scripts/smoke/standalone-image.mjs` — builds and boots the generated CMS image against packed tarballs; see [DEVELOPING.md](DEVELOPING.md#standalone-cms-image-smoke-test-standalone-image-ci-job)
- `scripts/smoke/worker-platform.mjs` — boots worker user data on AL2023, then runs the worker tests; see [DEVELOPING.md](DEVELOPING.md#worker-platform-check-worker-platformyml)

## Source Code Organization

Core modules, each with its own `AGENTS.md` where one exists — the invariants are there, not here:

- `packages/canopycms/src/api/` — API handlers, route builder, declarative guards — [AGENTS.md](packages/canopycms/src/api/AGENTS.md)
- `packages/canopycms/src/ai/` — AI-ready content generation and serving — [AGENTS.md](packages/canopycms/src/ai/AGENTS.md)
- `packages/canopycms/src/assets/` — asset store, finalize pipeline, image-transform engine — [AGENTS.md](packages/canopycms/src/assets/AGENTS.md)
- `packages/canopycms/src/auth/` — authentication plugin interface and cache system
- `packages/canopycms/src/authorization/` — branch and path access control, groups — [AGENTS.md](packages/canopycms/src/authorization/AGENTS.md)
- `packages/canopycms/src/build/` — static build output, pruning of prior runs, a build's asset URLs — [AGENTS.md](packages/canopycms/src/build/AGENTS.md)
- `packages/canopycms/src/cli/` — CLI commands and scaffolding templates — [AGENTS.md](packages/canopycms/src/cli/AGENTS.md)
- `packages/canopycms/src/config/` — configuration types, Zod schemas, validation
- `packages/canopycms/src/editor/` — React editor UI — [AGENTS.md](packages/canopycms/src/editor/AGENTS.md)
- `packages/canopycms/src/http/` — framework-neutral request router and handler factory
- `packages/canopycms/src/mdx/` — `canopycms/mdx`: MDX to React without running it
- `packages/canopycms/src/operating-mode/` — prod and dev strategies — [AGENTS.md](packages/canopycms/src/operating-mode/AGENTS.md)
- `packages/canopycms/src/paths/` — path utilities with branded types
- `packages/canopycms/src/schema/` — schema loading, resolution, and CRUD
- `packages/canopycms/src/static/` — framework-agnostic static-generation helpers and build guards — [AGENTS.md](packages/canopycms/src/static/AGENTS.md)
- `packages/canopycms/src/task-queue/` — file-based task queue, plus the CMS queue contract
- `packages/canopycms/src/test-utils/` — shared test utilities, workspace-internal
- `packages/canopycms/src/utils/` — shared helpers — [AGENTS.md](packages/canopycms/src/utils/AGENTS.md)
- `packages/canopycms/src/validation/` — field traversal, entry and reference validation — [AGENTS.md](packages/canopycms/src/validation/AGENTS.md)
- `packages/canopycms/src/worker/` — CmsWorker daemon, git sync, rebase loop — [AGENTS.md](packages/canopycms/src/worker/AGENTS.md)

Flat `src/*.ts` modules, kept flat deliberately — [AGENTS.md](packages/canopycms/src/AGENTS.md).
Content, git and branch files have their own sections below; the rest:

- `index.ts` — package main entry, client-safe exports only
- `client.ts` — `use client` editor exports for `canopycms/client`, including `EditorSignInProps`
- `preview.ts` — `use client` host-page exports for `canopycms/preview`
- `server.ts` — server entry exports, e.g. `collectAssetRefs`, `findMarkdownSafetyIssues`, `materializeAssets`
- `config.ts` — re-export shim over the `config/` module
- `types.ts` — core types: `BranchContext`, `BranchMetadata`, `SyncStatus`, `PullRequestState`, `WorkerStatusReport`, `BaseRefreshReport`
- `services.ts` — `CanopyServices` factory; resolves and bakes both branch-identity fields (`resolvePendingBaseBranch()` per request in prod), see [ARCHITECTURE.md](ARCHITECTURE.md#branch-identity-defaultbasebranch-vs-defaultactivebranch)
- `context.ts` — `CanopyContext` / `CanopyBuildContext` creation, `onBranch` (`bindReadsToBranch`, `BranchReads`), `readSibling`, `ReadByUrlPathOptions.entryType`; see [ARCHITECTURE.md](ARCHITECTURE.md#context-architecture)
- `build-canopy.ts` — `createBuildCanopy`, one-call build/admin context for standalone scripts; bypasses ACLs
- `build-mode.ts` — `isDeployedStatic` / `isBuildMode` / `readsFromCheckout`; see [ARCHITECTURE.md](ARCHITECTURE.md#static-deployment-and-build-mode)
- `version.ts` / `build-identity.ts` — generated `CANOPYCMS_VERSION`; `getBuildIdentity` (version + `CANOPY_SOURCE_SHA`) for System health and admin `whoami`
- `config-test.ts` — test-only config helpers, `defineCanopyTestConfig` and `createTestServices`
- `id.ts` — `generateId`, 12-character Base58 content IDs
- `user.ts` — user utilities
- `system-users.ts` — dependency-free ids CanopyCMS acts as: `SYSTEM_USER_ID`, `CONTENT_READER_USER_ID`, `isSystemUserId`
- `resolve-canopy-user.ts` — shared authenticate-then-merge-internal-groups pipeline for both request entry points
- `comment-store.ts` — comment persistence; field threads follow `item-keys.ts`' `_key`; see [ARCHITECTURE.md](ARCHITECTURE.md#comments--collaboration)
- `merge-conflicts.ts` — unresolved field-merge conflicts
- `entry-schema.ts` — `defineEntrySchema`, `TypeFromEntrySchema`, block templates, `buildResolvedReference`, `buildRestrictedReference`, `buildMissingReference`, `isResolvedReference`
- `entry-schema-registry.ts` — registry for reusable field definitions; validates `isTitle` and `isBody`
- `reference-resolver.ts` — `loadReferenceOptions`, scoped by collections and entry types
- `entry-link-resolver.ts` — resolves `entry:ID` patterns in markdown; see [Entry Links](#entry-links)
- `resource-generation.ts` — the on-disk generation-marker primitive behind durable cache invalidation
- `dev-content-watcher.ts` — dev-mode working-tree vs branch-clone divergence warning
- `sync-core.ts` — prompt-free working-tree to branch-clone content sync, `pushContentToWorkspace` under the content-write lock
- `url-exclusivity-fixtures.ts` — vitest-free enumerate-then-probe check for the one-URL invariant

### Static-Export Helpers

**Location**: `packages/canopycms/src/static/` —
[AGENTS.md](packages/canopycms/src/static/AGENTS.md), which holds all five build guards and the
one-URL invariant.

- `index.ts` — `collectStaticPaths`, `collectRoutableEntries`, and the five build-time guards over a raw listing
- `seo.ts` — `extractSeoFields` (`fallbackOgImage`, crops), `isNoindexEntry`, `resolveSeoUrl`, `withTrailingSlash`, `DEFAULT_SEO_FIELD_NAMES`

Which guards run, in what order, and what each one catches are in
[ARCHITECTURE.md](ARCHITECTURE.md#build-time-content-validity-guard); the Next adapter over them is
`canopycms-next/src/static.ts`.

## API Layer

**Location**: `packages/canopycms/src/api/` — [AGENTS.md](packages/canopycms/src/api/AGENTS.md)

Route handlers, one file per endpoint namespace:

- `branch.ts` — `/branches`: create, list, delete; `toBranchListItem` shapes branch responses, with server-computed `isProtected` / `readOnly`
- `branch-people.ts` — `GET /:branch/access` and both `access/find` endpoints; `people.ts` holds who may be found
- `branch-status.ts` — `/branch-status`: status and submit (`SubmitBranchResponse`)
- `branch-update-from-base.ts` — `POST /:branch/update-from-base` (`updateFromBase`): `commitSavedWork`, `sync-branch` or `runBaseUpdateNow`
- `branch-withdraw.ts` — `/branch-withdraw`: withdraw a PR
- `archived-branches.ts` — `POST /:branch/archive`, `POST /admin/archived-branches/delete`
- `branch-review.ts` — `/branch-review`: approve, request changes
- `branch-changes.ts` — `GET /:branch/changes`
- `branch-entry-changes.ts` — `GET /:branch/changes/...entryPath`; `POST /:branch/restore-entry/...entryPath` (`ContentStore.restore`)
- `merge-conflicts.ts` — `GET /:branch/conflicts[/...entryPath]`, `POST /:branch/resolve-entry/...entryPath`; `clearFieldConflicts`
- `branch-merge.ts` — `/branch-merge`: merge and clean up
- `content.ts` — `/content`: read and write; runs entry-link and adopter `validateEntry` validation on write
- `entries.ts` — `/entries`: entry management; cursor-paginated listing
- `assets.ts` — `/assets`: presign, finalize, upload, list, hide, restore, plus the raw-object route (on-demand transforms, presigned S3 redirects)
- `comments.ts` — `/comments`: comment CRUD
- `groups.ts` — `/groups`: internal group management
- `permissions.ts` — `/permissions`: path permissions, and the merged internal-plus-external group list; the `/users` lookups
- `reference-options.ts` — `/reference-options`: reference field option lookup
- `resolve-references.ts` — `/resolve-references`: resolves reference IDs for the editor's live preview, through `ContentStore.resolveReferenceTarget` and the request's path ACLs
- `user.ts` — `/user`: current user info
- `schema.ts` — `/schema`: collection, entry-type and ordering CRUD, admin only
- `admin.ts` — admin status (incl. sharp availability) and task-queue endpoints, and the single `ADMIN_ROUTES` export
- `admin-branch-health.ts` — admin branch-health scan, purge and repair endpoints; see [ARCHITECTURE.md](ARCHITECTURE.md#admin-observability-and-recovery-api)
- `github-sync.ts` — `syncSubmitPr` / `syncConvertToDraft` / `syncDeleteRemoteBranch`: direct GitHub call or queued task; see [GitHub Sync](#github-sync-direct-vs-async)
- `pr-comment-sync.ts` — `syncPrComments`: re-renders a PR's comment and review blocks, directly or as one queued task per branch

Support files:

- `routes.ts` — `buildCanopyRoutes()`, every route table plus `assetRawRoute`; the only `api/` module `http/` value-imports
- `route-builder.ts` — declarative route builder with Zod validation, guards, and codegen metadata; a successful `writableBranch` endpoint calls `services.recordBranchEditor`
- `guards.ts` — the declarative guard system; see [ARCHITECTURE.md](ARCHITECTURE.md#declarative-guard-system)
- `validators.ts` — Zod schemas for branded types at API boundaries; see [Zod Validators](#zod-validators-for-api-boundaries)
- `settings-helpers.ts` — settings-branch context resolution and commit helpers
- `entries-constants.ts`, `branch-create-window.ts`, `users-constants.ts` — entries pagination caps, `ENTRY_CHANGED_MESSAGE`; the idempotent branch-create window; `MAX_USER_METADATA_BATCH`. Dependency-free so the editor bundle can import them
- `request-body-hash.ts` — computes the `x-amz-content-sha256` CloudFront OAC requires on a body-carrying request
- `request-deadline.ts` — every client call's deadline and `ApiTimeoutError`; an endpoint's `clientTimeout` picks its class, `readOnly` its retry wording
- `types.ts` — `ApiContext`, `ApiRequest`, `ApiResponse`
- `index.ts` — response-type re-exports
- `client.ts` — generated API client; `ApiClientOptions.onUnauthorized` reports every 401, `trailingSlash` shapes request URLs

Handlers reach git through [service methods](#git-operations-service-methods) and paths through
`context.branchRoot` / `context.baseRoot`. Module boundaries, held by dependency-cruiser rules in
`.dependency-cruiser.mjs` under `pnpm lint:cycles`: `http/` value-imports `api/` only via
`routes.ts`; `api/` never imports `worker/`; `editor/` imports only `client.ts`, `index.ts` and
the dependency-free modules above.

## Authentication & Permissions

### Auth Module

**Location**: `packages/canopycms/src/auth/`

- `plugin.ts` — `AuthPlugin` interface (optional `getUsersMetadata`, `findUserByEmail`), `verifiesCredentials` marker, `assertAuthPluginAllowedForMode`
- `user-metadata-lookup.ts` — `lookupUsersMetadata`: per-process cached, batched `/users` lookups; `lookupUserProfiles`, emailless
- `types.ts` — `CanopyUser`, `AuthPluginConfig`, `AuthenticationResult`, `GroupMetadata`, `PermissionGroupOption`
- `person-name.ts` — `personName`: no name when blank or the id
- `find-user-by-email.ts` — `findUserByEmail`: exact match, falling back to `searchUsers`
- `editor-auth-mode.ts` — `editorAuthMode`, Clerk or dev
- `context-helpers.ts` — auth context helpers, `extractHeaders` and `isCanopyRequest`
- `caching-auth-plugin.ts` — `CachingAuthPlugin`, `AuthCacheProvider`, `TokenVerifier`: local token verify plus cached metadata
- `file-based-auth-cache.ts` — `FileBasedAuthCache` reads the EFS JSON cache; `writeAuthCacheSnapshot` writes it atomically
- `cache.ts` — server-only re-exports for the `canopycms/auth/cache` import path
- `editor-user-check.ts` — refuses another user's editor
- `index.ts` — public exports

A plugin must set `verifiesCredentials: true` to be usable under `mode: 'prod'`, and is asserted
before any wrapping. See
[ARCHITECTURE.md](ARCHITECTURE.md#why-is-mode-required-and-why-an-allowlist-not-a-denylist-for-auth-plugin-trust)
and [Auth Caching](ARCHITECTURE.md#auth-caching-cachingauthplugin).

### Authorization Module

**Location**: `packages/canopycms/src/authorization/` —
[AGENTS.md](packages/canopycms/src/authorization/AGENTS.md)

- `content.ts` — `checkContentAccess` and `createContentAccessChecker`, branch plus path access
- `branch.ts` — branch-level access: `checkBranchAccessWithDefault`, `createCheckBranchAccess`, `canPerformWorkflowAction`
- `branch-sharing.ts` — sharing rules
- `path.ts` — path-level permissions: `checkPathAccess`, `resolveDefaultPathAccess`
- `protected-branch.ts` — `getBranchProtection`, the source of truth for protected-base-branch policy
- `helpers.ts` — `isAdmin`, `isReviewer`, `isPrivileged`, and `isLockedOutOfBranch` (the browser-safe branch-lockdown check)
- `review-role.ts` — `reviewRoleOf` / `isReviewerOfOthersReview`, `REQUEST_CHANGES_NOTE_MAX_LENGTH`
- `types.ts` — `BranchAccessResult`, `ContentAccessResult`, `PermissionPath`
- `validation.ts` — permission-path validation against traversal
- `settings-file-store.ts` — `mutateSettingsJsonFile`, the shared cross-host layered-lock mutation helper
- `permissions/` — permissions file schema and loader, `loadPathPermissions` and `mutatePermissionsFile`
- `groups/` — groups file schema and loader, `loadInternalGroups`, `deriveInternalGroups`, `mutateGroupsFile`
- `test-utils.ts` — `unsafeAsPermissionPath` and `createTestContentAccess`

The three access layers, reserved groups, and bootstrap admins are described in
[ARCHITECTURE.md](ARCHITECTURE.md#the-permission-model).

### canopycms-auth-dev Package

**Location**: `packages/canopycms-auth-dev/src/`

- `dev-plugin.ts` — `DevAuthPlugin` with mock users and groups; never sets `verifiesCredentials`
- `dev-defaults.ts` — client-safe dev user and group defaults
- `DevSessionObserver.tsx` — session observer
- `cookie-utils.ts` — dev user cookie helpers; `DEV_SIGNED_OUT` marks sign-out, set by `setDevSignedOutCookie`
- `resolve-user.ts` — `resolveDevUserId`, the single dev-auth request resolver; null means signed out
- `jwt-verifier.ts` — `createDevTokenVerifier`, reads a user id via `resolveDevUserId`
- `cache-writer.ts` — `refreshDevCache` writes dev users and groups into the EFS-style cache
- `UserSwitcherModal.tsx` / `UserSwitcherButton.tsx` — dev user switcher UI
- `DevSignIn.tsx` / `DevUserList.tsx` — the sign-in screen and the picker it shares with the switcher
- `client.ts` — the `canopycms-auth-dev/client` entry: `useDevAuthConfig` and `DevSignIn`
- `index.ts` — public exports

### canopycms-auth-clerk Package

**Location**: `packages/canopycms-auth-clerk/src/`

- `clerk-plugin.ts` — `ClerkAuthPlugin`, real JWT verification; resolves its secret lazily
- `jwt-verifier.ts` — `createClerkJwtVerifier`, deprecated for `verifyTokenOnly()`
- `clerk-user.ts` — `toUserSearchResult`, shared with the cache writer
- `cache-writer.ts` — `refreshClerkCache` populates the auth cache from Clerk
- `ClerkSignIn.tsx` / `ClerkSessionObserver.tsx` — the editor's sign-in screen and session observer
- `skip-set-active-action.ts` — `useSkipClerkSetActiveAction`, skips `@clerk/nextjs`'s before-`setActive` Server Action while mounted
- `client.ts` — the `canopycms-auth-clerk/client` entry: `useClerkAuthConfig` wires Clerk's `UserButton`, `ClerkSignIn` and sign-out into the editor
- `index.ts` — public exports

## Worker Module

**Location**: `packages/canopycms/src/worker/` —
[AGENTS.md](packages/canopycms/src/worker/AGENTS.md), which holds the module map, the one-way import
direction, and every invariant.

- `cms-worker.ts` — the `CmsWorker` class: lifecycle (draining `stop()`, `selfStopped`), worker lock, scheduling, `remote.git` provisioning, base-branch detection (`resolveBaseBranch`, `recordBaseBranchInRemoteHead`), `createLocalWorker`, and one delegating method per cluster
- `worker-context.ts` — `WorkerContext`, the only channel between the class and its clusters
- `task-runner.ts` — the task-queue cluster below `processTaskQueue`, including `PermanentTaskError`
- `git-sync.ts` — the git-sync cluster below `syncGit`: tracking, settings push, base refresh (`BaseRefreshReport`), trash sweep, `repairBranchDirResidue`, `unpublishable-branches.ts` (`readCarriedGatewayPolicy`)
- `remote-git-maintenance.ts` — `maintainRemoteGit`: the logged repack of `remote.git` (rule: `git-manager.ts` `repackBareRemoteIfNeeded`)
- `archived-sweep.ts` — the retention sweep
- `sparse-cone.ts` — `reapplySparseCones`: re-cones sparse clones after a content-root change
- `schema-gate.ts` — `decideBaseAdvance`: holds the base branch while incoming content names a schema the serving editor lacks
- `stale-mirror.ts` — `settleStaleMirror`: a `remote.git` head without editor work follows GitHub
- `canopy-state.ts` — how sync treats adopter-tracked `.canopy-meta/` state: `listTrackedCanopyState`, `trackedCanopyStateChanges`, `splitByUpstreamTracking`, `untrackInIndex`, `restoreRetiredSchemaCache`
- `provisioned-workspace.ts` — `holdProvisionedWorkspace`: the zero-retry provisioning-lock hold around base refresh and each rebase
- `rebase.ts` — the rebase loop, `runRebaseCycle` (requested branches first), `answerBaseUpdate`, `pollMergeState`; `requestBranchSync` wakes `scheduleLoop`
- `rebase-recovery.ts` — `recoverWorkingTree`, `findRewrite`: a clone a killed worker left mid-rebase
- `github-commits.ts`, `branch-merge.ts`: GitHub-side commits
- `field-merge.ts` — `resolveFieldMerge`
- `github-gateway.ts` — GitHub access; `branch-policy.ts`, `gateway-egress.ts`, `github-gateway-http.ts` its policy, scrubbing, socket
- `github-mirror.ts`, `github-mirror-upkeep.ts`, `shared-repo-git.ts` — isolated git
- `github-transfer.ts`, `bundle-header.ts`, `git-process.ts` — bundle transfer; `self-checks.ts` — boot checks
- `gateway-instance.ts` — `GatewayInstance`: the gateway's termination and lifecycle operations
- `history-rewrite.ts` — force-push leasing on a pre-rebase commit; see [ARCHITECTURE.md](ARCHITECTURE.md#publishing-a-rewritten-history)
- `github-auth.ts` — credential selection and installation-token minting
- `log.ts` — `workerLog` / `workerLogWarn` / `workerLogError`, timestamped replacements for `console.*`

Task actions: `push-branch`, `push-and-create-pr`, `push-and-update-pr`,
`push-and-create-or-update-pr`, `convert-to-draft`, `close-pr`, `delete-remote-branch`. Base
merges and conflicts:
[ARCHITECTURE.md](ARCHITECTURE.md#branch-synchronization-and-conflict-detection).

## Task Queue Module

**Location**: `packages/canopycms/src/task-queue/` — the generic queue (zero Canopy dependencies, EFS-safe) and the CMS contract on top of it.

- `task-queue.ts` — enqueue, dequeue, complete, fail, retry, release, recover, cleanup, query, `requeueFailedTask`, `listCorruptTaskFiles`
- `types.ts` — `Task`, `TaskStatus`, `QueueStats`, `TaskQueueLogger`, `CorruptTaskFile`
- `index.ts` — public re-exports
- `cms-task-queue.ts` — the CMS contract: `TaskAction`, `WorkerTask`, `cmsTaskQueueLogger`; the `canopycms/worker/task-queue` entrypoint
- `task-queue-config.ts` — `getTaskQueueDir`, resolves `.tasks/` per operating mode
- `worker-status.ts` — `writeWorkerStatus`, the daemon's single-writer liveness snapshot
- `README.md` — the queue's own directory layout and guarantees

See [ARCHITECTURE.md](ARCHITECTURE.md#task-queue-async-github-operations).

## CLI Module

**Location**: `packages/canopycms/src/cli/` — [AGENTS.md](packages/canopycms/src/cli/AGENTS.md)

- `cli.ts` — entrypoint: arg parsing, command routing, `isKnownAuthMode`, `passthroughArgs`, `findMultiValuedMaterializeFlag`
- `init.ts` — `init()`, `initDeployAws()`, `workerRunOnce()` as library functions, no CLI logic
- `templates.ts` — template generators tailored by `authProvider` and `staticBuild`
- `template-files/` — the scaffolded files themselves: config, routes, edit page and layout, middleware, Dockerfile, workflow, CDK app
- `project-detect.ts` — detects package manager, default branch, GitHub repo, missing CDK deps; exports `PLACEHOLDER_GITHUB_REPO`
- `aws-deploy-example.ts` — `renderAwsDeployExample()` renders `examples/aws-deployment/` (`pnpm generate:aws-example`)
- `project-root.ts` — `findProjectRoot`, walks up to the nearest `canopycms.config.ts`
- `sync.ts` — interactive wrapper over `sync-core.ts` for content sync between working tree and branch workspaces
- `migrate.ts` — converts a plain content tree to CanopyCMS naming conventions, idempotent
- `backfill-item-keys.ts` — writes every list item's `_key` through `ContentStore.read`/`write`; `--check`
- `init-github-app.ts` — registers or verifies the worker's GitHub App; messages in `github-app-output.ts`
- `github-app-manifest.ts` — App naming, `CANOPY_APP_PERMISSIONS`, and the installation read-back verdict
- `prompt.ts` — the stdin prompts, sharing one end-of-input flag
- `generate-ai-content.ts` — the AI static-content generation command
- `asset-refs.ts` — `collect-asset-refs` / `materialize-assets` over `build/asset-refs.ts` and `assets/materialize.ts`; `resolveStore` (`--bucket`/`--region`/`--allow-local`), `MATERIALIZE_EXIT_CODES`
- `configured-asset-store.ts` — the config's asset store, which `materialize-assets` imports only without `--bucket`
- `site-config.ts` — the jiti loader for a site's config, schema registry and other modules

Commands: `init`, `init-deploy aws`, `init-github-app <create|verify>`, `worker run-once`,
`generate-ai-content`, `collect-asset-refs`, `materialize-assets`, `sync <push|pull|both|abort>`, `migrate`, `backfill-item-keys`. Flags and prompts are in
[README.md](README.md#quick-start) and [docs/deploying-to-aws.md](docs/deploying-to-aws.md).

## CDK Package (canopycms-cdk)

**Location**: `packages/canopycms-cdk/`

- `src/constructs/cms-service.ts` — `CanopyCmsService`: VPC, EFS, Lambda, EC2 worker ASG (bundle and `workerCode`: `worker-bundle.ts`), worker log group; `attachTo()` wires editor routes into an existing distribution
- `src/constructs/cms-distribution.ts` — `CanopyCmsDistribution`: CloudFront, ACM certificate, Route53 records
- `src/constructs/editor-routing.ts` — shared CloudFront wiring for CMS Lambda routes: `EDITOR_PATH_PATTERNS`, `attachEditorBehaviors`, response headers policy
- `src/constructs/asset-support.ts` — `AssetSupport`: bucket, S3-only reads with `replicaBucket` failover, upload route; `lazyPublicTransforms` adds the transform Lambda, `enforceCreateOnlyWrites` a create-only Deny
- `src/constructs/lambda-execution-role.ts` — `attachLambdaExecutionPolicies`, the single home for re-attaching a caller-supplied role's managed policies
- `src/worker.ts` — re-exports `CmsWorker`
- `src/index.ts` — public package exports, including the `assetUploadBehavior` free function
- `lambda/asset-transform/handler.ts` — the transform Lambda behind `/assets/t/*` S3 misses, via `storeTransform`
- `lambda/asset-transform/build.mjs` — builds that Lambda's code asset without Docker; see [DEVELOPING.md](DEVELOPING.md#building-the-transform-lambda-no-docker)
- `src/constructs/worker-lifecycle.ts` — names the construct and bundle share, incl. `WORKER_CONTRACT_VERSION`
- `src/constructs/worker-units.ts` — the worker instance's systemd units and `canopy-inspect`, packed by `build:worker` into `worker/dist/instance-files.sh` for user data to install; `worker/` holds copies of the split's three units
- `worker/build.ts` — `build:worker`, which writes the contract banner user data reads, and `worker/dist/instance-files.sh`
- `worker/index.ts` — EC2 entrypoint: the worker (`worker/run.ts`'s `runWorker`), `gateway`, or `self-check`
- `worker/gateway-run.ts` — `runGateway`, the GitHub gateway process
- `worker/termination-watch.ts` — instance-termination watch
- `worker/secrets.ts` — `getSecret`, the repo's only Secrets Manager consumer, with retries and JSON-field extraction
- `worker/credential-refresh.ts` — `createReactiveSecret`, re-reads a secret on failure behind a five-minute floor
- `worker/github-app-auth.ts` — `buildGitHubAppAuth`, the App credential from a key read once at boot
- `worker/clerk-refresh.ts` — `createClerkAuthCacheRefresher`, `createClerkSnapshotFetcher` (one retry on a re-read key after a Clerk 401/403), `parseClerkOrganizationsAsGroups`
- `canary/bin/canary.ts` — sandbox proving ground for `AssetSupport`; see [DEVELOPING.md](DEVELOPING.md#cdk-asset-verification-the-canary-stack)
- `test-support/test-synth.ts` — `newTestApp`, test-owned synth output; see [DEVELOPING.md](DEVELOPING.md#test-owned-cdk-synth-output-newtestapp)
- `test-support/synth-leak-guard.ts` — fails a suite that leaves `cdk.out` directories behind in the temp dir

What each construct creates, the `deploymentName` prop, and the operational detail are in
[docs/deploying-to-aws.md](docs/deploying-to-aws.md) and
[ARCHITECTURE.md](ARCHITECTURE.md#deployment-architecture).

## canopycms-next Package

**Location**: `packages/canopycms-next/src/`

- `with-canopy.ts` — `withCanopy()` Next config wrapper: transpile and alias setup, asset rewrite, `trailingSlash` to `CANOPY_TRAILING_SLASH` env, dual-build `build`/`editorAssetPrefix` and page extensions, sharp tracing
- `sharp-tracing.ts` — locates sharp's libvips directories the way a bundler would, for Next's file tracing
- `adapter.ts` — `createCanopyCatchAllHandler()` and `wrapNextRequest()` for the catch-all API route
- `context-wrapper.ts` — `createNextCanopyContext()`: `getCanopy`, `getCanopyForBuild`, phase-selecting reads, static helpers, `createPreviewPage`, `guardBuildContext`
- `next-canopy.ts` — `createNextCanopy()`: those pre-bound, `routeHandlers`
- `static.ts` — `collectStaticParams`, `generateContentSitemap`, `entryToMetadata`
- `request-cache.ts` — React's `cache`, or a pass-through
- `client.tsx` — `NextCanopyEditorPage`, reads URL search params itself
- `preview.tsx` — `withCanopyPreview(View, { errorFallback })` renders `useCanopyPreview`'s live draft plus server `extras` in a `PreviewErrorBoundary` (unless `false`); re-exports the draft helpers
- `preview-page.tsx` — `createPreviewPageFor`, behind `createPreviewPage`: path + `?branch=` → request-scoped `readByUrlPath` → `views[entryType]` or a `previewView`, else the first view with `previewNoView`; missing/forbidden is `notFound()`; `layout` (`PreviewLayoutProps`); passes `previewAssetBase`; types only from `preview.tsx` (`server-entry-client-boundary.test.ts`)
- `config.ts` — CJS-compatible `canopycms-next/config` entry re-exporting `withCanopy`
- `test-utils.ts` — `createMockAuthPlugin` and `createRejectingAuthPlugin`
- `index.ts` — package main exports

Entry points: `canopycms-next` (ESM), `canopycms-next/client` (ESM), `canopycms-next/preview` (ESM), `canopycms-next/config` (ESM
and CJS, for `next.config.ts` on Next 13/14).

### Dual-Build Support

CMS-only files use `.server.ts` / `.server.tsx`; static-export-only page variants use `.static.ts` /
`.static.tsx`. `withCanopy(config, { build: process.env.CANOPY_BUILD })` adds the `static` extensions
to `pageExtensions` for `'static'` and the `server` ones otherwise,
so one repo produces a full CMS build and a static export with zero editor code.

A content route can ship both page variants for one URL. See
[ARCHITECTURE.md](ARCHITECTURE.md#why-split-a-dual-build-content-route-into-static-and-server-page-variants)
for why a single file cannot switch between them, and
[docs/deploying-to-aws.md](docs/deploying-to-aws.md#dual-build-support) for the deploy shapes.

## Assets Module

**Location**: `packages/canopycms/src/assets/` —
[AGENTS.md](packages/canopycms/src/assets/AGENTS.md)

`asset-prefixes.ts`, `transform-directives.ts`, `asset-url.ts` and `editor-thumbnail-widths.ts` are import-chain-pure,
reachable from client bundles and builds; everything else here is server-only (`node:fs`,
`node:crypto`, `sharp`, the S3 SDK), so client code takes only types, from `types.ts`.

- `types.ts` — `AssetStore` (create-only writes, public-object existence, listing, presigned reads), `CreateOnlyResult`, `AssetMeta`, `StagedUploadTarget`; type-only
- `asset-prefixes.ts` — `ASSET_PREFIXES`, the six bucket-prefix strings
- `keys.ts` — key, hash and slug helpers: `hashBytes`, `slugifyFilename`, `createKeyBuilders`, the per-prefix key builders
- `store-local.ts` — `LocalAssetStore`, filesystem mirror of the S3 prefix layout; `createExclusive` (`.asset-tmp/` + `link()`)
- `store-s3.ts` — `S3AssetStore`; `createIfAbsent` (`IfNoneMatch: '*'`); `uploadUrl` overrides the presigned-POST target and is not a URL prefix
- `factory.ts` — `createAssetStore`, instantiates the configured store and falls back to a local dev store
- `pipeline.ts` — `runFinalizePipeline`: sniff, hash, dimensions, SVG sanitize, real raster decode check
- `finalize.ts` — `finalizeAsset` / `finalizeStagedUpload`, store orchestration around the pipeline; un-hides re-uploads
- `editor-thumbnail-widths.ts` — `EDITOR_THUMBNAIL_WIDTHS` (editor media, finalize)
- `svg-sanitizer.ts` — `sanitizeSvg` via `sanitize-html`
- `asset-src.ts` — `assetSrc(meta)`, the root-relative URL stored in content
- `transform-directives.ts` — transform-URL parser/formatter, `TransformWidthPolicy` (`allowlist` | `any`), `MAX_INPUT_PIXELS`, `roundCropRect`, `canonicalizeTransformPath`
- `sharp-loader.ts` — `loadSharp()`, the package's only runtime load of `sharp`, memoized
- `transform.ts` — `applyTransform`: resize, crop, reformat, EXIF-strip
- `asset-url.ts` — `assetUrl` / `assetSrcSet` (may be `undefined`) / `parseTransformSrc`, isomorphic; `baseUrl` applies at render time only; `AssetRef.crop` honored
- `materialize.ts` — `storeTransform`, `storeEditorThumbnails`, `materializeAssets` (`outputPrefix`, `assertValidOutputPrefix`, `MaterializeReport.schemaVersion`): writing transform outputs
- `index.ts` — internal server-side barrel, not a package entrypoint

Design: [On-Demand Image Transforms](ARCHITECTURE.md#on-demand-image-transforms) and [Stored vs
Rendered Asset URLs](ARCHITECTURE.md#stored-vs-rendered-asset-urls); adopter configuration:
[README.md](README.md#media-configuration).

`assetUrl`, `assetSrcSet`, `parseTransformSrc` and the transform types are re-exported from the main entry; `canonicalizeTransformPath` from `canopycms/server`.

## Content Store

**Location**: `packages/canopycms/src/`

- `content-store.ts` — content persistence: `read`, `write`, `delete`, `restore`, `renameEntry`, `fillEmptyFieldWhileHoldingWriteLock`, `resolveReferences`, `resolveReferenceTarget` (denied → `RestrictedReference`, missing → `MissingReference`), `assertEntryAvailable`, the typed `ContentStoreError` codes, and the conflict errors
- `stamp-on-publish.ts` — `stampNewEntries`: fills a new entry's empty `stampOnPublish` fields at submit
- `read-error.ts` — `withSafeReadErrors`; `content-store-error.ts` — `ContentStoreError`
- `content-reader.ts` — content reading; resolves `entry:ID` body links at read time, opt-out via `resolveEntryLinks: false`
- `content-id-index.ts` — ContentId indexing, tree and global lookups, and the duplicate-ID quarantine
- `content-index-registry.ts` — in-process registry connecting branch-mutating operations to the stores they make stale
- `content-index-generation.ts` — `invalidateContentIndexesDurable` and `invalidateBranchContentCaches`, the two mutation-site entry points
- `url-path-resolver.ts` — `resolveUrlPathCandidates`, the reverse URL-to-entry rule; pure and schema-free by design
- `url-collision.ts` — `findUrlPathClaimant`, the write-boundary half of the one-URL invariant

Mutator locking, index freshness and the cross-process consistency model are in
[docs/concurrency.md](docs/concurrency.md) and
[ARCHITECTURE.md](ARCHITECTURE.md#multi-process-consistency).

Content model: collections contain entries; entry types define structure (`maxItems: 1` for
singletons); fields are text, select, reference, object, code, block, markdown and group. `group`
fields are visual-only and store their children flat. `isTitle` and `isBody` are per-schema field
flags validated at registry load. Formats are MD, MDX, JSON and YAML, the last two data-only. See
[README.md](README.md#field-types) and
[ARCHITECTURE.md](ARCHITECTURE.md#schema-driven-content-model).

## Content Tree

**Location**: `packages/canopycms/src/content-tree.ts`

Builds a tree of content nodes from schema plus filesystem, for navigation, sitemaps, breadcrumbs
and search indexes.

- `content-tree.ts` — `buildContentTree()`, `ContentTreeNode`, `defaultBuildPath`, the options and extract-meta types

`BuildContentTreeOptions` takes `rootPath`, `extract`, `filter`, `buildPath`, `sort`, `maxDepth` and
`resolveReferences` (default `false`). Without `sort`, children follow the collection's `order`
array then alphabetical; with it, the comparator replaces that and runs after `extract` and
`filter`. `ContentTreeExtractMeta` is in [README.md](README.md#content-tree-builder).

## Content Listing (Batch)

**Location**: `packages/canopycms/src/content-listing.ts`

- `content-listing.ts` — `listEntries()`, `listCollectionEntries()`, `sortByOrder()`, `withoutUnavailableEntries()`, `entryRefFromRepoPath()`, `matchesEntryType()`

`ListEntriesItem` carries `pathSegments`, `urlPath`, `slug`, `entryPath`, `entryId`, `collectionId`,
`updatedAt`, `data` and an optional `schema`. `ListEntriesOptions` takes `extract`, `filter`,
`rootPath`, `entryType`, `sort` and `resolveReferences` (default `false`, unlike `read()`'s `true`; applies no
path ACLs to resolved targets). A function from `canopycms/server` and a method on `CanopyContext`;
see [README.md](README.md#listing-entries) and
[ARCHITECTURE.md](ARCHITECTURE.md#opt-in-reference-resolution).

## Configuration Module

**Location**: `packages/canopycms/src/config/`

- `types.ts` — every config type, including `ReferenceFieldConfig`, `InlineGroupFieldConfig`, `DevConfig`, `ValidateEntryHook`, `DefaultPathAccess`, `EntryTypeConfig.unavailable`, `basePath`, and `EditorSignInProps` / `EditorSessionObserverProps` for auth providers
- `schemas/config.ts` — the Zod schema for `CanopyConfig`; `mode` has no default, so omitting it fails validation
- `schemas/field.ts` — Zod schemas for field types
- `schemas/collection.ts` — Zod schemas for collections and entry types
- `schemas/permissions.ts` — Zod schemas for permissions
- `schemas/media.ts` — Zod schema for media config; each branch is `.strict()`, since the outer `.strict()` does not recurse
- `s3-media-from-env.ts` — `s3MediaFromEnv`
- `schemas/url.ts` — `uploadTargetUrlSchema` and `previewPrefixSchema` over `isHttpUrlOrSameOriginPath`
- `flatten.ts` — schema flattening for O(1) lookups
- `validation.ts` — `ensureReferenceFieldsHaveScope`, `ensureNoGroupsInsideComplexFields`, `forEachReferenceField`
- `helpers.ts` — `defineCanopyConfig`, `composeCanopyConfig`, and the `.client()` projection
- `index.ts` — the config barrel

Every key, its default and its adopter-facing meaning are in
[README.md](README.md#definecanopyconfig-options); `deployedAs` and build mode in
[ARCHITECTURE.md](ARCHITECTURE.md#static-deployment-and-build-mode); `dev.contentSync` in
[README.md](README.md#local-development-sync); `basePath` in
[ARCHITECTURE.md](ARCHITECTURE.md#the-deployment-prefix-basepath).

## Schema Module

**Location**: `packages/canopycms/src/schema/`

- `meta-loader.ts` — loads `.collection.json` files, extracts ContentIds from directory names
- `resolver.ts` — `resolveSchema`, the high-level resolution API (`unknownSchema` option)
- `registry-fingerprint.ts` — `registryFingerprint`, a registry's content digest
- `schema-unavailable-error.ts` — `SchemaUnavailableError`, thrown for an `unavailable` entry type
- `schema-store.ts` — `SchemaOps`: collection, entry-type and ordering CRUD, every mutator under `withSchemaLock`; `withBranchSchemaLock` for other callers
- `schema-store-types.ts` — types for schema store operations
- `types.ts` — `EntrySchemaRegistry` and `SchemaResolutionResult`
- `index.ts` — module exports

Structure comes from `.collection.json` files as the single source of truth; field schemas come from
the entry schema registry. See [ARCHITECTURE.md](ARCHITECTURE.md#schema-registry-and-meta-files) and
[README.md](README.md#schema-registry-and-references).

## Editor UI

**Location**: `packages/canopycms/src/editor/` —
[AGENTS.md](packages/canopycms/src/editor/AGENTS.md) holds layout, client-bundle boundary, known state.

Top-level components and helpers:

- `CanopyEditor.tsx` — provider wrapper adopters mount
- `CanopyEditorPage.tsx` — page-level shell resolving branch and entry from the URL
- `EditorAuthGate.tsx` — opens `Editor` on `whoami`; API 401s show sign-in; `SessionObserver` reports and `recheckIdentity` change its user
- `Editor.tsx` — the composition root
- `shell/EditorShell.tsx` — the full-window grid of regions over the host page
- `shell/PaneLayout.tsx` — the resizable preview/form split
- `shell/ActivityRail.tsx` — the left rail, one roving Tab stop; `RailDivider`
- `shell/SidePanelHost.tsx` — a resizable side panel, docked or over the form
- `shell/TopBar.tsx` — the 48px top bar, wrapping when full
- `shell/OverlayHeader.tsx` — `OverlayDrawer`, the drawers' compact header
- `EntryNavigator.tsx` — entry tree: search (Mod+P), Changed filter, unsaved dots, locks, conflict badges
- `entry-search.ts` — entry match, rows' detail line
- `FormRenderer.tsx` — schema-driven form dispatch incl. `group` and string-list; a boundary per field; under `readOnly`, `ReadOnlyFence` disables custom renderers
- `FormHeader.tsx` / `form-outline.ts` — the form's sticky header and its field outline
- `BranchManager.tsx` — branch list, badges and workflow buttons; `getBranchPermissions` folds in `isProtected`
- `GetLatestChangesButton.tsx`, `BaseUpdateNotice.tsx`, `hooks/useBaseUpdate.tsx`, `base-update-wait.ts` — "Get latest changes"
- `CommentsPanel.tsx` — comment panel
- `GroupManager.tsx` / `PermissionManager.tsx` — admin group, permission drawers
- `preview-bridge.tsx` / `PreviewFrame.tsx` — the bridge's host and editor sides; `PreviewPane.tsx` adds the toolbar (`PreviewToolbarTools.tsx`); see [Preview Bridge](#preview-bridge)
- `unavailable-entry-type.ts` — unavailable-entry-type wording
- `editor-config.ts` — builds `EditorCollection` / `EditorEntryType` from the flat schema
- `editor-utils.ts` — `buildPreviewRoute`, `buildPreviewSrc`, `buildBreadcrumbSegments`, `resolveHomeEntry`, `entryNameSource`, `isPreviewOn`; see [Preview URL Construction](#preview-url-construction)
- `preview-path.ts` — `normalizePreviewPath`/`isSamePreviewPath`, the page identity both bridge ends compare; `siteChromeSrc`
- `pane-header.ts` — `PANE_HEADER_HEIGHT`
- `preview-asset-base.ts` — the preview's asset-route prefix `assetUrl` reads
- `raw-asset-base.ts` — `authenticatedAssetBase`, `readAssetBase`
- `canopy-path.ts` — field-path spelling (`normalizeCanopyPath`) and `isPathFieldName`
- `field-breadcrumb.ts` / `field-target.ts` — a field path's label breadcrumb; `findFieldTarget`, `focusFieldTarget`, `revealField`
- `entry-diff.ts` — `computeEntryDiff`
- `undo-change.ts` — "Undo change"
- `conflict-cards.ts` / `conflict-choices.ts` / `conflict-notice.ts` / `components/ConflictsGroup.tsx` — conflicts
- `schema-label.ts` — `schemaLabel`: a field's, group's or template's label, else its humanised name
- `undo-removal.ts` — `FieldRemoval`, `restoreRemoval`, `openThreadsWithin` — a form Remove or Clear undone
- `user-display.ts` — `SYSTEM_USER_LABEL`, `userIdLabel`
- `field-props.ts` — typed `FieldProps`, `fieldAttrs`, `scopeFieldProps`, from root `canopycms`
- `preview-marks.ts` — `findInexactMarks`, for `hooks/usePreviewMarks.ts`
- `client-reference-resolver.ts` — resolves preview references at any depth, batched
- `relative-time.ts` — `formatRelativeTime`; `components/RelativeTime.tsx` adds a tooltip
- `theme.tsx` — theme, default control sizes
- `branch-status.ts` — status labels and colours
- `branch-lock.ts` — `branchBarStatus`, the bar's lock-state table; `describeBranchLock`
- `branch-names.ts` — `displayBranchName`, `resolveListedBranch`, `branchUrlName`, `branchAddress`, `requestSegments`
- `copy.ts` — fixed action verbs
- `platform.ts` — `modKeyLabel()`, ⌘ or Ctrl
- `slug.ts` — `slugFromTitle`; `validateEntrySlug`, the one slug validator
- `utils/env.ts` — `getNotificationDuration`, longer under test
- `utils/confirm-modal.ts` — `openConfirm`, confirm dialogs at `sm`
- `utils/editor-errors.ts` — `reportEditorError` (one logging point), `formatErrorDetails`
- `test-setup.ts` / `setup-test-dom.ts` — vitest DOM setup for editor suites

Context providers, in `editor/context/`:

- `SWRProvider.tsx` — `SWRConfig` wrapper for the data hooks, keyed by user id in `EditorAuthGate`
- `ApiClientProvider` (`ApiClientContext.tsx`) — injects the `basePath`-prefixed client; `EditorUserApiClient` binds one to a user; `useOnUnauthorized`, `useOnEditorUserMismatch` subscribe
- `EditorIdentityContext.ts` — `EditorIdentityContext` / `useEditorIdentity()`, the gate's resolved identity, null outside it
- `EditorStateContext.tsx` — loading, modal and preview state
- `AssetContext.tsx` — editor asset-URL prefix
- `index.ts` — context exports

Take the API client from `useOptionalApiClient()`; `createApiClient()` bypasses the prefixed base.

Manager hooks, in `editor/hooks/` — see
[hooks/README.md](packages/canopycms/src/editor/hooks/README.md) for which are SWR-backed:

- `useBranchManager.tsx` — branch state; adopts the server's `defaultBranch` when unpinned; overlays just-created branches
- `useBranchActions.tsx` — switch and create behind the unsaved-changes confirm; adopts server-sanitized names
- `create-branch-request.ts` — `requestBranchCreate`: a 150 s create deadline, settled by the branch list
- `useEntryManager.ts` — loading/saving, `readEntryValue`, `adoptEntryVersion`, `listAllEntries` cursors, Back/Forward (`editor-history.ts`)
- `useDraftManager.ts` — per-user-and-branch `localStorage` drafts (`draftStorageKey`), discard confirmation, per-entry field errors; `singleSaving`/`lastSaved`; verifies restored drafts; `applySubmitStamps`; `handleSaveAll` (outcomes in `save-all.ts`)
- `useSchemaManager.ts` — schema mutations, returning result objects
- `useCommentSystem.ts` — comment CRUD
- `useGroupManager.ts` / `usePermissionManager.ts` — group and permission operations
- `user-metadata-batcher.ts` — `createUserMetadataBatcher`: a render's badge lookups as one `POST /users/batch`
- `useEditorLayout.ts` — persisted layout prefs
- `useUserContext.tsx` / `useUserMetadata.ts` — current user (`EditorAuthGate` identity, else `whoami`); SWR user metadata, `seedUserProfiles`
- `useReferenceResolution.ts` — preview value and `isLoading`, for `Editor.tsx`
- `useEntryLinkResolution.ts` — resolves `entry:ID` patterns in preview data
- `useBranchesData.ts` / `useEntriesData.ts` / `useCommentsData.ts` / `useBranchChangesData.ts` / `useConflictsData.ts` — the SWR hooks; keys in the README
- `index.ts` — only the nine hooks `Editor.tsx` and `media/MediaLibraryBody.tsx` import

Field components, in `editor/fields/`:

- `TextField.tsx`, `NumberField.tsx`, `ToggleField.tsx`, `DateField.tsx`, `DateTimeField.tsx`, `SelectField.tsx` — scalars
- `StringListField.tsx` / `NumberListField.tsx` — list inputs; the string one, `TagsInput` without comma splitting
- `MarkdownField.tsx` — MDXEditor-backed markdown and MDX
- `rich-text-failures.ts` — markdown that failed rich text, reopened as source
- `FieldCrashFallback.tsx` — a crashed field's read-only value, or markdown source
- `mdx-jsx-support.tsx` — JSX plugins; round-trip guard
- `markdown-fidelity-visitors.ts` / `gfm-autolink-literal.ts` — round-trip fixes
- `CodeField.tsx` — code and Mermaid field
- `ObjectField.tsx` — nested object; Clear when optional and filled
- `ObjectListField.tsx` / `list-item-title.ts` — `list: true` objects; item titles
- `ItemList.tsx` / `item-expansion.ts` — collapsible sortable rows
- `InlineGroupField.tsx` — `type: 'group'` as a bordered container, transparent to the data path
- `BlockField.tsx` — blocks
- `list-item-keys.ts` — `useListItemKeys`, identity keys for item lists
- `ReferenceField.tsx`, `ReferenceListField.tsx` — reference pickers, sharing `use-reference-options.ts`, `reference-noindex.tsx`
- `ImageField.tsx` — structured image field, storing the raw `AssetRecord.src`
- `MdxImageDialog.tsx` — image dialog
- `FieldLabel.tsx` — label row with comment/action slots; `LabelledInput`
- `FieldDescription.tsx` — `description` without Mantine's native prop
- `entry-link/EntryLinkContext.tsx` — supplies `EntryLinkOption[]` to toolbar components
- `entry-link/InsertEntryLink.tsx` — toolbar entry picker, inserting `[Title](entry:ID)`

Components, in `editor/components/`:

- `TooltipDetail.tsx` — tooltip detail keyboards can reach
- `EditorHeader.tsx` — branch bar: `BranchPill`, status, "N unsaved", `sharing/BranchShareControl.tsx`, `SaveAllButton.tsx`, Submit/Withdraw (split narrow); toast: `SaveAllResult`
- `EntryHeader.tsx` — above the panes: `EntryBreadcrumb`, `EntrySaveButton.tsx`
- `UnsavedMark.tsx` — unsaved dot
- `EditorRail.tsx` — rail buttons, Settings menu
- `EntryCreateModal.tsx` / `RenameEntryModal.tsx` / `ConfirmDeleteModal.tsx` — entry lifecycle dialogs
- `BranchesDrawer.tsx` / `EntryChangesDrawer.tsx` — Branches, changes drawers
- `StagedChangesDrawer.tsx` — unsaved-changes drawer
- `UserBadge.tsx` — avatar and name
- `BranchAccessList.tsx` — a card's access list
- `ReasonedMenuItem.tsx` — blocked menu item, with why
- `UndoToastMessage.tsx` — the undo toast for Remove or Clear
- `RetryToastMessage.tsx` — a failed load's toast body with Retry
- `PreviewLinkToast.tsx` — preview-link toast
- `ValidationSummary.tsx` — pre-save issues alert with breadcrumb buttons
- `EditorErrorBoundary.tsx` — reporting error boundary, `CopyErrorDetailsButton`
- `EditorCrashScreen.tsx` — `EditorCrashBoundary`, the editor crash screen

Comments UI, in `editor/comments/`:

- `BranchComments.tsx` / `ThreadCarousel.tsx` — branch threads, reply-only
- `EntryComments.tsx` / `form-comments.tsx` — entry comments; Mod+Alt+M field menu
- `CommentThreadsPopover.tsx` / `popover-placement.ts` — comment control, popover, its placement
- `field-comment-context.ts` — `useFieldCommentControl`: a `FieldLabel`'s own control
- `FieldWrapper.tsx` — provides that context, tracks hover and focus
- `InlineCommentThread.tsx` / `ThreadReplyControls.tsx` — a thread, and its Reply and Resolve

Media UI, in `editor/media/`:

- `MediaLibrary.tsx` / `MediaLibraryBody.tsx` — asset browser; `useAssetLibrary.ts` loads every page; admins pass `includeHidden`
- `AssetCard.tsx` / `AssetListRow.tsx` — one asset's tile or row
- `CropStep.tsx` — crop UI over `react-image-crop`
- `crop-availability.ts` — why Crop is off
- `editor-image-src.ts` — editor image preview srcs
- `crop-math.ts` — conversion between the crop library's box and normalized `CropRect`
- `upload-asset.ts` — shared presign, transport, finalize state machine behind every upload
- `useAssetUpload.ts` — React hook over that state machine
- `xhr-upload.ts` — raw XHR POST for presigned uploads, with progress
- `upload-constants.ts` — client-side upload UX caps; why duplicated in its header

Schema editor, in `editor/schema-editor/`: `CollectionEditor.tsx`, `EntryTypeEditor.tsx`,
`collection-draft.ts`, `index.ts`.

Permission manager, in `editor/permission-manager/`:

- `PermissionTree.tsx` / `PermissionEditor.tsx` / `PermissionLevelBadge.tsx` — the path-permission tree UI
- `GroupSelector.tsx` — group search and select, tagging options Internal or External
- `UserSelector.tsx` — user search and select
- `hooks/usePermissionTree.ts` / `hooks/useGroupsAndUsers.ts` — tree state and group/user data
- `types.ts` / `utils.ts` / `constants.tsx` / `index.tsx` — types, helpers and entry point

Group manager, in `editor/group-manager/`:

- `InternalGroupsTab.tsx` / `ExternalGroupsTab.tsx` — the two group sources
- `GroupCard.tsx` / `GroupForm.tsx` / `MemberList.tsx` — group display and editing
- `hooks/useGroupState.ts` / `hooks/useUserSearch.ts` / `hooks/useExternalGroupSearch.ts` — state and search
- `types.ts` / `index.tsx` — types, entry point

Admin UI, in `editor/admin/`, gated only by `Editor.tsx`:

- `SystemHealthPanel.tsx` — Overview, Tasks, Branches tabs over admin endpoints
- `UnpublishedAtMergeAlert.tsx` — branches merged unfinished
- `useSystemHealth.tsx` — loads on open, polls every 30 s, exposes the actions

Conflict notices (`FormRenderer`'s `conflictNotice`, `EntryNavCollection.conflictNotice`) come
from `currentBranch.conflictFiles` in `Editor.tsx`.

Design rationale: [ARCHITECTURE.md](ARCHITECTURE.md#editor-architecture).

### Preview URL Construction

**Location**: `packages/canopycms/src/editor/editor-utils.ts`

`buildPreviewSrc` and `buildPreviewRoute` state the URL rules in their comments. The bridge compares through `editor/preview-path.ts`'s `isSamePreviewPath`; why is in
[ARCHITECTURE.md](ARCHITECTURE.md#preview-path-identity).

### Preview Bridge

**Location**: `packages/canopycms/src/editor/preview-bridge.tsx` (protocol and host-page hooks,
exported via `canopycms/preview`) and `PreviewFrame.tsx` (editor side, via `canopycms/client`)

Message types: `canopycms:draft:update`, `canopycms:preview:focus`, `canopycms:preview:highlight`,
`canopycms:preview:marks`, `canopycms:preview:ready`, `canopycms:preview:error`, `canopycms:preview:navigate`, `canopycms:preview:reveal`.

- `PreviewFrame` — editor-side iframe wrapper: pins the preview origin, posts drafts and highlights, validates inbound messages
- `useCanopyPreview` — site-side hook: draft `data`, `highlightEnabled`, typed `fieldProps()`, `reportError()`
- `usePreviewData` / `usePreviewHighlight` / `usePreviewFocusEmitter` — site-side primitives it wraps
- `preview-error-boundary.tsx`'s `PreviewErrorBoundary`, `preview-body.tsx`'s `PreviewBody` / `usePreviewBody` — site-side handling of drafts that throw or do not parse
- `isTrustedEditorMessage` / `resolveMessageOrigin` — origin resolution and the inbound trust check

All site-side hooks accept an optional `{ editorOrigin }`. The trust model is in
[ARCHITECTURE.md](ARCHITECTURE.md#preview-bridge-trust-model).

## Git & Branch Management

**Location**: `packages/canopycms/src/`

- `git-manager.ts` — the `simple-git` wrapper: `cloneRepo` / `cloneWorkspace` (`CloneRepoOptions`), `resolveCloneRemoteUrl`, `setSparseCone`, `repoExistsAt`, `addAllExceptCanopyState()`, `listBaseFiles`, `mergeBaseWithBase`, `diffNameStatusAgainst`, `bareRemoteBranchesInside`, `detectBaseBranch`, `resolveWorkspaceBaseBranch`
- `branch-registry.ts` — branch tracking and listing over a generation-token snapshot cache, `getByKey`; quarantines a dir whose metadata will not load
- `branch-archive.ts` — `deletableByAge`: the one age-based deletion rule, client-safe
- `branch-delete.ts` — `deleteBranchWorkspace`: the one delete path (API, admin bulk, worker sweep)
- `branch-param.ts` — `resolveBranchParam` (the exact form first), `shortNameOf`
- `people-store.ts` — `.people/` seen markers and recent shares; see [docs/concurrency.md](docs/concurrency.md)
- `branch-metadata.ts` — `branch.json` persistence under layered concurrency; `baseBranch` immutable; `buildMergedBranchUpdate`, `buildInitialBranchMetadata`; `update` (a computed save), `recordEditor`, `markEditorsCommitted`, `recordBranchEditor`
- `base-update.ts` — dependency-free "Get latest changes" constants and `isBaseUpdatePending`; metadata `baseUpdateRequestedAt`, `lastBaseUpdate`
- `branch-metadata-file.ts` — schema-checked `branch.json` reads; a deliberate leaf module
- `branch-metadata-error.ts` — the corrupt-metadata error, node-free
- `branch-workspace.ts` — `BranchWorkspaceManager`: `provisionBranch` returns a `created` / `exists` `ProvisionOutcome`
- `branch-provisioning.ts` — crash-safe provisioning: stage, publish by rename, residue classification and quarantine, `sweepProvisioningLeftovers`; see [docs/concurrency.md](docs/concurrency.md)
- `branch-sparse.ts` — `sparseConeFor`: the content-root sparse cone for content-branch clones, recorded in `.sparse-cone.json`
- `schema-registry-record.ts` — `recordServedSchemaRegistry`: the serving editor's schema names in `.schema-registry.json`, for the worker's schema gate
- `branch-health.ts` — admin scan classifying every dir under a branches root healthy, corrupt-metadata or orphan
- `recovered-copies.ts` — `listRecoveredCopies`: what an interrupted sync's recovery found on disk
- `branch-schema-cache.ts` — per-branch schema caching, file-based, parse-memoized; `getSchema` returns `issues`; exports `SCHEMA_GENERATION_RESOURCE`, `SCHEMA_CACHE_FILE`; the cache lives in `.git/canopycms/` in a clone (`schemaCacheDir`)
- `settings-workspace.ts` — the settings branch workspace, with a rename guard before workspace initialization
- `settings-branch-utils.ts` — settings branch helpers
- `github-service.ts` — GitHub API integration: `createOrUpdatePullRequest`, `createCanopyOctokit`, `isRefAlreadyGoneError`, the rate-limit retry predicates
- `submission-attribution.ts` — sanitized editor identity, `describeEditors`: `Edited-by:` / `Co-authored-by:` commit trailers and the PR body's marker-delimited section
- `editor-url.ts` — the editor URL PR bodies link to, and its deep links
- `pr-comments.ts` — the PR body's comment and review blocks, re-rendered from disk

Key types: `BranchContext` (branch state plus `branchRoot` / `baseRoot`), `BranchMetadata`,
`BranchPaths`, `SyncStatus` (`synced`, `pending-sync`, `sync-failed`).

Branch storage (`.canopy-meta/branch.json`, `comments.json`; `branches.json` at the branches
root), the lifecycle and the protected-base-branch policy:
[ARCHITECTURE.md](ARCHITECTURE.md#branch-based-editing).

### Protected Base Branch

Enforced at five layers, all keyed off `getBranchProtection` (`authorization/protected-branch.ts`):

- API guards — `writableBranch` / `submittableBranch` return 403 before the handler runs
- Workflow permission — `canPerformWorkflowAction` drops the system-branch grant on the base branch
- Branch delete — `deleteBranchHandler` rejects deleting it, since it is the prod serving clone
- Branch listing — `BranchListItem` carries `isProtected` / `readOnly`, computed server-side per request
- Editor UI — `BranchManager.tsx` hides Submit and badges the branch; both headers disable Save and Submit

Why it is read-only in prod but editable in dev is in
[ARCHITECTURE.md](ARCHITECTURE.md#protected-base-branch).

### Operating Mode Module

**Location**: `packages/canopycms/src/operating-mode/` —
[AGENTS.md](packages/canopycms/src/operating-mode/AGENTS.md)

- `index.ts` — public API: `OperatingMode`, the strategy factories, and `resolveDeploymentName`
- `client-safe-strategy.ts` — `ProdClientSafeStrategy` and `DevClientSafeStrategy`, no Node imports
- `client-unsafe-strategy.ts` — `ProdStrategy` and `DevStrategy`, the full server-side strategies
- `client.ts` — the client-bundle entry point, client-safe exports only
- `deployment-name.ts` — `resolveDeploymentName`, the single resolution point for `deploymentName`
- `deployment-name-fixtures.ts` — the fixture pinning runtime and synth-time validity rules together
- `mode-env.ts` — the single resolution point for `mode`
- `editor-mode-check.ts` — editor/server mode agreement
- `types.ts` — `ClientSafeStrategy`, `ClientUnsafeStrategy`, `RemoteUrlConfig`

What each mode does, and the `deploymentName` precedence that namespaces the settings branch, are in
[ARCHITECTURE.md](ARCHITECTURE.md#operating-modes) and [Deployment Name
Resolution](ARCHITECTURE.md#deployment-name-resolution).

### GitHub Sync (Direct vs. Async)

**Location**: `packages/canopycms/src/api/github-sync.ts`

`syncSubmitPr()`, `syncConvertToDraft()` and `syncDeleteRemoteBranch()` pick the path: with a `githubService` they call GitHub
immediately; without one they enqueue a task for the worker; a submit marks the branch `syncStatus:
'pending-sync'`. See [ARCHITECTURE.md](ARCHITECTURE.md#task-queue-async-github-operations).

### Git Operations (Service Methods)

**Location**: `packages/canopycms/src/services.ts`

- `commitFiles()` — commit specific files, for admin changes to permissions and groups
- `submitBranch()` — the submit workflow: checkout, stamp new entries, status, commit all (with editor trailers), push; returns `changedPaths`, `editors`, `entryPaths` (for the PR's editor links) and `stamped` (`NothingToSubmitError` when empty)
- `commitToSettingsBranch()` — commit and push the settings branch (never a PR)
- `getSettingsBranchRoot()` — resolve the settings workspace root, ensuring it exists

Both git-operating methods call `git.ensureAuthor()` from the configured bot name and email, and
prefer the branch's recorded `context.branch.baseBranch` over the config value. Handlers pass
`context` and read paths off it directly.

## Path Utilities Module

**Location**: `packages/canopycms/src/paths/`

- `types.ts` — the branded types plus the `ROOT_COLLECTION_ID` sentinel
- `normalize.ts` — client-safe normalization: `createLogicalPath`, `createPhysicalPath`, the `unsafeAs*` casts
- `normalize-server.ts` — the server-only normalization needing `node:path`
- `validation.ts` — security validation: `parseLogicalPath`, `parsePhysicalPath`, `parseBranchName`, `parseBranchRef`, `exactBranchSegment` / `exactBranchName`, `parseContentId`, `parseSlug`
- `resolve.ts` — `resolveLogicalPath`
- `branch.ts` — branch workspace path resolution; imports `node:fs` and the mode strategies, so server-only
- `branch-name.ts` — dependency-free home of `sanitizeBranchName`, `RESERVED_SETTINGS_BRANCH_PREFIX`, `isSettingsBranchName`, `branchShortName`
- `index.ts` — the barrel; re-exports `branch.ts`, so not client-safe
- `test-utils.ts` — test-only casts `unsafeAsBranchName` and `unsafeAsSlug`, not exported from the barrel

**Client-bundle boundary**: import `sanitizeBranchName` from `branch-name.ts`, never the barrel or
`branch.ts`; `pnpm lint:bundle` enforces it — see
[DEVELOPING.md](DEVELOPING.md#client-bundle-boundary-check). How editors' branch names form,
and what keeps them clear of routes and settings branches, is in
[ARCHITECTURE.md](ARCHITECTURE.md#branch-names).

The branded types: `LogicalPath` (content-relative, no embedded IDs, used for every collection
path), `PhysicalPath` (filesystem paths that may carry embedded IDs), `BranchName`,
`SanitizedBranchName`, `ContentId` (12-character Base58), `Slug` (one lowercase path segment), and
`ROOT_COLLECTION_ID` (`'__rootcoll__'`, for the root content directory, which has no embedded ID).
See [ARCHITECTURE.md](ARCHITECTURE.md#why-branded-types-for-paths) and
[DEVELOPING.md](DEVELOPING.md#path-handling-with-branded-types) for the
parse-versus-create-versus-cast conventions.

### Zod Validators for API Boundaries

**Location**: `packages/canopycms/src/api/validators.ts`

- `branchNameSchema` → `BranchName`, git naming rules
- `logicalPathSchema` → `LogicalPath`, no traversal, not a physical path, 1,024 characters maximum, 255 per name
- `contentIdSchema` → `ContentId`, 12-character Base58
- `slugSchema` → `Slug`, lowercase and hyphens, 64 characters maximum
- `permissionPathSchema` → `PermissionPath`, no traversal, from the authorization module
- `queryBooleanSchema` — boolean GET query params, accepting `'true'` / `'false'` strings

`PermissionPath` is branded in `authorization/types.ts`, not in `paths/`. In production use
`permissionPathSchema` or `parsePermissionPath`; in tests use `unsafeAsPermissionPath` from
`authorization/test-utils.ts`.
`permissionRuleProblem` (`authorization/validation.ts`) checks new rules on save
(`api/permissions.ts`); `authorization/permissions/loader.ts` only logs stored rules it rejects.

## Validation Module

**Location**: `packages/canopycms/src/validation/` —
[AGENTS.md](packages/canopycms/src/validation/AGENTS.md)

- `field-traversal.ts` — schema-aware traversal of nested data: `traverseFields`, `findFieldsByType`, `collectReferenceIds`, the `onContainer` hook
- `entry-size.ts` — `entrySizeProblem`: the most values and depth a save accepts
- `entry-validator.ts` — `validateEntryData` (`{ required }` option), `findUnknownKeys` and `normalizeReferenceValues`, shared by the editor and the write boundary
- `reference-validator.ts` — reference field validation: ID format, existence, collection and entry-type constraints
- `entry-type-reference-validator.ts` — `validateReferenceEntryTypes`, checks a reference's `entryTypes` against the resolved schema
- `entry-link-validator.ts` — `validateEntryLinks`, warns on broken `entry:ID` links at save time
- `markdown-safety.ts` — `findMarkdownSafetyIssues`/`splitByStored`: refuse markdown/MDX that runs code
- `mdx-allowlist.ts` — `resolveMdxAllowlist` for `mdxAllow`; dependency-free
- `mdx-element-rules.ts` — `elementProblems`, what no element may carry, authored or plugin-made
- `mdx-node-policy.ts` — `nodeIssues`, MDX syntax and allowlist checks save and `mdx/` share
- `mdx-values.ts` — `programLiteral` and URL schemes, read without running code
- `mdx-limits.ts` — `assertReadable` before parsing, and size and depth limits after
- `mdx-syntax.ts` — `boundedMdxjs`, the MDX syntax save and `mdx/` parse with
- `deletion-checker.ts` — `findReferencingEntries`, the entries a delete would orphan
- `block-structural-keys.ts` — which keys of a block item are structure rather than content

## MDX Module

**Location**: `packages/canopycms/src/mdx/`

- `render-mdx.tsx` — `renderMdx`, `renderMdxAsync`, `requireMdx`
- `apply-policy.ts` — `refuseInMarkdown` before site plugins, `prepareHtml` after
- `tree.ts` — `TreeNode`, placeholder nodes

## Merge Module

**Location**: `packages/canopycms/src/merge/` —
[AGENTS.md](packages/canopycms/src/merge/AGENTS.md)

- `entry-merge.ts` — `mergeEntry`, `mergeCollectionMeta`
- `list-alignment.ts` — list item identity and order
- `text-merge.ts`, `diff3.ts` — line merge, over jsdiff
- `conflict-path.ts` — names a conflict as the drawer would
- `value-equality.ts` — `sameValue`, shared with the drawer

## Entry Links

Cross-cutting feature linking between entries with `entry:CONTENT_ID` in markdown bodies —
`[Link text](entry:vh2WdhwAFiSL)`, optionally with a `#section-heading` fragment.

- `src/entry-link-resolver.ts` — core: `resolveEntryUrl()`, `resolveEntryLinksInText()`, `extractEntryLinkIds()`
- `src/validation/entry-link-validator.ts` — `validateEntryLinks()`, warnings only, never blocks a save
- `src/config/types.ts` — the `entryLinkUrl?: EntryLinkUrlResolver` callback for custom URL mapping
- `src/content-reader.ts` — resolves links in the body at read time, default on
- `src/api/content.ts` — validates on write, folding broken-link warnings into `validationWarnings`
- `src/ai/generate.ts` — resolves links against the export set (`isLinkable`), so a link to an entry the export leaves out shows no URL
- `src/editor/hooks/useEntryLinkResolution.ts` — client-side resolution for preview data
- `src/editor/fields/entry-link/` — the MDXEditor toolbar button, picker modal and context

Missing IDs become `#` dead links, anchors are preserved, and code blocks are skipped. Exports are
in `server.ts` and `client.ts`. See
[ARCHITECTURE.md](ARCHITECTURE.md#entry-links-inline-content-links).

## Utility Module

**Location**: `packages/canopycms/src/utils/` — [AGENTS.md](packages/canopycms/src/utils/AGENTS.md)

`error.ts` is also a package subpath, `canopycms/utils/error`, for adopter and satellite use.

- `error.ts` — `getErrorMessage`, `isNodeError`, `isNotFoundError`, `isFileExistsError`, plus `sanitizeErrorMessage` and `redactCredentials`
- `debug.ts` — `createDebugLogger`
- `request-timing.ts` — per-request latency under `CANOPYCMS_DEBUG=true`: `runWithRequestTiming`, `timeRequestPhase`, one `[CanopyCMS:timing]` line
- `logger.ts` — process-scoped logger for worker and Lambda
- `format.ts` — content format helpers: `getFormatExtension`, `isDataOnlyFormat`
- `atomic-write.ts` — atomic writes via temp file plus rename, for NFS and EFS
- `content-serialize.ts` — `serializeYaml` / `serializeFrontmatter`, source-preserving writes; `serializeEntry` dispatches by format
- `calendar-day.ts` — `date` values
- `markdown-parse.ts` — `readMarkdownBody`, `parseMarkdownBody`, `UNREAD`: md/mdx body parser
- `markdown-body-splice.ts` — `preserveMarkdownSource`, its body half
- `markdown-restyle.ts` — `restyleMarkdown`: edited blocks to Prettier's markers, in place
- `yaml-source-splice.ts` — `spliceSource`, its YAML half
- `json-source-splice.ts` — `serializeJson`, the JSON half
- `yaml-parse.ts` — `parseYaml`, `parseYamlDocument`, `printYaml`, `stringifyYaml`: `yaml` in linear time
- `frontmatter.ts` — `parseFrontmatter`, gray-matter's split in linear time
- `body-field.ts` — `findBodyFieldName`, `isBody` validation (`findReservedBodyFieldName`), `linkOnlyReferenceData`
- `title-field.ts` — `isTitle` flag utilities: `resolveEntryTitle`, `titleFieldPath` / `withTitleAtPath`, `findInvalidTitleFields`, `findTitleFieldsInLists`
- `entry-url.ts` — `computeEntryUrl` (collection plus slug to URL) and `isIndexSlug`
- `typed-filename.ts` — `parseTypedFilename`, the `{type}.{slug}.{id}.{ext}` grammar
- `flatten-group-fields.ts` — `flattenGroupFields`, flattens inline groups
- `git.ts` — `detectHeadBranch`, `readHeadBranch`, `resolveBaseBranch`, `isNonFastForwardRejection`, `workflowPushRefusalFile`, `isRebaseInProgress`, `readHeadCommitFromFiles`, `CANOPY_META_DIR`, `isCanopyInternalPath`, `stageAllExceptCanopyState`
- `git-client.ts` — `createGit`, `createGitIn`, `gitChildEnv`, `gitNetworkChildEnv`, `isGitKilled`
- `base-branch.ts` — `baseBranchOf`, resolved base branch; prod throws `BaseBranchUnresolvedError`
- `fs.ts` — `filePathExists`
- `contained-file.ts` — `readContainedFile`, `openRegularFile`, `isUnlinkedWithin`, `assertUnlinkedState`
- `sync-marker.ts` — `isTreeMidSync`, `readSyncMarker`: the update a killed worker was making
- `sibling-file.ts` — `readEntrySibling`, `readRegularFile`, `SiblingFileError`
- `sanitize-href.ts` — `sanitizeHref` for content, `isHttpUrlOrSameOriginPath` for config, `neutralizeImplicitOffOrigin`
- `editor-path.ts` — `isEditorPath`
- `request-lists.ts` — `stringListSchema`, `MAX_REQUEST_LIST_ITEMS`
- `url-prefix.ts` — `joinUrlPrefix`, the single render-time prefix join, plus `isAbsoluteUrl`, `stripTrailingSlashes`, `withTrailingSlash`, `matchTrailingSlash` and `readTrailingSlashEnv` (`CANOPY_TRAILING_SLASH` at build time)
- `async-mutex.ts` — `withLock` / `withLocks`, the FIFO per-key in-process mutex
- `occ-json-write.ts` — `writeOccJsonFile`, `withOccRetry`, `withOccFileLock`, the OCC JSON write layer
- `provisioning-lock.ts` — `acquireProvisioningLock` (patient), `tryAcquireProvisioningLock` (zero-retry), `acquireProvisioningLockWithin` (bounded wait); `branchProvisioningLockName`; `guardOnCompromised`; `lockMarker`
- `provision-log.ts` — `ProvisionLog`: per-step start/done timing lines for one workspace provisioning, never behind `CANOPYCMS_DEBUG`
- `content-write-lock.ts` — tree writes versus worker rebase: `withContentWriteLock`, `tryAcquireContentWriteLock`, `ContentWriteLease`, `heldContentWriteLease`, `ContentWriteLockBusyError.outcome`

The lock layers, the OCC guarantee boundary and the per-call resolve cache are in
[docs/concurrency.md](docs/concurrency.md). The one-prefix-join rule is in
[ARCHITECTURE.md](ARCHITECTURE.md#one-prefix-join-shared); the error-handling and atomic-write
patterns are in [DEVELOPING.md](DEVELOPING.md#error-handling).

## AI Module

**Location**: `packages/canopycms/src/ai/` — [AGENTS.md](packages/canopycms/src/ai/AGENTS.md).
Read-only content serving; needs neither auth nor the editor API.

- `handler.ts` — `createAIContentHandler()`, the GET handler for AI-ready content
- `generate.ts` — `generateAIContent()` and the traversal-guarded `ctx.readSibling`
- `json-to-markdown.ts` — schema-driven entry-to-markdown conversion, Prettier-stable output
- `references.ts` — resolving, masking and linking references
- `transform-components.ts` — `applyComponentTransforms` / `parseComponentProps`, JSX to clean markdown
- `to-plain-text.ts` — `toPlainText`, markup-free prose for a search index; keeps a paired component's children
- `strip-mdx.ts` — `stripMdxImports`, removes import and export statements from MDX bodies
- `resolve-branch.ts` — `resolveBranchRoot()`, the AI handler's branch root
- `types.ts` — `AIContentConfig`, `AIEntryMeta`, `AIReferenceValue`, transform hook and manifest types
- `index.ts` — module exports

Transform hooks on `AIContentConfig`, all keyed by entry type: `fieldTransforms`,
`componentTransforms`, `bodyTransforms` (MD and MDX only), and `entryTransforms`, which runs per
entry for every format and appends its returned markdown after the body and fields. Caching and
`Cache-Control` are set in `handler.ts`. Adopter configuration is in
[README.md](README.md#ai-content-configuration); design detail in
[ARCHITECTURE.md](ARCHITECTURE.md#ai-content-generation).

Static generation lives in `packages/canopycms/src/build/` —
[AGENTS.md](packages/canopycms/src/build/AGENTS.md):

- `generate-ai-content.ts` — `generateAIContentFiles()`, writes AI content, pruning a previous run's output
- `asset-refs.ts` — `collectAssetRefs()` / `readAssetRefsFile`, a build's asset URLs
- `inline-flight.ts` — `extractInlineFlight()`, rejoins a page's split RSC payload
- `index.ts` — module exports

## HTTP Module

**Location**: `packages/canopycms/src/http/`

- `types.ts` — `CanopyRequest` and `CanopyResponse`
- `router.ts` — route matching and dispatch over `buildCanopyRoutes()`
- `handler.ts` — the request handler factory; answers anonymous callers `unauthenticatedStatus` before base-branch provisioning
- `worker-not-ready.ts` — `workerNotReadyResponse`: the 503 for worker-not-ready or failed, provisioning-busy and `SchemaUnavailableError`
- `index.ts` — module exports

## Test Utilities

**Location**: `packages/canopycms/src/test-utils/`

`canopycms/test-utils` is a workspace-internal subpath: present in the dev `exports` map so
satellite packages can import it, and deliberately absent from `publishConfig.exports`, since the
sources import `vitest` at module scope. See
[ARCHITECTURE.md](ARCHITECTURE.md#package-architecture); `scripts/check-esm-imports.mjs` enforces
the split.

- `api-test-helpers.ts` — mock factories: `createMockBranchContext`, `createMockUser`, `createMockServices`, `createMockApiContext`, `createMockSettingsMutation`
- `console-spy.ts` — `mockConsole()` plus the `toHaveLogged` / `toHaveWarned` / `toHaveErrored` matchers
- `git-helpers.ts` — `initTestRepo()`, a git repo with the CanopyCMS marker and user config; `pathWithGitFailingOnce()`
- `https-git-server.ts` — `startHttpsGitServer()`
- `worker-gateway.ts` — `useLocalGitHubGateway()`, `fixtureCredential()`
- `render-errors.ts` — `silenceReportedRenderErrors()`
- `branch-wire.ts` — `listedBranchPath()`, `plainBranchPath()`

## Example App

**Location**: `apps/example1/`

Adopter touchpoints, kept minimal:

1. `canopycms.config.ts` — configuration and content root
2. `app/api/canopycms/[...canopycms]/route.ts` — the catch-all API handler
3. `app/edit/page.tsx` — the editor component embedding
4. `app/lib/canopy.ts` — the site's `createNextCanopy` functions
5. `app/schemas.ts` — entry schema definitions
6. `app/ai/config.ts` and `app/ai/[...path]/route.ts` — AI content config and endpoint
7. `middleware.ts` — a copy of the scaffold's passthrough; `clerkMiddleware` is a commented opt-in
8. `next.config.mjs` — `withCanopy` from `canopycms-next/config`

Content lives under `apps/example1/content/`. `pnpm reset-sim` removes `.canopy-dev/`, the local dev
workspaces and simulated remote. See [apps/example1/AGENTS.md](apps/example1/AGENTS.md) and
[README.md](README.md#adopter-touchpoints-summary).

## Test Organization

- Unit tests — co-located in `__tests__/` (or `__test__/`) beside each module
- Integration tests — `packages/canopycms/src/__integration__/`
- Test utilities — `packages/canopycms/src/test-utils/`
- End-to-end tests — Playwright against `apps/test-app/`
- `apps/dual-build-fixture/dual-build.test.ts` — two real `next build`s plus a `next start` smoke check
- `packages/canopycms/src/build-mode-reads.integration.test.ts` — asserts zero `simple-git` calls at build time
- `packages/canopycms/src/cli/bump-version.test.ts` — drives `scripts/bump-version.mjs` as a subprocess
- `packages/canopycms/src/cli/github-app-permission-drift.test.ts` — compares observed GitHub calls against `CANOPY_APP_PERMISSIONS`, both directions
- `packages/canopycms-cdk/src/scaffold-synth.test.ts` — runs the real scaffold generator, then synthesizes and type-checks its output

Every one of these patterns, and how to run them, is in [DEVELOPING.md](DEVELOPING.md#testing).
