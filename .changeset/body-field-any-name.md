---
'canopycms': patch
---

### An md/mdx body field need not be named `body` — **behaviour change**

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

**To adopt.** Nothing. When you rename a body field, ask editors to save first: unsaved text typed
under the old name can't be shown in the form. A save that could lose it is refused, and hands the
text back to copy.
