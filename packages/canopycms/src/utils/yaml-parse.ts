/**
 * Parsing YAML entry files in time linear in their size. `yaml` checks each map key against every
 * key before it, so a file of 30,000 keys costs seconds per parse, and a save parses several times.
 */

import { isScalar, parseDocument, visit, type Document } from 'yaml'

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
