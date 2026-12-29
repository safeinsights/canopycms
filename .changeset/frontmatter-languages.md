---
'canopycms': patch
---

### Frontmatter is YAML or JSON

<!-- migration
area: Reading
action: Optional
row: frontmatter in another language is refused
-->

**What changed.** An `md` or `mdx` entry's frontmatter is read as YAML, or as JSON after `---json`. A
file that names another language after its opening `---` can't be read.

**To adopt.** Nothing, unless an entry's first line names one: rewrite its frontmatter as YAML.
