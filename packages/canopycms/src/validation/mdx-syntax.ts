/**
 * The MDX syntax, read within a bound: acorn starts an unfinished `{…}` again from its beginning at
 * every `}` inside it, and an unfinished `import` or `export` at every blank line.
 */

import { Parser } from 'acorn'
import acornJsx from 'acorn-jsx'
import { mdxjs } from 'micromark-extension-mdxjs'

import { TooMuchToReadError } from './mdx-limits'
import type { ReadingBudget } from './mdx-limits'

/** Lines of one piece of code: the MDX syntax looks among them for the place of each thing in it. */
const MAX_CODE_LINES = 2_000

/**
 * One reading of this many characters is charged for twice over, and a longer one for more, since
 * some of what acorn does in one grows with the square of its length.
 */
const FAIR_LENGTH = 2_000

const JsxParser = Parser.extend(acornJsx())

/** The MDX syntax catches what acorn throws and asks it for its `pos`, so this throws from there. */
class StopReadingError extends TooMuchToReadError {
  get pos(): never {
    throw this
  }
}

interface BoundedSyntaxOptions {
  budget: ReadingBudget
  /**
   * False leaves `import` and `export` unread, for a caller that refuses both whatever they hold.
   * Such a block then ends at its first blank line.
   */
  readEsm: boolean
}

/** `mdxjs()`, which throws a `TooMuchToReadError` once `budget` is spent. */
export function boundedMdxjs({ budget, readEsm }: BoundedSyntaxOptions): ReturnType<typeof mdxjs> {
  const spend = (code: string) => {
    budget.code -= code.length * (1 + code.length / FAIR_LENGTH)
    if (budget.code < 0 || code.split('\n').length > MAX_CODE_LINES) {
      throw new StopReadingError('its {…} values are too long. Shorten them, or split them up')
    }
  }
  return mdxjs({
    acorn: {
      parse(code, options) {
        if (!readEsm) return Parser.parse('', options)
        spend(code)
        return JsxParser.parse(code, options)
      },
      parseExpressionAt(code, at, options) {
        spend(code)
        return JsxParser.parseExpressionAt(code, at, options)
      },
    },
  })
}
