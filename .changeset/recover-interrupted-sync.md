---
'canopycms': patch
---

### A branch whose sync was interrupted recovers by itself, and keeps a copy of what was saved meanwhile

<!-- migration
area: Worker
action: None
row: Interrupted syncs recover, with a copy of saves
-->

**What changed.** When the worker is killed while it updates a branch, its next sync puts the branch back, whatever its status and even while GitHub is unreachable. A lock file git left behind no longer stops the branch from syncing for good: it is deleted once it is 10 minutes old. The branch keeps every commit. New entries stay. A change saved to an existing entry between the kill and that sync leaves the editor, as before, but is no longer lost: every file is first copied to a git ref in the branch's clone, and System health shows "files to check" on the branch, naming those that may be someone's work. An update that finished just before the kill is now published, where the branch's next submit could be refused.

**To adopt.** Nothing. If a branch shows files to check, the [AWS guide](../docs/deploying-to-aws.md) says how to get them back.
