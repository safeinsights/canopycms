# Concurrency in CanopyCMS

How CanopyCMS keeps shared mutable state correct when several processes — and several
hosts — operate on the same files at once. Read this before adding any cache, any
mutable JSON file, or any code that does read-modify-write against the workspace.

**Maintenance note:** this document is load-bearing. If you change locking, caching,
invalidation, or anything that touches `.canopy-meta/`, update this document in the
same change (the `docs-architecture` agent is chartered to check it).

## The deployment shape that drives everything

Production is a Lambda (API) plus an EC2 worker sharing branch clones on **EFS
(NFSv4)**. Three facts follow, and every design decision below traces back to them:

1. **Every warm Lambda container is a separate NFS client.** "Cross-process" concurrency
   includes Lambda-vs-Lambda, not just Lambda-vs-worker. In-memory coordination
   (mutexes, registries, WeakRefs) never crosses that boundary.
2. **NFS clients cache aggressively.** Attribute and dentry (name→inode) caches serve
   reads for ~3–60s on default EFS mounts (`noac` cannot be assumed). Close-to-open
   consistency revalidates a _file's_ attributes on open, but directory listings and
   name bindings can be served stale. Consequence: after you `rename()` a file into
   place, a **foreign** rename that landed at the server moments later can stay
   invisible to _your_ client for the whole cache window — reading back "your own"
   write proves nothing about who actually won.
3. **There is no cross-host notification.** inotify/chokidar do not propagate over NFS.
   The shared filesystem itself is the only coordination medium.

What the filesystem _does_ guarantee, and what we build on: `rename()` and `link()`
are atomic at the server; `link()`/`mkdir` fail with EEXIST **enforced by the server**,
immune to client caching.

## The four layers

Each layer has a precise, limited guarantee. Correctness comes from composing them;
bugs come from assuming one layer covers another's job.

### 1. In-process mutex — `utils/async-mutex.ts` (`withLock`)

A module-level, per-key FIFO mutex. Serializes concurrent operations **within one
process only**. Keys are strings; conventions in use: absolute file paths
(branch-metadata, comment-store, schema-store) and namespaced content-ID keys
(`${root}:id:${id}`, `${root}:create:${collection}/${slug}` in content-store — IDs are
rename-invariant, so the key survives concurrent renames; see content-store.ts).
Multi-key acquisition must be sorted (see `withLocks` in content-store.ts).

_Guarantee:_ deterministic serialization same-process. _Non-guarantee:_ anything
cross-process.

### 2. Per-file OCC — `utils/occ-json-write.ts` (`writeOccJsonFile`, `withOccRetry`)

Optimistic concurrency for mutable JSON files: a `version` counter and per-write
`writeId` in the payload; temp-file write in the same directory → version precheck →
atomic rename → short settle → writeId read-back. New files are created with
temp+`link()` (crash-atomic exclusive create; never `writeFile({flag:'wx'})`, which can
leave a partial file that breaks every later parse).

_Guarantee:_ detects lost writes between writers sharing the **same NFS client**
(same host). _Non-guarantee — read the doc comment in occ-json-write.ts:_ cross-host,
both the precheck and the read-back go through the local dentry/attribute cache, so
two writers on different hosts can each pass verification and silently clobber each
other for the full cache window. The settle is cheap same-host jitter absorption, not
a cross-host fix. OCC alone is therefore only acceptable for files where a rare
cross-host lost update is tolerable — and today no store settles for OCC alone.

### 3. Server-enforced lock — `utils/occ-json-write.ts` (`withOccFileLock`) and `utils/provisioning-lock.ts`

`proper-lockfile` mkdir-based locks: acquisition is atomic **at the NFS server**,
immune to client caching, auto-refreshed while the holder lives (`stale` recovers from
crashed holders). `withOccFileLock` is tuned for brief metadata writes;
`provisioning-lock.ts` for workspace provisioning (patient, bounded-wait and zero-retry acquirers);
`utils/content-write-lock.ts` for content writes vs. the worker's rebase (below).

_Guarantee:_ genuine cross-process, cross-host mutual exclusion. _Cost:_ extra fs
round-trips per acquisition — reserve it for writes where a lost update is
unacceptable (branch status/ACLs, user comments, content files against a rebase), not
for every file touch, and never on a read path.

_Staleness is a guess, so keep its two inputs honest:_

- **The waiter's reading.** It judges the marker's mtime, which a path `stat` on EFS serves
  from the attribute cache (up to 60s), so a live holder's refreshes can look late. An
  acquirer of any lock here but the worker's own reads it by opening it instead (`lockMarker`,
  `provisioning-lock.ts`), which revalidates. Clocks matter too: a holder writes its own time and a waiter compares its own,
  so the skew allowed is the threshold less the refresh interval: 15s for the content-write
  lock, 5s for `withOccFileLock`.
- **The holder's refresh.** It is a timer on the holder's own thread, so nothing refreshes a
  lock during synchronous work, however alive the process is. **Never run long synchronous work
  under a lock**: compute first, then lock, re-check the inputs, and write
  (`ContentStore.write`).

A holder suspended past the threshold still loses the lock while alive, and no threshold
prevents that. Releasing therefore removes the marker, on process exit too, only while it
carries the exact mtime this holder wrote, since after a takeover it is the next holder's, and
the content-write lock also fences its writes (below).

**Anchor path matters.** proper-lockfile keys its module-level `locks{}` bookkeeping
(refresh timer, release fn) by the **target path** passed to `lock()`, not by
`lockfilePath`, so two locks in one process that pass the same target alias each other
even with different lock names. Every lock here therefore anchors on something unique to
it: `withOccFileLock` locks the FILE rather than its directory, and both
`provisioning-lock.ts` helpers anchor on the lock MARKER's own path (`realpath: false`,
since the marker need not exist yet). The registry key is then the on-disk lock identity,
so aliasing is structurally impossible rather than avoided by convention.

Aliasing is not cosmetic: two locks sharing an anchor tear down each other's refresh timers
and leak lock directories. `provisioning-lock.ts` spells out the failure;
`utils/provisioning-lock.test.ts` covers it.

Markers LIVE in a per-purpose directory — `{branchRoot}/.canopy-meta` for the
content-write lock, `{workspaceRoot}/.settings-init` for settings init (not
`{workspaceRoot}` itself, where `ensureLocalSimulatedRemote` puts `.remote-init.lock` and
which settings init calls into while holding its own lock) — keeping them out of each
other's way and out of the git working tree.

**Never let a compromised lock kill the process.** proper-lockfile's default
`onCompromised` rethrows from its refresh timer: an uncaught exception. The mutual exclusion
is already gone by then, so crashing protects nothing and kills a Lambda serving other
requests. `guardOnCompromised` (`provisioning-lock.ts`) wraps the provisioning,
content-write and OCC locks' handlers so not even a throwing logger escapes (`CI=true`
vitest throws on console writes). Handlers skip the debug logger: "two holders may be
live" reaches production.

**Then decide, per call site, what a compromise means for that critical section.** It is a
parameter, not a fixed policy, because the right answer differs: provisioning logs and
finishes (idempotent, and a real concurrent provisioner fails loudly on its own), whereas
the content-write lock must not let the work stand unexamined — a write refused by the fence
before anything changed is an ordinary busy error, and one lost later is a
`ContentWriteLockBusyError` telling the editor to reload before saving
again (API code `WRITE_OUTCOME_UNKNOWN`; the editor holds that entry's saves until it is
re-read), and the worker's rebase stops before the next destructive git step. The one thing
that is NOT a valid response is skipping cleanup for work that already happened: a rebase
that completed owns the [SYNC-H1] history-rewrite marker and its cache invalidation, and a
caught-up branch is never revisited (`behindCount === 0`), so bailing there wedges the
branch permanently.

### 4. Generation markers for regenerating caches — `resource-generation.ts`

For caches rebuilt by scanning (not merged by read-modify-write), locking is the wrong
tool; freshness signaling is. Each resource has a marker file
`{root}/.canopy-meta/{resource}.generation` holding a random token.

The protocol (full rationale in resource-generation.ts's doc comment):

- **Mutators bump AFTER mutating** (random token, not a counter — no read-modify-write
  to lose).
- **Regenerators capture the token BEFORE scanning and embed it in the snapshot.**
- **Readers compare the snapshot's embedded token to the live marker**; mismatch ⇒
  regenerate. A regeneration that raced an invalidation lands a snapshot embedding the
  _old_ token — self-describing as stale, healed on the next read. No lock needed;
  concurrent regenerations are last-write-wins and each self-describing.
- Regeneration returns its own scan result — never loop until tokens match (livelock
  under bump storms).
- `mustSucceed` bumps for explicit invalidation paths (a swallowed failure there means
  indefinite staleness with no backstop); log-and-swallow "hint" bumps for bulk
  `finally`-block callers.
- Marker read _errors_ (≠ missing or linked) differ from "never bumped": consumers
  serve the fresh scan but skip persisting a snapshot whose token they can't attribute.

**Durable-snapshot caveat (window E, below):** for consumers persisting their
snapshot (registry, schema cache), a scan served from stale NFS caches can
durably record a fresh token over stale data — a _shared_ staleness all hosts trust
until the next bump. Mitigations: **eager regeneration on the mutating host** right
after its bump (its scan is coherent with its mutation) — the registry does
this inside `invalidate()`, the schema cache one level up in
`SchemaOps.invalidateSchemaCache()` — and, for the registry, a **suspicious-miss
backstop** (`get()` on a name missing from the snapshot forces one throttled rescan).
The schema cache has no miss signal; bulk-mutation bumps (git ops) accept its
lazy next-read regen.

One more accepted transient: during a **rolling deploy**, an old-version process
neither reads markers nor writes token-embedded snapshots (and writes the retired
`.stale` files new readers ignore), so old and new processes can be mutually stale
for the deploy window. Strict snapshot `version` checks make the new code regenerate
over anything the old code wrote; the window closes when the old processes drain.

## Who uses what

| Resource (file under the workspace)                                               | Mutex (1)                                              | OCC (2)    | Lockfile (3)                                                                                                       | Marker (4)                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content entries (`content/**`)                                                    | ✔ content-ID keys                                      | —          | ✔ `.canopy-meta/content-write.lock`                                                                                | `content-index` bump on own writes            | Wrong-file writes prevented by the existence guard in `ContentStore.write()`; slug creates take a per-slug create key. The lockfile is [SYNC-C1] cross-host exclusion against the worker's rebase loop, taken by every working-tree mutator (never by reads) — see "Content writes vs. the rebase loop" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ContentId index (in-memory per store)                                             | rebuild dedup                                          | —          | —                                                                                                                  | ✔ reader protocol in `ContentStore.idIndex()` | Suspicious-lookup backstop; window E stays in-memory (never persisted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Reference resolve cache (in-memory per listing CALL)                              | in-flight dedup                                        | —          | —                                                                                                                  | — (deliberately none — see Notes)             | `ReferenceResolveCache` in content-store.ts, created per opted-in `listEntries`/`buildContentTree` call by `createReferenceResolver` and dropped when it returns. Cached values carry the call's reference-ACL decision, so a cache must never span two readers. **Needs no marker protocol and must not grow one**: it is strictly shorter-lived than the per-call `ContentStore` whose `idIndex()` it sits on, so it adds no staleness window that store does not already have, and it never crosses a request or a host. It memoizes each content ID's in-flight read, and hands every occurrence its own `structuredClone`. Misses are memoized alongside hits so one batch answers a given id consistently; the accepted cost is that a repeat occurrence can no longer get incidentally lucky after a sibling wins the `refreshIndexForSuspiciousLookup` throttle — each DISTINCT id still runs the full self-healing retry, because that retry lives inside the memoized promise         |
| Branch registry (`branches.json` at baseRoot)                                     | regen dedup                                            | —          | —                                                                                                                  | ✔ `branch-registry`                           | Durable snapshot: eager regen in `invalidate()`, `get()` miss backstop; a corrupt snapshot regenerates as if absent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Schema cache (`.git/canopycms/schema-cache.json`)                                 | — (memo: Notes)                                        | —          | —                                                                                                                  | ✔ `schema`                                    | Durable snapshot: mutating request re-reads immediately (same-host coherent); stamped with the code's registry fingerprint, since a deploy bumps no marker; dev-only mtime walk for hand edits; per-process parse memo (Recipes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Branch metadata (`.canopy-meta/branch.json`)                                      | ✔ path key                                             | ✔          | ✔                                                                                                                  | — (registry bumped after save)                | Status + ACLs: security-adjacent, hence the lockfile. ACLs, lists, merge flags, the latest-changes request, answer (`base-update.ts`) and `latestChangesWaiting`: computed `update()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Comments (`.canopy-meta/comments.json`)                                           | ✔ path key                                             | ✔          | ✔                                                                                                                  | —                                             | User data: lost updates unacceptable, hence the lockfile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Merge conflicts (`.canopy-meta/merge-conflicts.json`)                             | ✔ path key                                             | ✔          | ✔                                                                                                                  | —                                             | User data. The worker writes it under both branch locks before publishing; each cycle turns back records of lost merges                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /:branch/changes`, `GET /:branch/changes/...entryPath`                       | —                                                      | —          | —                                                                                                                  | —                                             | Lock-free; moves no ref, index or FETCH_HEAD; 409 if a rebase runs or HEAD moves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Branch refs in the bare `remote.git`                                              | —                                                      | ✔ in git   | ✔ provisioning-lock, repoint and prune only                                                                        | —                                             | Git's own compare-and-swap is the concurrency control against the Lambda pushing into the same bare repo. Reads are stale the instant they return, so every write states the value it expects — `update-ref <new> <old>` in `reconcileTrackedBranches` (all-zeros OID to assert "must not exist"), and `--force-with-lease=<branch>:<sha>` when the rebase loop publishes a rewritten history. A lost race is never a lost update: the write is refused and the branch is revisited next cycle. Moving a diverged head to GitHub's tip, or deleting one GitHub no longer has, also holds that branch's provisioning lock (zero-retry) while it checks there is no workspace for it, so no workspace can be published in between (worker/stale-mirror.ts). The lease's expected value must be the commit the rebase replaced, NEVER remote.git's current tip — see ARCHITECTURE.md "Publishing a Rewritten History" (`update-ref` in worker/git-sync.ts, the lease in worker/history-rewrite.ts) |
| `remote.git` HEAD (the base branch's name)                                        | —                                                      | —          | —                                                                                                                  | —                                             | One writer: the worker, at boot under its lock (`recordBaseBranchInRemoteHead`). A Lambda with `defaultBaseBranch` unset reads it once (`createCanopyServices`/`resolvePendingBaseBranch`) and keeps the value for its process, so a later change reaches only new processes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `remote.git` itself, when it has no base branch                                   | —                                                      | —          | —                                                                                                                  | —                                             | Replaced by the worker at boot under its lock, only when its seed at `remote.git.cloning` reaches every ref's commit; refs listed again, then swapped in by two renames. The old repo is kept if its refs changed by the post-swap listing (worker/cms-worker.ts `replacePoisonedRemoteGit`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Settings files (`{settingsRoot}/permissions.json`, `groups.json`)                 | ✔ path key                                             | ✔ advisory | ✔                                                                                                                  | —                                             | Authorization data, but git-committed on the settings branch: a merge can rewrite `version`, so OCC is defense only — the lockfile is the guarantee; commit+push stays outside the lock (authorization/settings-file-store.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Collection meta (`content/**/.collection.json`)                                   | ✔ surrogate key                                        | —          | ✔ content-write lock, then `.canopy-meta/schema`                                                                   | `schema` bump after mutation                  | Git-committed, so NO OCC fields ([Recipes](#recipes)). One coarse per-branch surrogate lock spans each full read-modify-write, incl. multi-file mutations. A handler changing one id's place in `order` uses `SchemaOps.changeOrder`, never the request's schema. CLI migrate takes the same locks (`withBranchSchemaLock`), but only inside branch clones (schema/schema-store.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Workspace provisioning [PROV-1] (`{baseRoot}/{dirName}`)                          | —                                                      | —          | ✔ provisioning-lock, publish only (bounded wait)                                                                   | `branch-registry` after publish               | Built lock-free in a `.prov-*` sibling, then renamed into place. A rename silently replaces an EMPTY directory, so what blocks it is inspected: `branch.json` means `exists`, residue is quarantined (next row). Busy is a retriable 503. Worker refresh, rebase and cone re-apply take it zero-retry (branch-provisioning.ts, worker/provisioned-workspace.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Residue at a branch name (no `branch.json`)                                       | —                                                      | —          | ✔ provisioning-lock                                                                                                | —                                             | Move-then-verify: renamed to `.repair-*`, judged only there (same inode, still residue, quiet 60s on create, 15 min in the worker), then trashed or renamed back — the old name may be a stale NFS dentry for another host's live clone (`quarantineResidueAt`, worker `repairBranchDirResidue`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Branch delete (`.deleting-*`)                                                     | —                                                      | —          | ✔ branch.json lockfile; provisioning-lock outside it for the sweep                                                 | `branch-registry`                             | Renamed aside inside the lock, `rm`ed last, so a kill leaves no residue at a reusable name. A delete chosen earlier re-decides from a fresh read inside it. The worker sweeps stale `.prov-*`, `.deleting-*` and `.repair-*` by name stamp (branch-delete.ts, `sweepProvisioningLeftovers`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Sparse-cone record (`{baseRoot}/.sparse-cone.json`)                               | —                                                      | —          | —                                                                                                                  | —                                             | Written by each provisioning and API handler start, only when it differs, by temp+rename: a whole config-derived snapshot, so last-write-wins. Read by the worker, which has no config; stale until an API process with the new config starts (branch-sparse.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Schema-registry record (`{baseRoot}/.schema-registry.json`)                       | —                                                      | —          | —                                                                                                                  | —                                             | The serving editor's schema names and `registryFingerprint`, written at API handler start when they differ, by temp+rename, so last-write-wins. Read by the worker's schema gate; a stale record errs towards a bounded hold, a missing one disables it (schema-registry-record.ts, worker/schema-gate.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GitHub's commits into a clone (`worker/github-commits.ts`)                        | —                                                      | —          | ✔ provisioning + content-write, both zero-retry                                                                    | `content-index` + `schema`                    | Fast-forward only; a merge is built as objects first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Sparse-cone re-apply (worker `sparse-checkout set`)                               | —                                                      | —          | ✔ provisioning + content-write, both zero-retry                                                                    | `content-index` + `schema`                    | A whole-tree rewrite: compared lock-free, re-checked under both locks; waits a cycle mid-rebase, while busy, or over an unpublished deletion it would revert; a full clone stays full (worker/sparse-cone.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `remote.git` objects and gc config                                                | —                                                      | —          | —                                                                                                                  | —                                             | Config in remote.git itself (`REMOTE_GIT_CONFIG`; dev's too): a pusher's `-c` never reaches `receive-pack`. Repacking beside live pushes is safe: `--cruft` with no expiry drops nothing, a repack deletes only packs it listed, and a hardlinked pack keeps its inode; a clone that loses a pack retries once (git-manager.ts `repackBareRemoteIfNeeded`, also run by `ensureLocalSimulatedRemote`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The gateway's GitHub mirror (`{stateDirectory}/github.git`, off EFS)              | ✔ `GitHubMirror.exclusive`, then its maintenance mutex | —          | —                                                                                                                  | —                                             | Sessions are serial: `--prune` never meets a push. Always in that order: maintenance takes only the mutex, and a session takes it only to sweep (never waiting) or to rebuild (waiting) (worker/github-mirror-upkeep.ts). A GitHub fetch is reused for 30 s unless a push, a branch deletion or a new `generation` (re-creation, corruption found, a rebuild) intervened; each operation checks both again inside its own session, and on a change fetches once more, then fails transient. Never writes remote.git (worker/github-transfer.ts moves its tracking refs by expected value)                                                                                                                                                                                                                                                                                                                                                                                                       |
| Settings workspace init (`{settingsRoot}`, clone + orphan checkout)               | ✔ single module key                                    | —          | ✔ provisioning-locks `build` (first clone) and `lock` (publish, in-place init) at `{workspaceRoot}/.settings-init` | — (`skipIndexMarker`)                         | First clone built in `.prov-settings-*` by `build`'s holder, renamed in under `lock` after an interrupted first init moves to `.trash-settings-*`; a workspace published meanwhile wins. The rename guard is orthogonal — see "Settings workspace init and background" below (settings-workspace.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Branch purge (admin `POST /admin/branch-dirs/:dirName/purge`)                     | —                                                      | —          | ✔ provisioning-lock (zero-retry `tryAcquireProvisioningLock`) + ✔ branch.json lockfile                             | `branch-registry` invalidated after rename    | Double hold before renaming (linked metadata: first only): provisioning lock rejects (409) an in-flight provisioner; the branch.json lockfile, the one every `save()` takes, stops a concurrent repair-metadata resurrecting it. Never deletes (trash row below; api/admin-branch-health.ts, branch-health.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Branch repair-metadata (admin `POST /admin/branch-dirs/:dirName/repair-metadata`) | —                                                      | —          | ✔ branch.json lockfile (read and archive-rename only)                                                              | registry bumped by the subsequent `saveIf()`  | The lock (not reentrant; `saveIf()` takes it) is held to read and rename `branch.json` → `branch.json.corrupt-{STAMP}`. `saveIf()` writes only over no file; on a throw, a write that landed stays (200 with a warning), else the archive goes back unless `branch.json` reappeared (api/admin-branch-health.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Trashed dirs (`.trash-*`)                                                         | —                                                      | —          | —                                                                                                                  | —                                             | Reversible holding area for purge, residue quarantine and an interrupted settings init. Retention age comes ONLY from the name's stamp, never mtime, which `fs.rename` preserves. Only the worker deletes, past 30 days (`cleanupTrashedBranchDirs`, `sweepProvisioningLeftovers`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Worker task queue                                                                 | —                                                      | —          | proper-lockfile lease                                                                                              | —                                             | Single consumer; cross-directory rename claims                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Worker status (`.tasks/worker-status.json`)                                       | —                                                      | —          | —                                                                                                                  | —                                             | Unlocked: a full-snapshot temp+rename makes read-modify-write moot, so last-write-wins is correct. Writer is whichever host holds the worker task-queue lease (row above), which a pre-`start()` failure or a lock loss is recorded under too; readers are Lambda `GET /admin/status` and the not-ready 503, stale-tolerant. Up to ~`taskTimeoutMs` writer overlap possible right after a lock compromise (old holder still draining) — harmless, since every write is a complete snapshot, never a merge (task-queue/worker-status.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Seen markers (`.people/seen/*`)                                                   | —                                                      | —          | —                                                                                                                  | —                                             | Named by hex id; write-once by temp + `link()` (people-store.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Recent shares (`.people/shares/*.json`)                                           | ✔ path key                                             | ✔          | ✔ try-once                                                                                                         | —                                             | After branch.json's lock is released; skipped when busy; kept 12 months                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Bulk working-tree mutations (git checkout/merge/rebase — including the worker's
ff-only base-branch refresh in `refreshBaseBranchWorkspace()` and cone re-apply in
`reapplySparseCones()` — sync, CLI sync, migrate) go
through `invalidateBranchContentCaches()` in content-index-generation.ts, which bumps
the `content-index` **and** `schema` markers — a rebase can pull in upstream
`.collection.json` changes, so both caches must be told. `invalidateContentIndexesDurable()`
(content-index marker only) is for content-only bulk mutations (the duplicate-id repair in
`api/admin-branch-health.ts`); `ContentStore` bumps the marker itself (`recordOwnMutation()` ->
`bumpContentIndexGeneration()`). Settings workspaces skip
markers entirely (`skipIndexMarker` on GitManager); their two mutable files follow the
mutable-JSON recipe instead (see the table row and
`authorization/settings-file-store.ts`).

`.canopy-meta/` is never content: every stage-all skips it and the worker's dirty
checks ignore it (`utils/git.ts`). `.git/info/exclude` cannot hide a file an adopter has
committed, so the schema cache lives under `.git/` instead (`schemaCacheDir`); what the worker
does about committed state is in `worker/canopy-state.ts`.

## Content writes vs. the rebase loop [SYNC-C1]

The worker's rebase loop (`runRebaseCycle`, worker/rebase.ts) and Lambda's `ContentStore`
mutate the **same branch working tree** on shared EFS. The in-process mutex does not
cross that boundary, and the loop's "skip dirty branches" check is plain check-then-act.
Git refuses to replay a commit, or fast-forward to a merge, over a modified file it would
change, so a racing save is not overwritten in place. But a save landing after the rebase
starts (a window spanning fetch, replay and merge, as git subprocesses on EFS) makes the
next replayed commit fail, and the `git rebase --abort` that follows hard-resets the tree,
discarding it.

The editor has already received a 200: an acknowledged write rolled back. "No writes to the wrong file" is therefore not a sufficient
statement of write-path safety.

The fix is one server-enforced lock per branch root
(`utils/content-write-lock.ts`, layer 3), used **asymmetrically**, because the worker
retries every branch automatically each sync cycle (~5 min) while the editor is a person
waiting on a save:

- **The worker yields.** It acquires with zero retries
  (`tryAcquireContentWriteLock`) _before_ the dirty check — so that check is itself
  inside the lock — and holds it across the whole rebase, every round, the merge, and any
  `--abort`, releasing in a `finally` so a throw cannot strand it. On contention it logs,
  records the branch in the cycle summary's `skippedLocked` (surfaced in
  `worker-status.json` and the admin panel, alongside `skippedDirty`), and retries next
  cycle. The refresh heartbeat is a timer on the worker's event loop and every git step
  is an awaited subprocess, so it keeps firing for the length of the hold; the field merge's
  synchronous part is one entry at a time, seconds at most, between them.

  Two more destructive steps live inside this hold deliberately:
  - **Interrupted-sync recovery** (`worker/rebase-recovery.ts`), for a clone a killed worker
    left mid-rebase or mid-merge, whatever its branch's status: in a pass at the start of each cycle, before
    the GitHub fetch, and first in `rebaseOneBranch`. A crashed worker holds no lock, so saves can
    have landed since. It commits what is on disk under `refs/canopy/recovered/`, then makes the
    tree match the branch's ref, wherever that stands: it never moves the ref, so no commit is
    lost. A save to an existing entry leaves the tree, listed by System health; a new entry stays,
    and so does every save where a merge does not write.
    It can itself be killed anywhere and run again. A commit is refused
    until then (`refuseMidSync`, utils/sync-marker.ts). Git's own lock files are deleted once 10
    minutes old, which no request or draining worker outlives.

  - **The exit guarantee**, in the same `finally` that releases the lock: a `git rebase --abort`,
    so no exit path leaves a clone mid-rebase while the lock is held. In the outer per-branch `catch` it would run _after_ the release, over a concurrent
    save. Once either lock is lost the worker aborts nothing: the next recovery, which copies
    first, deals with the rebase.

  `.git/canopy-rebase`, written before a rebase and removed once its rewrite is recorded, tells of a
  rebase that finished just before its worker died (`finishRewrite`,
  worker/rebase.ts). It blocks nothing. `.git/canopy-merge` stands while `moveClone`
  (worker/github-commits.ts) moves the clone; one still at its `tip` is half moved, which
  `isTreeMidSync` (`utils/sync-marker.ts`) reports, as it does git's rebase state.

- **Writers wait, briefly, then fail loudly.** `write`/`delete`/`renameEntry` wrap their
  existing `withLock` critical section in the lock with a short bounded wait
  (`DEFAULT_CONTENT_WRITE_LOCK_WAIT_MS`, 2s; retrying only on `ELOCKED`). A rebase holds
  the lock far longer than any wait an interactive save can absorb, so the wait exists to
  absorb handoff and short holds — everything longer becomes `BranchSyncingError` (a
  `ContentConflictError` subclass, so every existing 409 mapping keeps working) whose
  message says the branch is busy (syncing, or another save in flight) and to retry,
  rather than blaming another editor. The message names both causes because the lock has
  both: it is per-branch-root, so this is the **writer-vs-writer** budget as well as the
  rebase one, and every write to a branch serializes behind it, not only writes to the
  same entry.
- **Reads never take it.** An EFS round-trip on every read is not an acceptable price,
  and a read racing a rebase gets an older or newer file, never a destroyed one.

**A holder writes through its lease, so losing the lock stops the write.** Each hold owns a
directory of its own name in `.canopy-meta/content-write.leases` (`ContentWriteLease`). An
acquirer creates its own, then deletes every other, before it does anything else. A file is
written by staging it inside the lease and renaming it into place, so once a takeover has deleted
the lease the rename fails, however late it runs: `rename()` and `rmdir()` are decided by the
file server. Two acquirers that both judged a marker stale each delete the other's lease, so at
most one of them can write. One held up since it made its marker checks that the marker is still
its own before it deletes any lease, so it does not evict the holder that replaced it. Changes that are not a file replacement (a delete, a rename, a
commit, a push) call `lease.assertHeld()` right before; a suspension between that check and the
step it guards is the residual gap. A process of a version without leases can take the lock from one
with them without revoking its lease; the marker, found missing or replaced at release, then
reports the outcome as unknown. Code under a lock its caller took gets the lease from
`heldContentWriteLease`.

**A content write is a read-modify-write of the content file itself.** To stop editor
saves deleting the file's comments, `ContentStore.write` re-serialises onto the file's own
parsed YAML document rather than a fresh one (`utils/content-serialize.ts`). That is the
expensive, synchronous part, so it runs before the lock is taken. Under `withLock(lockKey)` and
this lock the file is read again, in the same open the `expectedVersion` check takes its mtime
from, and the prepared text is used only if the bytes are exactly those it was made from;
otherwise the locks are released and it is made again. So the bytes reconciled against are still
the bytes OCC validated. Submit's stamp is the exception, serialising under the lock its caller
holds, one entry at a time. What bounds each run is the entry: serialising is linear in its
size, and the API refuses one over `MAX_ENTRY_VALUES` (`validation/entry-size.ts`).

**Editor saves are OCC-checked against the file's mtime, and the API has no blind update.**
A read returns `version` (the mtime), and an update must send it back as `expectedVersion`.
An omitted token means create-only (`null`), so a write that lost its token gets a 409, never
an unchecked overwrite. A token whose file is gone is a 409 too (`ENTRY_GONE`): only a create
brings a deleted entry back. The check is that in-lock open, ahead of `mkdir` and the create-only
guards; an open, not a `stat`, because opening revalidates against the NFS server (fact 2).
`ContentStore.write`'s `undefined` (skip the check) is for direct store callers only. The editor keys tokens by
branch + contentId, the same key as its drafts, and `saveEntry` refuses a save it holds no
token for (api/content.ts, editor/hooks/useEntryManager.ts).

**Who takes it:** everything that mutates a branch working tree a rebase could revert —
`ContentStore` `write`/`delete`/`renameEntry`/`restore`/`replaceRaw`; the admin repair-content-duplicates action;
schema mutations (`SchemaOps`, and CLI migrate in a branch clone, via `withBranchSchemaLock`);
`submitBranch` from checkout through push, since a commit made while the rebase is stopped
on a conflict lands on the branch and its `--abort` resets the branch past it; `commitFiles`;
CLI sync's content
replace, merge and merge abort; and, try-only, the worker's rebase, base-branch refresh,
sparse-cone re-apply and GitHub-commit step. Approve, Request changes and resolve-entry's `keep`
take it against a half-recorded merge or moved head; resolves clear conflicts under it.
Outside it by design: the asset store, which lives outside every clone (assets/factory.ts); provisioning, already exclusive with the rebase; and the settings
workspace, which no rebase touches.

The marker lives under `{branchRoot}/.canopy-meta` (git-excluded, never dirtying the tree
or a publish commit) and anchors on its own path, so it cannot alias the
provisioning lock (layer 3).

### Lock acquisition order

One global order; nothing holding a lock takes one to its left:

**provisioning → content-write → schema surrogate (`withLock`, then its lockfile) →
`withLock` content-ID keys and per-file metadata lockfiles (`branch.json`, comments, merge conflicts).**
Recent-shares locks never nest with `branch.json`'s.

The worker takes the first two try-only, so it never waits on a writer; writers take the
content-write lock with a bounded wait and never take provisioning inside it. None is
re-entrant: a nested content-write acquisition fails busy and a nested `withLock` hangs, so
nothing holding the content-write lock may call `ContentStore.write`. Submit's `stampOnPublish`
fill calls `fillEmptyFieldWhileHoldingWriteLock`, which takes no lock and throws unless called
inside `withContentWriteLock` (`heldContentWriteLease`, tracked in AsyncLocalStorage).

## Residual staleness windows (accepted, bounded)

Named A/B/C/E for continuity with the original analysis
(`.claude/future-tasks/resolved/index-staleness-multiprocess.md`):

- **(A) Attribute caching, benign direction:** another host may not see a new marker
  for up to the cache window (~3–60s); it keeps serving its stale cache until then.
- **(B) Probe throttles:** freshness checks are debounced (e.g. 1s in
  `ContentStore.idIndex()`); staleness up to the throttle.
- **(C) Self-adoption:** a store that adopts the token of its own bump can miss one
  concurrent foreign bump.
- **(E) Fresh-token/stale-scan, malignant direction:** a regeneration whose reads are
  served from stale NFS caches records a NEW token against PRE-mutation data.
  Structurally unfixable with a filesystem marker. Scope differs by consumer: for the
  in-memory ContentId index it poisons one process until its (per-request) lifetime
  ends or the backstop fires; for durable snapshots it would be shared by all hosts
  until the next bump — which is why the eager-regen and suspicious-miss mitigations
  above exist.
- OCC cross-host blind spot (layer 2's non-guarantee) — closed by layer 3 where it
  matters.
- **User metadata** (`auth/user-metadata-lookup.ts`): a per-process LRU in front of the
  auth plugin, never persisted or shared, so each process can show a renamed user's old
  name until its 5-minute TTL lapses. `CachingAuthPlugin` bypasses it, answering from the
  worker-written file cache; canopycms-next wraps every plugin with `verifyTokenOnly` in
  one (`packages/canopycms-next/src/context-wrapper.ts:324`).
- **PR body comment and review blocks** (`api/pr-comment-sync.ts`): GitHub's PR update takes no
  expected version. Worker tasks run serially and the direct path holds a per-branch
  in-process lock; two containers, or a human editing the body meanwhile, can lose one
  write until the body's next update.

All are bounded by per-request store lifetimes, throttled backstops, a TTL, and the next
mutation's bump. None of them cause a write to land in the wrong _file_ — that is
prevented independently (existence guard, ID locks, server-enforced locks, and the
duplicate-ID guard below). Read that narrowly: "the right file" is not the same as
"the write survives". Without [SYNC-C1] above, a correctly-targeted, already-acknowledged
write can be rolled back wholesale by the worker's rebase; that lock prevents it, but for a
crash, whose recovery keeps a copy, and a worker frozen past its lease, whose git writes on when
it wakes.

## Duplicate content IDs vs. the write path [F1]

A duplicate embedded content ID (rename-crash debris, or a merge landing two files that
share one ID) is **quarantined, not fatal**: `ContentIdIndex.buildFromFilenames()` keeps
one deterministic winner (string-MIN of the relative paths, so every host agrees) and
drops the loser from the index, recording it for `branch-health` and the
`repair-content-duplicates` admin action.

Quarantine is an **index** decision and nothing more. The dropped file is not inert: slugs resolve by directory scan (`ContentStore.buildPaths()`), which knows
nothing about the quarantine, so the dropped file stays fully addressable by
collection+slug and a stale editor tab can still save to it.

That is a hazard specifically for `write()`, because its post-write index repair reads
"the index puts this ID somewhere else" as "the slug changed" and `unlink`s that other
path. With a duplicate, that other path is a **different document**, so an unguarded save
would silently delete the kept file and return 200. `write()` therefore refuses first, with
`DuplicateContentIdError` (a `ContentConflictError` subclass → 409 carrying its own
message, naming both files and the repair action). Two independent detections, because
neither alone is sufficient: the index's own quarantine record (catches a duplicate in
another directory, and ID-addressed writes to a fresh third path, but needs a fresh
index), and a disk check that the write's target **and** the indexed path both exist
right now (freshness-independent, covers the ordinary slug-addressed save). A third,
in-directory scan in the `existingId` existence guard refuses when two files there carry
the ID, so that guard can no longer pass or 409 depending on `readdir()` order.

`delete()` and `renameEntry()` are deliberately **not** blocked: each only ever touches
the file the caller addressed (they look the entry up by path, and the dropped path is
not in the index at all), so neither can lose the kept file — and leaving them open
means a duplicate can still be cleaned up by hand without an admin.

**The rule this generalizes to:** an index is a hint about where an ID lives, never
authority to delete. Before removing a path you derived from the index rather than from
the caller's own request, prove the ID identifies exactly one file.

## Tag legend

Source comments carry grep tags so every participant in a cross-file rule can be
found with one search. A tag is only useful if it resolves to a definition, so every
tag must be defined in this table; undefined severity tags such as `[HIGH-n]` are not
used. **If you add a tag, define it here.**

| Tag         | Meaning                                                                                                                                                                                                                                                                                                                                                                | Defined in                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `[PROV-1]`  | A final branch directory only ever appears by `rename()`, with `.canopy-meta/branch.json` already inside it, so a kill leaves its name absent or complete                                                                                                                                                                                                              | `branch-provisioning.ts`; "Who uses what"        |
| `[SYNC-C1]` | Cross-host exclusion between content writes and the worker's rebase loop                                                                                                                                                                                                                                                                                               | "Content writes vs. the rebase loop" above       |
| `[SYNC-H1]` | The history-rewrite marker and its cache invalidation                                                                                                                                                                                                                                                                                                                  | "The four layers" above                          |
| `[SYNC-M2]` | The settings-branch reconcile loop is **per-branch best-effort**. One unreadable or partially-written ref must cost its own branch, not the whole sync cycle — an unguarded `rev-list` there throws out of `syncGit()` entirely, skipping `pushSettingsBranches`, `refreshBaseBranchWorkspace` and `runRebaseCycle`, and recurs every cycle because nothing self-heals | this table, plus `worker/git-sync.ts`            |
| `[SYNC-M3]` | A settings branch present in `remote.git` but absent from GitHub's tracking refs was pushed **locally** and has never reached GitHub. That combination is the discriminating signature: in the supported two-deployments-one-repo case a foreign branch arrives via the GitHub fetch and therefore always has a tracking ref                                           | this table, plus `worker/git-sync.ts`            |
| `[F1]`      | Duplicate content IDs vs. the write path                                                                                                                                                                                                                                                                                                                               | "Duplicate content IDs vs. the write path" below |
| `[SLUG]`    | Slug-routability enforcement at the write boundary                                                                                                                                                                                                                                                                                                                     | `static/AGENTS.md`, and `ContentStore.write()`   |
| `[REDACT]`  | Error text that is persisted or served on a path reaching a browser, and must go through `sanitizeErrorMessage`                                                                                                                                                                                                                                                        | `utils/error.ts`                                 |

## Recipes

**Adding a regenerating cache** (rebuild-by-scan): follow the marker protocol —
choose a resource key; bump (`mustSucceed`) in your `invalidate()`; capture-before-scan
and embed the token in the snapshot; strict snapshot `version === N` check; compare
embedded vs live token on read; skip persisting on marker read errors; dedup in-process
regenerations; if the snapshot is durable, add eager regen on the mutating host and a
suspicious-miss backstop. Reference implementations: `branch-registry.ts` (durable,
with backstops) and `branch-schema-cache.ts`.

**Adding a per-process memo over a durable snapshot**: memoize only the parse. Every read
re-runs the snapshot's freshness checks, and the entry is keyed on the file's identity from
an fstat of an open handle, because a marker match misses window E's same-token rewrite.
`BranchSchemaCache`'s class doc and its write path give the rules.

**Adding a call-scoped memo** (a `Map` you create at the top of one operation and drop when
it returns — e.g. `ReferenceResolveCache`): none of the above applies, and adding a marker
protocol to one would be cargo-culting. The test is lifetime, not shape: a memo that cannot
outlive the object whose freshness it depends on inherits that object's staleness properties
and introduces none of its own. Keep it that way — never hoist one to module scope, never
persist it, never reuse one across requests, and key it on something a rename cannot
invalidate (a content ID, not a path). Memoize the in-flight **promise**, not the settled
value, so concurrent callers collapse rather than racing. Decide deliberately whether misses
are cached: caching them buys within-batch consistency at the cost of any per-occurrence
retry the uncached path would have given you, so say which you chose and why.

**Adding a mutable JSON file** (read-modify-write): wrap mutators in
`withLock(resolvedPath)`; write via `writeOccJsonFile` with `withOccRetry`; translate
`OccWriteConflictError` to your public error type **at the boundary, after retries**
(translating inside the write path silently disables the retry predicate). Add `withOccFileLock` when a cross-host lost
update is unacceptable. Always `path.resolve` the root that feeds your lock key.
Reference implementations: `comment-store.ts`, `branch-metadata.ts`,
`authorization/settings-file-store.ts`.

**Git-committed files are a special case.** OCC `version` counters only mean something
in files git never rewrites (`.canopy-meta/*`). In a file that merges/rebases rewrite
wholesale, the counter can move backwards or vanish, so it cannot be a correctness
mechanism: the settings files keep OCC as defense-in-depth with the lockfile as the
actual guarantee (see `settings-file-store.ts`'s doc comment), and `.collection.json`
skips OCC fields entirely — an adopter-visible schema file gets no version/writeId
churn — relying on layers 1+3 via a coarse per-branch surrogate lock at
`.canopy-meta/schema` held across each full read-modify-write
(`schema/schema-store.ts`'s `withSchemaLock`).

**Bulk tree mutation** (anything git-like that rewrites many files): call
`invalidateBranchContentCaches(branchRoot)` after the mutation completes — and if it
rewrites the working tree of a branch editors can write to (checkout/merge/rebase/reset),
take the content-write lock around it too (`withContentWriteLock`, or
`tryAcquireContentWriteLock` if your caller can retry later), and check it is still held before
each step that changes the tree. Cache invalidation tells
readers the tree changed; only the lock stops a concurrent save from being reverted by
it.

**Never do:** build a workspace at its final path (build in a dot-prefixed sibling and
rename, [PROV-1]); counters in marker files (lost-update prone); `writeFile({flag:'wx'})`
for exclusive creates (not crash-atomic); trusting a post-rename read-back across
hosts; locking on physical paths that a rename can invalidate; a fixed sleep as a
cross-host correctness mechanism; long synchronous work under a lock; deleting a file the caller did not address because
an in-memory index says its ID moved (see [F1] above).

## Testing patterns

All in use today; copy them rather than inventing new ones:

- **Deterministic interleavings** over sleeps: a `protected` scan/resolve hook
  overridden by a test subclass with a manually-resolved deferred
  (`branch-registry.test.ts` "self-heals the GIT-M1 race",
  `branch-schema-cache.test.ts`), or gating a specific fs call
  (`content-store.test.ts` rename-race tests).
- **Foreign-host simulation:** overwrite the marker file directly — that _is_ what
  another host's bump looks like locally.
- **Process-boundary smoke test:** spawn plain `node -e` (not tsx — sandbox-hostile)
  to mutate files + bump the marker from a real second process
  (`branch-schema-cache.integration.test.ts`).
- **Settle/backoff injection:** stores accept `{ settleMs: 0 }` in tests; keep suites
  fast, never assert on wall-clock sleeps.
- **Regression honesty:** when fixing a race, check the new test reproduces the
  corruption against the pre-fix code (stash the fix, run, restore).

## Settings workspace init and background

`deploymentName` (namespacing the settings orphan branch
`canopycms-settings-{deploymentName}`) resolves from config or an environment variable
via `operating-mode/deployment-name.ts`'s `resolveDeploymentName`, which makes a
boot-time invariant with no locking primitive of its own: `SettingsWorkspaceManager.ensureGitWorkspace`
(settings-workspace.ts) checks, via `GitManager.repoExistsAt()`, whether a settings
workspace exists on disk and whether its checked-out branch matches the resolved name;
a mismatch throws instead of letting `GitManager.initializeWorkspace` run
`switch --orphan` + `git rm` on a populated workspace (orphan branches share no
history, so that sequence is not recoverable).

**The rename refusal comes from the guard, not from a lock — and that is deliberate.**
The guard runs **lock-free, before** any lock is acquired, and again **under** the lock
before init. It is never gated on winning a race: a deployment whose resolved
settings-branch name no longer matches the workspace on disk is misconfigured, not
contended, so it must refuse immediately rather than queue behind a live holder
(an in-place init can hold the lock for a while on slow EFS). The re-run under
the lock exists because the lock-free sample can go stale while waiting — the previous
holder may have created the workspace, or moved it onto _its_ settings branch, after we
looked — and acting on that stale sample is exactly the destructive path.

> ⚠️ Do not "simplify" this by running the identity check only once, under the lock, or
> by gating it on any "did I acquire it" flag.
> [`.claude/future-tasks/resolved/settings-workspace-init-lock-uncatalogued.md`](../.claude/future-tasks/resolved/settings-workspace-init-lock-uncatalogued.md)
> explains why both readings fail.

**Once ensured, a process does not ensure again.** `ensureGitWorkspace` remembers each
(settings root, branch name) it fully ensured, on success only, and on a hit reads only
`.git/HEAD`. Settings data is not cached: the files are read every request. A new branch
name, or a HEAD off the settings branch (removed, re-cloned, mid-clone), runs the full path,
guard and lock included.

**Settings init takes two layer-3 locks, `build` then `lock`.** A first clone follows
[PROV-1]: built in its own `.prov-settings-*` sibling, renamed in under `lock`, where a loser,
or a rename an occupied root refuses, drops its copy. Concurrent cold starts wait up to 15 s
for `build`'s holder to publish (a killed builder's marker stays live 90 s). An in-place
init takes `lock` with the patient wait, because `initializeWorkspace` is only _sequentially_
idempotent; the heartbeat keeps a slow EFS init from being judged stale.

Its anchor is its own dot-directory, `{workspaceRoot}/.settings-init`;
`settingsInitLockTarget()` (settings-workspace.ts) says why.
Replacing an empty settings branch with the remote's runs under this lock
(`GitManager.reconcileLocalSettingsBranch`).

**Background analysis**, in `.claude/future-tasks/resolved/`: `index-staleness-multiprocess.md`,
`efs-cross-process-concurrency.md`, `settings-file-occ-cross-host.md` and
`schema-store-rmw-protection.md`.
