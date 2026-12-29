import { describe, expect, it } from 'vitest'
import { isEditorPath } from '../index'

const assetPrefix = '/edit-assets'

describe('isEditorPath', () => {
  it.each(['/edit', '/edit/', '/edit/preview/x'])('%s is the editor', (path) => {
    expect(isEditorPath(path)).toBe(true)
    expect(isEditorPath(path, { assetPrefix })).toBe(true)
  })

  it.each([
    '/',
    '/editorial',
    '/edits/',
    '/researchers/edit/',
    '/edit-assets',
    '',
    null,
    undefined,
  ])('%s is not the editor, with or without an asset prefix', (path) => {
    expect(isEditorPath(path)).toBe(false)
    expect(isEditorPath(path, { assetPrefix })).toBe(false)
  })

  it("counts the editor's chunks only when given their prefix", () => {
    const chunk = '/edit-assets/_next/static/a.js'
    expect(isEditorPath(chunk)).toBe(false)
    expect(isEditorPath(chunk, { assetPrefix })).toBe(true)
    expect(isEditorPath(chunk, { assetPrefix: '/edit-assets/' })).toBe(true)
  })

  it.each(['', '/'])('treats asset prefix %j as none, not as every path', (root) => {
    expect(isEditorPath('/about', { assetPrefix: root })).toBe(false)
  })
})
