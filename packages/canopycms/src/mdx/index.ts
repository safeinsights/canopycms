/**
 * `canopycms/mdx`: renders MDX without running it. No `'use client'` here, so a server component can
 * call it, as it cannot call `canopycms/preview`. It cannot know what a component does with a prop:
 * list the values of one that picks an element, or is spread onto one, in `mdxAllow.propValues`.
 */

export { renderMdx, renderMdxAsync, requireMdx } from './render-mdx'
export type { MdxPlaceholderProps, MdxRenderResult, RenderMdxOptions } from './render-mdx'
export type { MdxIssue } from '../validation/mdx-node-policy'
