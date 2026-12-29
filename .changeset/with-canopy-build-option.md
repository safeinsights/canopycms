---
'canopycms-next': minor
'canopycms': minor
'canopycms-auth-clerk': minor
---

### `withCanopy` switches a dual-build site, and sign-out returns to the editor — **behaviour change**

<!-- migration
area: Auth
action: Optional
row: withCanopy `build` option; Clerk sign-out stays on the editor
-->

**What changed.**

- `withCanopy(config, { build, editorAssetPrefix })` sets `output`, the page variants and, for the CMS build only, `assetPrefix`.
- `canopycms init --auth clerk --dual-build` also writes `edit/layout.server.tsx`: `ClerkProvider` with the run-time key, no provider without a key, and `afterSignOutUrl="/edit"`.
- `useClerkAuthConfig()`'s `onLogoutClick` returns to the editor page instead of `/`; `{ afterSignOutUrl }` overrides it.

**To adopt.** In `next.config.ts`, pass `{ build: process.env.CANOPY_BUILD, editorAssetPrefix: '/edit-assets' }` in place of `staticBuild`; `'static'` and `'cms'` are the values it accepts. In your editor layout, set `afterSignOutUrl="/edit"` on `<ClerkProvider>`, which is what Clerk's account button follows, and return the children alone when there is no key: a layout that always mounts the provider answers 500 in `next dev` with dev auth. See [Dual Build Support](../docs/deploying-to-aws.md#dual-build-support).

**Now deletable.** The `output` and `assetPrefix` conditionals in `next.config.ts`.
