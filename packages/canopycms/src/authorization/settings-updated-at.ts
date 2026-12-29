import * as z from 'zod'

/**
 * When groups.json or permissions.json was last written. People edit both by hand, so this accepts
 * a time without seconds (`T09:30Z`), as zod's datetime check alone does not. A file that
 * fails to parse fails every request.
 */
export const settingsUpdatedAtSchema = z.union(
  [z.iso.datetime(), z.iso.datetime({ precision: -1 })],
  'must be a UTC date and time, such as 2026-01-01T09:30:00Z',
)
