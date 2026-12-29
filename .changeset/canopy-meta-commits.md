---
'canopycms': minor
---

### A base branch that changes `.canopy-meta/` is not synced — **behaviour change**

<!-- migration
area: Worker
action: Repositories that track `.canopy-meta/`
row: base branch syncs stop while it writes `.canopy-meta/`
-->

**What changed.** While new commits on the base branch add or change files in `.canopy-meta/`, the worker
brings in nothing from it, as it already did for commits pushed to a branch. The retired
`schema-cache.json` there is the exception, now for both. That directory is CanopyCMS's own state and is
never committed. The message in System health names the files and the fix. The base branch syncs again once it drops them; a branch made while it had them may need repair.

**To adopt.** If your repository tracks `.canopy-meta/`, do this before you upgrade, with no branch waiting to be merged: run `git rm -r --cached .canopy-meta`, add
`.canopy-meta/` to `.gitignore`, and commit.
