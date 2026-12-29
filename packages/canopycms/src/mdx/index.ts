/**
 * `canopycms/mdx`: renders MDX without running it, for server and client components alike, so no
 * `'use client'` here. Its own entry because the MDX parser is large.
 */

export { renderMdx, renderMdxAsync, requireMdx } from './render-mdx'
export type { MdxPlaceholderProps, MdxRenderResult, RenderMdxOptions } from './render-mdx'
export type { MdxIssue } from '../validation/mdx-node-policy'
