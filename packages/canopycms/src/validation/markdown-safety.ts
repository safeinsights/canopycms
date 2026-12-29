/**
 * The save-time policy that keeps code out of `markdown` and `mdx` content.
 *
 * MDX compiles `{expressions}`, `import`/`export` and JSX into JavaScript that runs wherever a
 * body renders: a preview with the viewer's session, a server render, a CI build. A body this
 * policy accepts runs only the site's own components. A field or body `markdownPolicyOf` checks as
 * MDX accepts:
 *
 * - no `import`/`export`, and no `{…}` expression except a comment or a static literal
 *   (`{300}`, `{["a", "b"]}`), in text or as an attribute value; no spread attributes;
 * - components by plain name (`<Callout>`, the site's own code) and HTML tags from
 *   `SAFE_HTML_TAGS` only, since a tag is a real element whose attributes need no expression to
 *   run code (`<script>`, `<iframe srcdoc>`);
 * - on an HTML tag, attributes from `SAFE_HTML_ATTRIBUTES` and `aria-*` only;
 * - on a tag or component, nothing `mdx-element-rules.ts` refuses, such as an event handler;
 * - URLs, in links, images, definitions and URL attributes, that are relative, use a scheme in
 *   `SAFE_URL_SCHEMES`, or are raster `data:` images; no `javascript:` or `vbscript:` value in any
 *   prop. React 18 renders a `javascript:` href as given.
 *
 * An `mdxAllow` allowlist (`mdx-allowlist.ts`) narrows this further. Other markdown renders braces
 * and imports as text, so its URLs are checked, and its HTML tags by the rules above, read as the
 * rich-text editor reads them (`editorHtmlIssues`); a field with `executable: true` is not
 * checked. A body is parsed with and without GFM, so `remark-gfm` cannot hide a construct; an MDX
 * body that does not parse cannot be checked, so is refused.
 *
 * A save keeps code the stored entry already holds (from outside the CMS, or from before this
 * policy) only in a field saved unchanged: code reads what surrounds it (the props beside it, its
 * parent, the markup a script reads), so no smaller unit is safe to keep. Other fields stay
 * editable, and removing the code is always accepted.
 */

import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mdxFromMarkdown } from 'mdast-util-mdx'
import { gfm } from 'micromark-extension-gfm'
import { mdxJsx } from 'micromark-extension-mdx-jsx'

import type { ContentFormat, EntrySchema, MdxAllowlist } from '../config'
import { findBodyFieldName } from '../utils/body-field'
import { flattenGroupFields } from '../utils/flatten-group-fields'
import { getErrorMessage } from '../utils/error'
import type { EntryFieldError } from './entry-validator'
import { appendAll, traverseFields } from './field-traversal'
import {
  SAFE_HTML_TAGS,
  allowlistIdentity,
  isMarkdownField,
  markdownPolicyOf,
  resolveMdxAllowlist,
} from './mdx-allowlist'
import type { MarkdownPolicy, ResolvedMdxAllowlist } from './mdx-allowlist'
import {
  TooMuchToReadError,
  assertReadable,
  assertReasonable,
  assertReferencesFit,
  checkingBudget,
} from './mdx-limits'
import type { ReadingBudget } from './mdx-limits'
import { collectDefinitions, issue, nodeIssues } from './mdx-node-policy'
import type { MdNode, MdxIssue } from './mdx-node-policy'
import { boundedMdxjs } from './mdx-syntax'
import { isRecord } from './mdx-values'

type MarkdownDialect = 'md' | 'mdx'

/** One construct the policy refuses. */
export interface MarkdownSafetyIssue extends MdxIssue {
  /** What a stored issue must match to be kept: its dialect, allowlist and whole field. None: never kept. */
  key?: string
  /** Set on a body over a size limit, which nothing has read. */
  tooLarge?: true
}

/** One field's issues. */
export interface MarkdownSafetyFinding {
  fieldPath: string
  issues: MarkdownSafetyIssue[]
}

function checkNode(
  node: MdNode,
  definitions: ReadonlyMap<string, string>,
  allow: ResolvedMdxAllowlist,
): MarkdownSafetyIssue[] {
  const issues: MarkdownSafetyIssue[] = nodeIssues(node, definitions, allow)
  for (const child of node.children ?? []) appendAll(issues, checkNode(child, definitions, allow))
  return issues
}

function parse(
  source: string,
  dialect: MarkdownDialect,
  withGfm: boolean,
  budget: ReadingBudget,
): MdNode {
  const extensions = [
    ...(withGfm ? [gfm()] : []),
    ...(dialect === 'mdx' ? [boundedMdxjs({ budget, readEsm: false })] : []),
  ]
  const mdastExtensions = [
    ...(withGfm ? [gfmFromMarkdown()] : []),
    ...(dialect === 'mdx' ? [mdxFromMarkdown()] : []),
  ]
  return fromMarkdown(source, { extensions, mdastExtensions })
}

/** A name the editor may draw as an element; it shows any other as a labelled box. */
const HTML_NAME = /^[a-z][a-z0-9]*$/

/** The base policy, which HTML in the editor follows: `mdxAllow` applies to MDX only. */
const BASE_ALLOW = resolveMdxAllowlist(undefined, undefined)

/** A tag loads no definition. */
const NO_DEFINITIONS: ReadonlyMap<string, string> = new Map()

/**
 * The editor's two readings of a tag, tried in its order: `mdxjs()`, then, for a tag that declines,
 * JSX whose `{…}` ends where its braces balance, whatever they hold.
 */
const editorTags = (budget: ReadingBudget) => [mdxJsx(), boundedMdxjs({ budget, readEsm: true })]

/** The rich-text editor reads tables, strikethrough, task lists and bare URLs, but no footnotes. */
const NO_FOOTNOTES = {
  disable: { null: ['gfmFootnoteDefinition', 'gfmFootnoteCall', 'gfmPotentialFootnoteCall'] },
}

/**
 * The HTML tags the editor would draw that the base policy refuses. The rich-text editor parses
 * every body as MDX, trimmed when it mounts and as given after, and draws its HTML tags as
 * elements, so this reads the body with the editor's own syntax. One that does not parse so has
 * none: the editor opens it as source. `checkNode` reads MDX already, so MDX is read again here
 * only where the editor's reading can differ: a trim, a footnote, or a `{` (`editorTags`).
 */
function editorHtmlIssues(
  source: string,
  dialect: MarkdownDialect,
  entryBudget: ReadingBudget,
): MarkdownSafetyIssue[] {
  if (!source.includes('<')) return []
  const visit = (node: MdNode): MarkdownSafetyIssue[] => {
    const isTag = node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement'
    const own: MarkdownSafetyIssue[] = []
    if (isTag && typeof node.name === 'string' && HTML_NAME.test(node.name)) {
      if (SAFE_HTML_TAGS.has(node.name)) own.push(...nodeIssues(node, NO_DEFINITIONS, BASE_ALLOW))
      else {
        own.push(
          issue(
            node,
            `The <${node.name}> tag is not allowed in markdown. Remove it, or format it as code to show it as text`,
          ),
        )
      }
    }
    return [...own, ...(node.children ?? []).flatMap(visit)]
  }
  const trimmed = source.trim()
  const lead = source.length - source.trimStart().length
  // Line endings around a body do not change how it parses.
  const trimMatters = /[^\n]/.test(source.slice(0, lead) + source.slice(lead + trimmed.length))
  // `checkNode`'s parses of MDX have paid for its code, so reading it again must not refuse it.
  const budget = dialect === 'md' ? entryBudget : checkingBudget()
  const readAsGiven = dialect === 'md' || /\[\^|\{/.test(source)
  for (const text of [...(readAsGiven ? [source] : []), ...(trimMatters ? [trimmed] : [])]) {
    let tree: MdNode
    try {
      tree = fromMarkdown(text, {
        extensions: [gfm(), NO_FOOTNOTES, ...editorTags(budget)],
        mdastExtensions: [gfmFromMarkdown(), mdxFromMarkdown()],
      })
    } catch (err: unknown) {
      // Neither exhausting the stack nor stopping early says what the editor's own parse would do.
      // The expression parser's own RangeError arrives as the parse error's cause.
      const gaveUp = (e: unknown) => e instanceof RangeError || e instanceof TooMuchToReadError
      if (gaveUp(err) || (isRecord(err) && gaveUp(err.cause))) throw err
      continue
    }
    const issues = visit(tree)
    if (issues.length > 0) return issues
  }
  return []
}

/**
 * Every construct in `source` that runs code, or loads a URL that does, when it renders.
 * @internal Exported for tests.
 */
export function findUnsafeMarkdown(
  source: string,
  dialect: MarkdownDialect,
  allow: ResolvedMdxAllowlist = resolveMdxAllowlist(undefined, undefined),
  budget: ReadingBudget = checkingBudget(),
): MarkdownSafetyIssue[] {
  // Line endings are not part of what MDX compiles, and a save may turn CRLF into LF.
  const field = source.replace(/\r\n?/g, '\n')
  // The same text runs differently as markdown and as MDX, and a field may hold only what its own
  // allowlist accepts, so both are part of the key.
  const key = `${dialect}\0${allowlistIdentity(allow)}\0${field}`
  // Keyed: a stored field over a limit must not keep the rest of its entry from saving.
  const unread = (err: TooMuchToReadError): MarkdownSafetyIssue[] => [
    { message: err.message, key, tooLarge: true },
  ]
  try {
    assertReadable(field, budget)
  } catch (err: unknown) {
    if (err instanceof TooMuchToReadError) return unread(err)
    throw err
  }
  const parses: MarkdownSafetyIssue[][] = []
  for (const withGfm of [false, true]) {
    let tree: MdNode
    try {
      tree = parse(field, dialect, withGfm, budget)
    } catch (err: unknown) {
      if (err instanceof TooMuchToReadError) return unread(err)
      return [
        { message: `This MDX does not parse, so it cannot be checked: ${getErrorMessage(err)}` },
      ]
    }
    let found: MarkdownSafetyIssue[]
    try {
      assertReasonable(tree)
      assertReferencesFit(tree)
      found = checkNode(tree, collectDefinitions(tree), allow)
    } catch (err: unknown) {
      return [{ message: `This body cannot be checked: ${getErrorMessage(err)}` }]
    }
    parses.push(found)
  }
  // Both parses report most constructs; each is reported as often as the parse that saw it most.
  const id = (item: MarkdownSafetyIssue) => item.message
  const [plain = [], withGfm = []] = parses
  const unmatched = new Map<string, number>()
  for (const item of plain) unmatched.set(id(item), (unmatched.get(id(item)) ?? 0) + 1)
  const issues = [...plain]
  for (const item of withGfm) {
    const count = unmatched.get(id(item)) ?? 0
    if (count > 0) unmatched.set(id(item), count - 1)
    else issues.push(item)
  }
  if (dialect === 'md' || issues.length === 0) {
    try {
      issues.push(...editorHtmlIssues(field, dialect, budget))
    } catch (err: unknown) {
      if (err instanceof TooMuchToReadError) return unread(err)
      issues.push({ message: `This body cannot be checked: ${getErrorMessage(err)}` })
    }
  }
  return issues.map((item) => ({ ...item, key }))
}

/** The field's one message: its first issue, and how many more there are. */
function toFieldError(fieldPath: string, issues: MarkdownSafetyIssue[]): EntryFieldError {
  const [first, ...rest] = issues
  const problems = rest.length === 1 ? 'problem' : 'problems'
  const more = rest.length === 0 ? '' : ` (and ${rest.length} more ${problems})`
  return { fieldPath, message: `${first?.message ?? ''}${more}` }
}

function findInValue(
  fieldPath: string,
  value: unknown,
  { dialect, allow }: MarkdownPolicy,
  budget: ReadingBudget,
): MarkdownSafetyFinding[] {
  const values = Array.isArray(value) ? value : [value]
  const findings: MarkdownSafetyFinding[] = []
  values.forEach((item, index) => {
    if (typeof item !== 'string' || item === '') return
    const issues = findUnsafeMarkdown(item, dialect, allow, budget)
    if (issues.length === 0) return
    findings.push({
      fieldPath: Array.isArray(value) ? `${fieldPath}[${index}]` : fieldPath,
      issues,
    })
  })
  return findings
}

/**
 * The policy's issues in one entry's on-disk-shaped data, the body merged in under the schema's
 * body field name. The body is checked as `markdownPolicyOf` says for its field and the entry's
 * format, even when the schema declares no body field; it is exempt only when its field is
 * `executable`. `siteAllow` is the config's `mdxAllow`, under each field's own.
 */
export function findMarkdownSafetyIssues(
  fields: EntrySchema,
  format: ContentFormat | undefined,
  data: Record<string, unknown>,
  siteAllow?: MdxAllowlist,
): MarkdownSafetyFinding[] {
  const hasBody = format === 'md' || format === 'mdx'
  const bodyName = hasBody ? findBodyFieldName(fields) : undefined
  const findings: MarkdownSafetyFinding[] = []
  const budget = checkingBudget()

  if (hasBody && bodyName !== undefined) {
    const found = flattenGroupFields(fields).find((field) => field.name === bodyName)
    const bodyField = found !== undefined && isMarkdownField(found) ? found : undefined
    const policy = markdownPolicyOf(bodyField, siteAllow, format)
    if (policy !== undefined)
      appendAll(findings, findInValue(bodyName, data[bodyName], policy, budget))
  }

  appendAll(
    findings,
    traverseFields<MarkdownSafetyFinding>(fields, data, ({ field, value, path }) => {
      if (path === bodyName || !isMarkdownField(field)) return []
      const policy = markdownPolicyOf(field, siteAllow)
      return policy === undefined ? [] : findInValue(path, value, policy, budget)
    }),
  )
  return findings
}

/** As many fields as an author can act on at once. */
const MAX_REPORTED = 20

/** How a list cut short ends: the fields left out, in a sentence of its own. */
type MoreSentence = (count: number, inFigures: string) => string

const moreRefused: MoreSentence = (count, inFigures) =>
  `${inFigures} more ${count === 1 ? 'field also needs' : 'fields also need'} fixing.`

const moreKept: MoreSentence = (count, inFigures) =>
  `${inFigures} more ${count === 1 ? 'field is' : 'fields are'} kept the same way.`

/** The first of `errors`, the last of which says how many more there are. */
function reported(errors: EntryFieldError[], sentence: MoreSentence): EntryFieldError[] {
  const last = errors[MAX_REPORTED - 1]
  if (errors.length <= MAX_REPORTED || last === undefined) return errors
  const count = errors.length - MAX_REPORTED
  const more = sentence(count, count.toLocaleString('en'))
  return [
    ...errors.slice(0, MAX_REPORTED - 1),
    { ...last, message: `${last.message.replace(/\.$/, '')}. ${more}`, moreFields: count },
  ]
}

/** A field with list and block positions dropped, so reordering items keeps a match. */
const site = (fieldPath: string) => fieldPath.replace(/\[\d+\]/g, '')

/**
 * The field occurrence a finding stands for: its site and key, which every one of its issues
 * carries, or undefined for a finding whose one issue has none, such as a body that does not parse.
 */
function occurrenceOf(finding: MarkdownSafetyFinding): string | undefined {
  const key = finding.issues[0]?.key
  return key === undefined ? undefined : `${site(finding.fieldPath)}\0${key}`
}

/**
 * Splits a save's findings into those it adds, which refuse it, and those of a field saved exactly
 * as the stored entry held it, which it keeps. Fields are matched by site and key, one stored field
 * for one saved field, so a second copy of a stored field is refused, as is one moved to a field of
 * another name or allowlist. A finding with an unkeyed issue is never kept. Each list is cut short,
 * a kept one after `describeKept` has worded it, so that the count of the rest ends its message.
 */
export function splitByStored(
  found: readonly MarkdownSafetyFinding[],
  stored: readonly MarkdownSafetyFinding[],
  describeKept: (error: EntryFieldError, tooLarge: boolean) => string = (error) => error.message,
): { refused: EntryFieldError[]; kept: EntryFieldError[] } {
  const available = new Map<string, number>()
  const storedSites = new Set(stored.map((finding) => site(finding.fieldPath)))
  for (const finding of stored) {
    const id = occurrenceOf(finding)
    if (id !== undefined) available.set(id, (available.get(id) ?? 0) + 1)
  }
  const refused: EntryFieldError[] = []
  const kept: EntryFieldError[] = []
  for (const finding of found) {
    const id = occurrenceOf(finding)
    const count = id === undefined ? 0 : (available.get(id) ?? 0)
    if (id !== undefined && count > 0) {
      available.set(id, count - 1)
      const error = toFieldError(finding.fieldPath, finding.issues)
      const tooLarge = finding.issues[0]?.tooLarge === true
      kept.push({ ...error, message: describeKept(error, tooLarge) })
      continue
    }
    const found = toFieldError(finding.fieldPath, finding.issues)
    // Only a refusal says so: a kept field's text is saved.
    const error = finding.issues[0]?.tooLarge
      ? { ...found, message: `This text can't be saved as it is: ${found.message}` }
      : found
    refused.push(
      // A size refusal says all there is to do.
      storedSites.has(site(finding.fieldPath)) && !finding.issues[0]?.tooLarge
        ? {
            ...error,
            message: `This field already holds content it refuses, so it saves only unchanged or with that content removed. ${error.message}`,
          }
        : error,
    )
  }
  return { refused: reported(refused, moreRefused), kept: reported(kept, moreKept) }
}
