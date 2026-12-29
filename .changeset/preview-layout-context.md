---
'canopycms': patch
'canopycms-next': patch
---

### The preview layout is told the branch and entry

<!-- migration
area: Preview
action: Optional
row: `createPreviewPage`'s `layout` gets `branch` and `entry`
-->

**What changed.** `createPreviewPage`'s `layout` also receives `branch` and `entry`, so navigation
built from content can follow the previewed branch: `onBranch(branch).buildContentTree()`. Existing
layouts work unchanged.
