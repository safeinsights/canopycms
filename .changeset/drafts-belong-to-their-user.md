---
'canopycms': patch
---

### Unsaved drafts stay with the person who made them — **security fix**

<!-- migration
area: Editing
action: None
row: Unsaved drafts are kept per user
-->

**What changed.** Unsaved edits are kept in the browser, and were kept per branch only: the next person to sign in on the same browser saw the previous person's edits as their own unsaved changes, and could save them under their own name. They are now kept per user and branch, so each person sees only their own and finds them again on signing back in. Signing in as someone else in another tab no longer lets an editor already open send the first person's edits under the new sign-in: the editor names its user on each request, the CMS API refuses a request from another user's editor (412, code `EDITOR_USER_MISMATCH`), and the open tab switches to the new user's own editor and says so.

**To adopt.** Nothing in code; requests that don't come from the editor are not checked. Edits left unsaved before the upgrade stay in browser storage but no longer appear, so ask editors to save first. Drafts remain in the browser's own storage after sign-out, as before: on a shared machine, separate browser profiles are still the way to keep them from someone who inspects that storage.
