import React, { StrictMode, type ReactNode } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mockConsole, type MockConsole } from '../test-utils/console-spy'
import { usePreviewBody, type PreviewBodyResult } from './preview-body'
import { CANOPY_PREVIEW_ERROR, CANOPY_PREVIEW_MESSAGE, useCanopyPreview } from './preview-bridge'
import { PreviewErrorBoundary } from './preview-error-boundary'

interface Draft {
  title: string
  body?: string
  breaks?: boolean
}

let consoleSpy: MockConsole

/** `window.parent` as a separate window, as inside the editor's preview frame. */
const frame = () => {
  const host = document.createElement('iframe')
  document.body.appendChild(host)
  const parentWin = host.contentWindow as Window
  Object.defineProperty(window, 'parent', { configurable: true, get: () => parentWin })
  const post = vi.spyOn(parentWin, 'postMessage').mockImplementation(() => {})
  return { parentWin, post }
}

/** jsdom prints an error event nothing handled, past the console mock. */
const handled = (event: ErrorEvent) => event.preventDefault()

beforeEach(() => {
  // React logs every error a boundary catches.
  consoleSpy = mockConsole()
  window.addEventListener('error', handled)
})

afterEach(() => {
  cleanup()
  window.removeEventListener('error', handled)
  Object.defineProperty(window, 'parent', { configurable: true, get: () => window })
  document.querySelectorAll('iframe').forEach((element) => element.remove())
  consoleSpy.restore()
  vi.restoreAllMocks()
})

const View = ({ data }: { data: Draft }) => {
  if (data.breaks) throw new Error(`no ${data.title}`)
  return <h1>{data.title}</h1>
}

const REPORT = 'The preview could not render this draft: '

describe('PreviewErrorBoundary', () => {
  it('shows what broke and reports it once', () => {
    frame()
    const reportError = vi.fn()
    const data = { title: 'hero', breaks: true }
    const { container } = render(
      <PreviewErrorBoundary data={data} reportError={reportError}>
        <View data={data} />
      </PreviewErrorBoundary>,
    )
    expect(container.textContent).toBe('This draft could not be shown: no hero')
    expect(reportError.mock.calls).toEqual([[`${REPORT}no hero`, undefined]])
  })

  it('renders the given fallback with the error', () => {
    frame()
    const data = { title: 'hero', breaks: true }
    const { container } = render(
      <PreviewErrorBoundary
        data={data}
        reportError={vi.fn()}
        fallback={(error) => <b>Broken: {error.message}</b>}
      >
        <View data={data} />
      </PreviewErrorBoundary>,
    )
    expect(container.innerHTML).toBe('<b>Broken: no hero</b>')
  })

  it('wraps a thrown value that is not an Error, null included', () => {
    frame()
    const Thrower = (): ReactNode => {
      throw null
    }
    const { container } = render(
      <PreviewErrorBoundary data={{}} reportError={vi.fn()}>
        <Thrower />
      </PreviewErrorBoundary>,
    )
    expect(container.textContent).toBe('This draft could not be shown: null')
  })

  it('tries again on the next draft only, and clears the report once one renders', () => {
    frame()
    const reportError = vi.fn()
    const views = vi.fn(View)
    const Views = (props: { data: Draft }) => views(props)
    const at = (data: Draft) => (
      <PreviewErrorBoundary data={data} reportError={reportError}>
        <Views data={data} />
      </PreviewErrorBoundary>
    )
    const first = { title: 'one', breaks: true }
    const { container, rerender } = render(at(first))
    reportError.mockClear()

    views.mockClear()
    rerender(at(first))
    expect(views).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()

    rerender(at({ title: 'two', breaks: true }))
    expect(container.textContent).toContain('no two')
    expect(reportError.mock.calls).toEqual([[`${REPORT}no two`, undefined]])

    reportError.mockClear()
    rerender(at({ title: 'three' }))
    expect(container.innerHTML).toBe('<h1>three</h1>')
    expect(reportError.mock.calls).toEqual([[null, undefined]])

    reportError.mockClear()
    rerender(at({ title: 'four' }))
    expect(reportError).not.toHaveBeenCalled()
  })

  it('names its field, and clears that field when it goes away broken', () => {
    frame()
    const reportError = vi.fn()
    const data = { title: 'hero', breaks: true }
    const { unmount } = render(
      <PreviewErrorBoundary data={data} reportError={reportError} fieldPath="blocks[0]">
        <View data={data} />
      </PreviewErrorBoundary>,
    )
    expect(reportError).toHaveBeenLastCalledWith(`${REPORT}no hero`, 'blocks[0]')
    unmount()
    expect(reportError).toHaveBeenLastCalledWith(null, 'blocks[0]')
  })

  it('leaves the report standing after the unmount StrictMode simulates', () => {
    frame()
    const reportError = vi.fn()
    const data = { title: 'hero', breaks: true }
    render(
      <StrictMode>
        <PreviewErrorBoundary data={data} reportError={reportError}>
          <View data={data} />
        </PreviewErrorBoundary>
      </StrictMode>,
    )
    // The simulated unmount ran, so the last call is the one that matters.
    expect(reportError).toHaveBeenCalledWith(null, undefined)
    expect(reportError).toHaveBeenLastCalledWith(`${REPORT}no hero`, undefined)
  })

  it('rethrows outside a frame, so a public page fails as it would without it', () => {
    const reportError = vi.fn()
    const data = { title: 'hero', breaks: true }
    expect(() =>
      render(
        <PreviewErrorBoundary data={data} reportError={reportError}>
          <View data={data} />
        </PreviewErrorBoundary>,
      ),
    ).toThrow('no hero')
    expect(reportError).not.toHaveBeenCalled()
  })

  describe('nested in another', () => {
    const at = (data: Draft, outer: () => void, inner: () => void) => (
      <PreviewErrorBoundary data={data} reportError={outer}>
        <PreviewErrorBoundary data={data} reportError={inner} fallback={() => <i>inner</i>}>
          <View data={data} />
        </PreviewErrorBoundary>
      </PreviewErrorBoundary>
    )

    it('leaves the report and its clearing to the inner one', () => {
      frame()
      const outer = vi.fn()
      const inner = vi.fn()
      const { container, rerender } = render(at({ title: 'one', breaks: true }, outer, inner))
      expect(container.innerHTML).toBe('<i>inner</i>')
      expect(inner).toHaveBeenCalledTimes(1)

      rerender(at({ title: 'two' }, outer, inner))
      expect(container.innerHTML).toBe('<h1>two</h1>')
      expect(inner).toHaveBeenLastCalledWith(null, undefined)
      expect(inner).toHaveBeenCalledTimes(2)
      expect(outer).not.toHaveBeenCalled()
    })
  })
})

describe('the alert the editor is left with', () => {
  const renderBody = (body: string): PreviewBodyResult =>
    body.startsWith('<')
      ? { content: null, issues: [`unclosed ${body}`], failed: true }
      : { content: body, issues: [], failed: false }

  const Page = () => {
    const { data, reportError } = useCanopyPreview<Draft>({ initialData: { title: 'saved' } })
    return (
      <PreviewErrorBoundary data={data} reportError={reportError}>
        <Article data={data} reportError={reportError} />
      </PreviewErrorBoundary>
    )
  }
  const Article = ({
    data,
    reportError,
  }: {
    data: Draft
    reportError: (message: string | null, fieldPath?: string) => void
  }) => {
    const body = usePreviewBody({ body: data.body, render: renderBody, reportError })
    return (
      <>
        <View data={data} />
        {body}
      </>
    )
  }

  const setup = () => {
    const { parentWin, post } = frame()
    render(<Page />)
    return {
      send: (data: Draft) =>
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data: { type: CANOPY_PREVIEW_MESSAGE, path: window.location.pathname, data },
              origin: window.location.origin,
              source: parentWin,
            }),
          )
        }),
      alert: () =>
        post.mock.calls
          .map(([message]) => message as { type: string; message: string | null })
          .filter((message) => message.type === CANOPY_PREVIEW_ERROR)
          .at(-1)?.message,
    }
  }

  it('is the thrown error over a body issue, then the body issue once the view renders', () => {
    const { send, alert } = setup()
    send({ title: 'a', body: '<Foo' })
    expect(alert()).toBe('unclosed <Foo')
    send({ title: 'b', body: '<Foo', breaks: true })
    expect(alert()).toBe(`${REPORT}no b`)
    send({ title: 'c', body: '<Foo' })
    expect(alert()).toBe('unclosed <Foo')
    send({ title: 'd', body: 'fine' })
    expect(alert()).toBeNull()
  })
})
