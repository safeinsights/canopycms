import { describe, expect, it } from 'vitest'
import type { CanopyOperatingMode } from '../config'
import { editorAuthMode } from '../index'

describe('editorAuthMode', () => {
  it.each([undefined, '', 'dev', 'clerk', 'Clerk'])('is clerk in prod with override %j', (o) => {
    expect(editorAuthMode('prod', o)).toBe('clerk')
  })

  it.each([undefined, '', 'dev'])('is dev in dev with override %j', (o) => {
    expect(editorAuthMode('dev', o)).toBe('dev')
  })

  it('lets the override turn Clerk on in dev', () => {
    expect(editorAuthMode('dev', 'clerk')).toBe('clerk')
  })

  it('fails closed on a mode it does not know', () => {
    expect(editorAuthMode('production' as CanopyOperatingMode, undefined)).toBe('clerk')
  })
})
