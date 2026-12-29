'use client'

import { Component, type ReactNode } from 'react'

import { getErrorMessage } from '../utils/error'
import type { ReportPreviewError } from './preview-bridge'

export interface PreviewErrorBoundaryProps {
  /** `useCanopyPreview`'s `reportError`. */
  reportError: ReportPreviewError
  /** The draft the children render: a new value makes a failed boundary try them again. */
  data: unknown
  /** Rendered in place of children that threw. Defaults to a plain sentence. */
  fallback?: (error: Error) => ReactNode
  /** The field the children render, for a boundary around one part of a page. Its report names it. */
  fieldPath?: string
  children?: ReactNode
}

interface PreviewErrorBoundaryState {
  error: Error | null
  data: unknown
}

/**
 * Keeps a draft that breaks a view from blanking the preview: shows `fallback`, reports the error
 * to the editor, tries again on the next draft, and clears the report once a draft renders. Outside
 * a frame there is no draft and no editor, so it rethrows, and a public page fails as it would
 * without it.
 */
export class PreviewErrorBoundary extends Component<
  PreviewErrorBoundaryProps,
  PreviewErrorBoundaryState
> {
  state: PreviewErrorBoundaryState = { error: null, data: this.props.data }

  static getDerivedStateFromProps(
    props: PreviewErrorBoundaryProps,
    state: PreviewErrorBoundaryState,
  ): PreviewErrorBoundaryState | null {
    return Object.is(props.data, state.data) ? null : { error: null, data: props.data }
  }

  static getDerivedStateFromError(thrown: unknown): Pick<PreviewErrorBoundaryState, 'error'> {
    return { error: thrown instanceof Error ? thrown : new Error(getErrorMessage(thrown)) }
  }

  // Reported on mount and update, not in `componentDidCatch`, which StrictMode does not repeat
  // after the unmount it simulates has cleared the report.
  componentDidMount() {
    if (this.state.error) this.report(this.state.error)
  }

  componentDidUpdate(_props: PreviewErrorBoundaryProps, before: PreviewErrorBoundaryState) {
    if (this.state.error === before.error) return
    this.report(this.state.error)
  }

  componentWillUnmount() {
    if (this.state.error) this.report(null)
  }

  private report(error: Error | null) {
    const { reportError, fieldPath } = this.props
    reportError(
      // The error itself is for a developer: React logs it in the preview's console.
      error &&
        "The preview can't show this draft yet. Your edits are safe, and it tries again as you type.",
      fieldPath,
      this,
    )
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (window.parent === window) throw error
    const { fallback } = this.props
    return fallback ? fallback(error) : <p>The preview can&apos;t show this draft.</p>
  }
}
