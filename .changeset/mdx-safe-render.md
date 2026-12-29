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

The save check now also refuses regular expression and bigint values in `{…}`, a prop or object key
named `__proto__`, and `dangerouslySetInnerHTML` or `srcDoc` inside an object prop.

**To adopt.** If your preview compiles drafts with `@mdx-js/mdx`'s `evaluate`, replace it: see
[Rendering MDX without running it](../README.md#rendering-mdx-without-running-it).

**Now deletable.** A hand-written non-executing MDX renderer, its copy of the `mdxAllow` list, and
any test holding the two lists equal.
