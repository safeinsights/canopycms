'use client'

import type { ReactElement, ReactNode } from 'react'
import {
  PreviewErrorBoundary,
  useCanopyPreview,
  usePreviewAssetBaseGate,
  usePreviewNoViewSentence,
  type ReportPreviewError,
} from 'canopycms/preview'
import type { PreviewRouteProps } from './preview-route'

export { PreviewBody, PreviewErrorBoundary, usePreviewBody } from 'canopycms/preview'
export type {
  PreviewBodyOptions,
  PreviewBodyResult,
  PreviewErrorBoundaryProps,
  ReportPreviewError,
} from 'canopycms/preview'

/** What a preview view renders from: the editor's live draft, plus `useCanopyPreview`'s helpers. */
export type CanopyPreviewViewProps<T> = ReturnType<typeof useCanopyPreview<T>>

/** The props of a view wrapped by `withCanopyPreview`. */
export interface CanopyPreviewProps<T, X = undefined> {
  /** The saved entry data, rendered until the editor sends a draft. */
  initialData: T
  /** Editor origin to trust, for an editor on another origin. Defaults to this page's own. */
  editorOrigin?: string
  /**
   * What the route's `load` returned (see `previewView`), handed to the view untouched as its
   * `extras` prop. Absent on a public page and for a view with no loader.
   */
  extras?: X
}

export interface WithCanopyPreviewOptions {
  /**
   * What the preview shows in place of a view that throws on a draft: your own rendering of the
   * error, or `false` for no `PreviewErrorBoundary` around the view. Defaults to a plain sentence.
   */
  errorFallback?: ((error: Error) => ReactNode) | false
}

/**
 * Wraps a view so it renders the editor's live draft of `initialData`, through `useCanopyPreview`;
 * outside an editor frame it renders `initialData` unchanged. On `createPreviewPage`'s route the
 * view is not server-rendered: it renders right after hydration, with images behind the signed-in
 * asset route. A draft the view throws on shows `errorFallback`; see `PreviewErrorBoundary`.
 *
 * Call it in your own `'use client'` module and pass the result to `createPreviewPage`'s `views`,
 * or render it on a public page. The wrapping lives in your module, not in `createPreviewPage`,
 * because Next ships every client module a page's server code imports: one imported by the
 * context would put the preview bridge in every page that reads content.
 *
 * The returned type is a call signature rather than `ComponentType`, whose `propTypes` would make
 * a view for one content type unassignable to a map of views for many. It returns `ReactElement`,
 * which JSX accepts on every supported TypeScript, where `ReactNode` needs `JSX.ElementType`.
 */
export function withCanopyPreview<T, X = undefined>(
  View: (props: CanopyPreviewViewProps<T> & { extras: X | undefined }) => ReactNode,
  { errorFallback }: WithCanopyPreviewOptions = {},
): (props: CanopyPreviewProps<T, X>) => ReactElement {
  return function CanopyPreview(props: CanopyPreviewProps<T, X>) {
    const { initialData, editorOrigin, extras } = props
    const { previewAssetBase, previewSiteChrome, previewNoView } = props as CanopyPreviewProps<
      T,
      X
    > &
      PreviewRouteProps
    const preview = useCanopyPreview<T>({
      initialData,
      editorOrigin,
      siteChrome: previewSiteChrome,
      noView: previewNoView,
    })
    // On `createPreviewPage`'s route the view renders only once the gate has set the asset
    // prefix; see `usePreviewAssetBaseGate`.
    const open = usePreviewAssetBaseGate(previewAssetBase)
    const showNoView = usePreviewNoViewSentence(previewNoView)
    if (previewNoView) {
      return showNoView ? <p style={{ textAlign: 'center' }}>No preview for this entry.</p> : <></>
    }
    // `extras` is a prop of its own, never spread into the hook's result, so it cannot shadow
    // `data` or `fieldProps`.
    if (!open) return <></>
    const view = <View {...preview} extras={extras} />
    if (errorFallback === false) return view
    // A view that threw has unmounted whole, so nothing is left to clear what it reported itself.
    const reportViewError: ReportPreviewError = (message, fieldPath, source) => {
      if (message !== null) preview.reportError(null)
      preview.reportError(message, fieldPath, source)
    }
    return (
      <PreviewErrorBoundary
        reportError={reportViewError}
        data={preview.data}
        fallback={errorFallback}
      >
        {view}
      </PreviewErrorBoundary>
    )
  }
}
