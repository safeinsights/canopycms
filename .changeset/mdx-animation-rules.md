---
'canopycms': minor
---

<!-- migration
area: MDX
action: List values that pick tags
row: One MDX rule set for authored and plugin elements
extends: mdx-safe-render
-->

**What changed.** The save check and `canopycms/mdx` judge every element by one set of rules, whether
an author wrote it or a plugin made it. They now also refuse:

- a component's value, list item or key that is `script`, `style` or `iframe`, and one such as `form`,
  `embed` or `base` beside an address it could load or send to;
- SVG animation of links, handlers, styles and targets;
- `target` other than `_blank` and `_self`, `rel` types not meant for a link, `position: fixed` and
  `sticky`, and `data:` addresses except images a plugin draws;
- ids and names that frameworks, React or scripts look up;
- directives such as `x-init` and `wire:click`, `on…` props but for a few plain words or bare, and
  `form…` props;
- `<style>` and `<iframe>` elements made by a plugin.

`mdxAllow.propValues` closes one prop to the values it lists, or says with `'text'` that the prop is only
shown, and narrows nothing else. It applies on top of `components`. A field's merge into the site's by
prop, and replace the site's entry for the same prop.
`renderMdx` takes a field's own allowlist as `fieldAllow`. A field already holding something now refused
saves while unchanged.

**To adopt.** These rules guarantee what HTML authors and plugins can produce, and what values reach a
component's props, not what the component does with them. If one picks its element from a prop, or
spreads its props onto one, list its props' values: `propValues: { Heading: { as: ['h2', 'h3'] } }`. One
that puts a prop into raw HTML, a script or evaluated code is outside the guarantee even then. See
[MDX content cannot run code](../README.md#mdx-content-cannot-run-code). If a plugin makes a frame or a
`<style>`, have it name one of your components instead.
