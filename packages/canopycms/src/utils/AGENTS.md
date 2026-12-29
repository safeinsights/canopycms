# `utils/` — Shared utilities

Cross-cutting helpers, several of them consolidating two call sites that had drifted apart.
The code comment at the point of a rule is authoritative; this file maps only the rules that
span files.

## Where each rule lives

- `base-branch.ts` (`baseBranchOf`): each prod read of the base branch; it throws rather
  than assume `'main'`. services.ts resolves it through `GitManager.detectBaseBranch`.
- `content-serialize.ts` (module header, `looksLikeSameItem`): `ContentStore.write`'s
  source-preserving write path, printed by `yaml-source-splice.ts`/`markdown-body-splice.ts`,
  which restyles edited blocks to `markdown-export-options.ts` (rules: `markdown-restyle.ts`);
  evidence search reads `validation/block-structural-keys.ts`.
- `content-write-lock.ts` (module header): [SYNC-C1]; taken by `ContentStore.write`/`delete`/
  `renameEntry` (mapped to `BranchSyncingError`) and by `rebaseActiveBranches`; reads never take
  it, and every write under it goes through its lease. Layering: [docs/concurrency.md](../../../../docs/concurrency.md).
- `entry-url.ts` (`isIndexSlug`): the one index-slug decision; `computeEntryUrl`,
  `content-tree.ts`, `content-reader.ts`, the editor preview, `resolveUrlPathCandidates` and
  `canopycms-next` all route through it.
- `error.ts` (`sanitizeErrorMessage`): owns the `[REDACT]` tag; grep it for every site that
  serves raw error text to a browser.
- `git.ts` (each predicate's comment): `isNonFastForwardRejection` serves api/branch-status.ts
  and worker/task-runner.ts and needs git-client.ts's `LC_ALL=C`; `isRebaseInProgress` serves
  worker/rebase.ts and branch-health.ts.
- `git-client.ts` (module header): makes every simple-git instance, and git's env.
- `logger.ts` (module header): `canopyLog*` for code that runs in both the worker and Lambda;
  worker/log.ts owns the timestamp invariant.
- `occ-json-write.ts` (module header): OCC JSON writes for comment-store.ts and
  branch-metadata.ts.
- `provisioning-lock.ts` (`provisioningLockOptions`): every lock anchors proper-lockfile on its
  own marker path, so two locks never alias one registry entry.
- `sanitize-href.ts` (`declaresScheme`): the one statement of the WHATWG backslash-equals-slash
  rule; every off-site check routes through it.
- `contained-file.ts` (header), `sibling-file.ts`: file reads below a branch root.
- `title-field.ts` (`resolveEntryTitle`): client-safe; exported from both `canopycms/server`
  and the root entry.
- `typed-filename.ts` (`parseTypedFilename`): lives here so url-collision.ts can reach it
  without a cycle; re-exported by content-listing.ts and `canopycms/server`.
- `url-prefix.ts` (`joinUrlPrefix`, `withTrailingSlash`, `matchTrailingSlash`, `readTrailingSlashEnv`):
  prefix join and trailing-slash rule for static/seo.ts, assets/asset-url.ts, the API client and
  editor; must stay pure (client-reachable, `pnpm lint:bundle` enforces it).
