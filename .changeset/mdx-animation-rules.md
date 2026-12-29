---
'canopycms': patch
---

<!-- migration
area: MDX
action: None
row: MDX refuses SVG animation of links and handlers
extends: mdx-safe-render
-->

**What changed.** The save check and `canopycms/mdx` refuse SVG animation of link and handler
attributes on every route to an element: `attributeName` naming a URL, handler or style attribute,
script URLs anywhere in `values`, `from`, `to` or `by`, and `as` or `component` naming an animation
tag. A field already holding one saves while unchanged.
