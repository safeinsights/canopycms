---
'canopycms': minor
'canopycms-next': minor
---

### Helpers for code every site was writing by hand — **behaviour change**

<!-- migration
area: Reading
action: Optional
row: Exports replacing common hand-written site helpers
-->

**What changed.** New exports, client-safe from `canopycms` unless noted:

- `editorAuthMode(mode, override)`: `'clerk'` in prod or when the override is `'clerk'`, else `'dev'`.
- `isEditorPath(pathname, { assetPrefix })`: `/edit` and below; the editor's chunks only with `assetPrefix`.
- `s3MediaFromEnv({ bucket, region, uploadUrl })`: S3 `media`, `undefined` when none is set, an error when only some are.
- `parseTransformSrc(src)`: an image src's directives, hash and slug, or `undefined`.
- `findMarkdownSafetyIssues` from `canopycms/server`: the editor's save-time markdown check.
- `fallbackOgImage` on `entryToMetadata` and `extractSeoFields`, beside `fallbackTitle`. An `image` field's crop now applies to the social image too, the entry's own included.

**To adopt.** Replace your own version with the import. Use `editorAuthMode` on both sides: `config.server.mode` with `CANOPY_AUTH_MODE` in `canopy.ts`, `config.client().mode` with `NEXT_PUBLIC_CANOPY_AUTH_MODE` in the edit page. See [Media Configuration](../README.md#media-configuration) for what `s3MediaFromEnv` may be given.

**Now deletable.** An auth-mode predicate, an `/edit` path test, an all-or-none media-from-environment function, a regex over `/assets/t/` URLs, a deep import of `dist/validation/markdown-safety.js`, and code that fills in an empty `ogImage` before calling `entryToMetadata`.
