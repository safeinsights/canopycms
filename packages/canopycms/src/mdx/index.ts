/**
 * `canopycms/mdx`: renders MDX without running it. What authors and plugins can produce as HTML is
 * guaranteed; for a component, only what values reach its props. One that picks its element from a
 * prop, or spreads props onto one, needs them listed in `mdxAllow` (`props`, or `propValues`). One
 * that puts a prop into raw HTML, a script or code it evaluates is outside the guarantee either way.
 *
 * No `'use client'` here, so that a server component can call it.
 */

export { renderMdx, renderMdxAsync, requireMdx } from './render-mdx'
export type { MdxPlaceholderProps, MdxRenderResult, RenderMdxOptions } from './render-mdx'
export type { MdxIssue } from '../validation/mdx-node-policy'
