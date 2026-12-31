---
'canopycms': patch
---

### A branch whose sync was interrupted while merging recovers too, and is never submitted half updated

<!-- migration
area: Worker
action: None
row: Interrupted merges recover, and a half-updated branch cannot be submitted
-->

**What changed.** When the worker was killed while it brought the base branch or commits from GitHub into a branch by a merge, the branch could be left with part of those changes, and a later submit could commit them as the editor's own work. Now the next sync undoes the half-made update and makes it again. Until then a submit is refused as busy. Changes already saved to other entries stay in the editor; one saved meanwhile to an entry the update writes is copied and listed in System health under "files to check". An update that fails part-way without the worker dying, as on a full disk, is undone at once.

**To adopt.** Nothing. A branch left like this by an earlier version is reported in System health and needs one manual step, in the [AWS guide](../docs/deploying-to-aws.md). Do not delete its `.git/index.lock`.
