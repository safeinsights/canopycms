/** What one entry's structured data may hold: a save's cost grows with these, not only its bytes. */

/**
 * Every list item and object member counts, containers included.
 * @internal
 */
export const MAX_ENTRY_VALUES = 50_000

/**
 * Lists and objects inside one another. YAML indents every line of a string by its depth, so this
 * also bounds how far a file outgrows its data.
 * @internal
 */
export const MAX_ENTRY_DEPTH = 30

/** Why `data` is too large to save, in words for its author, or undefined when it is not. */
export function entrySizeProblem(data: Record<string, unknown>): string | undefined {
  let level: unknown[] = [data]
  let count = 0
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_ENTRY_DEPTH) {
      return `This entry's content is nested more than ${MAX_ENTRY_DEPTH} levels deep, so it can't be saved. Move the deepest parts up.`
    }
    const next: unknown[] = []
    for (const value of level) {
      if (typeof value !== 'object' || value === null) continue
      for (const child of Array.isArray(value) ? value : Object.values(value)) next.push(child)
    }
    count += next.length
    if (count > MAX_ENTRY_VALUES) {
      return `This entry holds more than ${MAX_ENTRY_VALUES.toLocaleString('en-US')} values, counting every list item and field, so it can't be saved. Split it into several entries.`
    }
    level = next
  }
  return undefined
}
