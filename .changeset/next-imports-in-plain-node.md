---
'canopycms-next': patch
---

### Plain Node can import `canopycms-next` — **fix**

<!-- migration
area: Reading
action: None
row: canopycms-next loads in Node and Vitest unbundled
-->

**What changed.** Importing `canopycms-next` outside a bundler failed with `Cannot find module 'next/server'`, and on React 18 with a missing `cache` export. It now loads, so a script or a test can use `entryToMetadata` and the rest directly.

**Now deletable.** `canopycms-next` in Vitest's `server.deps.inline`. Keep `canopycms` there if a test imports `canopycms/client`, which loads CSS.
