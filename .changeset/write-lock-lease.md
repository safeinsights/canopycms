---
'canopycms': patch
---

### A branch's write lock is never taken over from a live writer unnoticed, and large entries save faster — **behaviour change**

<!-- migration
area: Editing
action: Optional
row: Saves over 50,000 values or 30 levels are refused
-->

**What changed.**

- A save prepares its file before it takes the branch's write lock, so the lock is held only to check and write. A writer that loses the lock, however that happens, writes nothing more, and never reports success.
- Saves, submits and schema changes are refused as busy while the worker's rebase of the branch is unfinished, because undoing one would discard them.
- Saving an entry takes time in proportion to its size.
- The editor's save refuses an entry whose structured data holds more than 50,000 values, counting every list item and field, or nests more than 30 levels deep.

**To adopt.** Nothing, unless one of your entries is that large; split it.
