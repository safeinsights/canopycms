---
'canopycms': patch
---

### Deleting or restoring an entry keeps another editor's reorder

<!-- migration
area: Editing
action: None
row: Delete and restore keep others' order changes
-->

**What changed.** Deleting an entry, or restoring a deleted one, now changes only that entry's place
in its collection's manual order. Before, either wrote back the whole order as it stood when the
request began, undoing a reorder, delete or restore another editor made meanwhile. A delete
or restore the server could not confirm, because it lost the branch's lock once the file had
changed, now tries to update the order too.
