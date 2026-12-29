'use client'

/**
 * What a host page needs from the preview bridge. Everything reachable from here stays free of
 * CSS, `@mantine/*` and editor UI (`pnpm lint:bundle`): a page that imports it renders in the
 * adopter's own styles inside the editor's preview, and ships no editor code to the public.
 */

export {
  CANOPY_PREVIEW_ERROR,
  CANOPY_PREVIEW_FOCUS,
  CANOPY_PREVIEW_HIGHLIGHT,
  CANOPY_PREVIEW_MESSAGE,
  CANOPY_PREVIEW_READY,
  CANOPY_PREVIEW_REVEAL,
  isTrustedEditorMessage,
  resolveMessageOrigin,
  useCanopyPreview,
  usePreviewAssetBaseGate,
  usePreviewData,
  usePreviewFocusEmitter,
  usePreviewHighlight,
  usePreviewNoViewSentence,
  usePreviewReveal,
} from './editor/preview-bridge'
export type {
  DraftUpdateMessage,
  HighlightMessage,
  PreviewErrorMessage,
  PreviewFocusMessage,
  PreviewLoadingState,
  PreviewRevealMessage,
  ReportPreviewError,
} from './editor/preview-bridge'
export { PreviewBody, usePreviewBody } from './editor/preview-body'
export type { PreviewBodyOptions, PreviewBodyResult } from './editor/preview-body'
export { PreviewErrorBoundary } from './editor/preview-error-boundary'
export type { PreviewErrorBoundaryProps } from './editor/preview-error-boundary'
export type { CanopyPathSegment } from './editor/canopy-path'
