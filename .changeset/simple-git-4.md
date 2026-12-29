---
'canopycms': patch
---

### simple-git 4, and git that is killed counts as failed — **security fix**

<!-- migration
area: Branches
action: Optional
row: simple-git 4; `defaultBaseBranch` must be a valid branch name
-->

**What changed.** `canopycms` now depends on simple-git 4, which clears four published advisories (GHSA-x6jw-m9v5-85vh, GHSA-g4wm-2vf7-vfgr, GHSA-858h-whjf-mvg5, GHSA-v5rq-49vh-5v5c). Nothing an editor can send was found to reach any of them. A merge, push or other git command that the system kills, for example when memory runs out, now fails and is retried or reported instead of being recorded as done. A settings workspace that git cannot open, because its `.git` is damaged or another user owns it, now keeps its `.git` and any unpushed commits. A CMS process that has to open it answers 503, except `/admin` for bootstrap admins, until you repair it, or move the whole workspace aside to have it cloned again. A `defaultBaseBranch` that is not a valid branch name is refused when the config loads.

**To adopt.** Nothing, unless your `defaultBaseBranch` is not a valid branch name. The `canopycms` commands and the dev server no longer pass on `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_SSH_COMMAND` or an editor or pager variable to git; your identity, trace variables and `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM` and `GIT_CONFIG_COUNT` still apply to git run in your project.
