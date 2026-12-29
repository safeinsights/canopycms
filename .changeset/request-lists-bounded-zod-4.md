---
'canopycms': patch
---

### A request with an oversized list can no longer exhaust the CMS server's memory — **security fix**

<!-- migration
area: Auth
action: None
row: Oversized request lists are refused at once
-->

**What changed.** A signed-in user could send a few megabytes of wrong list items and make the CMS server use gigabytes of memory while it refused them. Every list in a request is now checked at a fixed cost, on `zod` 4 (4.6.6 or later) in place of `zod` 3. One request may hold at most 2,000 path-permission rules, 2,000 groups and 2,000 entry types; a save above that is refused. The same configs pass validation. Some generic messages for a wrong config or request read differently: a missing key says `Invalid input: expected string, received undefined` where it said `Required`. The config schemas `canopycms` exports, such as `CanopyConfigSchema`, are `zod` 4 schemas. A page that bundles your CanopyCMS config grows by about 14 KB compressed.
