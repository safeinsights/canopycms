import React, { StrictMode } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PreviewBody, usePreviewBody, type PreviewBodyResult } from './preview-body'
import { renderMdx } from '../mdx'

afterEach(cleanup)

/** Fails on `<…`; a body with `!` renders with an issue. */
const renderBody = (body: string): PreviewBodyResult => {
  if (body.startsWith('<')) {
    return { content: <i>placeholder</i>, issues: ['unclosed tag', 'line 1'], failed: true }
  }
  return {
    content: body && <p>{body}</p>,
    issues: body.includes('!') ? [`refused ${body}`] : [],
    failed: false,
  }
}

const setup = (body: string | undefined, fieldPath?: string) => {
  const reports = vi.fn()
  const reportError = (message: string | null, field?: string) => reports(message, field)
  const at = (next: string | undefined, field = fieldPath) => (
    <PreviewBody body={next} render={renderBody} reportError={reportError} fieldPath={field} />
  )
  const { container, rerender, unmount } = render(at(body))
  return {
    reports,
    unmount,
    html: () => container.innerHTML,
    update: (next: string | undefined, field?: string) => rerender(at(next, field)),
  }
}

describe('PreviewBody', () => {
  it('keeps the last body that parsed while the draft does not', () => {
    const { html, update } = setup('one')
    update('two')
    update('<Fo')
    expect(html()).toBe('<p>two</p>')
    update('<Foo')
    expect(html()).toBe('<p>two</p>')
    update('three')
    expect(html()).toBe('<p>three</p>')
  })

  it('keeps an empty last body, rather than showing the failed content', () => {
    const { html, update } = setup('')
    update('<Foo')
    expect(html()).toBe('')
  })

  it("shows the renderer's own content when nothing has parsed yet", () => {
    expect(setup('<Foo').html()).toBe('<i>placeholder</i>')
  })

  it('renders an absent body as an empty one', () => {
    expect(setup(undefined).html()).toBe('')
  })

  it('reports issues under `body`, and clears them once there are none', () => {
    const { reports, update } = setup('<Foo')
    expect(reports.mock.calls).toEqual([['unclosed tag; line 1', 'body']])
    update('<Fooo')
    expect(reports).toHaveBeenCalledTimes(1)
    // One message replaces another with no clearing between, which would flash the alert.
    update('new!')
    expect(reports.mock.calls.slice(1)).toEqual([['refused new!', 'body']])
    update('fine')
    expect(reports.mock.calls.slice(2)).toEqual([[null, 'body']])
  })

  it('takes `renderMdx` as its renderer', () => {
    const reportError = vi.fn()
    const renderDraft = (body: string) => renderMdx(body, { components: {} })
    render(<PreviewBody body="a <Gone/> b" render={renderDraft} reportError={reportError} />)
    expect(reportError).toHaveBeenCalledWith(
      expect.stringMatching(/^Component <Gone> .*\(line 1\)$/),
      'body',
      expect.anything(),
    )
  })

  it('reports a failure its renderer gave no issue for', () => {
    const reportError = vi.fn()
    const silent = () => ({ content: null, issues: [], failed: true })
    render(<PreviewBody body="<Foo" render={silent} reportError={reportError} />)
    expect(reportError).toHaveBeenCalledWith(
      'The preview could not render this text',
      'body',
      expect.anything(),
    )
  })

  it('reports against the given field, and clears the old one when it changes', () => {
    const { reports, update } = setup('a!', 'intro')
    expect(reports.mock.calls).toEqual([['refused a!', 'intro']])
    update('a!', 'summary')
    expect(reports.mock.calls.slice(1)).toEqual([
      [null, 'intro'],
      ['refused a!', 'summary'],
    ])
  })

  it('clears its report when it leaves the page', () => {
    const { reports, unmount } = setup('a!')
    reports.mockClear()
    unmount()
    expect(reports.mock.calls).toEqual([[null, 'body']])
  })

  it('leaves its report standing after the unmount StrictMode simulates', () => {
    const reportError = vi.fn()
    render(
      <StrictMode>
        <PreviewBody body="a!" render={renderBody} reportError={reportError} />
      </StrictMode>,
    )
    expect(reportError).toHaveBeenCalledWith(null, 'body', expect.anything())
    expect(reportError).toHaveBeenLastCalledWith('refused a!', 'body', expect.anything())
  })

  it('settles under a renderer that is a new function every render', () => {
    const Inline = () =>
      usePreviewBody({ body: 'one', render: (body) => renderBody(body), reportError: vi.fn() })
    expect(render(<Inline />).container.innerHTML).toBe('<p>one</p>')
  })
})
