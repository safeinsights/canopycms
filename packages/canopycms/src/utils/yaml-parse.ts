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

/** Only blanks, in more than one line. No block style holds every such string. */
const isBlankLines = (text: string) => /^\s+$/.test(text) && /\n/.test(text) && /[ \t]/.test(text)

/** Lines a folded block reads back changed, and `yaml` takes quadratic time over some of them. */
const cannotFold = (text: string) => /\n[ \t]+\n/.test(text) || /^[ \t].*\n/.test(text)

/**
 * `doc.toString()`, with each string in a style it reads back from: a literal block (`|`) where
 * `yaml` could fold one that `cannotFold`, and quotes for one of only blank lines. Quotes `yaml`
 * spreads over lines lose some of such a string too, so with one in quotes, all of them hold their
 * line breaks as `\n`.
 */
export function printYaml(doc: Document, options?: ToStringOptions): string {
  let quotesHoldBreaks = false
  visit(doc, {
    Scalar(position, scalar) {
      if (typeof scalar.value !== 'string') return
      const text = scalar.value
      const folds = scalar.type === undefined || scalar.type === Scalar.PLAIN
      if (isBlankLines(text)) {
        scalar.type = Scalar.QUOTE_DOUBLE
      } else if (scalar.type === Scalar.BLOCK_FOLDED || (folds && position !== 'key')) {
        if (cannotFold(text)) scalar.type = Scalar.BLOCK_LITERAL
      }
      // `yaml` quotes a block whose last line is only blanks.
      const quoted = scalar.type === Scalar.QUOTE_DOUBLE || /\n[ \t]+$/.test(text)
      if (quoted && cannotFold(text)) quotesHoldBreaks = true
    },
  })
  return doc.toString(
    quotesHoldBreaks ? { ...options, doubleQuotedMinMultiLineLength: Infinity } : options,
  )
}

/** `yaml`'s `stringify` of a record, printed by {@link printYaml}. */
export const stringifyYaml = (data: Record<string, unknown>): string =>
  printYaml(new Document(data))
