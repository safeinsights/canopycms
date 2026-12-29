#!/usr/bin/env tsx
/* eslint-disable no-console */
/**
 * Generate typed API client methods from route registry.
 *
 * This script reads route metadata from ROUTE_REGISTRY (populated by defineEndpoint() calls)
 * and generates client method implementations with explicit TypeScript types.
 *
 * NO REGEX PARSING! All metadata comes from route definitions.
 *
 * Usage:
 *   npm run generate:client
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.join(__dirname, '../src/api')
const CLIENT_FILE = path.join(API_DIR, 'client.ts')
const MOCK_CLIENT_FILE = path.join(API_DIR, '__test__/mock-client.ts')

// Import all API modules to populate ROUTE_REGISTRY
// These imports execute the defineEndpoint() calls
import '../src/api/branch.js'
import '../src/api/branch-people.js'
import '../src/api/branch-changes.js'
import '../src/api/branch-entry-changes.js'
import '../src/api/merge-conflicts.js'
import '../src/api/branch-status.js'
import '../src/api/comments.js'
import '../src/api/content.js'
import '../src/api/reference-options.js'
import '../src/api/resolve-references.js'
import '../src/api/entries.js'
import '../src/api/assets.js'
import '../src/api/permissions.js'
import '../src/api/groups.js'
import '../src/api/user.js'
import '../src/api/schema.js'
import '../src/api/admin.js'

// Now we can import the populated registry
import { getAllRoutes, type RouteMetadata } from '../src/api/route-builder.js'

interface NamespaceRoutes {
  namespace: string
  routes: RouteMetadata[]
}

/**
 * Group routes by namespace
 */
function groupRoutesByNamespace(routes: RouteMetadata[]): NamespaceRoutes[] {
  const byNamespace = new Map<string, RouteMetadata[]>()

  for (const route of routes) {
    const existing = byNamespace.get(route.namespace) || []
    existing.push(route)
    byNamespace.set(route.namespace, existing)
  }

  return Array.from(byNamespace.entries()).map(([namespace, routes]) => ({
    namespace,
    routes,
  }))
}

/**
 * Hand-written client methods, keyed by `${namespace}.${name}`, for routes
 * the generic template can't express - e.g. a multipart/form-data upload,
 * which takes a `File` rather than a JSON body. Kept inside the generator
 * (rather than hand-edited into client.ts afterwards) so client.ts stays
 * fully auto-generated and safe to regenerate.
 */
const HAND_WRITTEN_METHODS: Record<string, (route: RouteMetadata) => string> = {
  'assets.uploadProxied': (
    route,
  ) => `    /** ${route.method} ${route.path}: multipart upload, hand-written because the generic template only knows JSON bodies. */
    ${route.name}: (file: File, options?: { filename?: string } & RequestOptions): Promise<${route.responseTypeName}> => {
      const formData = new FormData()
      formData.append('file', file)
      if (options?.filename) {
        formData.append('filename', options.filename)
      }
      return this.request('${route.method}', '${route.path}', formData, ${timeoutClassLiteral(route)}, options${readOnlyArg(route)})
    }`,
}

/** The trailing `request` argument marking a non-GET endpoint that changes nothing. */
function readOnlyArg(route: RouteMetadata): string {
  return route.readOnly && route.method !== 'GET' ? ', true' : ''
}

/** The endpoint's timeout class: its declared `clientTimeout`, else `standard`. */
function timeoutClassLiteral(route: RouteMetadata): string {
  return `'${route.clientTimeout ?? 'standard'}'`
}

/**
 * Generate a single client method
 */
function generateClientMethod(route: RouteMetadata): string {
  const handWritten = HAND_WRITTEN_METHODS[`${route.namespace}.${route.name}`]
  if (handWritten) return handWritten(route)

  const hasParams = !!route.paramsSchema
  const hasBody = !!route.bodySchema

  let paramType = ''
  let bodyType = ''

  if (hasParams) {
    paramType = 'params: Record<string, string>'
  }

  if (hasBody) {
    // Use the bodyTypeName if provided, otherwise fall back to unknown
    bodyType = route.bodyTypeName ? `body: ${route.bodyTypeName}` : 'body: unknown'
  }

  const args = [paramType, bodyType, 'options?: RequestOptions'].filter(Boolean).join(', ')

  const pathExpr = hasParams ? `this.buildPath('${route.path}', params)` : `'${route.path}'`
  const bodyExpr = hasBody ? 'body' : 'undefined'
  const requestCall = `this.request('${route.method}', ${pathExpr}, ${bodyExpr}, ${timeoutClassLiteral(route)}, options${readOnlyArg(route)})`

  return `    /** ${route.method} ${route.path} */
    ${route.name}: (${args}): Promise<${route.responseTypeName}> => {
      return ${requestCall}
    }`
}

/**
 * Generate a client namespace
 */
function generateNamespace(ns: NamespaceRoutes): string {
  const methods = ns.routes.map((route) => generateClientMethod(route)).join(',\n\n')

  return `  readonly ${ns.namespace} = {
${methods},
  }`
}

/**
 * Get unique response types from all routes
 */
function getUniqueResponseTypes(namespaces: NamespaceRoutes[]): Set<string> {
  const types = new Set<string>()
  for (const ns of namespaces) {
    for (const route of ns.routes) {
      types.add(route.responseTypeName)
    }
  }
  return types
}

/**
 * Map namespace to source file for imports
 */
function namespaceToModule(namespace: string): string {
  const mapping: Record<string, string> = {
    branches: 'branch',
    workflow: 'branch-status',
    changes: 'branch-changes',
    conflicts: 'merge-conflicts',
    comments: 'comments',
    content: 'content',
    resolveReferences: 'resolve-references',
    referenceOptions: 'reference-options',
    entries: 'entries',
    assets: 'assets',
    permissions: 'permissions',
    groups: 'groups',
    schema: 'schema',
    admin: 'admin',
  }
  return mapping[namespace] || namespace
}

/**
 * Map specific type names to their module location (for exceptions)
 */
function typeNameToModule(typeName: string): string | null {
  const mapping: Record<string, string> = {
    ResolveReferencesResponse: 'resolve-references',
    ResolveReferencesBody: 'resolve-references',
    ReferenceOptionsResponse: 'reference-options',
    BranchEntryChangeResponse: 'branch-entry-changes',
    RestoreEntryBody: 'branch-entry-changes',
    RestoreEntryResponse: 'branch-entry-changes',
    BranchAccessResponse: 'branch-people',
    FindPeopleBody: 'branch-people',
    FindPeopleResponse: 'branch-people',
    // Schema types come from the schema-store-types module (client-safe)
    CreateCollectionInput: '../schema/schema-store-types',
    UpdateCollectionInput: '../schema/schema-store-types',
    CreateEntryTypeInput: '../schema/schema-store-types',
    UpdateEntryTypeInput: '../schema/schema-store-types',
  }
  return mapping[typeName] || null
}

/**
 * Generate import statements for response and body types grouped by module
 */
function generateResponseTypeImports(namespaces: NamespaceRoutes[]): string {
  const typesByModule = new Map<string, Set<string>>()
  const seenTypes = new Set<string>() // Track which types we've already assigned to a module

  for (const ns of namespaces) {
    const moduleName = namespaceToModule(ns.namespace)
    if (!typesByModule.has(moduleName)) {
      typesByModule.set(moduleName, new Set())
    }
    for (const route of ns.routes) {
      // Collect response types
      const responseTypeName = route.responseTypeName
      // Skip ApiResponse (it's in types.ts, not a module-specific type)
      if (responseTypeName !== 'ApiResponse' && !seenTypes.has(responseTypeName)) {
        // Check for specific type name overrides first
        const overrideModule = typeNameToModule(responseTypeName)
        const targetModule = overrideModule || moduleName

        if (!typesByModule.has(targetModule)) {
          typesByModule.set(targetModule, new Set())
        }
        typesByModule.get(targetModule)!.add(responseTypeName)
        seenTypes.add(responseTypeName)
      }

      // Collect body types
      if (route.bodyTypeName && !seenTypes.has(route.bodyTypeName)) {
        const overrideModule = typeNameToModule(route.bodyTypeName)
        const targetModule = overrideModule || moduleName

        if (!typesByModule.has(targetModule)) {
          typesByModule.set(targetModule, new Set())
        }
        typesByModule.get(targetModule)!.add(route.bodyTypeName)
        seenTypes.add(route.bodyTypeName)
      }
    }
  }

  const imports: string[] = []
  for (const [moduleName, types] of typesByModule.entries()) {
    if (types.size === 0) continue // Skip modules with no types
    const sortedTypes = Array.from(types).sort().join(', ')
    imports.push(`import type { ${sortedTypes} } from './${moduleName}'`)
  }

  return imports.join('\n')
}

/**
 * Generate the complete client code
 */
function generateClientCode(namespaces: NamespaceRoutes[]): string {
  const namespacesCode = namespaces.map((ns) => generateNamespace(ns)).join('\n\n')

  // Generate imports grouped by module
  const responseTypeImports = generateResponseTypeImports(namespaces)

  return `/**
 * Typed API client for CanopyCMS: one method per endpoint, each returning that
 * endpoint's ApiResponse.
 *
 * AUTO-GENERATED by scripts/generate-client.ts; do not edit this file manually
 * (changes will be overwritten), edit the generator's templates instead.
 */

import { computeContentSha256Hex } from './request-body-hash'
import { resolveTimeoutMs, runWithDeadline, type RequestOptions, type RequestTimeoutClass } from './request-deadline'
export { isApiTimeoutError, WRITE_TIMED_OUT_MESSAGE, type RequestOptions } from './request-deadline'
import type { ApiResponse } from './types'
import { readTrailingSlashEnv, withTrailingSlash } from '../utils/url-prefix'
import { EDITOR_MODE_HEADER, EDITOR_MODE_MISMATCH_STATUS } from '../operating-mode/editor-mode-check'
import type { OperatingMode } from '../operating-mode/types'
import { EDITOR_USER_HEADER, editorUserHeaderValue } from '../auth/editor-user-check'

${responseTypeImports}

/** Options for {@link createApiClient}. */
export interface ApiClientOptions {
  /** Base URL for API requests. Defaults to '/api/canopycms'. */
  baseUrl?: string
  /** Custom fetch implementation, e.g. a mock in tests. */
  fetch?: typeof fetch
  /**
   * End request paths with \`/\` (by \`withTrailingSlash\`'s rule), matching a Next host built with
   * \`trailingSlash: true\`. Defaults to the value \`withCanopy\` inlines at build time (see
   * \`readTrailingSlashEnv\`), else false.
   */
  trailingSlash?: boolean

  /**
   * Called whenever a response says the credential is no longer accepted: HTTP 401, or a
   * handler's body with \`status: 401\` under the HTTP status \`unauthenticatedStatus\` chose. A
   * notification, not a retry; the editor's auth gate uses it to show sign-in.
   */
  onUnauthorized?: () => void

  /**
   * The mode this bundle was built for, sent on every request so the server refuses a bundle built
   * for the other mode (operating-mode/editor-mode-check.ts). Set by the editor from
   * \`config.mode\`; a client without it is not checked.
   * @internal
   */
  editorMode?: OperatingMode

  /** Called whenever the server refuses \`editorMode\` (code \`EDITOR_MODE_MISMATCH\`). @internal */
  onEditorModeMismatch?: () => void

  /**
   * The user whose editor this client serves, sent on every request so the server refuses one the
   * browser's session would send as someone else (auth/editor-user-check.ts). @internal
   */
  editorUserId?: string

  /** Called whenever the server refuses \`editorUserId\` (code \`EDITOR_USER_MISMATCH\`). @internal */
  onEditorUserMismatch?: () => void

  /**
   * Maps a branch name to the \`/:branch\` segment its requests carry. The editor maps each
   * listed branch to its exact form (\`~canopycms~prod~spring\`, \`exactBranchSegment\`), which the
   * server resolves to that branch alone, whatever the base or active branch is. @internal
   */
  branchSegment?: (branch: string) => string
}

/**
 * Typed client for the CanopyCMS API: one method per endpoint, grouped by namespace, each
 * returning that endpoint's ApiResponse. Every method takes {@link RequestOptions} last; a call
 * that outlives its deadline rejects with an \`ApiTimeoutError\` (request-deadline.ts).
 *
 * @example
 * \`\`\`ts
 * const branches = await createApiClient().branches.list()
 * if (branches.ok) console.log(branches.data.branches)
 * \`\`\`
 */
export class CanopyApiClient {
  private baseUrl: string
  private fetchFn: typeof fetch
  private trailingSlash: boolean
  private onUnauthorized: (() => void) | undefined
  private editorMode: OperatingMode | undefined
  private onEditorModeMismatch: (() => void) | undefined
  private editorUserId: string | undefined
  private onEditorUserMismatch: (() => void) | undefined
  private branchSegment: ((branch: string) => string) | undefined

${namespacesCode}

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? '/api/canopycms'
    // An unbound fetch throws "Illegal invocation" in browsers; Node has no window.
    this.fetchFn = options.fetch ?? (typeof window !== 'undefined' ? fetch.bind(window) : fetch)
    this.trailingSlash = options.trailingSlash ?? readTrailingSlashEnv()
    this.onUnauthorized = options.onUnauthorized
    this.editorMode = options.editorMode
    this.onEditorModeMismatch = options.onEditorModeMismatch
    this.editorUserId = options.editorUserId
    this.onEditorUserMismatch = options.onEditorUserMismatch
    this.branchSegment = options.branchSegment
  }

  private buildPath(template: string, params: Record<string, string>): string {
    let result = template
    const queryParams: Record<string, string> = {}

    for (const [key, value] of Object.entries(params)) {
      const pathParamPattern = \`:$\{key}\`
      const restParamPattern = \`...$\{key}\`

      if (result.includes(pathParamPattern)) {
        const segment = key === 'branch' && this.branchSegment ? this.branchSegment(value) : value
        result = result.replace(pathParamPattern, encodeURIComponent(String(segment)))
      } else if (result.includes(restParamPattern)) {
        // For rest parameters, encode each segment separately to preserve slashes
        const encoded = String(value).split('/').map(segment => encodeURIComponent(segment)).join('/')
        result = result.replace(restParamPattern, encoded)
      } else {
        queryParams[key] = value
      }
    }

    if (Object.keys(queryParams).length > 0) {
      const queryString = Object.entries(queryParams)
        .map(([key, value]) => {
          // Spaces encode as '+' in the query string.
          return \`$\{encodeURIComponent(key)}=$\{encodeURIComponent(String(value)).replace(/%20/g, '+')}\`
        })
        .join('&')
      result = \`$\{result}?$\{queryString}\`
    }

    return result
  }

  /** One API call, 429 resends included, under the deadline \`timeout\` and \`options\` give it. */
  private request<T = unknown>(
    method: string,
    path: string,
    body: unknown,
    timeout: RequestTimeoutClass,
    options?: RequestOptions,
    readOnly = method === 'GET'
  ): Promise<T> {
    return runWithDeadline((signal) => this.send<T>(method, path, body, signal), {
      method,
      path,
      readOnly,
      timeoutMs: resolveTimeoutMs(timeout, options),
      signal: options?.signal,
    })
  }

  private async send<T>(method: string, path: string, body: unknown, signal: AbortSignal): Promise<T> {
    const url = \`\${this.baseUrl}\${this.trailingSlash ? withTrailingSlash(path) : path}\`

    const requestHeaders: Record<string, string> = {}
    if (this.editorMode) requestHeaders[EDITOR_MODE_HEADER] = this.editorMode
    if (this.editorUserId) {
      requestHeaders[EDITOR_USER_HEADER] = editorUserHeaderValue(this.editorUserId)
    }

    let requestBody: BodyInit | undefined

    if (body !== undefined) {
      if (body instanceof FormData) {
        // No Content-Type for FormData: the browser sets it with the boundary. A
        // FormData body cannot carry x-amz-content-sha256 (the boundary is generated
        // at send time), so it 403s behind the CloudFront OAC prod shape -- see
        // docs/deploying-to-aws.md.
        requestBody = body
      } else {
        requestHeaders['Content-Type'] = 'application/json'
        requestBody = JSON.stringify(body)

        // CloudFront's OAC signs the origin request but never hashes the payload, so
        // the viewer request must carry x-amz-content-sha256 or the OAC-protected
        // Function URL returns 403. Harmless on non-AWS deployments.
        const contentHash = await computeContentSha256Hex(requestBody)
        if (contentHash) {
          requestHeaders['x-amz-content-sha256'] = contentHash
        }
      }
    }

    const init: RequestInit = {
      method,
      headers: requestHeaders,
      signal,
    }

    if (requestBody !== undefined) {
      init.body = requestBody
    }

    // Hashing the body is async, so the deadline may already have passed: send nothing then.
    signal.throwIfAborted()
    let response = await this.fetchFn(url, init)
    // A body from in front of the API (a proxy or CDN error page) may be empty, not JSON, or
    // not an ApiResponse; every such body becomes an \`ok: false\` ApiResponse, never a throw.
    let parsed: unknown = await response.json().catch(() => undefined)
    // A 429 no handler wrote is a throttle in front of the API, such as Lambda's concurrency
    // cap, which answers before the function runs. The request was never handled, so
    // resending it is safe for writes too.
    for (let attempt = 0; response.status === 429 && !isApiResponseBody(parsed); attempt++) {
      const delay = throttleRetryDelayMs(response, attempt)
      if (delay === undefined) break
      await sleep(delay)
      signal.throwIfAborted()
      response = await this.fetchFn(url, init)
      parsed = await response.json().catch(() => undefined)
    }
    // The body's status is the signal: \`unauthenticatedStatus\` may send it under HTTP 419.
    if (response.status === 401 || (isApiResponseBody(parsed) && parsed.status === 401)) {
      this.onUnauthorized?.()
      return { ok: false, status: 401, error: errorFromBody(parsed) ?? 'Unauthorized' } as T
    }
    if (
      isApiResponseBody(parsed) &&
      parsed.status === EDITOR_MODE_MISMATCH_STATUS &&
      parsed.code === 'EDITOR_MODE_MISMATCH'
    ) {
      this.onEditorModeMismatch?.()
    }
    if (isApiResponseBody(parsed) && parsed.code === 'EDITOR_USER_MISMATCH') {
      this.onEditorUserMismatch?.()
    }
    if (isApiResponseBody(parsed)) return parsed as T
    const converted = {
      ok: false,
      status: response.status,
      error: errorFromBody(parsed) ?? \`Unexpected response from server (HTTP \${response.status})\`,
    }
    convertedResponses.add(converted)
    return converted as T
  }
}

/**
 * Base wait before each resend of a throttled request. A throttle from a burst of cold starts
 * clears as they finish, so the waits span a few seconds.
 */
const THROTTLE_RETRY_DELAYS_MS = [250, 1000, 3000]

/** The longest \`Retry-After\` honoured; a throttle asking for longer is reported, not resent. */
const MAX_RETRY_AFTER_MS = 5000

/**
 * The wait before resend \`attempt\`, or undefined when there is to be no resend: the attempts
 * are used up, or \`Retry-After\` asks for longer than {@link MAX_RETRY_AFTER_MS}. The base delay,
 * or \`Retry-After\` when longer, plus up to half the base again, so requests throttled in one
 * burst do not resend in lockstep.
 */
function throttleRetryDelayMs(response: Response, attempt: number): number | undefined {
  const base = THROTTLE_RETRY_DELAYS_MS[attempt]
  if (base === undefined) return undefined
  // Delta-seconds only; an HTTP-date or a blank value falls back to the base delay. A custom
  // \`fetch\` option may return a Response-like without headers.
  const header = (response.headers as Headers | undefined)?.get('retry-after')?.trim()
  const retryAfter = header ? Number(header) : Number.NaN
  let wait = base
  if (Number.isFinite(retryAfter) && retryAfter >= 0) {
    const ms = retryAfter * 1000
    if (ms > MAX_RETRY_AFTER_MS) return undefined
    wait = Math.max(ms, base)
  }
  return wait + Math.random() * base * 0.5
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const convertedResponses = new WeakSet<object>()

/**
 * Whether \`result\` was converted from a body no CanopyCMS handler wrote (a proxy or CDN
 * error page), so its status says nothing about the API itself.
 */
export function isNonApiResponse(result: object): boolean {
  return convertedResponses.has(result)
}

/** The \`error\` string of a JSON body, when it has one. */
function errorFromBody(body: unknown): string | undefined {
  return typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
    ? body.error
    : undefined
}

/** Whether a parsed body has the \`{ ok, status, ... }\` shape every handler returns. */
function isApiResponseBody(body: unknown): body is ApiResponse {
  return typeof body === 'object' && body !== null && 'ok' in body && typeof body.ok === 'boolean'
}

/** Create a {@link CanopyApiClient}; pass a custom fetch for tests. */
export function createApiClient(options?: ApiClientOptions): CanopyApiClient {
  return new CanopyApiClient(options)
}
`
}

/**
 * Generate mock client code
 */
function generateMockClientCode(namespaces: NamespaceRoutes[]): string {
  // Generate mock namespaces
  const mockNamespaces = namespaces
    .map((ns) => {
      const methods = ns.routes
        .map((route) => {
          const mockData = route.defaultMockData ? JSON.stringify(route.defaultMockData) : '{}'
          return `    ${route.name}: vi.fn().mockResolvedValue(mockSuccess(${mockData})),`
        })
        .join('\n')

      return `  ${ns.namespace}: {
${methods}
  },`
    })
    .join('\n\n')

  // Get unique response types for factories
  const factoryResponseTypes = getUniqueResponseTypes(namespaces)

  // Track if we need path utilities import
  let needsPathUtilities = false

  // Generate response factories
  const factories = Array.from(factoryResponseTypes)
    .map((responseType) => {
      const funcName = `mock${responseType.replace(/Response$/, '')}Response`

      // Find the first route with this response type to get default mock data and casts
      let mockData = '{}'
      let casts: Record<string, string> | undefined
      for (const ns of namespaces) {
        const route = ns.routes.find((r) => r.responseTypeName === responseType)
        if (route?.defaultMockData) {
          mockData = JSON.stringify(route.defaultMockData)
          casts = route.mockDataCasts
          break
        }
      }

      // Apply casts to mock data if specified
      if (casts && Object.keys(casts).length > 0) {
        needsPathUtilities = true
        // Replace string values with cast function calls or type assertions
        for (const [field, castFn] of Object.entries(casts)) {
          const regex = new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`, 'g')
          if (castFn.startsWith('as ')) {
            // Type assertion: "field":"value" -> "field":"value" as Type
            mockData = mockData.replace(regex, `"${field}":"$1" ${castFn}`)
          } else {
            // Function call: "field":"value" -> "field":castFn("value")
            mockData = mockData.replace(regex, `"${field}":${castFn}("$1")`)
          }
        }
      }

      return `export function ${funcName}(): ${responseType} {
  return mockSuccess(${mockData})
}`
    })
    .join('\n\n')

  // Path utilities import (only if needed)
  const pathUtilitiesImport = needsPathUtilities
    ? `import { createLogicalPath, createPhysicalPath } from '../../paths'\nimport type { ContentId } from '../../paths'\n`
    : ''

  // Generate imports grouped by module
  const responseTypeImports = generateResponseTypeImports(namespaces)
    .split('\n')
    .map((line) => line.replace(/from '\.\//g, "from '../"))
    .join('\n')

  return `/**
 * Mock API client for testing hooks and components. AUTO-GENERATED by
 * scripts/generate-client.ts; do not edit this file manually.
 */

import { vi, type Mock } from 'vitest'
import type { CanopyApiClient } from '../client'
import type { ApiResponse } from '../types'
${pathUtilitiesImport}${responseTypeImports}

/**
 * Type utility to convert CanopyApiClient methods to Vitest mocks.
 */
export type MockApiClient = {
  [K in keyof CanopyApiClient]: CanopyApiClient[K] extends Record<string, any>
    ? {
        [M in keyof CanopyApiClient[K]]: CanopyApiClient[K][M] extends (...args: infer Args) => infer Return
          ? Mock<(...args: Args) => Return>
          : never
      }
    : never
}

/**
 * Create a mock API client with all methods as vi.fn().
 */
export function createMockApiClient(): MockApiClient {
  return {
${mockNamespaces}
  } as MockApiClient
}

export function mockSuccess<T>(data: T): ApiResponse<T> {
  return { ok: true, status: 200, data }
}

export function mockError(status: number, error: string): ApiResponse<never> {
  return { ok: false, status, error }
}

export function mockNotFound(): ApiResponse<never> {
  return mockError(404, 'Not found')
}

export function mockForbidden(): ApiResponse<never> {
  return mockError(403, 'Forbidden')
}

${factories}
`
}

/**
 * Main generation function
 */
async function main() {
  console.log('🔧 Generating API client from route registry...\n')

  // Get all routes from registry
  const allRoutes = getAllRoutes()

  if (allRoutes.length === 0) {
    console.error('❌ No routes found in ROUTE_REGISTRY')
    console.error('   Make sure API modules are using defineEndpoint()')
    process.exit(1)
  }

  // Group by namespace
  const namespaces = groupRoutesByNamespace(allRoutes)

  console.log('Found routes:')
  for (const ns of namespaces) {
    console.log(`  ${ns.namespace}: ${ns.routes.length} routes`)
  }

  console.log(`\n📝 Generating client code for ${namespaces.length} namespaces...\n`)

  // Generate the real client code
  const clientCode = generateClientCode(namespaces)
  await fs.writeFile(CLIENT_FILE, clientCode, 'utf-8')
  console.log(`✅ Successfully generated client.ts`)

  // Generate the mock client code
  const mockClientCode = generateMockClientCode(namespaces)
  await fs.writeFile(MOCK_CLIENT_FILE, mockClientCode, 'utf-8')
  console.log(`✅ Successfully generated mock-client.ts`)

  console.log(`\n   ${allRoutes.length} total methods across ${namespaces.length} namespaces\n`)
  console.log('💡 Next: Run type checking with npm run typecheck\n')
}

main().catch((err) => {
  console.error('❌ Generation failed:', err)
  process.exit(1)
})
