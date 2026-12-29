---
'canopycms': minor
'canopycms-next': minor
---

### Entries with nothing to preview say so — **behaviour change**

<!-- migration
area: Preview
action: Optional
row: `editor.preview` switches previews off by type or wholesale
-->

**What changed.** When `createPreviewPage` has no view for an entry's type, the preview pane says "No preview for this entry." instead of framing a 404. The route answers 200 with a page that tells the editor so, and still 404s for anything missing or forbidden. The new `editor.preview` switches previews off by config: `false` for every entry, or `{ default?: boolean, entryTypes?: Record<string, boolean> }`. The most specific rule wins: a root entry's own `previewBase` key, then `entryTypes`, then its collection's `previewBase` key, then `default`.

**To adopt.** Nothing for a missing view, as long as `withCanopyPreview` makes every view in `views`: the route has the first one tell the editor. To switch every preview off, set `editor: { preview: false }`; to preview only posts, `editor: { preview: { default: false, entryTypes: { post: true } } }` ([Preview URLs](../README.md#editor-customization)). Off does not say an entry has no page, so the editor still shows its URL; keep `previewBase: false` for entries with none.

**Now deletable.** A list of collections each mapped to `previewBase: false` to keep a pane without a preview route quiet, and the test that keeps it complete. A `previewBase: false` that stands only for a missing view.
