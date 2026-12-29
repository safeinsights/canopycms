import * as z from 'zod'

/**
 * When groups.json or permissions.json was last written. People edit both by hand, so the seconds
 * may be left out (`2026-01-01T09:30Z`), which zod's own datetime check refuses: a file that
 * doesn't parse fails every request.
 */
export const settingsUpdatedAtSchema = z.union(
  [z.iso.datetime(), z.iso.datetime({ precision: -1 })],
  'must be a UTC date and time, such as 2026-01-01T09:30:00Z',
)
