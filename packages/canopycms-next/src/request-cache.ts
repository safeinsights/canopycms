import * as React from 'react'

type RequestCache = <Args extends readonly unknown[], Result>(
  fn: (...args: Args) => Result,
) => (...args: Args) => Result

/**
 * React's per-request `cache`, or no caching where React has none. Next's server-component
 * bundles have it; React 18's npm package does not, and a named import of a missing export stops plain
 * Node (a test runner, a script) from loading this package at all.
 */
export const cache: RequestCache = typeof React.cache === 'function' ? React.cache : (fn) => fn
