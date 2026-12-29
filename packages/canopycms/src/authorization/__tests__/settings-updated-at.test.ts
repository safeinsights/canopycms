import { describe, expect, it } from 'vitest'

import { GroupsFileSchema } from '../groups/schema'
import { PermissionsFileSchema } from '../permissions/schema'

const filesAt = (updatedAt: unknown) => [
  GroupsFileSchema.safeParse({ updatedAt, updatedBy: 'x', groups: [] }),
  PermissionsFileSchema.safeParse({ updatedAt, updatedBy: 'x', pathPermissions: [] }),
]

describe("a settings file's updatedAt", () => {
  it.each([
    '2026-01-01T09:30Z',
    '2026-01-01T09:30:00Z',
    '2026-01-01T09:30:00.123Z',
    '2024-02-29T23:59Z',
  ])('reads %s as written', (updatedAt) => {
    for (const file of filesAt(updatedAt)) expect(file.data?.updatedAt).toBe(updatedAt)
  })

  it.each(['2026-01-01', '2026-01-01T09Z', '2026-13-01T09:30Z', '2026-02-30T09:30Z', '', 5])(
    'refuses %j, saying what to write',
    (updatedAt) => {
      for (const file of filesAt(updatedAt)) {
        expect(file.error?.issues[0]?.message).toMatch(/such as 2026-01-01T09:30:00Z/)
      }
    },
  )
})
