---
'canopycms': patch
---

### A request with an oversized list can no longer exhaust the CMS server's memory — **security fix**

<!-- migration
area: Auth
action: Optional
row: Oversized request lists are refused at once
-->

**What changed.** A signed-in user could send a few megabytes of wrong list items and make the CMS server use gigabytes of memory while it refused them. The cost of checking a request's lists is now bounded, on `zod` 4 (4.6.6 or later) in place of `zod` 3. One request may hold at most 2,000 path-permission rules, 2,000 groups and 2,000 entry types; a save above that is refused. Apart from [`defaultBaseBranch`](./simple-git-4.md), the same configs pass validation. Some generic messages for a wrong config or request read differently: a missing key says `Invalid input: expected string, received undefined` where it said `Required`. A page that bundles your CanopyCMS config grows by about 14 KB compressed.

**To adopt.** Nothing, unless you use the config schemas `canopycms` exports, such as `CanopyConfigSchema`, with your own `zod`. They are `zod` 4 schemas now: move that code to `zod` 4, and read `error.issues` in place of `error.errors`.
