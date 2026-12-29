---
'canopycms': patch
---

### A branch whose sync was interrupted takes changes again on the next cycle

<!-- migration
area: Worker
action: None
row: Interrupted syncs recover in every branch status
-->

**What changed.** When the worker is killed while it updates a branch, its next sync undoes the half-finished update, whatever the branch's status and even while GitHub is unreachable. If git's own lock file was left behind, that waits until the file is 10 minutes old. Commits on the branch are kept, and so is whatever was saved, renamed or deleted after the update stopped. If the worker was killed while it was writing files, changes made within ten seconds of that, and a deletion of an entry the update was changing, are put back instead. The files found on disk are first copied to a git ref in the branch's clone, which the worker's log names, so any of them can be read back. In dev, saving, submitting or reviewing does the same, and never touches a rebase that a developer is running there. Until then a refused change says that the branch is still being updated.

**To adopt.** Nothing.
