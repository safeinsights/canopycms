import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { CanopyCMSProvider } from '../theme'
import { ReferenceLimitNotice } from './ReferenceLimitNotice'

const textOf = (readOnly: boolean) => {
  render(
    <CanopyCMSProvider>
      <ReferenceLimitNotice readOnly={readOnly} />
    </CanopyCMSProvider>,
  )
  return screen.getByTestId('reference-limit-notice').textContent
}

describe('ReferenceLimitNotice', () => {
  afterEach(cleanup)

  it('says what to do only where it can be done', () => {
    expect(textOf(false)).toMatch(/can’t be previewed\. Remove some of them, then save\.$/)
    cleanup()
    expect(textOf(true)).toMatch(/can’t be previewed\.$/)
  })
})
