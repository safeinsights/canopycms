---
'canopycms': patch
---

### Read errors no longer include file paths — **behaviour change**

<!-- migration
area: Reading
action: Optional
row: a failed read throws `UNREADABLE`; the log has the cause
-->

**What changed.** At request time, a content read that fails on the file itself (unreadable, or not
valid JSON or YAML) throws a `ContentStoreError` with the code `UNREADABLE` and a fixed message.
The server log has the cause. A requested branch whose metadata is damaged reads as a missing
branch. In a content read, errors for a missing remote or an unknown base branch name no path
either, and neither does loading an unreadable settings file. A build still gets the original error.

**To adopt.** If you match on the text of a read error, check `code` instead.
