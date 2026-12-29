/**
 * The MDX syntax as the save check and `mdx/` read it: within a bound, since acorn starts an
 * unfinished `{…}` again from its beginning at every `}` inside it, and with `import`/`export` left
 * unread, since the policy refuses both whatever they hold.
 */

import { Parser } from 'acorn'
import acornJsx from 'acorn-jsx'
import { mdxjs } from 'micromark-extension-mdxjs'

import { TooMuchToReadError } from './mdx-limits'

/** Characters of `{…}` one parse may read, counting each time one is read again. */
const MAX_CODE_READ = 10_000_000

const JsxParser = Parser.extend(acornJsx())

/** The MDX syntax catches what acorn throws and asks it for its `pos`, so this throws from there. */
class StopReadingError extends TooMuchToReadError {
  get pos(): never {
    throw this
  }
}

/** The syntax for one parse: what it has read is counted from the call. */
export function boundedMdxjs(): ReturnType<typeof mdxjs> {
  let read = 0
  return mdxjs({
    acorn: {
      // An empty program ends the block at its first blank line, as a whole one would.
      parse: (_code, options) => Parser.parse('', options),
      parseExpressionAt(code, at, options) {
        read += code.length
        if (read > MAX_CODE_READ) {
          throw new StopReadingError('its {…} values are too long. Shorten them, or split them up')
        }
        return JsxParser.parseExpressionAt(code, at, options)
      },
    },
  })
}
