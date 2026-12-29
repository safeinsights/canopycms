/**
 * The MDX syntax, read within a bound: acorn starts an unfinished `{…}` again from its beginning at
 * every `}` inside it, and an unfinished `import` or `export` at every blank line.
 */

import { Parser } from 'acorn'
import acornJsx from 'acorn-jsx'
import { mdxjs } from 'micromark-extension-mdxjs'

import { getErrorMessage } from '../utils/error'
import { TooMuchToReadError, opening } from './mdx-limits'
import type { ReadingBudget } from './mdx-limits'

/** Lines of one piece of code: the MDX syntax looks among them for the place of each thing in it. */
const MAX_CODE_LINES = 2_000

/**
 * One reading of this many characters of code is charged for twice over, and a longer one for more.
 * Acorn looks for each name or label among all those before it, and reads a pattern again at each
 * level of it. Only a function, a method or a class can hold a statement, and only an assignment a
 * pattern, so data without what writes one is charged for its length alone.
 */
const FAIR_LENGTH = 2_000

const MORE_THAN_DATA = /[(=]|\bclass\b/

/** What finding no end costs: each `opener` in `text` is read from to the end of it. */
const scans = (text: string, opener: string) => (text.split(opener).length - 1) * text.length

/**
 * What looking for comments costs, which the MDX syntax does before each reading: every `//` with no
 * line after it, and every `/*` with no end, is looked through to the end. It takes the ended ones
 * out first, which can join lines, so beside a `/*` every `//` counts. A hundredth, as it goes faster
 * than acorn. The first reading's is in `assertReadable`, which comes before it.
 */
function commentCharge(code: string): number {
  const mayJoin = code.includes('/*')
  const lines = mayJoin ? code : code.slice(code.lastIndexOf('\n') + 1)
  return (
    (scans(lines, '//') + (mayJoin ? scans(code.slice(code.lastIndexOf('*/') + 1), '/*') : 0)) / 100
  )
}

const JsxParser = Parser.extend(acornJsx())

/** The MDX syntax catches what acorn throws and asks it for its `pos`, so this throws from there. */
class StopReadingError extends TooMuchToReadError {
  get pos(): never {
    throw this
  }
}

/** Ends the parse from inside, as `StopReadingError` does, for code that is wrong however it ends. */
class NeverParsesError extends Error {
  get pos(): never {
    throw this
  }
}

/**
 * True when `code` holds a token no expression can have there, whatever follows, as `{% note %}`,
 * `{# note #}` and `{{ a.b }}` do. An error at the end may be code cut short at a `}` inside it; the
 * MDX syntax may have added two characters there. Only these messages are about something already
 * read whole.
 */
function neverParses(err: unknown, code: string): boolean {
  return (
    err instanceof SyntaxError &&
    /^Unexpected (token|character)/.test(err.message) &&
    'raisedAt' in err &&
    typeof err.raisedAt === 'number' &&
    err.raisedAt < code.length - 2
  )
}

interface BoundedSyntaxOptions {
  budget: ReadingBudget
  /**
   * False leaves `import` and `export` unread, for a caller that refuses both whatever they hold.
   * Such a block then ends at its first blank line.
   */
  readEsm: boolean
}

/**
 * `mdxjs()`, which throws a `TooMuchToReadError` once `budget` is spent, and fails at the first `}`
 * of an expression that never parses rather than at each later one.
 */
export function boundedMdxjs({ budget, readEsm }: BoundedSyntaxOptions): ReturnType<typeof mdxjs> {
  let spent = 0
  const spend = (code: string) => {
    const charge =
      code.length * (MORE_THAN_DATA.test(code) ? 1 + code.length / FAIR_LENGTH : 1) +
      commentCharge(code)
    spent += charge
    budget.code -= charge
    if (budget.code >= 0 && code.split('\n').length <= MAX_CODE_LINES) return
    // A quarter back, so that one body leaves something for those after it, and all of them
    // together no more than a third over.
    budget.code = Math.max(budget.code, 0) + spent / 4
    throw new StopReadingError(
      `the {…} value that starts ${opening(code)} is too long to read. Shorten it, or split it`,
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
        try {
          return JsxParser.parseExpressionAt(code, at, options)
        } catch (err: unknown) {
          throw neverParses(err, code) ? new NeverParsesError(getErrorMessage(err)) : err
        }
      },
    },
  })
}
