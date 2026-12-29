'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'

import type { ReportPreviewError } from './preview-bridge'

/** What a site's renderer makes of a draft body. */
export interface PreviewBodyResult {
  content: ReactNode
  /**
   * What the author should fix, each a sentence the editor can show, alone or as `renderMdx` gives
   * it. Empty when all is well.
   */
  issues: ReadonlyArray<string | { readonly message: string }>
  /** The body does not parse, so `content` is no use and the last good content stays up. */
  failed: boolean
}

export interface PreviewBodyOptions {
  body: string | null | undefined
  /**
   * The site's own renderer. It must never execute the draft (no MDX `evaluate`), which would run
   * whatever an editor typed as whoever opens the preview. Keep its identity stable, at module
   * scope or memoized: a new function renders the body again.
   */
  render: (body: string) => PreviewBodyResult
  /** `useCanopyPreview`'s `reportError`. */
  reportError: ReportPreviewError
  /** The schema field holding the body, which the reported issues name. Defaults to `body`. */
  fieldPath?: string
}

/**
 * Renders a draft body through the site's renderer. A body that stops parsing, as while its author
 * is mid-tag, leaves the last content that did, and its issues show in the editor until they clear.
 */
export const usePreviewBody = ({
  body,
  render,
  reportError,
  fieldPath = 'body',
}: PreviewBodyOptions): ReactNode => {
  const source = body ?? ''
  const result = useMemo(() => render(source), [render, source])
  // Set while rendering, so the kept content never lags. Compared by `source`, which settles even
  // under a `render` that is new every time.
  const [lastGood, setLastGood] = useState<{ source: string; content: ReactNode } | null>(null)
  if (!result.failed && lastGood?.source !== source) {
    setLastGood({ source, content: result.content })
  }

  const [reporter] = useState(() => ({}))
  const message =
    result.issues.map((issue) => (typeof issue === 'string' ? issue : issue.message)).join('; ') ||
    (result.failed ? 'The preview could not render this text' : null)
  useEffect(() => {
    reportError(message, fieldPath, reporter)
  }, [message, reportError, fieldPath, reporter])
  // Apart from the report, so one message replacing another never clears the alert between them.
  useEffect(() => () => reportError(null, fieldPath, reporter), [reportError, fieldPath, reporter])

  return result.failed && lastGood ? lastGood.content : result.content
}

/** `usePreviewBody` as a component, for a view that takes its body as an element. */
export const PreviewBody = (props: PreviewBodyOptions) => <>{usePreviewBody(props)}</>
