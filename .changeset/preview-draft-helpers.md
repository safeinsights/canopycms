---
'canopycms': minor
'canopycms-next': minor
---

### Previews survive a draft that breaks the view — **behaviour change**

<!-- migration
area: Preview
action: Optional
row: Error boundary by default; `PreviewBody` keeps the last good body
-->

**What changed.** `withCanopyPreview` renders its view inside an error boundary. In the editor's preview, a draft the view throws on shows a sentence in its place and an alert in the editor; the next draft is tried again, and the alert clears once one renders. Outside a frame the error is rethrown, so a public page fails as before. `PreviewBody` (or the hook `usePreviewBody`) renders a draft body through your own renderer, keeps the last content that parsed while the author is mid-tag, and reports your renderer's issues against the body's field. `canopycms/preview` exports both, and `PreviewErrorBoundary`; `canopycms-next/preview` re-exports them. `reportError` also keeps errors per field: `reportError(null, 'intro')` clears that field's error only and brings back another still standing. `reportError(null)` clears every error you reported yourself, never one a helper reported.

**To adopt.** Nothing for the boundary; a boundary of your own inside the view still catches first. For your own message, pass `withCanopyPreview(View, { errorFallback: (error) => <p>{error.message}</p> })`, or `errorFallback: false` for no boundary. For a body, render `<PreviewBody body={data.body} render={renderBody} reportError={reportError} />`, where `renderBody` returns `{ content, issues, failed }` and never executes the draft ([Live Preview](../README.md#live-preview)).

**Now deletable.** An error boundary around preview views that calls `reportError`, and a component that holds the last draft body that parsed.
