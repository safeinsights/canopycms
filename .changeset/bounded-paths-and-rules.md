---
'canopycms': patch
---

### Permission rules and content paths have limits — **behaviour change**

<!-- migration
area: Auth
action: Optional
row: Limits on permission rules and content paths
-->

**What changed.** Saving permissions refuses a new rule that is over 1,024 characters, uses `{ }`
or `( )` alternatives such as `+(a|b)`, or uses `*` or `[` more than twice in one folder or entry
name, or `**` more than twice; the message names the rule and what to change. The Permissions
panel writes no such rule for an ordinary path. Stored rules keep working, and the server logs each one a save
would refuse. The CMS API also refuses a content path over 1,024 characters, or with a folder or
entry name over 255.

**To adopt.** If the log reports a stored rule, replace it: read the rules with
`GET /permissions` on the CMS API as an admin, and send the corrected list with
`PUT /permissions`.
