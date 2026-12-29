---
'canopycms': minor
---

<!-- migration
area: MDX
action: Optional
row: Bodies too costly to parse are refused at once
extends: mdx-safe-render
-->

**What changed.** A markdown or MDX body that would take the parser many seconds is refused at save and by
`renderMdx`: one over 100,000 characters, one with a stretch of about 28,000 characters and no blank line
in it (fewer with many links or marks, or in one line), or one with thousands of table cells or list items, or long `{…}` values. One entry's markdown may
hold 150,000 characters in all. The message quotes where the costly part starts. `import` and `export` are
refused without being read, so the rest of such a body is still checked and shown. A field already holding
such a body saves while unchanged. An edit to one is written without keeping the formatting around it, and
a merge of one that both sides changed is a conflict.

**To adopt.** Nothing, unless a body is that large: divide it, or put blank lines in its longest list or
paragraph and make two of a long table.
