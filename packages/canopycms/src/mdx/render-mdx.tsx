import type { ComponentType, ElementType, ReactNode } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'

import { toJsxRuntime } from 'hast-util-to-jsx-runtime'
import { mdxFromMarkdown } from 'mdast-util-mdx'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import type { PluggableList, Processor } from 'unified'

import type { MdxAllowlist } from '../config/types'
import { getErrorMessage } from '../utils/error'
import { SAFE_HTML_TAGS, resolveMdxAllowlist } from '../validation/mdx-allowlist'
import type { ResolvedMdxAllowlist } from '../validation/mdx-allowlist'
import type { MdxIssue } from '../validation/mdx-node-policy'
import {
  TooMuchToReadError,
  assertReadable,
  assertReasonable,
  renderingBudget,
} from '../validation/mdx-limits'
import type { ReadingBudget } from '../validation/mdx-limits'
import { boundedMdxjs } from '../validation/mdx-syntax'
import { isRecord } from '../validation/mdx-values'
import { PLAIN_TAG, prepareHtml, refuseInMarkdown } from './apply-policy'
import { BLOCKED_NAME, MDX_NODE_TYPES, unravelParagraphs } from './tree'
import type { TreeNode } from './tree'

export interface MdxPlaceholderProps {
  /** What was refused at this spot. */
  issues: readonly MdxIssue[]
}

export interface RenderMdxOptions {
  /**
   * The site's components by name: `Callout` for `<Callout>`, `a` or `h1` for what markdown makes.
   * As in MDX, a tag written out (`<h1>`) is not replaced. `wrapper` has no effect. Typed loosely to
   * take an `MDXComponents` map; an entry that is no component counts as missing.
   */
  components: Readonly<Record<string, unknown>>
  /**
   * The config's `mdxAllow`, so a body renders under the allowlist it saves under. Omitted: the base
   * policy.
   */
  allow?: MdxAllowlist
  /** The `mdxAllow` of the field the body is from, if it has its own; it combines as at save. */
  fieldAllow?: MdxAllowlist
  /** Run in order on the markdown, after the policy. GFM needs `remark-gfm` here. */
  remarkPlugins?: PluggableList
  /** Run in order on the HTML; the policy then checks what they leave. */
  rehypePlugins?: PluggableList
  /** Shown wherever something was refused. Defaults to a plain `<span role="note">`. */
  placeholder?: ComponentType<MdxPlaceholderProps>
}

export interface MdxRenderResult {
  content: ReactNode
  /** Everything refused, by line. Empty for a body the policy accepts. */
  issues: readonly MdxIssue[]
  /** The body could not be parsed or converted, so `content` is one placeholder. */
  failed: boolean
}

const listIssues = (issues: readonly MdxIssue[]) => issues.map((item) => item.message).join('; ')

function DefaultPlaceholder({ issues }: MdxPlaceholderProps) {
  return (
    <span role="note" data-canopy-mdx-blocked="">
      Not shown: {listIssues(issues)}
    </span>
  )
}

/** `remark-mdx` without its serializer: the MDX syntax for `remark-parse`. */
function mdxSyntax(this: Processor, budget: ReadingBudget) {
  const data = this.data()
  data.micromarkExtensions = [
    ...(data.micromarkExtensions ?? []),
    boundedMdxjs({ budget, readEsm: false }),
  ]
  data.fromMarkdownExtensions = [...(data.fromMarkdownExtensions ?? []), mdxFromMarkdown()]
}

function createPipeline(
  options: RenderMdxOptions,
  allow: ResolvedMdxAllowlist,
  budget: ReadingBudget,
) {
  const issues: MdxIssue[] = []
  const processor = unified()
    .use(remarkParse)
    .use(mdxSyntax, budget)
    .use(() => (tree: TreeNode) => {
      assertReasonable(tree)
      for (const item of refuseInMarkdown(tree, allow)) issues.push(item)
      unravelParagraphs(tree)
    })
    .use(options.remarkPlugins ?? [])
    .use(remarkRehype, {
      passThrough: [...MDX_NODE_TYPES],
      // Kept so that `prepareHtml` can refuse it, or a site's `rehype-raw` parse it.
      allowDangerousHtml: true,
    })
    .use(options.rehypePlugins ?? [])
  return { processor, issues }
}

/** Each safe tag under the name `prepareHtml` gives one written out. */
const PLAIN_TAGS = Object.fromEntries([...SAFE_HTML_TAGS].map((tag) => [`${PLAIN_TAG}${tag}`, tag]))

/** A tag name, a function or class, or an object React made, as `memo` and `forwardRef` do. */
const isComponent = (value: unknown) =>
  typeof value === 'function' ||
  (typeof value === 'string' && value !== '') ||
  (isRecord(value) && value.$$typeof !== undefined)

function toReact(
  html: TreeNode,
  earlier: readonly MdxIssue[],
  options: RenderMdxOptions,
  allow: ResolvedMdxAllowlist,
): MdxRenderResult {
  const components = new Map(
    Object.entries(options.components).filter((entry): entry is [string, ElementType] =>
      isComponent(entry[1]),
    ),
  )
  const { tree, issues: later } = prepareHtml(html, allow, (name) => components.has(name))
  components.set(BLOCKED_NAME, options.placeholder ?? DefaultPlaceholder)

  const content = toJsxRuntime(tree as Parameters<typeof toJsxRuntime>[0], {
    Fragment,
    jsx,
    jsxs,
    components: { ...Object.fromEntries(components), ...PLAIN_TAGS },
    // Named for what it replaces in MDX. It runs nothing: it looks a component up by name, or
    // hands back a value `prepareHtml` read from the syntax.
    createEvaluater: () => ({
      evaluateExpression(expression: unknown): unknown {
        if (isRecord(expression)) {
          if (expression.type === 'CanopyHeldValue') return expression.value
          if (expression.type === 'Identifier') return components.get(String(expression.name))
        }
        throw new Error('it holds code')
      },
      evaluateProgram(): never {
        throw new Error('it holds code')
      },
    }),
  })
  const byLine = (item: MdxIssue) => item.line ?? Number.MAX_SAFE_INTEGER
  return {
    content,
    issues: [...earlier, ...later].sort((a, b) => byLine(a) - byLine(b)),
    failed: false,
  }
}

function failure(options: RenderMdxOptions, message: string, line?: number): MdxRenderResult {
  const issues: MdxIssue[] = [{ message, line }]
  const Placeholder = options.placeholder ?? DefaultPlaceholder
  return { content: <Placeholder issues={issues} />, issues, failed: true }
}

function parseFailure(options: RenderMdxOptions, err: unknown): MdxRenderResult {
  if (err instanceof TooMuchToReadError) return convertFailure(options, err)
  const line = isRecord(err) && typeof err.line === 'number' ? err.line : undefined
  const reason = isRecord(err) && typeof err.reason === 'string' ? err.reason : getErrorMessage(err)
  const where = line === undefined ? '' : ` (line ${line})`
  return failure(options, `This MDX does not parse: ${reason}${where}`, line)
}

const convertFailure = (options: RenderMdxOptions, err: unknown) =>
  failure(options, `This body could not be rendered: ${getErrorMessage(err)}`)

/** Parses `body`, and says how to turn its tree into the result once the plugins have run. */
function start(body: string, options: RenderMdxOptions) {
  const allow = resolveMdxAllowlist(options.fieldAllow, options.allow)
  const budget = renderingBudget()
  assertReadable(body, budget)
  const { processor, issues } = createPipeline(options, allow, budget)
  const markdown = processor.parse(body)
  return {
    body,
    markdown,
    processor,
    finish: (html: TreeNode) => toReact(html, issues, options, allow),
  }
}

/**
 * Runs the plugins, which must finish at once. Not `runSync`, which rethrows an asynchronous
 * plugin's later failure where no caller can catch it.
 */
function runNow({ processor, markdown, body }: ReturnType<typeof start>): TreeNode {
  let outcome: { error?: unknown; html?: TreeNode } | undefined
  processor.run(markdown, body, (error, html) => {
    outcome ??= { error, html }
  })
  if (outcome === undefined) throw new Error('a plugin is asynchronous, so use renderMdxAsync')
  if (outcome.html === undefined) throw outcome.error
  return outcome.html
}

/**
 * Renders an MDX body to React elements without running it: a component element with literal props
 * is built from the syntax tree, and whatever could run code becomes a placeholder and an issue.
 * It never throws on a body. Plugins must be synchronous; `renderMdxAsync` takes the rest.
 */
export function renderMdx(body: string, options: RenderMdxOptions): MdxRenderResult {
  let started: ReturnType<typeof start>
  try {
    started = start(body, options)
  } catch (err: unknown) {
    return parseFailure(options, err)
  }
  try {
    return started.finish(runNow(started))
  } catch (err: unknown) {
    return convertFailure(options, err)
  }
}

/** `renderMdx` for a chain with an asynchronous plugin, such as a syntax highlighter. */
export async function renderMdxAsync(
  body: string,
  options: RenderMdxOptions,
): Promise<MdxRenderResult> {
  let started: ReturnType<typeof start>
  try {
    started = start(body, options)
  } catch (err: unknown) {
    return parseFailure(options, err)
  }
  try {
    return started.finish(await started.processor.run(started.markdown, body))
  } catch (err: unknown) {
    return convertFailure(options, err)
  }
}

/**
 * The content of a published page's body, or an error naming every issue: a visitor should never
 * see a placeholder, so a body the policy refuses fails the build instead.
 */
export function requireMdx(result: MdxRenderResult): ReactNode {
  if (result.issues.length > 0) {
    throw new Error(`This MDX body cannot be published: ${listIssues(result.issues)}`)
  }
  return result.content
}
