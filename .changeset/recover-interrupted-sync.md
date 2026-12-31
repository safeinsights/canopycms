---
'canopycms': patch
---

### A branch whose sync was interrupted recovers by itself, and keeps a copy of what was saved meanwhile

<!-- migration
area: Worker
action: None
row: Interrupted syncs recover, with a copy of saves
-->

**What changed.** When the worker is killed while it updates a branch, its next sync puts the branch back and makes the update again, whatever the branch's status. Before, the branch could stop syncing for good, lose saves, or have half of the incoming changes committed by a later submit as the editor's own work.

- The branch keeps every commit. An update that finished just before the kill is published.
- New entries stay in the editor. After an interrupted merge, so do changes to entries the update does not write.
- Any other change saved to an existing entry, between the kill and that sync, leaves the editor and has to be made again. It is first copied to a git ref in the branch's clone, and System health shows "files to check" on the branch, naming the files that may be someone's work. Some will be false alarms.
- Until the branch is put back, a submit is refused as busy: up to about 15 minutes, plus the time the worker is down. A lock file git left behind is deleted once it is 10 minutes old.
- An update that fails part-way without the worker dying, as on a full disk, is undone at once.

**To adopt.** Nothing. If a branch shows files to check, the [AWS guide](../docs/deploying-to-aws.md) says how to get them back. It also has the one manual step for a branch that an earlier version left half updated by a merge: System health says "Do NOT delete .git/index.lock" on it.
