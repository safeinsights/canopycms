/**
 * Parsing and printing YAML entry files in time linear in their size, which `yaml` alone does not:
 * it checks each map key against every key before it, and folding a string re-scans each run of
 * whitespace-only lines from every line in it.
 */

import { Document, isScalar, parseDocument, Scalar, visit, type ToStringOptions } from 'yaml'

/** Whether any map in `doc` repeats a key, as `yaml`'s own `uniqueKeys` check judges it. */
function repeatsKey(doc: Document): boolean {
  let repeats = false
  visit(doc, {
    Map(_key, map) {
      const seen = new Set<unknown>()
      for (const { key } of map.items) {
        const id: unknown = isScalar(key) ? key.value : key
        if (seen.has(id)) {
          repeats = true
          return visit.BREAK
        }
        seen.add(id)
      }
      return undefined
    },
  })
  return repeats
}

/** `yaml`'s `parseDocument`: the same document, with the same `errors`. */
export function parseYamlDocument(text: string): Document {
  const doc: Document = parseDocument(text, { uniqueKeys: false })
  // Parsed again only to report it: `yaml` places the error it raises.
  return repeatsKey(doc) ? parseDocument(text) : doc
}

/** `yaml`'s `parse`: the value `text` holds, throwing its first error when it does not parse. */
export function parseYaml(text: string): unknown {
  const doc = parseYamlDocument(text)
  if (doc.errors.length > 0) throw doc.errors[0]
  return doc.toJS()
}

/** Only blanks, in more than one line: `yaml` writes some as a block that reads back changed, or not at all. */
const isBlankLines = (text: string) => /^\s+$/.test(text) && /\n/.test(text) && /[ \t]/.test(text)

/**
 * `doc.toString()`, with any string `yaml` could fold that has a whitespace-only line written as a
 * literal block (`|`), and one of only blank lines in quotes. Folding the first is what takes
 * quadratic time, and it reads back with a line break too many.
 */
export function printYaml(doc: Document, options?: ToStringOptions): string {
  visit(doc, {
    Scalar(position, scalar) {
      if (typeof scalar.value !== 'string') return
      if (isBlankLines(scalar.value)) {
        scalar.type = Scalar.QUOTE_DOUBLE
        return
      }
      if (!/\n[ \t]+\n/.test(scalar.value)) return
      const folds = scalar.type === undefined || scalar.type === Scalar.PLAIN
      if (scalar.type === Scalar.BLOCK_FOLDED || (folds && position !== 'key')) {
        scalar.type = Scalar.BLOCK_LITERAL
      }
    },
  })
  return doc.toString(options)
}

/** `yaml`'s `stringify` of a record, printed by {@link printYaml}. */
export const stringifyYaml = (data: Record<string, unknown>): string =>
  printYaml(new Document(data))
