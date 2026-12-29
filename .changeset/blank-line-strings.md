---
'canopycms': patch
---

### Text that starts or ends with blanks keeps its line breaks in YAML

<!-- migration
area: Editing
action: None
row: text with leading or trailing blanks keeps its lines
-->

**What changed.** In a `yaml` entry, and in frontmatter edited in place, some text of several lines read back
changed: a long line after a leading space lost its line break, and a string of only blanks and line breaks
could leave the file unreadable. Each is now written in a style that reads back as saved.
