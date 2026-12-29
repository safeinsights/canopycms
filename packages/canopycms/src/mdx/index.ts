/**
 * `canopycms/mdx`: renders MDX without running it, for server and client components alike, so no
 * `'use client'` here. That is why it is not part of `canopycms/preview`, whose functions a server
 * component cannot call; and the MDX parser is large.
 */

export { renderMdx, renderMdxAsync, requireMdx } from './render-mdx'
export type { MdxPlaceholderProps, MdxRenderResult, RenderMdxOptions } from './render-mdx'
export type { MdxIssue } from '../validation/mdx-node-policy'
