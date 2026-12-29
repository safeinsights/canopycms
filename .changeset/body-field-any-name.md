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
a 422 instead of dropping it, unless it is the file's own key sent back unchanged.

**To adopt.** Nothing. A draft typed into the empty field before the upgrade is refused on save
when the entry already has a body, since it would replace one its author never saw: copy the text,
choose "Refresh from server", and make the change again. The exception is a file that has a
frontmatter key named `body`: there the draft saves, and its text replaces the body.
