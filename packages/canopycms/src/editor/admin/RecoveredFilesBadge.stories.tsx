import type { Meta, StoryObj } from '@storybook/react'

import type { RecoveredCopy } from '../../recovered-copies'
import { RecoveredFilesBadge } from './RecoveredFilesBadge'

const meta: Meta<typeof RecoveredFilesBadge> = {
  title: 'Editor/SystemHealth/RecoveredFilesBadge',
  component: RecoveredFilesBadge,
  args: { dirName: 'feature-a' },
}

export default meta
type Story = StoryObj<typeof RecoveredFilesBadge>

const copy = (time: string, files: Partial<RecoveredCopy>): RecoveredCopy => ({
  ref: `refs/canopy/recovered/${time}-${'a1b2c3d4'.repeat(5)}-${'0f9e8d7c'.repeat(5)}`,
  at: '2026-01-02T09:00:00.000Z',
  changed: [],
  deleted: [],
  unclear: [],
  matched: 0,
  ...files,
})

export const OneFile: Story = {
  args: { copies: [copy('20260102090000000', { changed: ['content/posts/post.hello.json'] })] },
}

/** Several copies, a group past its cap, and a long unbroken path. */
export const ManyFiles: Story = {
  args: {
    copies: [
      copy('20260101090000000', {
        changed: Array.from({ length: 27 }, (_, i) => `content/posts/post.entry-${i}.json`),
        deleted: [`content/${'an_unbroken_folder_name_'.repeat(5)}/post.json`],
        unclear: ['content/posts/post.unclear.json'],
      }),
      copy('20260102090000000', { deleted: ['content/posts/post.gone.json'] }),
    ],
  },
}
