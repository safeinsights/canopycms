---
'canopycms': minor
---

<!-- migration
area: MDX
action: List values that pick tags
row: List the values of props that pick a tag
extends: mdx-safe-render
-->

**What changed.** The save check and `canopycms/mdx` judge every element by one set of rules, whether
an author wrote it or a plugin made it. They now also refuse:

- a component's value or list item that is `script`, `style` or `iframe`, a `script` or `iframe` key,
  and a value such as `form`, `embed` or `base` beside an off-site address;
- SVG animation of links, handlers, styles and targets;
- `target` other than `_blank` and `_self`, `rel` types not meant for a link, `position: fixed` and
  `sticky`, and non-raster `data:` addresses, save a plugin's images;
- ids and names that frameworks, React or scripts look up;
- directives such as `x-init` and `wire:click`, and most `on…` and `form…` props;
- `<style>` and `<iframe>` elements made by a plugin.

`mdxAllow.propValues` closes one prop to the values it lists, or says with `'text'` that the prop is only
shown, on top of `components`. A field's entry replaces the
site's for the same prop.
`renderMdx` takes a field's own allowlist as `fieldAllow`. A field already holding something now refused
saves while unchanged.

**To adopt.** These rules cover the HTML authors and plugins can produce, and the values that reach a
component's props, not what it does with them. If one picks its element from a prop, list that
prop's values: `propValues: { Heading: { as: ['h2', 'h3'] } }`. If one spreads its props onto an element,
list them all, in `components.<Name>.props`, and your other components beside it (`Callout: {}`), as an
unlisted one is then refused. One that puts a prop into raw HTML, a script or evaluated code
is outside the guarantee even then. If a prop only shows text and may hold a word such as `Style` or `Object`,
say so, even where `components` says `'string'`: `propValues: { Callout: { title: 'text' } }`. See
[MDX content cannot run code](../README.md#mdx-content-cannot-run-code). If a plugin makes a frame or a
`<style>`, have it name one of your components instead.
