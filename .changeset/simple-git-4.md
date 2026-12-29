---
'canopycms': patch
---

### simple-git 4, and git that is killed counts as failed — **security fix**

<!-- migration
area: Branches
action: Optional
row: simple-git 4; `defaultBaseBranch` must be a valid branch name
-->

**What changed.** `canopycms` now depends on simple-git 4, which clears four published advisories (GHSA-x6jw-m9v5-85vh, GHSA-g4wm-2vf7-vfgr, GHSA-858h-whjf-mvg5, GHSA-v5rq-49vh-5v5c). No path to any of them was found in CanopyCMS. A merge, push or other git command that the system kills, for example when memory runs out, now fails and is retried or reported instead of being recorded as done. A branch workspace that git cannot open, for example because another user owns it, is no longer deleted and cloned again. A `defaultBaseBranch` that git would not accept as a branch name is refused when the config loads.

**To adopt.** Nothing, unless your `defaultBaseBranch` is not a valid branch name. The `canopycms` commands and the dev server no longer pass on `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_SSH_COMMAND` or an editor or pager variable to git; your identity, `GIT_CONFIG_*` and trace variables still apply.
