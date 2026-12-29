---
'canopycms': patch
---

### A YAML field of only blank lines saves and reads back

<!-- migration
area: Editing
action: None
row: blank-line strings in YAML files read back
-->

**What changed.** In a `yaml` entry, a string of only spaces, tabs and line breaks could be written as a
block that read back changed, or left the file unreadable. It is now written in quotes.
