import { Fragment, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ReportPreviewError } from 'canopycms/preview'

// Mocked so this stays a node-environment test: calling the wrapper as a function returns the
// element it would render, with no DOM.
vi.mock('canopycms/preview', () => ({
  PreviewErrorBoundary: () => null,
  PreviewBody: () => null,
  usePreviewBody: vi.fn(),
  useCanopyPreview: vi.fn(),
  usePreviewAssetBaseGate: vi.fn(() => true),
  usePreviewNoViewSentence: vi.fn(() => true),
}))

const {
  PreviewErrorBoundary,
  useCanopyPreview,
  usePreviewAssetBaseGate,
  usePreviewNoViewSentence,
} = await import('canopycms/preview')
const { withCanopyPreview } = await import('./preview')

type Element = ReactElement<Record<string, unknown>>

/** The view inside the error boundary `withCanopyPreview` renders it in. */
const viewIn = (element: ReactElement): Element => {
  expect(element.type).toBe(PreviewErrorBoundary)
  return (element as Element).props.children as Element
}

describe('withCanopyPreview', () => {
  it("renders the view with useCanopyPreview's live state for the initial data", async () => {
    const state = { data: { title: 'Draft' }, isLoading: {}, highlightEnabled: false }
    vi.mocked(useCanopyPreview).mockReturnValue(state as never)
    const View = () => null
    const Preview = withCanopyPreview(View)

    const element = viewIn(
      Preview({ initialData: { title: 'Saved' }, editorOrigin: 'https://cms.example.com' }),
    )

    expect(useCanopyPreview).toHaveBeenCalledWith({
      initialData: { title: 'Saved' },
      editorOrigin: 'https://cms.example.com',
    })
    expect(element.type).toBe(View)
    expect(element.props).toEqual(state)
  })

  it('hands the view its extras as one prop, which cannot shadow the hook result', async () => {
    const state = { data: { title: 'Draft' }, isLoading: {}, highlightEnabled: false }
    vi.mocked(useCanopyPreview).mockReturnValue(state as never)
    const View = () => null
    const Preview = withCanopyPreview<{ title: string }, { data: string; fieldProps: string }>(View)
    const extras = { data: 'from the loader', fieldProps: 'also the loader' }

    const element = viewIn(Preview({ initialData: { title: 'Saved' }, extras }))

    expect(element.props.data).toEqual({ title: 'Draft' })
    expect(element.props.fieldProps).toBeUndefined()
    expect(element.props.extras).toBe(extras)
  })

  it('passes no extras when none are given, as on a public page', async () => {
    vi.mocked(useCanopyPreview).mockReturnValue({ data: { title: 'Saved' } } as never)
    const Preview = withCanopyPreview(() => null)

    const element = viewIn(Preview({ initialData: { title: 'Saved' } }))

    expect(element.props.extras).toBeUndefined()
  })

  describe('error boundary', () => {
    const state = { data: { title: 'Draft' }, reportError: vi.fn() }
    const View = () => null

    it('follows the draft', () => {
      vi.mocked(useCanopyPreview).mockReturnValue(state as never)
      const element = withCanopyPreview(View)({ initialData: { title: 'Saved' } }) as Element

      expect(element.type).toBe(PreviewErrorBoundary)
      expect(element.props.data).toBe(state.data)
      expect(element.props.fallback).toBeUndefined()
    })

    it("drops the view's own reports before reporting that it threw, and not on recovery", () => {
      vi.mocked(useCanopyPreview).mockReturnValue(state as never)
      const element = withCanopyPreview(View)({ initialData: { title: 'Saved' } }) as Element
      const report = element.props.reportError as ReportPreviewError
      const source = {}

      state.reportError.mockClear()
      report('broken', undefined, source)
      expect(state.reportError.mock.calls).toEqual([[null], ['broken', undefined, source]])

      state.reportError.mockClear()
      report(null, undefined, source)
      expect(state.reportError.mock.calls).toEqual([[null, undefined, source]])
    })

    it("renders the site's own fallback", () => {
      vi.mocked(useCanopyPreview).mockReturnValue(state as never)
      const errorFallback = (error: Error) => error.message
      const Preview = withCanopyPreview(View, { errorFallback })
      const element = Preview({ initialData: { title: 'Saved' } }) as Element

      expect(element.props.fallback).toBe(errorFallback)
    })

    it('is left out when `errorFallback` is false', () => {
      vi.mocked(useCanopyPreview).mockReturnValue(state as never)
      const Preview = withCanopyPreview(View, { errorFallback: false })

      expect(Preview({ initialData: { title: 'Saved' } }).type).toBe(View)
    })
  })

  describe("on createPreviewPage's route", () => {
    const routeProps = {
      initialData: { title: 'Saved' },
      previewAssetBase: '/api/canopycms/assets/raw',
    }
    // How `createPreviewPageFor` passes the prop, which `CanopyPreviewProps` does not declare.
    const renderOnRoute = (Preview: ReturnType<typeof withCanopyPreview<{ title: string }>>) =>
      (Preview as (props: typeof routeProps) => ReactElement<Record<string, unknown>>)(routeProps)

    it('holds the view back while the gate is shut', () => {
      vi.mocked(useCanopyPreview).mockReturnValue({ data: { title: 'Saved' } } as never)
      vi.mocked(usePreviewAssetBaseGate).mockReturnValueOnce(false)
      const View = vi.fn(() => null)

      const element = renderOnRoute(withCanopyPreview(View))

      expect(usePreviewAssetBaseGate).toHaveBeenCalledWith('/api/canopycms/assets/raw')
      expect(element.type).toBe(Fragment)
      expect(element.props.children).toBeUndefined()
    })

    it('renders the view once the gate opens, without handing it the asset base', () => {
      const state = { data: { title: 'Draft' } }
      vi.mocked(useCanopyPreview).mockReturnValue(state as never)
      const View = () => null

      const element = viewIn(renderOnRoute(withCanopyPreview(View)))

      expect(element.type).toBe(View)
      expect(element.props).toEqual({ ...state, extras: undefined })
    })

    it("tells the bridge the route's layout can show the site header and footer", () => {
      vi.mocked(useCanopyPreview).mockReturnValue({ data: { title: 'Saved' } } as never)
      const Preview = withCanopyPreview<{ title: string }>(() => null)

      ;(Preview as (props: typeof routeProps & { previewSiteChrome: boolean }) => unknown)({
        ...routeProps,
        previewSiteChrome: true,
      })

      expect(useCanopyPreview).toHaveBeenLastCalledWith({
        initialData: { title: 'Saved' },
        editorOrigin: undefined,
        siteChrome: true,
      })
    })

    it('tells the bridge there is no view, and renders a sentence instead of the one it wraps', () => {
      vi.mocked(useCanopyPreview).mockReturnValue({ data: undefined } as never)
      const View = vi.fn(() => null)

      const Preview = withCanopyPreview(View) as (props: {
        initialData: undefined
        previewNoView: boolean
      }) => ReactElement<Record<string, unknown>>
      const element = Preview({ initialData: undefined, previewNoView: true })

      expect(useCanopyPreview).toHaveBeenLastCalledWith(expect.objectContaining({ noView: true }))
      expect(element.type).toBe('p')
      expect(element.props.children).toBe('No preview for this entry.')

      vi.mocked(usePreviewNoViewSentence).mockReturnValueOnce(false)
      const waiting = Preview({ initialData: undefined, previewNoView: true })
      expect(usePreviewNoViewSentence).toHaveBeenLastCalledWith(true)
      expect(waiting.type).toBe(Fragment)
      expect(waiting.props.children).toBeUndefined()
    })

    it('keeps the asset base out of the props adopter code writes against', () => {
      const Preview = withCanopyPreview<{ title: string }>(() => null)
      expect(() =>
        // @ts-expect-error `previewAssetBase` is not part of `CanopyPreviewProps`
        Preview({ initialData: { title: 'Saved' }, previewAssetBase: '/api/canopycms/assets/raw' }),
      ).not.toThrow()
    })
  })

  it('opens the gate at once on a public page, which passes no asset base', () => {
    vi.mocked(useCanopyPreview).mockReturnValue({ data: { title: 'Saved' } } as never)

    withCanopyPreview(() => null)({ initialData: { title: 'Saved' } })

    expect(usePreviewAssetBaseGate).toHaveBeenLastCalledWith(undefined)
  })
})
