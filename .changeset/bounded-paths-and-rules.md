---
'canopycms': patch
---

### Permission rules and content paths have limits — **behaviour change**

<!-- migration
area: Auth
action: Optional
row: Limits on permission rules and content paths
-->

**What changed.** Saving permissions refuses a new rule that is over 1,024 characters; uses `{ }`,
`[:` or groups such as `+(a|b)`; uses `*` or `[` more than twice in one folder or entry name; uses
`**` more than twice; or has other wildcards in more than five names. The message names the rule
and what to change. The Permissions panel writes no such rule unless a folder's own name holds
those characters. Stored rules stay in force, and the server logs each one a save would refuse.
The CMS API also refuses a content path over 1,024 characters, and content reads and writes refuse
a folder or entry name over 255.

**To adopt.** If the log reports a stored rule, replace it: read the rules with
`GET /permissions` on the CMS API as an admin, and send the corrected list with
`PUT /permissions`.
