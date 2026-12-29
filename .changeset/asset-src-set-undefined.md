---
'canopycms': minor
---

### `assetSrcSet` returns `undefined` for an image it cannot resize — **behaviour change**

<!-- migration
area: Assets
action: `assetSrcSet` callers typed `string`
row: `assetSrcSet` is `undefined` for a src without widths
-->

**What changed.** For a src that is not a resizable asset URL (a file in `public/`, an SVG, an off-site URL), `assetSrcSet` listed that one file once per width, and a browser then took each `w` as its real width. It now returns `undefined`, so its return type is `string | undefined`.

**To adopt.** Nothing where the result goes straight to `srcSet`: React omits an undefined attribute. Where you store it as a `string`, widen the type, and handle `undefined` before you call a string method on it.

**Now deletable.** A check for `/assets/t/` before calling `assetSrcSet`.
