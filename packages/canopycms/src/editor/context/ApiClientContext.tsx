'use client'

/**
 * Provides the API client via context-based dependency injection rather than
 * a module-global singleton, so tests can inject a mock client through the
 * provider instead of resetting global state between tests.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { createApiClient } from '../../api'
import { joinUrlPrefix } from '../../utils/url-prefix'
import { unlistedSegment } from '../branch-names'
import type { OperatingMode } from '../../operating-mode/types'

export type ApiClient = ReturnType<typeof createApiClient>

const ApiClientContext = createContext<ApiClient | null>(null)

/** Fan-out for one of the client's notifications (`onUnauthorized` and the mismatches). */
interface ClientSignal {
  emit: () => void
  subscribe: (listener: () => void) => () => void
}

function createClientSignal(): ClientSignal {
  const listeners = new Set<() => void>()
  return {
    emit: () => {
      for (const listener of [...listeners]) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

type BranchSegments = ReadonlyMap<string, string>

/** The branch-name to `/:branch`-segment lookup the provider's client reads, replaced as listings arrive. */
function createSegmentTable() {
  let segments: BranchSegments = new Map()
  return {
    lookup: (branch: string): string => segments.get(branch) ?? unlistedSegment(branch),
    replace: (next: BranchSegments): void => {
      segments = next
    },
  }
}

const BranchSegmentsContext = createContext<((segments: BranchSegments) => void) | null>(null)

const UnauthorizedSignalContext = createContext<ClientSignal | null>(null)
const EditorModeMismatchSignalContext = createContext<ClientSignal | null>(null)
const EditorUserMismatchSignalContext = createContext<ClientSignal | null>(null)

interface ClientVariant {
  /** The user whose editor the client serves (`ApiClientOptions.editorUserId`). */
  editorUserId?: string
  /** Leaves its 401s to whoever asked, out of `useOnUnauthorized`. */
  quiet401?: boolean
}

const ClientFactoryContext = createContext<((variant?: ClientVariant) => ApiClient) | null>(null)

export interface ApiClientProviderProps {
  children: React.ReactNode
  /** Optional custom client for testing */
  client?: ApiClient
  /**
   * Deployment prefix the host app is served under (`CanopyClientConfig.basePath`, e.g.
   * `/preview-123`). Joined onto the default `/api/canopycms` base via `joinUrlPrefix` so every
   * request the editor makes lands on the actual route instead of the un-prefixed root. Ignored
   * when `client` is supplied directly. Unset/empty is a no-op (same as today).
   */
  basePath?: string
  /** The mode this bundle was built for (`CanopyClientConfig.mode`); see `ApiClientOptions.editorMode`. */
  editorMode?: OperatingMode
}

/**
 * Provider that creates and provides the API client.
 * Use the client prop to inject a mock client for testing.
 */
export function ApiClientProvider({
  children,
  client,
  basePath,
  editorMode,
}: ApiClientProviderProps) {
  const [unauthorized] = useState(createClientSignal)
  const [modeMismatch] = useState(createClientSignal)
  const [userMismatch] = useState(createClientSignal)
  // Memoized on identity, not just for cost: several consumers now list the client in their
  // effect deps (useUserContext, useReferenceResolution, ReferenceField), so a fresh client each
  // render would turn those one-shot fetches into a loop. A caller injecting an inline
  // `client={createApiClient()}` would reintroduce exactly that.
  //
  // Only a client built HERE reports to `useOnUnauthorized` and the mismatch hooks; an injected
  // `client` is used as-is, so its 401s and mode mismatches reach the auth gate only
  // through the gate's own whoami result.
  const [segmentTable] = useState(createSegmentTable)
  const buildClient = useCallback(
    ({ editorUserId, quiet401 = false }: ClientVariant = {}): ApiClient =>
      client ??
      createApiClient({
        baseUrl: joinUrlPrefix(basePath, '/api/canopycms'),
        onUnauthorized: quiet401 ? undefined : unauthorized.emit,
        editorMode,
        onEditorModeMismatch: modeMismatch.emit,
        editorUserId,
        onEditorUserMismatch: userMismatch.emit,
        branchSegment: segmentTable.lookup,
      }),
    [client, basePath, editorMode, unauthorized, modeMismatch, userMismatch, segmentTable],
  )
  const apiClient = useMemo(() => buildClient(), [buildClient])

  return (
    <UnauthorizedSignalContext.Provider value={unauthorized}>
      <EditorModeMismatchSignalContext.Provider value={modeMismatch}>
        <BranchSegmentsContext.Provider value={segmentTable.replace}>
          <EditorUserMismatchSignalContext.Provider value={userMismatch}>
            <ClientFactoryContext.Provider value={buildClient}>
              <ApiClientContext.Provider value={apiClient}>{children}</ApiClientContext.Provider>
            </ClientFactoryContext.Provider>
          </EditorUserMismatchSignalContext.Provider>
        </BranchSegmentsContext.Provider>
      </EditorModeMismatchSignalContext.Provider>
    </UnauthorizedSignalContext.Provider>
  )
}

/**
 * Subscribe to every unauthenticated response (`ApiClientOptions.onUnauthorized`) the provider's
 * client receives, except those of `useIdentityClient`. `listener` should be
 * stable (e.g. from `useCallback`): a new function re-subscribes. No-op outside a provider.
 */
export function useOnUnauthorized(listener: () => void): void {
  const signal = useContext(UnauthorizedSignalContext)
  useEffect(() => signal?.subscribe(listener), [signal, listener])
}

/** As {@link useOnUnauthorized}, for responses refusing the editor's mode (`EDITOR_MODE_MISMATCH`). */
export function useOnEditorModeMismatch(listener: () => void): void {
  const signal = useContext(EditorModeMismatchSignalContext)
  useEffect(() => signal?.subscribe(listener), [signal, listener])
}

/** As {@link useOnUnauthorized}, for requests refused as another user's (`EDITOR_USER_MISMATCH`). */
export function useOnEditorUserMismatch(listener: () => void): void {
  const signal = useContext(EditorUserMismatchSignalContext)
  useEffect(() => signal?.subscribe(listener), [signal, listener])
}

/**
 * Gives the editor below it a client of its own, bound to its user: whatever of that editor
 * outlives it (a save in flight, a toast's button) still sends as that user, so the server refuses
 * it once the browser's session is someone else's. An injected `client` is passed through.
 */
export function EditorUserApiClient({
  userId,
  children,
}: {
  userId: string
  children: React.ReactNode
}) {
  const buildClient = useContext(ClientFactoryContext)
  const outer = useContext(ApiClientContext)
  const bound = useMemo(
    () => buildClient?.({ editorUserId: userId }) ?? outer,
    [buildClient, outer, userId],
  )
  return <ApiClientContext.Provider value={bound}>{children}</ApiClientContext.Provider>
}

/** The auth gate's client for `whoami`, whose 401s it judges itself: not every one means signed out. */
export function useIdentityClient(): ApiClient {
  const buildClient = useContext(ClientFactoryContext)
  const outer = useApiClient()
  return useMemo(() => buildClient?.({ quiet401: true }) ?? outer, [buildClient, outer])
}

/**
 * Tells the provider's own client the `/:branch` segment each listed branch's requests carry
 * (name to segment); a name not in `segments` goes as `unlistedSegment` sends it. Set during
 * render, not in an effect: a data hook fetches in a layout effect, before any effect here would
 * run. Outside a provider it does nothing, and an injected `client` never reads the table.
 */
export function useBranchSegments(segments: BranchSegments): void {
  const set = useContext(BranchSegmentsContext)
  set?.(segments)
}

/**
 * Hook to access the API client.
 * Must be used within an ApiClientProvider.
 */
export function useApiClient(): ApiClient {
  const client = useContext(ApiClientContext)
  if (!client) {
    throw new Error('useApiClient must be used within an ApiClientProvider')
  }
  return client
}

/**
 * Hook that returns the API client or null if not in a provider.
 * Useful for conditional usage or graceful degradation.
 */
export function useOptionalApiClient(): ApiClient | null {
  return useContext(ApiClientContext)
}
