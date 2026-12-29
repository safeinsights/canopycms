---
'canopycms': patch
---

### Commits to `.canopy-meta/` are not brought in from the base branch

<!-- migration
area: Worker
action: Optional
row: base commits that write `.canopy-meta/` are held back
-->

**What changed.** The worker doesn't bring in commits from the base branch that add or change files
in `.canopy-meta/`, as it already didn't for commits pushed to a branch. The retired
`schema-cache.json` there is the exception, now for both. That directory is
CanopyCMS's own state and is never committed. The message in System health names the files and the
fix.

**To adopt.** If your repository tracks `.canopy-meta/`, run `git rm -r --cached .canopy-meta`, add
`.canopy-meta/` to `.gitignore`, and commit.
