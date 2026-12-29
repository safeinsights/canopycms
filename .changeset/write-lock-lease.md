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
- Saving an entry takes time in proportion to its size.
- The editor's save refuses an entry whose structured data holds more than 50,000 values, counting every list item and field, or nests more than 30 levels deep.

One case is as before: if the worker dies while it updates a branch, a save to an existing entry made
before it recovers the branch can be discarded. The worker's log names the
files, except any the update had in conflict.

**To adopt.** Nothing, unless one of your entries is that large; split it.
