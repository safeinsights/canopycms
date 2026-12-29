import React, { Component, StrictMode, type ReactNode } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mockConsole, type MockConsole } from '../test-utils/console-spy'
import { PreviewBody, usePreviewBody, type PreviewBodyResult } from './preview-body'
import {
  CANOPY_PREVIEW_ERROR,
  CANOPY_PREVIEW_MESSAGE,
  useCanopyPreview,
  type ReportPreviewError,
} from './preview-bridge'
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
    expect(reportError.mock.calls).toEqual([[`${REPORT}no hero`, undefined, expect.anything()]])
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
    expect(reportError.mock.calls).toEqual([[`${REPORT}no two`, undefined, expect.anything()]])

    reportError.mockClear()
    rerender(at({ title: 'three' }))
    expect(container.innerHTML).toBe('<h1>three</h1>')
    expect(reportError.mock.calls).toEqual([[null, undefined, expect.anything()]])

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
    expect(reportError).toHaveBeenLastCalledWith(`${REPORT}no hero`, 'blocks[0]', expect.anything())
    unmount()
    expect(reportError).toHaveBeenLastCalledWith(null, 'blocks[0]', expect.anything())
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
    expect(reportError).toHaveBeenCalledWith(null, undefined, expect.anything())
    expect(reportError).toHaveBeenLastCalledWith(`${REPORT}no hero`, undefined, expect.anything())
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
      expect(inner).toHaveBeenLastCalledWith(null, undefined, expect.anything())
      expect(inner).toHaveBeenCalledTimes(2)
      expect(outer).not.toHaveBeenCalled()
    })
  })
})

describe('the alert the editor is left with', () => {
  /** What one draft holds: a body, and which of the named parts throw on it. */
  interface Parts {
    body?: string
    broken?: string[]
    blocks?: string[]
  }
  type PartsView = (props: { data: Parts; reportError: ReportPreviewError }) => ReactNode

  const Part = ({ data, name }: { data: Parts; name: string }) => {
    if (data.broken?.includes(name)) throw new Error(name)
    return <b>{name}</b>
  }
  /** Reports an issue for a body starting `<`, and throws on `throw`. */
  const renderBody = (body: string): PreviewBodyResult => {
    if (body === 'throw') throw new Error('renderer')
    return body.startsWith('<')
      ? { content: null, issues: [`unclosed ${body}`], failed: true }
      : { content: body, issues: [], failed: false }
  }

  /** `view` in a boundary, as `withCanopyPreview` puts it, on a page the editor sends drafts to. */
  const setup = (view: PartsView) => {
    const { parentWin, post } = frame()
    const View = view
    const Page = () => {
      const { data, reportError } = useCanopyPreview<Parts>({ initialData: {} })
      // As `withCanopyPreview` reports a view that threw.
      const reportViewError: ReportPreviewError = (message, fieldPath, source) => {
        if (message !== null) reportError(null)
        reportError(message, fieldPath, source)
      }
      return (
        <PreviewErrorBoundary data={data} reportError={reportViewError}>
          <View data={data} reportError={reportError} />
        </PreviewErrorBoundary>
      )
    }
    render(<Page />)
    /** Sends a draft and reads the last thing the editor was told, as `[message, field]`. */
    return (data: Parts) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: CANOPY_PREVIEW_MESSAGE, path: window.location.pathname, data },
            origin: window.location.origin,
            source: parentWin,
          }),
        )
      })
      const last = post.mock.calls
        .map(([sent]) => sent as { type: string; message: string | null; fieldPath?: string })
        .filter((sent) => sent.type === CANOPY_PREVIEW_ERROR)
        .at(-1)
      return last?.message ? [last.message, last.fieldPath] : null
    }
  }

  it('is the thrown error over a body issue, then the body issue once the view renders', () => {
    const send = setup(({ data, reportError }) => {
      const body = usePreviewBody({ body: data.body, render: renderBody, reportError })
      return (
        <>
          <Part data={data} name="view" />
          {body}
        </>
      )
    })
    expect(send({ body: '<Foo' })).toEqual(['unclosed <Foo', 'body'])
    expect(send({ body: '<Foo', broken: ['view'] })).toEqual([`${REPORT}view`, undefined])
    expect(send({ body: '<Foo' })).toEqual(['unclosed <Foo', 'body'])
    expect(send({ body: 'fine' })).toBeNull()
  })

  it("is the inner boundary's error when it breaks on the draft the outer one recovers on", () => {
    const send = setup(({ data, reportError }) => (
      <>
        <Part data={data} name="outside" />
        <PreviewErrorBoundary data={data} reportError={reportError} fieldPath="blocks[0]">
          <Part data={data} name="inside" />
        </PreviewErrorBoundary>
      </>
    ))
    expect(send({ broken: ['outside'] })).toEqual([`${REPORT}outside`, undefined])
    expect(send({ broken: ['inside'] })).toEqual([`${REPORT}inside`, 'blocks[0]'])
    expect(send({})).toBeNull()
  })

  it("is the site's own inner boundary's error, reported with no source", () => {
    class SiteBoundary extends Component<
      { data: Parts; reportError: ReportPreviewError; children: ReactNode },
      { failed: boolean; data?: Parts }
    > {
      state: { failed: boolean; data?: Parts } = { failed: false }
      static getDerivedStateFromProps(props: { data: Parts }, state: { data?: Parts }) {
        return props.data === state.data ? null : { failed: false, data: props.data }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      componentDidCatch(error: Error) {
        this.props.reportError(`site: ${error.message}`)
      }
      componentDidUpdate(_props: unknown, before: { failed: boolean }) {
        if (before.failed && !this.state.failed) this.props.reportError(null)
      }
      render() {
        return this.state.failed ? null : this.props.children
      }
    }
    const send = setup(({ data, reportError }) => (
      <>
        <Part data={data} name="outside" />
        <PreviewBody body={data.body} render={renderBody} reportError={reportError} />
        <SiteBoundary data={data} reportError={reportError}>
          <Part data={data} name="inside" />
        </SiteBoundary>
      </>
    ))
    expect(send({ broken: ['outside'] })).toEqual([`${REPORT}outside`, undefined])
    expect(send({ broken: ['inside'] })).toEqual(['site: inside', undefined])
    expect(send({ broken: ['inside'], body: '<Foo' })).toEqual(['unclosed <Foo', 'body'])
    // The site's `reportError(null)` leaves the body's issue, which nothing would report again.
    expect(send({ body: '<Foo' })).toEqual(['unclosed <Foo', 'body'])
    expect(send({ body: 'fine' })).toBeNull()
    // Unmounted broken by the view around it, the site's boundary never clears its own report.
    expect(send({ broken: ['inside'] })).toEqual(['site: inside', undefined])
    expect(send({ broken: ['outside'] })).toEqual([`${REPORT}outside`, undefined])
    expect(send({})).toBeNull()
  })

  it('is the one still broken of two boundaries side by side', () => {
    const send = setup(({ data, reportError }) =>
      ['a', 'b'].map((name) => (
        <PreviewErrorBoundary key={name} data={data} reportError={reportError}>
          <Part data={data} name={name} />
        </PreviewErrorBoundary>
      )),
    )
    expect(send({ broken: ['b'] })).toEqual([`${REPORT}b`, undefined])
    expect(send({ broken: ['a'] })).toEqual([`${REPORT}a`, undefined])
    expect(send({})).toBeNull()
  })

  it('outlives the unmount of a body with the same field', () => {
    const send = setup(({ data, reportError }) => (
      <PreviewErrorBoundary data={data} reportError={reportError} fieldPath="body">
        <PreviewBody body={data.body} render={renderBody} reportError={reportError} />
      </PreviewErrorBoundary>
    ))
    expect(send({ body: 'fine' })).toBeNull()
    expect(send({ body: 'throw' })).toEqual([`${REPORT}renderer`, 'body'])
    expect(send({ body: 'fine' })).toBeNull()
  })

  it('follows a broken block that moves, and clears once it is fixed', () => {
    const send = setup(({ data, reportError }) =>
      (data.blocks ?? []).map((name, index) => (
        <PreviewErrorBoundary
          key={name}
          data={data}
          reportError={reportError}
          fieldPath={`blocks[${index}]`}
        >
          <Part data={data} name={name} />
        </PreviewErrorBoundary>
      )),
    )
    expect(send({ blocks: ['a', 'b'], broken: ['b'] })).toEqual([`${REPORT}b`, 'blocks[1]'])
    expect(send({ blocks: ['b'], broken: ['b'] })).toEqual([`${REPORT}b`, 'blocks[0]'])
    expect(send({ blocks: ['b'] })).toBeNull()
  })
})
