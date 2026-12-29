---
'canopycms': patch
---

### A branch whose sync was interrupted takes changes again on the next cycle

<!-- migration
area: Worker
action: None
row: Interrupted syncs recover in every branch status
-->

**What changed.** When the worker is killed while it updates a branch, its next sync undoes the half-finished update, whatever the branch's status and even while GitHub is unreachable. If git's own lock file was left behind, that waits until the file is 10 minutes old. Commits and saved changes on the branch are kept. In dev, saving or submitting does the same. Until then a refused change says that the branch is still being updated.

**To adopt.** Nothing.
