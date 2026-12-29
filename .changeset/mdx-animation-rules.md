---
'canopycms': minor
---

<!-- migration
area: MDX
action: List tag-named prop values
row: MDX judges authored and plugin elements by one rule set
extends: mdx-safe-render
-->

**What changed.** The save check and `canopycms/mdx` judge every element by one set of rules, whether
an author wrote it or a plugin made it. They now also refuse:

- SVG animation of link and handler attributes;
- a prop value that names a tag such as `script`, `iframe`, `form` or `link`, whatever the prop,
  except in text props such as `title`;
- `target` other than `_blank` and `_self`, `rel="opener"`, and styles positioned over the page;
- ids starting `__` or named like a bundler's globals;
- script directives such as `x-init` and `hx-on:click`, and any `on…` prop but a few plain words;
- `<style>` and `<iframe>` elements made by a plugin.

A field already holding one saves while unchanged.

**To adopt.** If a component takes a prop whose value is such a word, list every value that prop takes
in `mdxAllow` (`variant: ['primary', 'link']`), and the component's other props with it. If a plugin
makes a frame, have it name one of your components instead.
