---
'canopycms': patch
---

### An md/mdx body field can have any name — **behaviour change**

<!-- migration
area: Editing
action: None
row: The editor edits a body field of any name
-->

**What changed.** The editor shows and saves the file's body through the field marked
`isBody: true`, whatever its name. Before, a field not named `body` opened empty, the live
preview got the body as `body`, and a save dropped what was typed there without an error. A
content write whose `data` holds the body field with another value than `body` is now refused with
a 422 instead of dropping it.

**To adopt.** Nothing. A draft kept in the browser from before the upgrade, on an entry whose body
field is not named `body`, is refused on save if it lacks the body; refresh the entry from the
server and make the change again.
