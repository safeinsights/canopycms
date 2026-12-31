# Deploying CanopyCMS to AWS

This guide deploys CanopyCMS on AWS as Lambda + EFS + EC2 Worker, an architecture that costs ~$5-9/month and suits low-traffic CMS editing. It describes the published `canopycms-cdk` constructs; [ARCHITECTURE.md](../ARCHITECTURE.md#deployment-architecture) covers why the topology is shaped this way.

## Architecture Overview

```
Editor browser
    │
    ▼
CloudFront (cms.docs.example.org)
    │
    ▼
Lambda (VPC, no internet)               EC2 (t4g.nano): worker + GitHub gateway
    │                                        │
    ├── JWT verification (networkless)       ├── git push/pull ↔ GitHub
    ├── User metadata (EFS cache)            ├── GitHub API (PRs)
    ├── Git ops (local file:// URL)          ├── Refresh auth cache → EFS
    ├── Content read/write (EFS)             ├── Rebase branches
    └── Queue async tasks → EFS              └── Process task queue
            │                                        │
            └────────── EFS (shared) ────────────────┘
```

**Why this architecture?**

- **No NAT Gateway** — Lambda has no internet access, saving ~$32/month
- **Secrets stay in the GitHub gateway** — Lambda only has public keys and config, the worker
  beside the gateway has none, and the gateway's git uses the GitHub credential only in a repository on
  the instance's own disk, so no token is ever written to EFS
  ([The worker instance](#the-worker-instance))
- **Same app, two builds** — The adopter's Next.js app builds as both a static export (public site) and a standalone server (CMS Lambda)

## Prerequisites

- AWS account with CDK bootstrapped
- GitHub repo with your site content
- Clerk account (or plan to use dev auth for testing)
- Node.js 22.12+ (the published packages' `engines` floor)
- A `next` version within `canopycms-next`'s peer dependency range (see [README Requirements](../README.md#requirements))

## Step 1: Add CanopyCMS to Your App

Run the bootstrapping script in your Next.js app:

```bash
npx canopycms init
```

The [README](../README.md#what-it-creates) lists what this creates. Choose Clerk and dual-build for the deployment below.

**Customize `app/schemas.ts`** to match your content structure. Each collection's `.collection.json` file references an entry schema by name.

### Dual Build Support

Your `next.config.ts` needs to support two build modes, which `withCanopy()`'s `build` option switches:

```typescript
import { withCanopy } from 'canopycms-next/config'

export default withCanopy(
  {}, // your Next.js config
  { build: process.env.CANOPY_BUILD, editorAssetPrefix: '/edit-assets' },
)
```

- `CANOPY_BUILD=static npm run build` → static export for S3 (public site)
- `CANOPY_BUILD=cms npm run build` → standalone server for Lambda (CMS)

`editorAssetPrefix` is for a [distribution you already own](#serving-the-editor-from-a-distribution-you-already-own); leave it out when the editor has a hostname of its own.

**sharp in the standalone image.** For the CMS build, `withCanopy()` also adds sharp's libvips shared library to Next's file tracing. Next can miss that library for sharp 0.35 ([vercel/next.js#97973](https://github.com/vercel/next.js/issues/97973)). An image built without it fails to load sharp at runtime with `ERR_DLOPEN_FAILED`. The include fixes Turbopack builds, Next 16's default. It does not fix a webpack build (Next 13 to 15, or `next build --webpack`): on Next 15.5.21 with pnpm, Next bundles sharp's JavaScript into a server chunk, so image transforms fail with or without the include. Other Next versions, Next 16's `--webpack` and npm installs have not been checked (safeinsights/canopycms#891).

If you don't use `withCanopy()`, or your standalone build prints `CanopyCMS: could not add sharp's libvips…`, add the directory yourself. Paths are relative to the Next.js project directory. With pnpm:

```typescript
export default {
  output: 'standalone',
  outputFileTracingIncludes: {
    '/**': ['node_modules/.pnpm/@img+sharp-libvips-*/node_modules/@img/*/lib/**/*'],
  },
}
```

- **npm.** npm's hoisted layout puts the same directory at `node_modules/@img/sharp-libvips-*/lib`.
- **Monorepo.** Prefix the glob with the path from the app to the directory that holds `node_modules`, e.g. `../../`. That directory must be inside Next's tracing root: `outputFileTracingRoot`, or the lockfile directory Next infers.
- **Next 13 or 14.** Nest `outputFileTracingIncludes` under `experimental`. These versions build with webpack, so read the note above first.

For a content route shared by both builds (e.g. `app/[slug]/`, or a fixed page like the home route), don't use a single `page.tsx`: `output: 'export'` requires `dynamicParams = false`, but on the CMS Lambda that makes an unknown slug throw Next's internal `NoFallbackError` (a 500) before your page's `notFound()` runs — and Next statically parses route-segment config, so the value can't be a conditional expression. The CMS build also must not prerender content pages: a build-time prerender serves build-time content to anonymous visitors (bypassing runtime path ACLs), and rendering a not-prerendered slug as on-demand static generation makes the request-scoped read throw `DYNAMIC_SERVER_USAGE` (also a 500). Split the page instead:

```tsx
// app/[slug]/slug-page.tsx — shared implementation
// app/[slug]/page.static.tsx — static export build:
//   re-exports default + generateStaticParams, plus `dynamicParams = false`
// app/[slug]/page.server.tsx — CMS build: re-exports default only,
//   plus `export const dynamic = 'force-dynamic'` (no generateStaticParams)
```

`withCanopy()` picks the matching variant per build (see [README Dual-Build Sites](../README.md#dual-build-sites-static-export--cms-server) for the full example).

Anonymous/public read on the CMS Lambda also needs `defaultPathAccess: { read: 'allow' }` in `canopycms.config.ts` (see [README Permission Model](../README.md#permission-model)); without it, forbidden reads render a 404 instead of a 500, but genuinely public content still needs the explicit allow.

**Where a Clerk (or any auth SDK) provider goes.** A dual-build site cannot mount `<ClerkProvider>` in the app's root layout: both builds share it, so importing `@clerk/nextjs` there reaches the static export, and `ClerkProvider` contains React Server Actions, which `output: 'export'` rejects outright (`next build` fails with "Server Actions are not supported with static export"). Put the provider in a layout scoped to the editor subtree instead, named under the CMS-only extension, e.g. `app/edit/layout.server.tsx`. This works because `withCanopy()`'s `pageExtensions` handling is **additive, not subtractive**: `staticBuild: true` adds `static.ts`/`static.tsx` to `pageExtensions` _instead of_ `server.ts`/`server.tsx` — nothing is removed from a shared list, the two build flavors just add different extensions on top of Next's defaults. Next's app-dir loader resolves every special file (`layout`, `page`, `route`, `loading`, `error`, …) through that same `pageExtensions`-derived resolver, with no special case for `layout` — so a `layout.server.tsx` is picked up as a real layout, scoped to its subtree, exactly like `page.server.tsx` is picked up as a page, whenever `server.tsx` is present, and is invisible whenever it isn't. `apps/dual-build-fixture` enforces both halves of this in CI (`dual-build.test.ts`): the CMS build's compiled `/edit` output must reference `@clerk/nextjs`, and the static build's output must not contain a single byte of it — so this is a guarantee the build enforces, not just advice you have to trust.

**One image for every Clerk tier.** `<ClerkProvider>` takes an explicit `publishableKey` prop, and `@clerk/nextjs` prefers it over `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, so the editor layout can read the key from a plain run-time variable instead of baking it into the image. `canopycms init --auth clerk --dual-build` writes this file:

```tsx
// app/edit/layout.server.tsx
import type { ReactNode } from 'react'
import { ClerkProvider } from '@clerk/nextjs'

// Render per request. Without this, Next prerenders /edit at `next build`
// and bakes in whatever the variable held then.
export const dynamic = 'force-dynamic'

export default function EditLayout({ children }: { children: ReactNode }) {
  const publishableKey =
    process.env.CLERK_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY

  // `next dev` loads this file too, with dev auth and no key, where ClerkProvider throws.
  if (!publishableKey) return <>{children}</>

  return (
    <ClerkProvider publishableKey={publishableKey} afterSignOutUrl="/edit">
      {children}
    </ClerkProvider>
  )
}
```

`afterSignOutUrl` returns a signed-out editor to the editor's own sign-in; Clerk's default is `/`, the public site.

The `dynamic` export has to be in the layout. The scaffolded edit page is a `'use client'` module, and a `dynamic` export from a `'use client'` page didn't stop the prerender when measured on Next 15.5. Two more things make the image tier-independent:

- **No `clerkMiddleware`.** Keep the passthrough `middleware.ts` that `canopycms init` generates. `clerkMiddleware` reads the build-time key rather than the provider's prop, and it needs `CLERK_SECRET_KEY` on the Lambda (see [Security Model](#security-model)). CanopyCMS doesn't depend on it: `createNextCanopyContext` wraps the Clerk plugin in `CachingAuthPlugin`, which verifies each request's token (an `Authorization` bearer or the `__session` cookie) with `CLERK_JWT_KEY` alone. What you give up is having signed-out requests turned away before they reach the app: a signed-out visitor to `/edit` gets the editor's own sign-in screen instead (Clerk's `<SignIn>`, which `useClerkAuthConfig()` supplies), and a session that lapses mid-edit brings it back over the open editor.
- **Per-tier values in the Lambda's `environment`.** Pass the publishable-key variable to `CanopyCmsService` alongside `CLERK_JWT_KEY`; both are public. The `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` build arg then no longer decides which Clerk instance the editor uses. Other `NEXT_PUBLIC_CLERK_*` settings are inlined at build the same way, and the common ones (`signInUrl`, `proxyUrl`, `domain`) have matching provider props.

This is a supported shape that nobody has yet run against a real Clerk instance: what CanopyCMS does with the token is read from its source, and the fixture uses a fake key. On a first live deploy, check sign-in from `/edit`, a save, and an editor request after the tab has sat idle longer than a Clerk session token lives. Without the middleware nothing on the server refreshes `__session`, and nothing needs to: Clerk's browser SDK refreshes it itself: it checks every few seconds and on tab focus, and mints a fresh token shortly before the old one expires (read from `@clerk/clerk-js` 6.36.0, which loads from Clerk's CDN). A request that still lands with an expired token is rejected by `verifyTokenOnly()`, and the editor overlays sign-in rather than failing silently.

### Preview Support

A static export cannot render the branch being edited, so preview through the CMS-only route in [README Live Preview](../README.md#live-preview).

On a hostname shared with the public site, pass the same path to `CanopyCmsService.attachTo` as `previewPrefix` ([below](#serving-the-editor-from-a-distribution-you-already-own)). Its headers policy sends the `frame-ancestors 'self'` the route needs; don't add `X-Frame-Options: DENY`.

## Step 2: Generate AWS Deployment Artifacts

```bash
npx canopycms init-deploy aws
```

This creates:

- `Dockerfile.cms` — Lambda Web Adapter image
- `.dockerignore` — keeps `.env*`, `.pem` files and `infrastructure/` out of the build context
- `.github/workflows/deploy-cms.yml` — CI/CD workflow
- `cdk.json` — CDK app configuration; `cdk deploy` resolves the app through this
- `infrastructure/bin/app.ts` — CDK app entry point
- `infrastructure/lib/cms-stack.ts` — the stack itself, yours to edit
- `infrastructure/tsconfig.json` — compiler settings for type-checking the CDK app

The install and build commands in `Dockerfile.cms` and the workflow are written
for the package manager the command detects (npm, pnpm, or Yarn — from your
`packageManager` field, else your lockfile). For pnpm the image's install also
gets `pnpm-workspace.yaml`, where pnpm 11 keeps its `allowBuilds` decisions. The
deploy trigger branch comes from `origin/HEAD`, and the worker's repo from your
`origin` remote.

`init-deploy aws` never overwrites a file you already have without asking, and
`--non-interactive` skips them — re-run it with `--force` to replace them. The one existing file it edits is `tsconfig.json`: it
adds `infrastructure` to `exclude`, because the CDK app imports `aws-cdk-lib`
and your app's own `next build` would otherwise type-check it. A `tsconfig.json`
with comments, or one that inherits `exclude` through `extends` with no list of
its own, is left alone, and the command asks you to make that edit. It asks the
same when there is no `tsconfig.json`.

The CDK app is type-checked separately, with `infrastructure/tsconfig.json`.
`cdk.json` runs the app through tsx, which does not check types, so without that
check a misspelled `CanopyCmsService` prop is dropped silently and the deploy
uses the prop's default. The generated workflow runs
`tsc --noEmit -p infrastructure` before deploying; run it yourself after editing
the stack. `infrastructure/tsconfig.json` extends your `tsconfig.json`, so that
check fails until the project has one.

## Step 3: Test Locally in Dev Mode

Before deploying, test the full workflow locally:

```bash
# canopycms.config.ts says mode: 'dev' -- that is the value to keep (see
# "Operating mode" below); a deployment overrides it at run time.
npm run dev

# In another terminal, initialize the auth cache:
npx canopycms worker run-once

# Visit http://localhost:3000/edit
```

In dev mode, CanopyCMS:

- Creates a local bare repo at `.canopy-dev/remote.git`
- Uses `CachingAuthPlugin` with file-based cache (same code path as prod)
- Queues PR tasks to `.canopy-dev/.tasks/` (processed by `run-once`)

## Operating mode

CanopyCMS's `mode` decides where the workspace lives and how auth is enforced.
The deployed CMS must run in **`prod`** mode; dev mode resolves its workspace to
`<cwd>/.canopy-dev`, and Lambda's filesystem is read-only outside `/tmp`, so the
first write fails with `EROFS`.

**Leave `mode: 'dev'` in `canopycms.config.ts` anyway.** That one file is loaded
by three different things — `next dev` locally, `next build` inside the
deployment image, and the deployed server. `next dev` needs dev. `next build`
reads the working tree in either mode, so it needs nothing from prod, and a
`mode: 'prod'` literal would only hold the image build to prod-mode checks it
has no reason to meet: `gitBotAuthorName`/`gitBotAuthorEmail`, and an auth
plugin that verifies credentials.

The deployed value therefore comes from the environment, in two halves:

| Where                        | Variable                       | Set by                                               | Why it can't be the other one                                                                          |
| ---------------------------- | ------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Server (Lambda), at run time | `CANOPY_MODE=prod`             | `CanopyCmsService` — automatic, nothing to configure | Must be absent during `next build`, so it cannot be baked into the image                               |
| Browser (editor bundle)      | `NEXT_PUBLIC_CANOPY_MODE=prod` | the generated stack, as a Docker **build arg**       | The editor page imports `canopycms.config.ts` directly, so its copy of `mode` is inlined at build time |

Both are resolved by `resolveOperatingMode`
(`packages/canopycms/src/operating-mode/mode-env.ts`), which runs inside
config validation — so `defineCanopyConfig` and `composeCanopyConfig` both get
it — wins over the config literal, and **throws** on any value
other than `prod`/`dev` rather than falling back — a typo like
`CANOPY_MODE=production` would otherwise deploy dev auth semantics silently.

Both are wired up by `canopycms init-deploy aws`; you only need this section if
you hand-edit the stack or the Dockerfile, or build the image some other way:

- `environment: { CANOPY_MODE: ... }` on `CanopyCmsService` accepts only
  `'prod'`, and rejects anything else at synth.
- **Set `NEXT_PUBLIC_CANOPY_MODE=prod` as a constant in the image's build
  stage**: an `ENV` line in your own Dockerfile. The generated one defaults
  to `prod` and fails its build on any value but `prod` or `dev`. Every
  deployed tier runs `prod`, so one image still serves them all, and the
  build's own content reads stay in dev mode, because `resolveOperatingMode`
  reads this variable only where `window` exists. Expect one browser console
  warning per editor page load,
  `CanopyCMS: NEXT_PUBLIC_CANOPY_MODE="prod" overrides config.mode="dev"`; that
  is the override working.
- **Without it, the browser resolves `dev`,** and the scaffolded edit page
  (`edit-page.tsx.template`) would select dev auth against a server that
  accepts only Clerk tokens. The server refuses that editor before sign-in and
  logs it once; the editor shows a blocking screen naming this variable.
  Locally, set both variables or neither: `next dev` with only
  `NEXT_PUBLIC_CANOPY_MODE=prod` is stopped the same way.
- **Don't compute `mode` in `canopycms.config.ts` from either variable.** Not
  from `NEXT_PUBLIC_CANOPY_MODE`: it is set while `next build` runs, and
  Next.js inlines `NEXT_PUBLIC_*` into server bundles too, so the build would
  resolve `prod` and meet the prod-mode checks the `dev` literal keeps out of
  it (see [Operating mode](#operating-mode)). Not from `CANOPY_MODE` either
  (`process.env.CANOPY_MODE === 'prod' ? 'prod' : 'dev'`): Next.js doesn't
  inline it into the browser bundle, so that literal is always `dev` there,
  while server code on the Lambda gets `prod`. Only `NEXT_PUBLIC_CANOPY_MODE`
  makes the browser `prod`; without it the editor shows the mode-mismatch
  screen.

## Step 4: CDK Stack

Step 2 scaffolded the CDK app. Install what it needs to run:

```bash
npm install --save-dev canopycms canopycms-cdk aws-cdk-lib constructs tsx aws-cdk
```

All six are load-bearing: `cdk.json` runs
`node --import tsx infrastructure/bin/app.ts`, which imports `canopycms-cdk`,
`aws-cdk-lib` and `constructs` — and `canopycms-cdk` itself peer-depends on
`canopycms` (its worker re-export) — and pinning `aws-cdk` keeps the deploying
CLI version reproducible instead of whatever `npx` fetches that day. The
generated workflow checks for them before deploying, so a missing one fails
with a named error rather than an `ERR_MODULE_NOT_FOUND` several minutes into
`cdk deploy`.

### What to fill in

`infrastructure/bin/app.ts` reads its configuration from the environment so the
same file works locally and in CI. The generated file marks each one; the ones
without a default refuse to synth when unset, deliberately — every one of them
has a silent-failure mode that is far more expensive to diagnose after a
successful deploy.

| Variable                                     | Required | Notes                                                                                                                                                                                               |
| -------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN_SECRET_ARN`                    | yes\*    | **Full** ARN including the six-character suffix — it goes verbatim into the instance role's IAM policy, so a name-based ARN silently never matches and the GitHub gateway gets AccessDenied at boot |
| `CLERK_SECRET_KEY_SECRET_ARN`                | yes      | Full ARN, same reason                                                                                                                                                                               |
| `GITHUB_TOKEN_SECRET_JSON_FIELD`             | no       | Set only if that secret holds a JSON document rather than the bare token; names the key to read out of it. See [JSON secret documents](#json-secret-documents)                                      |
| `CLERK_SECRET_KEY_SECRET_JSON_FIELD`         | no       | Same, for the Clerk secret                                                                                                                                                                          |
| `GITHUB_APP_ID`                              | no       | GitHub App authentication instead of a token — see [Authenticating as a GitHub App](#authenticating-as-a-github-app). Set all three App variables or none                                           |
| `GITHUB_APP_INSTALLATION_ID`                 | no       | The App's installation on _this_ repository, not the App ID                                                                                                                                         |
| `GITHUB_APP_PRIVATE_KEY_SECRET_ARN`          | no       | Full ARN of the secret holding the App's PEM. ARN-only: the key is multi-line and never reaches the worker as a plain value                                                                         |
| `GITHUB_APP_PRIVATE_KEY_SECRET_JSON_FIELD`   | no       | Set only if that secret holds a JSON document rather than the bare PEM                                                                                                                              |
| `CLERK_JWT_KEY`                              | yes      | Clerk's public JWKS PEM. Unset, Clerk falls back to a network JWKS fetch and the no-internet Lambda hangs at sign-in                                                                                |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`          | no       | Deploys fine when empty and ships an editor that cannot sign in                                                                                                                                     |
| `CANOPY_BOOTSTRAP_ADMIN_IDS`                 | no       | Comma-separated Clerk user IDs granted admin on first boot                                                                                                                                          |
| `CANOPYCMS_DEPLOYMENT_NAME`                  | no       | Defaults to `prod`. Two stacks sharing one GitHub repo **must** differ — see [Two deployments, one repository](#two-deployments-one-repository)                                                     |
| `CMS_DOMAIN_NAME` / `CMS_HOSTED_ZONE_DOMAIN` | no       | Set both to add CloudFront + Route53; leave unset to use the Lambda Function URL directly                                                                                                           |

\* Required unless you set the `GITHUB_APP_*` variables instead. A personal
access token is the default; exactly one of the two credentials must be
configured, and setting both is refused at synth.

Then edit `infrastructure/lib/cms-stack.ts` for anything beyond that — memory
and concurrency, `AssetSupport` for media (a commented block in the generated
file: uncomment it and pass `assetSupport` to `CanopyCmsDistribution`, which
attaches its behaviors in the only safe order), or a distribution you already own.

`githubOwner` / `githubRepo` in `infrastructure/bin/app.ts` are prefilled from
your `origin` remote. Check them: they decide which repository the worker
pushes branches and opens PRs against.

### Why `cdk.json`'s `context` is empty

This scaffold pins none of the feature flags `cdk init` would: the
`canopycms-cdk` constructs are tested under aws-cdk-lib's own defaults. Add flags
if you need them; a CDKv1-only flag is rejected at synth (`UnsupportedFeatureFlag`).

### CloudFront in front of the Function URL

The CMS Lambda's Function URL is fronted by CloudFront for a stable custom domain and
TLS. Two things to know:

- **The origin-read timeout must match the Lambda's.** CloudFront's default is 30
  seconds, so a longer request (a first-touch branch provision clones onto EFS inside
  it) gets a 504 at the edge while the Lambda finishes. Both default to one
  constant; pass `CanopyCmsService.timeout` as `originReadTimeout` when you override
  it. Synth refuses over 120 seconds, CloudFront's default quota; the editor's
  135-second request deadline sits just above, so a raised quota does not lift it.
- **Extra behaviors keep your ordering.** CloudFront matches path patterns in order,
  so `additionalBehaviors` keeps the order you listed, overrides included. That is how
  `AssetSupport`'s behaviors join the generated distribution.

Both `CanopyCmsDistribution` and `attachTo` (below) give the Lambda's behaviors a
response headers policy: `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`
(no other site can frame the editor; its preview iframe is same-origin),
`X-Content-Type-Options: nosniff`, HSTS and `X-Robots-Tag: noindex`. The framing
headers and HSTS yield to your app's own. No `Cross-Origin-Opener-Policy`, which can
break popup OAuth sign-in.

### The CMS Lambda's concurrency cap

`reservedConcurrency` (default 50) caps everything the CMS Lambda serves, including the
editor's chunks until CloudFront caches them. CloudFront caches per regional edge cache, so
after a deploy the first editor load behind each requests every chunk together; one over the
cap gets a `429` and the editor fails with `ChunkLoadError`. Synth warns below 20. Free while
idle, the cap plus every other reservation must fit within the account limit minus 100.

### Serving the editor from a distribution you already own

Attach the editor rather than wiring the Function URL by hand:

```ts
cmsService.attachTo(siteDistribution, {
  editorAssetPrefix: '/edit-assets',
  previewPrefix: '/preview', // static-export sites
})
assetSupport.attachTo(siteDistribution) // if you use AssetSupport
```

It appends `/edit`, `/edit/*` and `/api/canopycms/*` (not `/edit*`, which matches
`/editorial`), plus `/preview` and `/preview/*` for `previewPrefix`, configured like
`CanopyCmsDistribution`'s default behavior. `behaviorOverrides` applies to these; a
`viewerRequestFunction` replaces the
`x-forwarded-host` function and must set that header itself. Synth fails if an
earlier behavior matches an editor route.

Pass the same `editorAssetPrefix` to [`withCanopy()`](#dual-build-support). Without it the
editor loads its chunks from `/_next/static/*`, which the site serves, and they 404; with it,
`attachTo` routes `/edit-assets/*` to the Lambda with a year-long cache.

**Custom error responses** are distribution-wide, so a site's "404 → `/404.html`" also
replaces the API's JSON errors and the editor reports "Unexpected response from
server". `attachTo` warns about them at synth; a site that needs them should give the
editor its own `CanopyCmsDistribution`.

**No HTTP Basic auth on editor routes.** Keep `/edit`, `/edit/*`, `/api/canopycms/*`
and the asset prefix out of any Basic-auth gate; Clerk authenticates them. The cost is
that the tier's published assets are readable without the site's password. If the
site's pages stay behind Basic on that origin, also set `unauthenticatedStatus: 419`:
on a 401 from the API, Chrome drops a root-cached Basic credential.

### Media: the public image path

`AssetSupport` serves `/assets/*` and `/assets/t/*` from the bucket and computes nothing, so
a build's derivatives must exist before release:

```sh
canopycms collect-asset-refs out/   # after the build, before your manifest step
canopycms materialize-assets --refs out/canopy-asset-refs.json
```

Anything not materialized is a 403; materialized derivatives are kept forever. `replicaBucket`
adds a replica both behaviors fail over to on a 5xx; its policy must allow this distribution,
and replication must cover `assets/`.

`enforceCreateOnlyWrites: true` denies writes lacking `If-None-Match` under `assets/`,
`asset-originals/` and `asset-meta/`; deploy the CMS and any transform Lambda on a create-only
release first. For a bucket you pass in, add it where it is defined (an imported bucket ignores
`addToResourcePolicy`). Replication (`s3:ReplicateObject`) is unaffected:

```typescript
bucket.addToResourcePolicy(
  new iam.PolicyStatement({
    effect: iam.Effect.DENY,
    principals: [new iam.StarPrincipal()],
    actions: ['s3:PutObject'],
    resources: ['assets', 'asset-originals', 'asset-meta'].map((p) =>
      bucket.arnForObjects(`${p}/*`),
    ),
    conditions: { Null: { 's3:if-none-match': 'true' } },
  }),
)
```

`lazyPublicTransforms: true` instead computes misses with a transform Lambda (allowlisted
widths, reserved concurrency), letting anyone transform public assets; only `/assets/*`
keeps the replica. Its outputs carry the tag `canopy-transform=lazy` and expire after 180 days.
On a bucket you pass in, it requires `transformOutputRetention` and your own expiry rule on that
tag, plus noncurrent versions if versioned; remove it before leaving lazy mode.

### Deploy

```bash
cdk bootstrap                        # once per account/region
npx tsc --noEmit -p infrastructure   # cdk synth does not check types
cdk synth                            # confirm it builds before touching the account
cdk deploy CanopyCms
```

`cdk synth` needs the required variables above but no AWS credentials, as long
as you leave `CMS_DOMAIN_NAME` unset — `CanopyCmsDistribution` resolves your
hosted zone with a context lookup, which needs a real account.

Expect the first deploy of a new tier to take **two passes**: anything keyed on
the distribution's own domain name — an asset bucket's CORS rule,
`CLERK_AUTHORIZED_PARTIES` — cannot be set until that domain exists, so set it
and deploy again once it does.

## Step 5: CI/CD

The generated `.github/workflows/deploy-cms.yml` runs `cdk deploy`, and that is
deliberately the **only** thing that ships code.

The stack passes the CMS image as `lambda.DockerImageCode.fromImageAsset('.', {
file: 'Dockerfile.cms' })` — a CDK-built asset. `cdk deploy` builds it,
publishes it to the CDK bootstrap assets repository, and points the Lambda at
it as part of the change set. It also rolls the EC2 worker, because
`CanopyCmsService` gives the worker Auto Scaling Group a rolling
`UpdatePolicy`; without that, a changed worker bundle would sit unused in a
launch template until something else replaced the instance.

> **Do not add an ECR push plus `aws lambda update-function-code` alongside
> it.** That builds the image twice and leaves the function's image URI out of
> sync with CloudFormation's view of it — the next `cdk deploy` that touches
> the function silently reverts your code to the CDK asset. If you want to
> control the image tag yourself, switch the stack to
> `DockerImageCode.fromEcr(repo, { tagOrDigest })` and keep `cdk deploy` as the
> single deployer. Pick one mechanism.

What `cdk deploy` needs in place:

1. **CDK bootstrap** in the target account and region (`cdk bootstrap`).
2. **A broader OIDC role.** It must be able to assume the CDK bootstrap roles
   (`cdk-hnb659fds-*-deploy-role`, `-file-publishing-role`,
   `-image-publishing-role`, `-lookup-role`). `cdk deploy` mutates
   infrastructure, so this is a wider grant than updating a function's code.
3. **A Docker daemon on the runner.** The generated workflow's
   `ubuntu-24.04-arm` has one; read
   [Where the image is built](#where-the-image-is-built) before changing the
   runner. On a self-hosted runner, you also need Actions Runner v2.327.1 or
   later: the workflow's pinned actions run on Node 24, and their docs give
   that as the minimum.
4. **The CDK devDependencies from Step 4**, committed to `package.json`. The
   workflow checks for them before deploying, then type-checks the CDK app
   with `tsc --noEmit -p infrastructure`, which also needs `typescript` and
   `@types/node`. Next.js requires both in a TypeScript app.

### Repository secrets and variables

The Deploy step passes these through to `infrastructure/bin/app.ts`. The
required ones are read by `required()` there, so a missing value fails the
deploy at synth — before anything is changed in the account.

| Name                                              | Kind      | Required                                     |
| ------------------------------------------------- | --------- | -------------------------------------------- |
| `AWS_DEPLOY_ROLE_ARN`                             | secret    | yes                                          |
| `CANOPY_GITHUB_TOKEN_SECRET_ARN`                  | secret    | yes (see note below)                         |
| `CLERK_SECRET_KEY_SECRET_ARN`                     | secret    | yes                                          |
| `AWS_REGION`                                      | variable  | yes                                          |
| `CLERK_JWT_KEY`                                   | variable  | yes (see note below)                         |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`               | variable  | no, but the editor cannot sign in without it |
| `CANOPY_BOOTSTRAP_ADMIN_IDS`                      | variable  | no                                           |
| `CANOPYCMS_DEPLOYMENT_NAME`                       | variable  | no (defaults to `prod`)                      |
| `CANOPY_GITHUB_TOKEN_SECRET_JSON_FIELD`           | variable  | no (only for a JSON secret document)         |
| `CLERK_SECRET_KEY_SECRET_JSON_FIELD`              | variable  | no (only for a JSON secret document)         |
| `CANOPY_GITHUB_APP_ID`                            | variable  | no (only for GitHub App auth)                |
| `CANOPY_GITHUB_APP_INSTALLATION_ID`               | variable  | no (only for GitHub App auth)                |
| `CANOPY_GITHUB_APP_PRIVATE_KEY_SECRET_ARN`        | secret    | no (only for GitHub App auth)                |
| `CANOPY_GITHUB_APP_PRIVATE_KEY_SECRET_JSON_FIELD` | variable  | no (only for a JSON secret document)         |
| `CMS_DOMAIN_NAME`, `CMS_HOSTED_ZONE_DOMAIN`       | variables | no (enables CloudFront + Route53)            |

`CANOPY_GITHUB_TOKEN_SECRET_ARN` is required **unless** you configure GitHub App
authentication instead, in which case it must be left unset — exactly one of the
two. See [Authenticating as a GitHub App](#authenticating-as-a-github-app).

The App ID and `_JSON_FIELD` entries are variables, not secrets, because they identify or
name something rather than carry key material; the App private key reaches Actions only as
the ARN of the secret holding it.

> **Why is `CLERK_JWT_KEY` a variable and not a secret?** Because it is a _public_ key —
> Clerk's JWKS PEM, retrievable from your instance's public JWKS endpoint and used only to
> verify signatures. It is required because without it `@clerk/nextjs` falls back to
> fetching JWKS over the network and the internet-less CMS Lambda hangs at sign-in: that
> makes it load-bearing, not confidential. Storing it as an Actions _secret_ also works, but
> classifying it as one invites the conclusion that the CMS Lambda accepts secrets, which it
> does not. The genuinely sensitive Clerk value is `CLERK_SECRET_KEY`, which lives in Secrets
> Manager and is read by the worker — CanopyCMS does not need it on the Lambda, though
> `clerkMiddleware` does (see [Security Model](#security-model)).

> **Why `CANOPY_GITHUB_TOKEN_SECRET_ARN` and not `GITHUB_TOKEN_SECRET_ARN`?** GitHub
> reserves the `GITHUB_` prefix and rejects any Actions secret or variable whose name
> starts with it, so the obvious name cannot be created. The generated workflow maps this
> secret onto an unprefixed `GITHUB_TOKEN_SECRET_ARN` environment variable, which is what
> the CDK app reads — only the _secret_ name needs the prefix. Every other `CANOPY_GITHUB_*`
> entry above is spelled that way for the same reason, and mapped the same way.

> **CloudFront requires a us-east-1 certificate.** When `CMS_DOMAIN_NAME` is set,
> `CanopyCmsDistribution` creates an ACM certificate in the **stack's own region**, and
> CloudFront only accepts certificates from `us-east-1`. So with a domain configured,
> `AWS_REGION` must be `us-east-1` — or you must create the certificate in a us-east-1
> stack yourself and pass it via the construct's `certificate` prop. The construct now
> fails at synth with that message rather than letting the deploy fail obscurely.

The workflow deploys the stack **by name**, not with `--all`: `--all` would
also deploy any unrelated stacks you keep in the same repository, on every
content merge. Rename the stack in `infrastructure/bin/app.ts` and you must
rename it in the workflow's Deploy step too.

### Build-time client keys

The generated stack bakes `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and
`NEXT_PUBLIC_CANOPY_MODE` into the image. Next.js inlines them into the
**client** bundle at image-build time, so they have to reach the image _build_ —
a Lambda environment variable is far too late. Because CDK builds the image,
they must be passed through `buildArgs` in the stack, not through a
`docker build --build-arg` step in CI:

```ts
cmsDockerImage: lambda.DockerImageCode.fromImageAsset('.', {
  file: 'Dockerfile.cms',
  // No `platform`: see "Where the image is built" below.
  buildArgs: {
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? '',
    NEXT_PUBLIC_CANOPY_MODE: 'prod',
  },
}),
```

The workflow sets the publishable key on the `cdk deploy` step from a
repository variable; if it is missing, the deploy still succeeds and the editor
ships with an empty publishable key. `NEXT_PUBLIC_CANOPY_MODE` is a literal, for
the reason [Operating mode](#operating-mode) gives.

The stack also passes the workflow's commit as the `CANOPY_SOURCE_SHA` build arg, which System
health shows. It is a build arg, not a Lambda variable, because a Lambda variable would name the
infrastructure's commit and hide an image/infrastructure skew.

That bakes one Clerk instance into each image, which is what the generated
`clerkMiddleware` needs, since it reads the build-time publishable key rather
than the one a `<ClerkProvider>` receives. Without the middleware the key can
come from a run-time variable instead and one image serves every tier; see
[Dual Build Support](#dual-build-support).

### Where the image is built

`cdk deploy` builds the CMS image on whichever machine runs it, but that machine
does not decide what ends up in the image:

- **The image's architecture is the docker build's target platform**, and
  `CanopyCmsService` fixes that from its `architecture` prop (`ARM_64` by
  default). It always passes the function a resolved architecture, and CDK
  derives a `fromImageAsset` image's build platform from it. Leave `platform`
  off `fromImageAsset`: an explicit one overrides the derived value, and an
  image built for the other architecture cannot run on the function: its
  binaries are for the wrong architecture, which
  [`execve` rejects][execve-enoexec]. An arm64 image on an x86_64 function
  [fails at invoke with `Runtime.InvalidEntrypoint`][lambda-arch-mismatch].
  A prebuilt `fromEcr` image has no build for CDK to steer, so build it with
  the matching `--platform` yourself.
- **Everything native comes from inside the build.** The Node binary comes
  from the `node:22-slim` base image, pulled for the target platform; git from
  an `apt-get` step; sharp and its libvips from the package install. All of
  those run inside the build, and `.dockerignore` keeps the host's
  `node_modules` out of the build context.

What the host does decide is whether that build runs natively, and so how fast:

| `cdk deploy` runs on         | Building the default `linux/arm64` image                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apple Silicon Mac            | Native, fast                                                                                                                                                                                                                                                                                                                                                                          |
| GitHub `ubuntu-24.04-arm`    | Native. The generated workflow's runner: a standard GitHub-hosted runner in private repositories, with 2 vCPUs there. The workflow's own dependency install runs on arm64 Linux too, so native dependencies install their linux-arm64 builds                                                                                                                                          |
| GitHub `ubuntu-latest` (x86) | Emulated: the build runs under QEMU, which [Docker's GitHub Actions guide][docker-gha-multi-platform] adds with `docker/setup-qemu-action`. [Docker's docs][docker-multi-platform] warn emulation can be much slower for compute-heavy work such as compilation, and emulated arm64 builds have failure reports on 24.04 runners ([actions/runner-images#11561][runner-images-11561]) |

[lambda-arch-mismatch]: https://jasoncameron.dev/posts/aws-lambda-handler-gotchas
[execve-enoexec]: https://man7.org/linux/man-pages/man2/execve.2.html#ERRORS
[docker-gha-multi-platform]: https://docs.docker.com/build/ci/github-actions/multi-platform/
[docker-multi-platform]: https://docs.docker.com/build/building/multi-platform/
[runner-images-11561]: https://github.com/actions/runner-images/issues/11561

The asset's hash covers its build inputs — the directory contents, `file`,
`buildArgs` and the platform among them — and not the machine that built it, so
the same inputs give the same asset hash on a Mac or in CI.

Every `cdk deploy` that changes the worker's launch template also replaces the
worker instance, with a short outage while the replacement boots; see
[Redeploying updates the worker too](#redeploying-updates-the-worker-too). And
see `examples/aws-deployment/deploy-cms.yml` for the full workflow.

## Step 6: Create Secrets

Before deploying, create these secrets in AWS Secrets Manager:

| Secret                       | Value                        | Used by                             |
| ---------------------------- | ---------------------------- | ----------------------------------- |
| `canopycms/github-token`     | GitHub PAT with `repo` scope | GitHub gateway (push, PR creation)  |
| `canopycms/clerk-secret-key` | Clerk backend secret key     | GitHub gateway (user cache refresh) |

CanopyCMS's code on the Lambda needs neither secret — only the GitHub gateway on the EC2 instance reads them.
Keeping `clerkMiddleware` changes that for the Clerk key; see [Security Model](#security-model).

### Authenticating as a GitHub App

A personal access token is the default and is fully supported; this section is
for organisations that require an App, and nothing here deprecates the token.
Registering an App under an organisation takes an owner of it (or a GitHub App
manager for all its Apps), which many adopters are not.

What an App buys you, when you can have one: its private key does not expire, it
acts as itself rather than as the person who created it, and it survives that
person leaving. A fine-grained PAT expires within a year and dies with its
creator's account.

#### Register it with `canopycms init-github-app`

```bash
canopycms init-github-app create -- \
  aws secretsmanager create-secret --name canopycms/github-app-key --secret-string file:///dev/stdin
```

The command writes an HTML form to a temp file and prints the path. Open it in a
browser **signed in to GitHub as the repository's owner** (for an organisation:
an owner, or a GitHub App manager for all its Apps), review the permissions
GitHub shows you, and click Create; then install the App on the content
repository and press Enter. It prints `GITHUB_APP_ID` and
`GITHUB_APP_INSTALLATION_ID`, both read from the API rather than copied off a URL.

Everything after `--` is run with the private key on its **standard input**, so
the key never touches disk and never appears in a process listing. Any command
that reads a secret from stdin works, and `--key-out <path>` writes a `0600` file
instead if you have none. The command's output is shown to you, which is how you
get the secret's full ARN — `Secret.fromSecretCompleteArn` needs the ARN
including its six-character suffix, not the friendly name. If that command fails,
`create` keeps the key in memory and asks for a **file path** to write it to
(created `0600`, never overwriting); commands are not accepted at that prompt,
and a first word after `--` containing `=` is refused, so set variables in your
shell before `canopycms`.

If you already keep one JSON document per environment, create the secret
yourself and point `GITHUB_APP_PRIVATE_KEY_SECRET_JSON_FIELD` at the field:
`init-github-app` deliberately will not edit an existing document, because a
read-modify-write against a shared credential can silently drop its other fields.

Prefer to do it by hand? Create the App under the account's settings with
exactly the permissions below, install it on the content repository, and
generate a private key from the App's "Private keys" section.

#### The permissions, and why each one

| Permission                    | Why                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| Contents: read & write        | cloning, fetching and pushing content branches over HTTPS, and deleting a remote branch ref |
| Pull requests: read & write   | opening and updating the pull request that carries an edit, and the draft/ready transitions |
| Commit statuses: read & write | the `CanopyCMS conflicts` status on each pull request's head                                |
| Metadata: read                | granted automatically alongside any repository permission                                   |

An existing App gains a permission once its owner adds it in the App's settings
and its installation accepts it; `init-github-app verify` reports it missing until then.

**Nothing else.** Not Issues, not Workflows, not Administration, and no
organisation permissions. That set is not advice — it is derived from every
GitHub call the worker makes, declared as `CANOPY_APP_PERMISSIONS` in
`packages/canopycms/src/cli/github-app-manifest.ts` with the call site that forces
each entry, and held there by a test that drives the worker's dispatch table and
fails if a call is added that the set does not cover.

Neither the App nor a token needs the workflows permission (the `workflow` scope,
for a classic PAT). GitHub was seen to refuse a push only when it added workflow
content the repository lacked, so a content branch rebased onto a base branch that
changed a workflow still publishes. In practice the refusal needs a workflow
edit made outside the editor, such as a direct push to a content branch that the
worker's rebase then merges with a base change to the same file. That publish fails
at once, and System health and the branch list name the workflow file.

**Register one App per site.** Anyone holding an App's key can mint a token for
any of its installations, so one App shared across sites lets a compromise of
one site's secret store write to every other site's repository — see
[ARCHITECTURE.md](../ARCHITECTURE.md#why-one-github-app-per-site-not-one-shared-across-an-organisation).

#### Check it before you trust it

```bash
aws secretsmanager get-secret-value --secret-id canopycms/github-app-key \
  --query SecretString --output text |
  canopycms init-github-app verify --app-id 123456 --key-stdin
```

Read-only and repeatable. It reports the permissions the installation actually
holds — flagging anything **missing** and anything **wider than intended** —
whether it is scoped to selected repositories or all of them, whether it has been
suspended, whether the App is installed exactly **once** (a second installation
means this key reaches another account's repositories), and whether a token can
actually be minted, which matters because **adding a permission to an App does
not reach existing installations until an account owner approves it**, so an App
whose settings page looks correct can still hold a stale grant. Any token it
mints is revoked immediately.

A check that could not run is reported as a failure, not passed over: "could not
list this App's installations" is not the same as "installed once", and only one
of those is a reason to trust the credential.

#### Then set these instead of `GITHUB_TOKEN_SECRET_ARN`

```
GITHUB_APP_ID=123456
GITHUB_APP_INSTALLATION_ID=78901234
GITHUB_APP_PRIVATE_KEY_SECRET_ARN=arn:aws:secretsmanager:us-east-1:123456789012:secret:canopycms/github-app-key-AbCdEf
```

From the generated GitHub Actions workflow you set the matching repository
variables and secret, all `CANOPY_`-prefixed, which the workflow maps back onto
the unprefixed names above. See
[Repository secrets and variables](#repository-secrets-and-variables).

Four things worth knowing before you choose:

- **The private key is ARN-only**, and cannot be otherwise: the worker's
  configuration arrives as a `.env` file systemd reads as `EnvironmentFile=`,
  where a newline starts a new variable, and a PEM is multi-line. Pasting the key
  into `GITHUB_APP_PRIVATE_KEY_SECRET_ARN` is caught at synth.
- **The key may live in a JSON document**, like any other credential here — set
  `GITHUB_APP_PRIVATE_KEY_SECRET_JSON_FIELD`. The gateway also accepts a PEM whose
  newlines arrived as literal `\n` escapes, or one base64-wrapped to get through a
  single-line field, so a key mangled in transit still boots.
- **The App's installation tokens last about an hour**, so the gateway mints one
  on demand rather than reading a credential once at boot. Both halves of its
  GitHub access — the REST API and git-over-HTTPS — share one token cache, so
  this costs roughly one extra API call an hour, not one per operation.
- **`GITHUB_APP_INSTALLATION_ID` is not the App ID**, and neither is the `Iv1.…`
  Client ID shown beside the App ID on the settings page: an App installed on two
  accounts has one App ID and two installation ids. Both `create` and `verify`
  print the pair, so you should not need to read either off a URL — by hand, it is
  the trailing number in the URL of the App's install page.

### JSON secret documents

The table above is the simple shape: one secret per credential, whose entire
value _is_ the credential. If you instead keep one JSON document per
environment, point the deployment at the field you want:

```
GITHUB_TOKEN_SECRET_ARN=arn:aws:secretsmanager:us-east-1:123456789012:secret:my-app/prod-AbCdEf
GITHUB_TOKEN_SECRET_JSON_FIELD=CANOPYCMS_GITHUB_TOKEN
```

Those are the **environment variables the CDK app reads**, for a deploy from a laptop. From
the generated GitHub Actions workflow, set the repository variable
`CANOPY_GITHUB_TOKEN_SECRET_JSON_FIELD` instead
([why the prefix](#repository-secrets-and-variables)). The gateway then reads that
key out of the document; leave the `_JSON_FIELD` variable unset and the whole
value is the credential, as in the table above.

Three things worth knowing before you choose:

- **Do not append the field to the ARN.** `arn:…:secret:my-app/prod-AbCdEf:CANOPYCMS_GITHUB_TOKEN::`
  is the ECS / CloudFormation dynamic-reference convention, and the gateway uses
  neither — it calls `GetSecretValue`, which returns the whole document and does
  not parse that suffix. `CanopyCmsService` rejects such an ARN at synth rather
  than letting it reach the instance role's IAM policy, where it would match nothing and
  produce AccessDenied at boot.
- **A missing or misspelled field fails loudly, at boot**, naming the field you
  asked for and the keys the document actually has. A secret that holds a JSON
  document with _no_ field configured is warned about on every boot, since the
  whole document would otherwise silently become the credential.
- **Only these credentials can come from a secret at all** — the GitHub token,
  the Clerk secret key, and a GitHub App private key. If your document also holds
  `CLERK_JWT_KEY` and `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, those two are public
  key material and are supplied separately, as a repository variable and a build
  arg; see [Security Model](#security-model).

### Rotating a secret

Update the secret's value in Secrets Manager. The running GitHub gateway picks it up on
its own — **you do not need to redeploy or replace the instance.**

How long it takes, and why:

| Secret                 | Picked up within       | Noticed by                                                    |
| ---------------------- | ---------------------- | ------------------------------------------------------------- |
| GitHub token           | ~5 minutes (up to ~10) | a failed publish, or the git sync, which runs every 5 minutes |
| Clerk secret key       | ~15 minutes            | the auth-cache refresh                                        |
| GitHub App private key | not re-read            | — see below                                                   |

The re-read is **reactive**: the gateway re-reads a secret only after an
operation using it fails, so a healthy deployment makes no
`GetSecretValue` calls between boots — which is also why rotation is not instant.

For the GitHub token, **store the new value before you revoke the old one.**
Then the first publish to meet the revoked token normally re-reads straight away
and its automatic retry goes out on the new token. Normally, not always: the
gateway re-reads at most once every five minutes (and calls its credential
provider at most once a minute), and any GitHub failure — a sync, or an unrelated
publish — can consume that read, so a publish can still fail and need
resubmitting. The two limits can stack, which is where the table's ~10 minutes
comes from. Revoke first and a failure in the gap re-reads the old value, so
publishes can fail for up to about six minutes.

A secret that is simply wrong, rather than rotated, does not turn into a loop:
when a re-read comes back identical to the value the gateway already holds it does
not retry the operation, since that retry could not succeed. It keeps checking at
the same rate indefinitely, so a later correction is still picked up — twelve
re-reads an hour per secret is the ceiling.

Two things to know:

- **A GitHub App private key is read once, at boot.** To rotate one: generate
  the new key, store it in Secrets Manager, **replace the instance** (terminate
  it and let the ASG replace it; `cdk deploy` replaces it only when the worker's
  launch template changed, and a new value under the same secret ARN changes
  nothing there), and only then delete the old key on GitHub. Delete first and
  nothing fails at once — tokens already minted keep working for up to an hour —
  then every publish fails with a 401 until the instance is replaced, and each
  branch that failed meanwhile must be resubmitted.
- **A plain env var is never re-read.** If you set `CANOPYCMS_GITHUB_TOKEN` or
  `CLERK_SECRET_KEY` directly instead of pointing at an ARN, the value is
  whatever the instance booted with: re-reading an ARN you deliberately overrode
  would swap your override back out, so the gateway leaves it alone. Under the split it goes in
  `gateway.env`: the worker refuses to start beside a secret.

## Content Publishing Flow

1. Editor creates/edits content in the CMS at `cms.docs.example.org/edit`
2. Editor clicks "Submit" → Lambda commits to branch, pushes to `remote.git` on EFS
3. EC2 worker picks up task (~5 seconds) → pushes branch to GitHub, creates PR
4. Someone with merge permissions merges the PR on GitHub
5. Existing CI/CD pipeline rebuilds the static site and deploys to S3

## Settings Publishing Flow (Permissions & Groups)

Settings changes (permissions and groups) follow the same Lambda→worker pattern as content, using a dedicated settings branch named `canopycms-settings-{deploymentName}` (e.g., `canopycms-settings-prod`). See [Two deployments, one repository](#two-deployments-one-repository) below for how `deploymentName` is resolved and why it matters as soon as more than one deployment touches the same repo.

1. Admin changes permissions/groups in the CMS UI
2. Lambda commits changes to the settings branch workspace on EFS
3. Lambda pushes the commit to `remote.git` (local bare repo on EFS)
4. Lambda queues a `push-branch` task for the worker
5. EC2 worker dequeues the task and pushes the settings branch from `remote.git` to GitHub
6. Additionally, the worker's `syncGit()` pushes settings branches on every cycle as a safety net

The settings branch never gets a PR: it is an orphan with no history in common with the base branch, so GitHub rejects one. The change is live as soon as step 3 completes.

## Two deployments, one repository

Two `CanopyCmsService` stacks can point at the same GitHub repo (e.g. a test stack and a prod stack, or two independently-deployed sites sharing one monorepo). If both are left at their defaults, **both resolve the same settings branch — `canopycms-settings-prod` — and fight over it**: whichever deployment's worker pushes last wins, one deployment's permissions and groups get silently clobbered by the other's push.

The fix is to give each stack a distinct `deploymentName`:

```typescript
new CanopyCmsService(this, 'Cms', {
  // ...
  deploymentName: 'prod', // this stack's settings branch: canopycms-settings-prod
})
```

`deploymentName` is stamped into the Lambda's `CANOPYCMS_DEPLOYMENT_NAME` environment variable and the worker's `.env`, and resolved by `resolveDeploymentName` (`packages/canopycms/src/operating-mode/deployment-name.ts`) with this precedence:

1. `CANOPYCMS_DEPLOYMENT_NAME` (stamped per-stack by this CDK prop) — wins
2. `deploymentName` in the shared repo's `canopycms.config.ts`
3. the operating mode's default (`prod` / `local`)

The env var wins over config; when both are set and disagree, the Lambda logs a one-time warning naming both and the winner. See [ARCHITECTURE.md](../ARCHITECTURE.md#deployment-name-resolution) for why that order.

`CANOPYCMS_DEPLOYMENT_NAME` set through the construct's `environment` prop wins over the `deploymentName` prop; validated at synth, it is written to the Lambda's environment and the worker's `.env`.

**Each deployment writes only its own branches.** Every branch editors create starts with the
branch namespace, `canopycms/{deployment}/` by default: a template, set by `CanopyCmsService`'s
`branchNamespace` prop, in which `{deployment}` is the deployment name, ending with `/`. The
construct resolves it at synth and sets `CANOPYCMS_BRANCH_NAMESPACE` for both the Lambda and the
GitHub gateway ([Security Model](#security-model)); set the same template as `branchNamespace` in `canopycms.config.ts` for development. System health
says so when the two disagree. Keep `{deployment}` in one template on every stack sharing a
repository: a deployment name holds no `/`, so `canopycms/prod/` never contains
`canopycms/prod-eu/`, but nothing checks a template that differs between stacks.

**Changing the template is a migration.** Existing branches keep their names, so they fall
outside the new namespace: URLs carry their full names, and the gateway refuses to publish them
until [`legacyBranches`](#the-worker-instance) lists them. A PR body rendered before the change
links the old short name, which can open whichever branch later takes it until the branch is
submitted again.

**Changing `deploymentName` (or `settingsBranch`) on a stack that already has a populated settings workspace is refused at boot, loudly** — it is not migrated automatically, because renaming the resolved settings branch would check out a _different_ orphan branch in the same on-disk workspace and wipe `permissions.json`/`groups.json` with no history to recover them from. Restore the previous value, or move the settings workspace aside first. A moved-aside or wiped settings workspace is re-provisioned from `remote.git`, keeping groups and path rules.

## Base branch and settings branch: keeping the worker and the Lambda in step

Two more values have to agree between the Lambda and the EC2 worker, for the
same underlying reason as `deploymentName` above: each is read independently
by a different process, with no automatic reconciliation unless something
wires them together.

- **`CANOPYCMS_BASE_BRANCH`** — the worker's base branch, stamped into its
  `.env` and the gateway's `gateway.env` at synth by `CanopyCmsService`'s `baseBranch` prop;
  the gateway protects it only when it is set. Unset, the worker
  uses GitHub's default branch, recorded as `remote.git`'s HEAD, which a
  Lambda without `config.defaultBaseBranch` reads.

  **Get this wrong and there is no working worker at all.**
  `verifyBaseBranchExists` throws when the named branch doesn't exist in the
  cloned `remote.git`; the worker's `start()` records the fatal error;
  `worker/index.ts` exits 1; systemd's `Restart=always` repeats that
  forever — a permanent crash loop, not a transient failure, until the value
  is fixed and the instance replaced. `rebaseActiveBranches` also fetches and
  rebases against the wrong lineage in the meantime.

- **`CANOPYCMS_SETTINGS_BRANCH`** — an explicit override for the settings
  branch name, mirroring `config.settingsBranch` in `canopycms.config.ts`.
  Stamped by `CanopyCmsService`'s `settingsBranch` prop; **unset by default**,
  in which case the worker falls through to the same computed name the Lambda
  uses (`canopycms-settings-<deploymentName>` — see
  [Two deployments, one repository](#two-deployments-one-repository) above).
  Leaving both unset is safe. Setting `config.settingsBranch` without also
  setting this prop is not: the Lambda's `getSettingsBranchName`
  short-circuits on `config.settingsBranch`, so the worker ends up owning a
  different branch than the Lambda writes to — the worker's per-cycle
  backstop push (`pushSettingsBranches`) then targets the wrong branch, and
  its "foreign settings branch" `[SYNC-M3]` warning misfires against the
  deployment's own branch.

**`infrastructure/lib/cms-stack.ts`, as generated by `canopycms init-deploy aws`,
derives both of these from your project's own `canopycms.config.ts` at synth
time** — it imports the config file directly and passes
`baseBranch: config.defaultBaseBranch` / `settingsBranch: config.settingsBranch`
into `CanopyCmsService`. So if you deploy through the generated stack, there is
nothing to keep in sync by hand: change `defaultBaseBranch`/`settingsBranch` in
`canopycms.config.ts` and the next `cdk deploy` picks it up. If you hand-roll
your own stack instead of using the generated one, you must set the
`baseBranch`/`settingsBranch` props on `CanopyCmsService` yourself, matching
`canopycms.config.ts` exactly — neither prop is validated against the shared
config for you.

Both props ARE validated at synth as git branch names: a value git itself would
refuse (whitespace, `..`, `~^:?*[\`, `@{`, a leading `-`, a leading or trailing
`/`, a component starting with `.` or ending with `.lock`) fails `cdk synth`
rather than deploying an instance that crash-loops. A `/` inside the name is
fine and expected — `release/v2` and `epic/foo` are ordinary branch names, and
the worker keeps the raw name for git refs, sanitizing it only when deriving a
workspace directory name.

## New schemas wait for the editor deploy

A merge adding a schema and content using it reaches the editor through both
the worker's sync and the image deploy. Each CMS process records its schema names in
`content-branches/.schema-registry.json` at its first API request, and the worker
holds the base branch while incoming `.collection.json` files name a schema that
record lacks. System health shows "Waiting for editor deploy"; the hold lifts
at the next sync after the new editor is opened. Merges naming no new schema
never wait; without a record, nothing waits. Once the oldest missing schema has
waited 30 minutes the worker advances anyway; those content types stay
unavailable until an image defining them is deployed.

## Worker observability

The EC2 worker's stdout/stderr ships to CloudWatch Logs by default via the
amazon-cloudwatch-agent — no SSM or shell access needed to see what it's doing.
The CMS Lambda and, with `lazyPublicTransforms`, `AssetSupport`'s transform
Lambda get their own log groups on the same convention.

- **Log groups**: created by CDK with a `/canopycms/...` name, 90-day default
  retention and `RemovalPolicy.DESTROY`, never the implicit
  `/aws/lambda/<function-name>` group, which CDK can't manage. Filter on
  `/canopycms/` to see every deployment's log groups.
  | Component | Default log group name | Retention override | Name override | Construct property |
  | --- | --- | --- | --- | --- |
  | EC2 worker | `/canopycms/<stackName>/worker` | `workerLogRetention` | `workerLogGroupName` | `service.workerLogGroup` |
  | CMS Lambda | `/canopycms/<stackName>/cms` | `cmsLogRetention` | `cmsLogGroupName` | `service.cmsLogGroup` |
  | Transform Lambda | `/canopycms/<stackName>/transform` | `transformLogRetention` | `transformLogGroupName` | `assetSupport.transformLogGroup` |

  Name overrides keep two `CanopyCmsService` or `AssetSupport` instances in one
  stack from colliding.

- **Log streams**: one per worker instance id, `{instance_id}` for the worker and
  `{instance_id}-gateway` for the GitHub gateway, so a replacement (see
  [Redeploying updates the worker too](#redeploying-updates-the-worker-too))
  starts a new stream. The Lambdas use their usual per-container streams.
- **Timestamps**: every worker line starts with an ISO-8601 UTC timestamp and a
  level tag, which CloudWatch's `multi_line_start_pattern` keys on, so worker
  code logs through `packages/canopycms/src/worker/log.ts`, never bare `console.*`.
- **On-instance files**: `/var/log/canopy-worker/worker.log` and the gateway's
  `/var/log/canopy-github/gateway.log` (root only), bounded by a logrotate policy
  (10 MB, 5 rotations, compressed). The CloudWatch agent tails them, so
  `journalctl -u canopy-worker` shows nothing; `systemctl status canopy-worker`
  (and `canopy-github`) still reports whether it runs. Read them with `less` or
  `cat -v`, not a bare `tail -f`: a compromised worker chooses what its log holds,
  terminal escape sequences included.
- **Org tagging**: stack-wide tag aspects reach every log group.

### Worker-down alarm

Pass an SNS topic you own, with its own subscription (email, Slack, PagerDuty),
as `alarmTopic`. It is notified when the worker logs no git-sync cycle for 30
minutes, and on recovery. Without it nothing is created.

```ts
new CanopyCmsService(this, 'Cms', { /* ... */ alarmTopic: new sns.Topic(this, 'CmsAlerts') })
```

A deploy or spot replacement fits inside 30 minutes, so it does not page; a
crash loop, boot loop, or worker that never started or stopped looping does.
Then read System health in the editor's admin panel and the worker log group.

It is also notified, and on recovery, when a running worker completes no sync for
an hour (each cycle logs `Syncing git...`, then `Git sync complete` at its
end), usually during a GitHub outage. In `workerCode` parameter mode, roll the
bundle within the hour of the template: an older bundle never logs
`Git sync complete`.

It also hears once when a boot starts the worker [unpatched](#the-worker-instance).

## Worker capacity

The worker is one on-demand `t4g.nano` (about $3 a month) unless
`workerCapacity` says otherwise:

```ts
workerCapacity: { type: 'on-demand', instanceType: new ec2.InstanceType('t4g.micro') }
workerCapacity: { type: 'spot' } // t4g.nano, t4g.micro or t4g.small, price-capacity-optimized
```

Spot costs about half as much but **can leave you with no worker**: with no spot
capacity in either zone the group keeps retrying, `cdk deploy` still succeeds,
and `/edit` answers 500 on a first deploy (nothing has created `remote.git`).
Auto Scaling has no fallback from spot to on-demand; spreading across three
sizes makes a shortage less likely, not impossible. Instance types must be
Graviton (arm64).

## Redeploying updates the worker too

The worker's Auto Scaling Group has a rolling `UpdatePolicy` with
`minInstancesInService: 0` (the group holds exactly one instance), so
`cdk deploy` replaces the instance whenever its launch template changes: a new
worker bundle (every canopycms upgrade), an AMI refresh, a role or user-data
change. Without it, CloudFormation would leave the old worker running.

Because `minInstancesInService` must be `0` here, every such deploy leaves no
worker while the replacement boots (patching, installing packages and mounting EFS; see
[The worker instance](#the-worker-instance)). This is expected and safe:

- The task queue and branch workspaces live on EFS, so the replacement worker
  picks up where the old one left off.
- The Lambda's Save/Publish paths only enqueue task files onto EFS, never
  talking to the worker, so they queue up during the outage instead of failing.
- **The old worker drains first.** A terminating lifecycle hook holds the
  instance while the worker claims nothing new and finishes its push, pull
  request or branch rebase. Work still running after 90 seconds (inside a spot
  notice's two minutes) is aborted, and an aborted task returns to `pending/`
  without spending a retry. A hung worker delays termination by at most
  `workerTerminationHeartbeat` (default 5 minutes). System health shows how the
  last worker stopped.
- A worker that died without draining leaves its task in `.tasks/processing/`,
  which the next worker requeues once it is 5 minutes old.
- No worker starts until the old one releases the worker lock on EFS.

**The boot script fails fast on anything the worker needs.** A failed package
install, EFS mount, bundle download or checksum, or service start shuts the instance down so
the ASG replaces it — the only automatic recovery here, since a half-booted
instance passes the EC2-only health check forever. The best-effort CloudWatch
agent setup runs after fail-fast is turned off, so a mirror hiccup there cannot
take down a healthy worker. Node comes from the OS package repository, so a
replacement never depends on a third party to boot.

There is deliberately no `cfn-signal` readiness gate: the unit is `Type=simple`
with `Restart=always`, so `systemctl start` succeeds the instant the process
execs, crash-loop or not. To confirm a redeploy took, check the new instance's
log stream (see [Worker observability](#worker-observability)).

### Rolling the worker from CI

By default the worker bundle is a CDK asset, so only a template deploy moves it. A pipeline
that deploys the editor with parameter-only change sets (`--use-previous-template`) leaves the
worker on its old version after every canopycms upgrade. `workerCode: { source: 'parameter' }`
makes the bundle a parameter instead. It adds a bucket of bundles, a sha256 parameter, and two
stack outputs: the bucket's name and the parameter's logical id, which a change-set gate can
allowlist. While the parameter is empty, the worker runs the template's own
bundle, so the first deploy needs nothing uploaded.

**`cdk deploy` keeps a parameter's previous value.** Once CI has set the hash, a human
`cdk deploy`, even of a newer canopycms, keeps running the bundle CI chose. Pass
`--parameters <logical id>=<sha256>` to change it.

To roll the worker, upload the bundle your installed package ships, under its hash, to the bucket
the stack output names. Then put the hash in the change set beside your image parameter:

```bash
dist=node_modules/canopycms-cdk/worker/dist
(cd "$dist" && sha256sum -c index.js.sha256) # macOS: shasum -a 256 -c
sha=$(cut -d' ' -f1 "$dist/index.js.sha256")
key="canopy-worker/$sha.js"
aws s3api head-object --bucket "$WORKER_BUNDLE_BUCKET" --key "$key" >/dev/null 2>&1 ||
  aws s3 cp "$dist/index.js" "s3://$WORKER_BUNDLE_BUCKET/$key"
```

The parameter both names the object and is the hash it is checked against, so a wrong or missing
upload fails the boot rather than running, and the group keeps replacing the instance until the
object is there. The bucket refuses deletes, so a rollback's bundle stays downloadable. A change
set that carries only the hash still re-resolves the AMI parameter, so it can move the AMI too.

**Gate the roll on the worker contract, not the template diff.** A parameter-only change set runs
the new bundle under the deployed template's unit, and a bundle needing a newer unit exits at
start. A new bundle changes the template too (the fallback's key and hash), so the
diff cannot tell. Compare the bundle's `index.js.contract` with the stack's `WorkerContract` output, and
deploy the template first when the bundle needs more:

```bash
needs=$(cat "$dist/index.js.contract")
[[ "$needs" =~ ^[0-9]+$ ]] || { echo "no worker contract at $dist" >&2; exit 1; }
has=$(aws cloudformation describe-stacks --stack-name "$STACK" --output text \
  --query "Stacks[0].Outputs[?contains(OutputKey, 'WorkerContract')].OutputValue")
[[ "$has" =~ ^[0-9]+$ ]] || has=0 # none, or not one number: refuse
((has >= needs)) || { echo "bundle needs worker contract $needs, stack has $has" >&2; exit 1; }
```

Past the gate, a unit too old for the bundle still stops it at start: `template too old for this bundle`.

## The worker instance

The worker instance runs two services, so that the one exposed to EFS holds nothing worth
stealing. That layout, and `canopy-inspect`, come with a bundle at worker contract 2 or later; an
older bundle gets the single unit it was built for, which holds the secrets itself, so roll the
bundle first:

- **`canopy-worker.service`**, as `ec2-user` (uid 1000, the EFS access point's user): the task
  queue, git sync, rebases, and every git command in `remote.git` and the branch clones. It has
  no network but `lo`, no secret and no route to the instance metadata service. At boot it checks
  that the network cut, `ProtectProc` and `ProtectHome` took effect, and that no secret is in its
  environment, and it refuses to start otherwise.
- **`canopy-github.service`**, the GitHub gateway, as the `canopy-github` system user: the GitHub
  credential, the Clerk key, the instance role and a private mirror of the repository in
  `/var/lib/canopy-github` (mode 0700). It cannot see `/mnt/efs`, and it refuses to start if it
  can, if core dumps would reach a helper or its core limit is not zero, or if it owns the socket
  or the socket is open to group or others.
- **`canopy-github.socket`**, between them: `/run/canopy-github/gateway.sock`, mode 0600, owned
  by `ec2-user`, so only the worker's user and root can connect. The worker asks the gateway for a fixed
  set of operations (fetch, push, delete a branch, the pull request calls, default-branch reads,
  the Clerk snapshot, and the instance's termination notice and lifecycle action), and can do
  nothing else on GitHub, Clerk or AWS.

Both units share the same sandbox, rated 0.6 (worker) and 1.6 (gateway) by
`systemd-analyze security`: only their state directories, a private `/tmp` and, for the worker,
`/mnt/efs` are writable; `ProtectHome=tmpfs`, no capabilities, `/dev/shm` and the journal
hidden, core dumps off, and the kernel, device and namespace protections. Their log
directories and files are root-owned, because systemd opens a log as root, following symlinks,
before the sandbox applies: a worker owning its log could redirect its output into any file on
the host.

**The gateway's mirror never reads `remote.git`.** Objects cross the socket as git bundles,
staged in the gateway's state directory (`incoming/` and `outgoing/`), and the worker moves
`remote.git`'s refs itself. So each new instance fetches the whole repository from GitHub once,
into the mirror on the root volume. Seeding a new `remote.git` (a first deploy, or replacing a
poisoned one) also stages the whole repository there as one bundle, and rebuilding a corrupt
mirror holds two mirrors: leave room for two copies. Past 2 GiB the mirror logs a warning; the
root volume is the AMI's 8 GiB.

**`protectedBranches`** lists more branches the gateway never pushes, deletes or opens a pull
request from, beside GitHub's default branch and the configured base branch (`baseBranch`), which
it always protects: names, or globs in which `*` matches any run of characters, `/` included
(`release/*`), case-sensitive, at most 1024 (fewer when long: user data is capped at 16 KiB). No
entry may start with `canopycms-settings-`. Set `baseBranch` explicitly: without it the gateway
does not know your base branch, and protects it only if it is GitHub's default.

**`archivedBranchRetentionDays`** (default: unset, off) has the worker delete a merged branch's
workspace and comments that many days after archiving; its GitHub branch stays. A branch archived
unmerged, or that may hold commits the merge left out, stays until someone deletes it.

**`legacyBranches`** lists, exactly, branches outside the
[branch namespace](#two-deployments-one-repository) the gateway may still write: no `*`,
nothing in the namespace or that it sits under (`canopycms/prod`). **Before upgrading, or
changing the template,** list every open branch outside it; System health names any you missed.
Drop each once merged or deleted.

**`clerkOrganizationsAsGroups`** (default `true`) sets whether the worker maps Clerk Organizations to
groups; it, not the plugin's `useOrganizationsAsGroups`, governs a deployment, so keep them equal. Set
it `false` when the Clerk instance has Organizations disabled.

`CanopyCmsService` also hardens the instance:

- **Public subnet, no inbound traffic.** The gateway reaches GitHub and AWS through the internet
  gateway; a NAT gateway would cost more than the rest of the stack. The security group admits
  nothing inbound.
- **IMDSv2 only**, with a hop limit of 1: metadata answers only processes on the host, and of
  CanopyCMS's, only the gateway has a route to it.
- **The bundle runs only if its sha256 matches** the hash taken at synth; a mismatch fails the
  boot. The instance can read that object and its instance files (the units and
  `canopy-inspect`, checked the same way), not the whole CDK asset bucket.
- **EFS refuses clients without TLS or IAM** (`efsEnforceIamAndTls`, default `true`). The
  instance mounts with `tls,iam` through the access point its role is granted. The Lambda mounts
  with IAM through the same access point, and
  [uses TLS for every file-system connection](https://docs.aws.amazon.com/lambda/latest/dg/security-dataprotection.html).
  Anything else that mounts this file system needs both, plus `ClientMount`.
- **An encrypted gp3 root volume**, at the AMI's size. If your account's default EBS key is a
  customer-managed key, grant the Auto Scaling service-linked role on it.
- **Patched between deploys, except the kernel.** AL2023 pins `dnf` to its AMI's repository
  release, so every boot first upgrades to the latest release. The kernel is excluded, because a
  new one applies only at a reboot, so it moves only when a deploy resolves a newer AMI: deploy now
  and then even when nothing else changed. A replacement can get newer git, Node or efs-utils than
  the AMI. dnf needs more memory than a `t4g.nano` has free, so a 1 GiB swap file goes on first
  (`vm.swappiness` 10). An upgrade that fails 5 attempts starts the worker unpatched, notifying
  `alarmTopic` if set; the next boot retries. A failed swap only warns. Any other failed step
  before the worker starts shuts the instance down for the group to replace, and
  `aws ec2 get-console-output` names the step, or the line for a step that is not retried.
- **Replaced weekly** (`workerMaxInstanceLifetime`, default 7 days, `null` to turn off). Auto
  Scaling [terminates the instance and launches a new one meanwhile](https://docs.aws.amazon.com/autoscaling/ec2/userguide/asg-max-instance-lifetime.html),
  which boots while the old one drains. Saves keep working; publishing, pull requests and sync
  wait. The worker logs `Syncing git...` at startup and every 5 minutes, so a replacement taking
  12–15 minutes leaves a gap of about 20, inside the [worker-down alarm](#worker-down-alarm)'s 30.
- **Termination is timed to fit the lifecycle hook.** The gateway polls instance metadata every
  5 seconds for the notice. The worker then drains for up to 90 seconds plus a 5-second abort
  grace, and asks the gateway to complete the lifecycle action, retrying for up to 100 seconds,
  long enough to outlast a gateway restart. That is 195 seconds of the shortest
  `workerTerminationHeartbeat` allowed, 210; the margin is deliberate, for detecting the notice.
  Past the heartbeat, termination goes ahead without the completion.
- **Git that does not trust the shared file system.** Git carrying the GitHub credential runs
  only in the gateway's private repositories, out of the Lambda's reach. In `remote.git` and the
  clones, hooks, helpers and non-local transports are off, and a repository whose config holds a
  key CanopyCMS never writes, or with a repository in a submodule, is refused.
- **Daily EFS backups** (`efsBackup`, default `true`), kept 35 days. Branches nobody has submitted
  exist only on EFS. Backup storage is billed per GB-month. Recovery points outlive the stack:
  their vault refuses deletes until you change its access policy.

**A stale `packed-refs.lock` in `remote.git`.** A git killed while deleting a branch can leave
`remote.git/packed-refs.lock`, which fails every branch deletion there, the Lambda's included.
When a sync's mirroring of a GitHub branch deletion meets it 10 minutes or more after it was
left, the worker reports it as its `lastGitSyncError` (System health) and keeps syncing; it never removes the lock, since the Lambda shares that repository and the worker cannot tell
a lock left behind from one a live git holds. Check that no git is running in `remote.git`:
stop `canopy-worker` (it drains first); a Lambda request ends within its timeout
(60 s by default). Then remove
the lock, and start the worker again:
`sudo /opt/canopy-worker/canopy-inspect rm /mnt/efs/remote.git/packed-refs.lock`.

**"Files to check" on a branch in System health.** The worker died while updating the branch, and
its next sync put the branch back. The badge names a git ref holding the files as they were found,
and lists those matching no version git had: usually entries saved in between, sometimes one git
was cut off in. Nobody tells their editors. Run each command as
`sudo /opt/canopy-worker/canopy-inspect git -C /mnt/efs/content-branches/<dir> ...`:

1. `show '<ref>:<path>'` reads a file; `diff <ref>^1 <ref> -- '<path>'` shows what it changed.
2. **Make the change again in the editor.** For a file only the base has, first wait until the
   branch has taken the base in.
3. Only for an entry too large to retype: with its editors out of the branch and no sync of it
   unfinished, stop `canopy-worker`. If `diff -- '<path>'` and `diff <ref>^1 HEAD -- '<path>'` both print
   nothing, run `restore --source=<ref> --worktree -- '<path>'`, which overwrites newer work
   unasked. Start the worker.
4. A deleted entry is back, or will be with the next sync: delete it again. A renamed one is back beside its new file, under one
   ID: run System health's repair if it keeps the new name, else delete the old entry.
5. `update-ref -d <ref>` removes the copy and the badge. Until then an archived branch is not
   deleted by age. A copy with nothing changed or deleted goes after 30 days.

**Never delete a branch clone's `.git/index.lock` by hand**, though git's message may say to. A
sync killed while taking commits in leaves it beside half of their changes, and with it gone the
next submit commits those as the editor's. The sync recovers such a branch, unless an older version
was killed: System health then says "Do NOT delete" it. In a `canopy-inspect --interactive` shell
in the clone:

1. Find the target: `landing.mergeSha` in `.canopy-meta/merge-conflicts.json`, else
   `git -C /mnt/efs/remote.git rev-parse 'refs/heads/<branch>'`. `git diff --name-only HEAD <target>`
   must list the files that changed unedited; if not, ask a developer.
2. `echo '{"branch":"<branch>","tip":"<git rev-parse HEAD>","onto":"<target>"}' > .git/canopy-merge`,
   with full commit IDs. The next sync recovers the branch.

### Inspecting EFS: `canopy-inspect`

The Lambda can write git config, hooks and symlinks anywhere on EFS, and git run in a repository
there executes what its config names. **Never read or write `/mnt/efs` as root, or as any user
outside the worker's sandbox**: AL2023 gives `ec2-user` and Session Manager's `ssm-user`
passwordless `sudo`, so hostile config run as either reaches root, then the secrets. Never add a
`safe.directory` to get past git's "dubious ownership" refusal there either. Run every command on EFS through `canopy-inspect`, as root:

```bash
sudo /opt/canopy-worker/canopy-inspect git -C /mnt/efs/remote.git log -3
sudo /opt/canopy-worker/canopy-inspect --interactive
```

It runs the command as uid 1000 inside exactly the worker's sandbox: no network, no secret, no
`sudo`. First it proves the sandbox took effect, with the worker's own boot self-checks and then
the user, `NoNewPrivileges`, the seccomp filter, an empty private `/run/user`, and the journal
and `/dev/shm` hidden. Any failure refuses, and the command never runs. A single command reads
nothing from your terminal, and its output passes through `cat -v`, so it cannot send your
terminal escape sequences. Relative paths resolve against `/`.

`--interactive` gives a shell in the same sandbox, starting in `/mnt/efs`. Its terminal relays
escape sequences both ways, and a compromised worker can reach it: it can read your keystrokes
and write to your screen, though it cannot run a command as you or reach a secret. Paste
nothing from it into a root shell, and prefer single commands.

**Never `nsenter` or `machinectl` into the worker's namespaces.** Entering a namespace does not
bring the seccomp filter, `NoNewPrivileges` or the capability bounding set with it, so an
`ec2-user` there can still `sudo`.

### Installing the units by hand

Without `CanopyCmsService`, install what its user data installs, as root, on an AL2023 instance
with `nodejs22` and `git`, and EFS mounted at `/mnt/efs` with `tls,iam` through the same access
point as the Lambda (it maps every file to uid 1000 and roots the workspace there), from an
`/etc/fstab` entry with `_netdev`: without one, a reboot starts the worker on an empty local
`/mnt/efs`. Every file comes from the `canopycms-cdk`
package (`worker/`): the bundle and `instance-files.sh` from `worker/dist/`, which
`build:worker` writes, the three units, and `gateway.env.example`.

```bash
cd node_modules/canopycms-cdk/worker
install -D -m 0644 dist/index.js /opt/canopy-worker/index.js
echo '{"type":"module"}' > /opt/canopy-worker/package.json
useradd --system --no-create-home --shell /sbin/nologin canopy-github
# The worker's environment: nothing secret (see gateway.env.example's header).
vi /opt/canopy-worker/.env
# The gateway's: created unreadable to the worker before anything is written to it.
install -m 0640 -o root -g canopy-github /dev/null /opt/canopy-worker/gateway.env
vi /opt/canopy-worker/gateway.env   # from gateway.env.example
# No core dumps, and only lo in the worker's network namespace.
printf '%s\n' 'kernel.core_pattern = core' 'fs.suid_dumpable = 0' \
  'net.core.fb_tunnels_only_for_init_net = 1' > /etc/sysctl.d/99-canopy.conf
sysctl -q -e -p /etc/sysctl.d/99-canopy.conf
mkdir -p /etc/systemd/system.conf.d
printf '[Manager]\nDefaultLimitCORE=0\n' > /etc/systemd/system.conf.d/canopy.conf
# Root-owned logs.
install -d -o root -g root -m 0755 /var/log/canopy-worker /var/log/canopy-github
install -o root -g root -m 0644 /dev/null /var/log/canopy-worker/worker.log
install -o root -g root -m 0640 /dev/null /var/log/canopy-github/gateway.log
install -m 0644 canopy-worker.service canopy-github.service canopy-github.socket /etc/systemd/system/
# canopy-inspect: unpack the instance files where only root can read them.
install -d -m 0700 /run/canopy-instance-files
(cd /run/canopy-instance-files && bash "$OLDPWD/dist/instance-files.sh")
install -m 0755 /run/canopy-instance-files/{canopy-inspect,inspect-checks} /opt/canopy-worker/
install -m 0644 /run/canopy-instance-files/inspect.rc /opt/canopy-worker/
systemctl daemon-reload
systemctl enable --now canopy-github.socket canopy-github.service
systemctl enable --now canopy-worker
```

The instance needs IMDSv2 with a hop limit of 1, and a role with
`elasticfilesystem:ClientMount`, `ClientWrite` and `DescribeMountTargets`,
`ec2:DescribeAvailabilityZones`, `secretsmanager:GetSecretValue` on its secrets,
`logs:CreateLogStream` and `PutLogEvents` on its log group, `AmazonSSMManagedInstanceCore` for
Session Manager, and, in an Auto Scaling group with a termination hook named
`canopycms-worker-drain`, `autoscaling:DescribeAutoScalingInstances` and
`CompleteLifecycleAction`. The construct also installs logrotate for both logs, which otherwise
grow until the disk fills, and the CloudWatch agent, run as root since `gateway.log` is root's
alone.

### First deploy checklist

On a new deployment's first instance, check what a container cannot prove, through Session
Manager:

- **Only `lo` in the worker's namespace:** `systemctl show -p NRestarts canopy-worker` stays 0
  (its boot self-check refuses any other interface, and the worker log names it),
  `sudo /opt/canopy-worker/canopy-inspect cat /proc/self/net/dev` lists `lo` alone, and
  `sysctl net.core.fb_tunnels_only_for_init_net` prints 1.
- **No core dumps:** `sysctl kernel.core_pattern fs.suid_dumpable` prints `core` and 0.
- **The gateway's log ships:** the worker log group has an `{instance_id}-gateway` stream beside
  the `{instance_id}` one.
- **The split works end to end:** the worker log shows `Fetched from GitHub` and System health
  a recent sync with no error (EFS read and write from the worker unit, GitHub through the
  gateway); with an App, the gateway log shows `GitHub App authentication verified`.
- **The worker cannot read the secrets:**
  `sudo /opt/canopy-worker/canopy-inspect cat /opt/canopy-worker/gateway.env` and
  `sudo /opt/canopy-worker/canopy-inspect ls /var/lib/canopy-github` each say `Permission denied`.

## Security Model

|          | CMS Lambda                           | Worker (`canopy-worker`)                        | GitHub gateway (`canopy-github`)                                         |
| -------- | ------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------ |
| Network  | EFS and the S3 endpoint, no internet | None: only `lo` and the gateway's socket        | Outbound HTTPS (GitHub, Clerk, AWS), and instance metadata               |
| Secrets  | Public keys only (`CLERK_JWT_KEY`)   | None: it refuses to start beside one            | GitHub token _or_ an App private key, + Clerk key (from Secrets Manager) |
| EFS      | Read/write                           | Read/write                                      | None                                                                     |
| AWS role | Its own execution role               | None: no route to the instance metadata service | The instance role                                                        |

**The CMS Lambda is meant to receive public configuration only.** Pass the GitHub token and
Clerk secret key to `CanopyCmsService` as `githubTokenSecretArn` / `clerkSecretKeySecretArn` (for
App auth, `githubAppPrivateKeySecretArn` in place of the first); the gateway reads them at boot
with the instance role. The Lambda's `environment` should hold nothing you would mind seeing in
`aws lambda get-function-configuration`.

The Lambda holds no secrets **because nothing has built that path yet**: a Secrets Manager VPC
endpoint would serve its `PRIVATE_ISOLATED` subnets, but the _interface_ kind carries an hourly
and per-GB charge, unlike the free gateway kind `CanopyCmsService` adds for S3.

The instance role is correspondingly narrow: EFS mount and write through the shared access
point, Secrets Manager reads for its own secrets, SSM core, read on its bundle and instance
files, its own lifecycle action, the describe calls the EFS mount and termination watch need,
and write-only access to one CloudWatch log group. See [The worker instance](#the-worker-instance).

For Clerk: `CLERK_JWT_KEY` (a public PEM) belongs on the Lambda, and
`CLERK_SECRET_KEY` (full Clerk API access) does not. CanopyCMS's own request authentication
never reads the secret there: `createNextCanopyContext` wraps the Clerk plugin in
`CachingAuthPlugin`, which checks each token with `verifyTokenOnly()` (the JWT key only) and
takes user and group metadata from the auth cache on EFS. The calls that need the secret, to
Clerk's backend API for that cache, run in the gateway, and the worker writes what they return.

**`clerkMiddleware` is the exception.** `canopycms init` generates a passthrough with it as a
commented opt-in, and adopted, it throws on every request it matches unless it can resolve a
secret key — `jwtKey` does not satisfy that check. So the posture above holds without that
middleware; one that keeps it needs `CLERK_SECRET_KEY` in the Lambda's environment, or a fetch of
it at run time (see safeinsights/canopycms#650). **A middleware you keep must also be passed
`jwtKey` explicitly**: it never reads `CLERK_JWT_KEY` from the environment, and without the prop
the internet-less Lambda hangs on sign-in fetching JWKS. What dropping it gives up is under
[Dual Build Support](#dual-build-support); that shape has not been run against a real Clerk
instance, so test sign-in early.

If the CMS Lambda is compromised, an attacker can read and write EFS content. It has no
internet route: it reaches only EFS and the AWS services its role and VPC endpoints allow (the S3
asset bucket, as deployed). It can write the git state the worker reads, and by racing the
worker, may run a command as the worker. The worker has no network, no credential and no route to
the instance metadata service. Among CanopyCMS's processes, only the GitHub gateway uses the
GitHub credential, the Clerk secret key and the instance role. It cannot see EFS, and answers the
worker only through [a fixed set of operations](#the-worker-instance), whose writes the Lambda can
already request through the task queue.

The gateway writes only branches in its namespace (`branchNamespace`, `canopycms/prod/` by
default), its settings branch and `legacyBranches`, never the base branch, GitHub's default
branch or a `protectedBranches` match. It acts only on pull requests from those heads in this
repository, and reads no other's body. There it can push any of the repository's commits,
force-push, delete and open pull requests, which run your workflows. So:

- keep secrets a workflow could leak in an environment with required reviewers, never in
  repository or organization secrets, which reach every branch. Set its deployment branches to
  "Selected branches and tags", naming only protected branches the gateway cannot write, such as
  `main`: GitHub matches these against `GITHUB_REF`, so no run on a namespace or legacy branch, or
  a pull request's `refs/pull/N/merge`, gets them;
- `pull_request_target`, `workflow_run`, `issue_comment` and other events GitHub runs on the
  default branch get that environment, so never check out, build or run pull request code or
  artifacts in them;
- set Settings → Actions → General → Workflow permissions to read-only (`contents` and
  `packages`) at the repository level, and the organization's if it has one, so a workflow naming
  no `permissions:` gets a read-only `GITHUB_TOKEN`. No workflow that `push` or `pull_request` can trigger may ask
  for write access in any version the repository holds: a gateway push can make a namespace
  branch run any of them;
- use a fine-grained token or an App **without** the workflows permission. A push then cannot
  introduce new workflow content, only switch a file to a version the repository holds, as
  [observed](#the-permissions-and-why-each-one).

**Add GitHub rulesets**: they bound where the gateway's token can write. Give each
deployment one on every branch but its namespace (`canopycms/prod/**/*`), settings branch
(`canopycms-settings-prod`) and legacy branches, restricting creations, updates and deletions
and blocking force pushes, bypassed by every _other_ deployment's GitHub App and whoever else
pushes there; never make GitHub Actions one. A bypass actor is an App, a role or a team,
so a shared repository needs one App per deployment. Rulesets add up, so each App writes only its
own exemptions. Give each settings branch a ruleset blocking deletions and force pushes; the
gateway only fast-forwards it. Protect the base branch, and any a cutover will make it, with one
requiring a pull request. On a throwaway branch outside the namespace, settings branch and legacy
list, confirm the credential's direct and force pushes are rejected.

The worker's host, system git config and image stay trusted.

### What the separation leaves open

Each item assumes an attacker who controls the CMS Lambda and has won the race to run commands as
the worker. What it means for you, and what you can do:

- **The gateway's own reach.** Beyond what the task queue can ask for, such a command can
  fetch your Clerk user directory through the gateway as often as once a minute, spending Clerk
  API quota (the directory is already on EFS as the auth cache), and cut the instance's drain
  short once a termination has begun, which can cut off a push in flight; the next worker
  requeues the task. It can also push, by object ID, an object the mirror still holds
  but GitHub no longer references: a secret you force-pushed out of history can come back on a
  branch. The mirror keeps such objects until the instance is replaced, and `remote.git` on EFS
  indefinitely, so rotate any secret that ever reached the repository.
- **A worker run as one process** (your own entrypoint constructing `CmsWorker` with a
  credential, or a bundle older than the split) holds its credential itself, so a command won by
  the race reaches it. Run the split units (`CanopyCmsService`, or the hand install above) with a
  current bundle.
- **Local escalation** from `ec2-user` through a kernel bug would reach root and every secret
  (`NoNewPrivileges` blocks its `sudo`). Deploy now and then, so the instance gets a newer AMI's
  kernel.
- **Parser bugs in the gateway**, in git's bundle and pack code or node's HTTP server, on input
  the worker chooses, would run code as the gateway, with the credential. Every boot installs the
  latest packages, so a replacement picks up fixes.
- **A sandbox directive that silently does not apply** would leave the worker less confined than
  this page says. The worker checks the network cut, `/proc` and `/home` at boot and refuses to
  start without them; the gateway checks that it cannot see EFS, that a crash cannot hand its
  memory to a core-dump helper, and who owns its socket. Run the
  [first deploy checklist](#first-deploy-checklist) for the rest.
- **Denial of service.** The worker can slow or stall publishing and sync, and fake the
  sync lines the [worker alarms](#worker-down-alarm) count, so they detect faults, not compromise.
  The gateway's log (the `{instance_id}-gateway` stream), which the worker cannot write, records
  what reached GitHub: read it when GitHub shows a change nobody made.
- **Pull requests people open from namespace or legacy branches.** The CMS Lambda alone, through
  the task queue, can draft, close, retitle or rewrite one. Using such a branch opts in;
  merging still takes a person.
- **Other unix sockets** on the host that `ec2-user` can connect to are levers the worker keeps.
  Install nothing on the instance that listens on one.
- **A root process opening a path the worker can write** could be steered into overwriting any
  file. None of the instance's does; anything you add that runs as root (a backup agent, a cron
  job) must not touch `/mnt/efs`, `/var/lib/canopy-worker`, or the worker's private `/tmp` and
  `/var/tmp` (`/tmp/systemd-private-*-canopy-worker.service-*`) either.
- **An operator on EFS as root**, or as any user outside the worker's sandbox, runs hostile git
  config as that user, and from a user with `sudo` (`ec2-user`, `ssm-user`) reaches root. Inspect EFS only with
  [`canopy-inspect`](#inspecting-efs-canopy-inspect).

### CloudFront OAC and request body signing

CloudFront reaches the Lambda Function URL through an Origin Access Control (OAC) with SigV4 signing (`SigningBehavior: always`), so the Function URL rejects any request that isn't signed by this distribution — a direct hit to the Function URL is refused.

For unexplained 403s: **CloudFront signs origin requests but never hashes the request body.** Any request with a body (POST/PUT/PATCH — saves, publishes, permission/group updates) must already carry, from the _viewer_, an `x-amz-content-sha256` header holding the lowercase-hex SHA-256 digest of the exact payload. Without it, Lambda's signature verification fails the payload check and responds 403, even though the request reached CloudFront.

CanopyCMS's generated API client (`packages/canopycms/src/api/client.ts`, via `computeContentSha256Hex` in `packages/canopycms/src/api/request-body-hash.ts`) attaches this header automatically to every JSON request body, using WebCrypto. GET/DELETE requests without a body are unaffected. Off AWS, nothing enforces the header.

**Next.js Server Actions 403 here.** Their POSTs carry a body without that header, so don't rely on Server Actions in the CMS build (safeinsights/canopycms#759). `@clerk/nextjs`'s provider runs one before every `setActive`, and when it fails, sign-in hangs. The editor skips it; `router.refresh()`, which Clerk runs next, still clears Next's router cache. If your CMS build renders Clerk components outside the editor, mount `useSkipClerkSetActiveAction()` as the [Clerk package README](../packages/canopycms-auth-clerk/README.md#clerk-components-on-your-own-pages) shows. This is verified from source, not yet observed live.

**`FormData` bodies can't be hashed this way**, because the multipart boundary is generated at send time. The one CanopyCMS request that sends one, the proxied upload (`POST /assets/upload`), serves a local asset store. With the S3 store the editor uploads by presigned POST to an unsigned S3 origin, never the Function URL. Send any new body as JSON, or raw bytes hashed with `computeContentSha256HexFromBytes`, never `FormData`.

## Environments

CanopyCMS handles one deployment. Instantiate the CDK stack multiple times for different environments:

```typescript
// Testing CMS (sandbox account)
new CmsStack(app, 'CmsTest', {
  env: { account: '111111111111', region: 'us-east-1' },
  deploymentName: 'test',
})

// Production CMS (official account)
new CmsStack(app, 'CmsProd', {
  env: { account: '222222222222', region: 'us-east-1' },
  deploymentName: 'prod',
})
```

Separate AWS accounts mean these two stacks' settings branches would never collide even without `deploymentName`, but set distinct values anyway: they share the repo's `canopycms-settings-*` branch namespace on GitHub, and a future stack sharing either's account should not have to guess. See [Two deployments, one repository](#two-deployments-one-repository).

The generated workflow deploys one stack by name, so adding a second one here means updating its Deploy step too — either naming both (`npx cdk deploy CmsTest CmsProd`) or, more usually, giving each environment its own workflow with its own trigger and its own OIDC role.

### Cross-account asset bucket

The normal topology once assets are shared across per-environment accounts: the **asset bucket lives in one account** (a build account, so a promoted build's `/assets/{hash32}/…` references keep resolving as it moves between tiers) while the **compute is per tier, in the tier's own account**.

The grant this needs has two halves. The identity half goes in the compute's stack. The **resource-policy half must be written in the bucket's own stack**, and it needs the Lambda's principal as a **plain string**.

**Do not reach for the construct reference.** `service.lambdaFunction.role` works within one account, but across an account boundary CDK emits `Fn::GetStackOutput`, a CDK-CLI-only intrinsic: nothing in the emitted CloudFormation records the dependency, no deploy path other than `cdk deploy` can resolve it, and synth does not fail.

Name the roles instead, and pass them in:

```typescript
// Tier stack, in the tier account.
const cmsRoleName = `canopy-cms-${tier}`
const cmsRole = new iam.Role(this, 'CmsRole', {
  roleName: cmsRoleName,
  assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
})

new CanopyCmsService(this, 'Cms', {
  // ...
  lambdaRole: cmsRole,
  assetBucket: s3.Bucket.fromBucketName(this, 'Assets', assetBucketName),
})
```

```typescript
// Bucket stack, in the build account. No reference, no import - literals only.
// Each statement mirrors an identity grant the construct writes on its own side.
const role = (name: string) => new iam.ArnPrincipal(`arn:aws:iam::${tierAccount}:role/${name}`)
const objects = (...prefixes: string[]) => prefixes.map((p) => `${bucket.bucketArn}/${p}/*`)
const allow = (name: string, actions: string[], resources: string[]) =>
  bucket.addToResourcePolicy(
    new iam.PolicyStatement({ principals: [role(name)], actions, resources }),
  )

// CanopyCmsService's `assetBucket` grants (cms-service.ts).
const cms = `canopy-cms-${tier}`
// Meta is never deleted; removing a file from the library writes asset-hidden/{hash32}.json.
allow(cms, ['s3:GetObject'], objects('asset-staging', 'asset-originals', 'asset-meta', 'assets'))
allow(
  cms,
  ['s3:PutObject'],
  objects('asset-staging', 'asset-originals', 'asset-meta', 'asset-hidden', 'assets'),
)
allow(cms, ['s3:DeleteObject'], objects('asset-staging', 'asset-hidden'))
allow(cms, ['s3:ListBucket'], [bucket.bucketArn]) // the media library lists asset-meta/ and asset-hidden/

// With lazyPublicTransforms, AssetSupport's transformRole. Without ListBucket an
// unknown hash is a 500 rather than a 404.
const transform = `canopy-transform-${tier}`
allow(transform, ['s3:GetObject'], objects('asset-originals', 'asset-meta'))
allow(transform, ['s3:PutObject', 's3:PutObjectTagging'], objects('assets/t'))
```

With `lazyPublicTransforms`, `AssetSupport` takes the same prop for its transform Lambda, as `transformRole`, which the last two statements above grant. Both props are `iam.Role` rather than `iam.IRole`, and both cause the construct to re-attach the execution-role managed policies CDK silently drops for a caller-supplied role — including the VPC-ENI policy the CMS Lambda cannot start without. See the [#42 migration entry](../CHANGELOG.md#assetsupport-and-canopycmsservice-take-an-execution-role-so-its-arn-is-derivable-without-a-construct-reference-42) for both, and for why passing `Role.fromRoleArn` is the one thing to avoid.

Two consequences of naming a role: the tier stack needs **`CAPABILITY_NAMED_IAM`**, and a customer-named IAM role **cannot be replaced in place** without a rename — so pick names you can live with for the life of the deployment.

Scoping the bucket policy to the tier **account** instead of the role is a coarser, reversible interim step: any principal in that account can then reach the asset prefixes.

## Troubleshooting

**Lambda cold start is slow**: Consider adding provisioned concurrency (1 instance, ~$15/month).

**Editor API calls are slow**: Set `CANOPYCMS_DEBUG=true` on the CMS Lambda. Each API
request then logs one `[CanopyCMS:timing]` line with its route, status, total and per-phase
milliseconds (`filter @message like /CanopyCMS:timing/` in Logs Insights). Unset it afterwards,
because it also enables every other debug line.

**Tasks stuck in pending**: Check if the EC2 worker is running. Look at its
CloudWatch log group (see [Worker observability](#worker-observability)), or run
`systemctl status canopy-worker` on the instance (SSM or SSH).

**503 "CMS worker not ready" right after a first deploy**: the Lambda has no remote until the EC2 worker's first boot creates `remote.git` on EFS; requests get a 503 (with `Retry-After`) until then, so check the worker's CloudWatch log group if it persists. After a recorded failed start, it drops `Retry-After` and names the failure to admins.

**Auth cache empty**: Run `npx canopycms worker run-once` to populate, or wait for the EC2 worker's 15-minute refresh cycle.

**Preview not rendering**: `editor.previewPrefix` must name the preview route's folder, and an entry type missing from `views` shows "No preview for this entry." A pane the browser won't frame sends `X-Frame-Options: DENY`.

**Stranded edits on the base branch** (editor saves made directly on `main`): the
base clone on EFS has uncommitted changes that will never reach a PR. Symptoms: worker logs show
`Base branch workspace (<base>) has uncommitted changes -- skipping refresh. Dirty
files: ...` on every sync — the base workspace stops tracking origin until cleaned.
Recovery:

1. On the instance, open a shell in the worker's sandbox,
   `sudo /opt/canopy-worker/canopy-inspect --interactive`, and go to
   `content-branches/<base>` (it starts in `/mnt/efs`, the workspace root). Run the git and
   file steps below in that shell, never as root or your session's user
   ([why](#inspecting-efs-canopy-inspect)).
2. Inspect what's stranded: `git fetch origin`, then `git status` and
   `git log origin/<base>..<base>` for stranded local commits.
3. In the editor, create a rescue branch (it forks from the origin base). Copy the
   stranded `content/` changes from the base clone into the rescue branch's clone
   directory. (A branch pushed from the base clone into `remote.git` instead is never seen by
   the editor, and the next sync deletes it.)
4. Only after confirming the rescue branch holds the edits, reset the base clone:
   `git checkout <base> && git reset --hard origin/<base>`, plus `git clean -fd`
   for untracked strays. The worker's base refresh resumes fast-forwarding
   automatically on the next sync cycle.
5. If the base branch's `.canopy-meta/branch.json` was left in
   `status: "submitted"` / `syncStatus: "sync-failed"` (from a pre-protection
   submit attempt), set `status` back to `"editing"` and remove `syncStatus` — or
   have an admin use **Withdraw** in the editor, which stays allowed on the
   protected base branch for this. `mark-merged` is not an option: it requires a
   recorded PR number, which a failed base submit never produced.
6. Submit the rescue branch through the normal flow.
