---
'canopycms': patch
---

### The rich-text editor is updated for upstream security fixes — **security fix, behaviour change**

<!-- migration
area: Editing
action: None
row: MDXEditor 4.6.8; HTML in markdown follows MDX's tag rules
-->

**What changed.** `@mdxeditor/editor` is raised to 4.6.8, which has the upstream fixes for GHSA-jwgv-rqr8-p4q2 and GHSA-hrjm-r92m-hrg3. HTML tags the rich-text editor reads in a plain markdown field or body follow [the tag and attribute rules MDX already has](../README.md#mdx-content-cannot-run-code): a save adding a tag or attribute outside the safe set is refused, naming the tag and its line. Tags in backticks or a fenced code block are text, and a field saved unchanged keeps what it holds. `executable: true` on the field turns the check off.
