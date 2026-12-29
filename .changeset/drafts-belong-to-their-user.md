---
'canopycms': patch
---

### Unsaved drafts stay with the person who made them — **security fix**

<!-- migration
area: Editing
action: None
row: Unsaved drafts are kept per user
-->

**What changed.** Unsaved edits are kept in the browser, and were kept per branch only: the next person to sign in on the same browser saw the previous person's edits as their own unsaved changes, and could save them under their own name. They are now kept per user and branch, so each person sees only their own and finds them again on signing back in. An open editor also checks who is signed in when its tab or window is returned to, so signing in as someone else in another tab switches it to that user's own editor.

**To adopt.** Nothing in code. Edits left unsaved in a browser before the upgrade do not reappear after it, so ask editors to save first. Drafts remain in the browser's own storage after sign-out, as before: on a shared machine, separate browser profiles are still the way to keep them from someone who inspects that storage.
