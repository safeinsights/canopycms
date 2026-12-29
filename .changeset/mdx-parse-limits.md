---
'canopycms': minor
---

<!-- migration
area: MDX
action: None
row: Bodies too costly to parse are refused at once
extends: mdx-safe-render
-->

**What changed.** A markdown or MDX body that the parser could take many seconds over is refused before it
is parsed, at save and by `renderMdx`: one over 100,000 characters, a line over 4,000, more than 20,000
with no blank line, or thousands of marks, table cells or list items. One entry's markdown may hold 200,000
characters in all. The message says which, and where. `import` and `export` are refused without being read,
so the rest of such a body is still checked and shown. A field already holding such a body saves while
unchanged, and an edit to one is written whole, without keeping the formatting around it.
