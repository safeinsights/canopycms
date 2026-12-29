---
'canopycms': minor
---

### Render MDX drafts without running them — **security fix**

<!-- migration
area: MDX
action: Replace `evaluate` in previews
row: Render MDX drafts with `canopycms/mdx`
-->

**What changed.** `canopycms/mdx` renders an MDX body to React elements from its syntax tree, so nothing an editor
typed can run in the preview: `renderMdx(body, { components, allow, remarkPlugins, rehypePlugins })`
returns `{ content, issues, failed }`, with a placeholder wherever your `mdxAllow` or the base policy
refuses something. `renderMdxAsync` takes asynchronous plugins, and `requireMdx(result)` throws on a
refused body, for published pages.

The save check, which shares the renderer's rules, now also refuses: regular expression and bigint
values in `{…}`; an `id` such as `__NEXT_DATA__`; an object with a `__proto__` key or a `constructor` object;
and, on a component, a prop named `__proto__`, `is`, `innerHTML`, `outerHTML` or after a browser
handler (`onclick`), any of those handlers or raw-HTML names inside an object prop, a
`javascript:` URL in an object key, after a no-break space or as a `protocol`, and `as` or
`component` naming `script`, `iframe` or the like. A field holding any of these saves while
unchanged.

**To adopt.** If your preview compiles drafts with `@mdx-js/mdx`'s `evaluate`, replace it: see
[Rendering MDX without running it](../README.md#rendering-mdx-without-running-it).

**Now deletable.** A hand-written non-executing MDX renderer, its copy of the `mdxAllow` list, and
any test holding the two lists equal.
