/**
 * The MDX syntax, read within a bound: acorn starts an unfinished `{…}` again from its beginning at
 * every `}` inside it, and an unfinished `import` or `export` at every blank line.
 */

import { Parser } from 'acorn'
import acornJsx from 'acorn-jsx'
import { mdxjs } from 'micromark-extension-mdxjs'

import { TooMuchToReadError, opening } from './mdx-limits'
import type { ReadingBudget } from './mdx-limits'

/** Lines of one piece of code: the MDX syntax looks among them for the place of each thing in it. */
const MAX_CODE_LINES = 2_000

/**
 * One reading of this many characters of code with statements in it is charged for twice over, and
 * a longer one for more, since acorn looks for each name or label among all those before it. Only
 * a function, a method or a class can hold a statement, and data holds none of what writes one.
 */
const FAIR_LENGTH = 2_000

const MAY_HOLD_STATEMENTS = /[(]|=>|\bclass\b/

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
  let spent = 0
  const spend = (code: string) => {
    const charge =
      code.length * (MAY_HOLD_STATEMENTS.test(code) ? 1 + code.length / FAIR_LENGTH : 1)
    spent += charge
    budget.code -= charge
    if (budget.code >= 0 && code.split('\n').length <= MAX_CODE_LINES) return
    // A quarter back, so that one body leaves something for those after it, and all of them
    // together no more than a third over.
    budget.code = Math.max(budget.code, 0) + spent / 4
    throw new StopReadingError(
      `the {…} value that starts ${opening(code)} is too long to read. Shorten it, or divide it`,
    )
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
