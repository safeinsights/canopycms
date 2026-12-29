'use client'

/**
 * The preview bridge's protocol and its host-page side: the hooks a framed page runs. Served to
 * hosts through `canopycms/preview`, so everything it reaches stays free of CSS and editor UI
 * (`pnpm lint:bundle`); the editor's side is `PreviewFrame.tsx`.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { ResolvedReferenceMeta } from '../entry-schema'
import { formatCanopyPath, normalizeCanopyPath, parseCanopyPath } from './canopy-path'
import { createFieldProps } from './field-props'
import { setPreviewAssetBase } from './preview-asset-base'
import { isSamePreviewPath } from './preview-path'
import { readAssetBase } from './raw-asset-base'

export const CANOPY_PREVIEW_MESSAGE = 'canopycms:draft:update'
export const CANOPY_PREVIEW_FOCUS = 'canopycms:preview:focus'
export const CANOPY_PREVIEW_HIGHLIGHT = 'canopycms:preview:highlight'
export const CANOPY_PREVIEW_READY = 'canopycms:preview:ready'
export const CANOPY_PREVIEW_ERROR = 'canopycms:preview:error'
export const CANOPY_PREVIEW_MARKS = 'canopycms:preview:marks'
export const CANOPY_PREVIEW_NAVIGATE = 'canopycms:preview:navigate'
export const CANOPY_PREVIEW_REVEAL = 'canopycms:preview:reveal'

/**
 * The shape of the preview's `isLoading` for data of type `T`: a `boolean` at each reference
 * position, `true` while the editor is still resolving that reference, under the same keys and
 * indexes as the data. A reference typed by `resolvedSchema` is recognized by its resolved or
 * `unavailable` shape; any other non-object leaf may be an untyped reference, so it is a
 * `boolean` too. Every key is optional because only reference positions are present, and nothing
 * is before the first draft arrives.
 */
export type PreviewLoadingState<T> = T extends readonly (infer U)[]
  ? PreviewLoadingState<NonNullable<U>>[]
  : T extends ResolvedReferenceMeta | { unavailable: true }
    ? boolean
    : T extends object
      ? { [K in keyof T]?: PreviewLoadingState<NonNullable<T[K]>> }
      : boolean

export interface DraftUpdateMessage {
  type: typeof CANOPY_PREVIEW_MESSAGE
  path: string
  data?: unknown
  isLoading?: unknown
  /** The editor's authenticated asset route; see `PreviewFrame`'s `assetBase`. */
  assetBase?: unknown
}

/**
 * Resolve a (possibly relative) URL to an origin for postMessage targeting.
 * Falls back to the page's own origin, so same-origin editor/preview setups
 * need no configuration.
 */
export const resolveMessageOrigin = (url?: string): string => {
  if (typeof window === 'undefined') return ''
  if (!url) return window.location.origin
  try {
    return new URL(url, window.location.href).origin
  } catch {
    return window.location.origin
  }
}

/**
 * Opaque origins (sandboxed iframes, data: URLs) serialize to the string 'null':
 * never trust them for inbound messages, and never post to them — every window in
 * a sandboxed embed shares that string, so it identifies nothing, and postMessage
 * throws on a literal 'null' targetOrigin. '' covers the SSR fallback.
 */
export const isOpaqueOrigin = (origin: string): boolean => origin === 'null' || origin === ''

/**
 * True only for messages from the embedding editor window with the expected origin.
 *
 * Security: preview hooks feed message data into the host site's renderer (often
 * MDX evaluation), so accepting a message from an arbitrary window would let any
 * page with a handle on this window (e.g. via window.open) execute content in the
 * site's origin. Messages must come from the direct parent frame AND match the
 * expected editor origin (same-origin unless `editorOrigin` is configured).
 */
export const isTrustedEditorMessage = (event: MessageEvent, editorOrigin?: string): boolean => {
  if (typeof window === 'undefined' || window.parent === window) return false
  const expected = resolveMessageOrigin(editorOrigin)
  if (isOpaqueOrigin(expected)) return false
  return event.origin === expected && event.source === window.parent
}

/**
 * Preview → editor, once the page listens for drafts: the editor answers with the current draft.
 * `siteChrome` says the page renders the site's header and footer when its URL carries
 * `chrome=1`, so the editor offers the toggle that adds it. `noView` says the page has nothing to
 * show for its entry, so the editor shows "No preview for this entry." instead of framing it.
 */
export interface PreviewReadyMessage {
  type: typeof CANOPY_PREVIEW_READY
  path: string
  siteChrome?: boolean
  noView?: boolean
}

export interface PreviewFocusMessage {
  type: typeof CANOPY_PREVIEW_FOCUS
  entryPath: string
  fieldPath: string
}

export interface HighlightMessage {
  type: typeof CANOPY_PREVIEW_HIGHLIGHT
  enabled: boolean
}

/** The most distinct mark paths one report carries, and the longest path it carries. */
export const MARK_REPORT_LIMITS = { paths: 500, pathLength: 512 } as const

/**
 * Preview → editor, while highlighting is on: how many `data-canopy-path` elements the page has,
 * so the editor can say when there is nothing to outline, and their distinct paths as the page
 * spells them, within `MARK_REPORT_LIMITS`, so it can say which name no field. An older bridge
 * sends no report, and one before `paths` sends only the count.
 */
export interface PreviewMarksMessage {
  type: typeof CANOPY_PREVIEW_MARKS
  count: number
  paths?: string[]
}

/**
 * Editor → preview: bring the element marked for this field into view, else the marks inside it,
 * else its nearest marked ancestor's (`findRevealTargets`). A bridge older than the message
 * ignores it.
 */
export interface PreviewRevealMessage {
  type: typeof CANOPY_PREVIEW_REVEAL
  path: string
}

/** Preview → editor: a plain click on a link to another page of this origin, left unfollowed. */
export interface PreviewNavigateMessage {
  type: typeof CANOPY_PREVIEW_NAVIGATE
  href: string
}

/**
 * Preview → editor report that the current draft fails to compile/render
 * (e.g. malformed MDX). `message: null` clears an earlier error.
 */
export interface PreviewErrorMessage {
  type: typeof CANOPY_PREVIEW_ERROR
  path: string
  message: string | null
  fieldPath?: string
}

/**
 * Reports a draft's error to the editor, or with `null` clears one; see `useCanopyPreview`. A
 * component that may be on the page more than once passes an object of its own as `source`, so it
 * replaces and clears only what it reported itself.
 */
export type ReportPreviewError = (
  message: string | null,
  fieldPath?: string,
  source?: object,
) => void

const resolvePreviewPath = (explicit?: string): string => {
  if (explicit) return explicit
  if (typeof window === 'undefined') return ''
  return `${window.location.pathname}${window.location.search}`
}

/**
 * Convenience hook that wires draft updates, focus emitter, and highlight toggling together.
 * Returns live data plus helpers for setting data-canopy-path attributes.
 */
export const useCanopyPreview = <T,>(opts: {
  path?: string
  initialData: T
  /** Editor origin to trust for preview messages. Defaults to this page's own origin. */
  editorOrigin?: string
  /**
   * This page renders the site's header and footer when its URL carries `chrome=1`, so the editor
   * offers a toggle for them; see `PreviewReadyMessage`.
   */
  siteChrome?: boolean
  /** This page has nothing to show for its entry; see `PreviewReadyMessage`. */
  noView?: boolean
}) => {
  const resolvedPath = resolvePreviewPath(opts.path)
  const editorOrigin = opts.editorOrigin
  const bridgeOpts = { editorOrigin }
  const { data, isLoading } = usePreviewData<T>(resolvedPath, opts.initialData, {
    editorOrigin,
    siteChrome: opts.siteChrome,
    noView: opts.noView,
  })
  const highlightEnabled = usePreviewHighlight(bridgeOpts)
  usePreviewFocusEmitter(resolvedPath, bridgeOpts)
  usePreviewReveal(bridgeOpts)
  usePreviewLinkNavigation({ editorOrigin, highlighting: highlightEnabled })

  const fieldProps = createFieldProps<T>()

  // The errors not yet cleared, by who reported them, latest last. The editor shows one at a time,
  // the last posted, so clearing it brings back the one before.
  const outstanding = useRef(new Map<object | string, { message: string; fieldPath?: string }>())

  /**
   * Report that the current draft fails to compile/render (the editor surfaces it
   * next to the preview). Call with null once the draft renders cleanly again: with a field path
   * it clears that field's error, without one every error reported without a `source`.
   * No-op outside an editor frame.
   */
  const reportError = useCallback<ReportPreviewError>(
    (message, fieldPath, source) => {
      if (typeof window === 'undefined' || window.parent === window) return
      const target = resolveMessageOrigin(editorOrigin)
      if (isOpaqueOrigin(target)) return
      const errors = outstanding.current
      const shown = [...errors.values()].at(-1)
      const key = source ?? fieldPath ?? ''
      errors.delete(key)
      if (message !== null) {
        errors.set(key, { message, fieldPath })
      } else if (key === '') {
        for (const other of [...errors.keys()]) if (typeof other === 'string') errors.delete(other)
      }
      const next = [...errors.values()].at(-1)
      if (next && next === shown) return
      const reported = next ? next.fieldPath : fieldPath
      const msg: PreviewErrorMessage = {
        type: CANOPY_PREVIEW_ERROR,
        path: resolvedPath,
        message: next?.message ?? null,
        ...(reported !== undefined ? { fieldPath: reported } : {}),
      }
      window.parent.postMessage(msg, target)
    },
    [resolvedPath, editorOrigin],
  )

  return { data, isLoading, highlightEnabled, fieldProps, reportError }
}

/**
 * Hook for preview pages to listen for draft updates from the parent editor.
 * Returns both data and loading state.
 */
export const usePreviewData = <T,>(
  path: string,
  initialData: T,
  opts?: { editorOrigin?: string; siteChrome?: boolean; noView?: boolean },
): { data: T; isLoading: PreviewLoadingState<T> } => {
  const [data, setData] = useState<T>(initialData)
  // Every key of the loading state is optional, so an empty object is a valid one.
  const [isLoading, setIsLoading] = useState<PreviewLoadingState<T>>({} as PreviewLoadingState<T>)
  const editorOrigin = opts?.editorOrigin
  const siteChrome = opts?.siteChrome === true
  const noView = opts?.noView === true

  useEffect(() => {
    // Only listen when actually framed by an editor; a standalone page (including
    // one opened via window.open from a hostile site) must never accept drafts.
    if (window.parent === window) return
    const handler = (event: MessageEvent) => {
      if (!isTrustedEditorMessage(event, editorOrigin)) return
      const msg = event.data as DraftUpdateMessage
      if (!msg || msg.type !== CANOPY_PREVIEW_MESSAGE) return
      if (typeof msg.path !== 'string' || !isSamePreviewPath(msg.path, path)) return
      // Before setData, so the render the draft triggers already reads it.
      setPreviewAssetBase(readAssetBase(msg.assetBase))
      setData(msg.data as T)
      if (msg.isLoading !== undefined) {
        setIsLoading(msg.isLoading as PreviewLoadingState<T>)
      }
    }
    window.addEventListener('message', handler)
    // Notify parent that this preview page is ready to receive draft updates.
    // This is needed because onLoad in the parent can fire before React effects run,
    // so the first postMessage from the parent may arrive before this listener is set up.
    const target = resolveMessageOrigin(editorOrigin)
    if (!isOpaqueOrigin(target)) {
      const ready: PreviewReadyMessage = {
        type: CANOPY_PREVIEW_READY,
        path,
        ...(siteChrome ? { siteChrome } : {}),
        ...(noView ? { noView } : {}),
      }
      window.parent.postMessage(ready, target)
    }
    return () => window.removeEventListener('message', handler)
  }, [path, editorOrigin, siteChrome, noView])

  return { data, isLoading }
}

/** React 18 warns about a layout effect in a server render, where no effect runs. */
const useBrowserLayoutEffect: typeof useLayoutEffect = (effect, deps) =>
  (typeof window === 'undefined' ? useEffect : useLayoutEffect)(effect, deps)

/**
 * Holds a `createPreviewPage` view back until hydration commits, then stores `assetBase` and opens
 * before paint: the server HTML has no public `/assets/t/` URL and nothing to mismatch. A draft's
 * prefix still wins, since drafts follow the ready message `usePreviewData` posts from a passive
 * effect. With no `assetBase` (a public page) it is open from the start.
 * @internal `withCanopyPreview` is its only caller.
 */
export const usePreviewAssetBaseGate = (assetBase: unknown): boolean => {
  const held = assetBase !== undefined
  const [open, setOpen] = useState(!held)
  useBrowserLayoutEffect(() => {
    if (open) return
    setPreviewAssetBase(readAssetBase(assetBase))
    setOpen(true)
  }, [open, assetBase])
  return open
}

/** How long a framed page with no view waits for the editor to replace it. */
const NO_VIEW_SENTENCE_MS = 1000

/**
 * Whether a `noView` page shows its own sentence: at once in a tab of its own, and in a frame only
 * if it is still there after `NO_VIEW_SENTENCE_MS`, so the sentence never flashes before the
 * editor's own replaces it.
 * @internal `withCanopyPreview` is its only caller.
 */
export const usePreviewNoViewSentence = (noView: boolean | undefined): boolean => {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!noView) return
    const wait = window.parent === window ? 0 : NO_VIEW_SENTENCE_MS
    const timer = setTimeout(() => setShown(true), wait)
    return () => clearTimeout(timer)
  }, [noView])
  return shown
}

/**
 * Hook for preview pages to listen for highlight mode and toggle an outline on clickable elements.
 */
export const usePreviewHighlight = (opts?: { editorOrigin?: string }) => {
  const [enabled, setEnabled] = useState(false)
  const editorOrigin = opts?.editorOrigin

  useEffect(() => {
    const styleId = 'canopycms-preview-highlight-style'
    let styleEl = document.getElementById(styleId) as HTMLStyleElement | null
    if (enabled) {
      if (!styleEl) {
        styleEl = document.createElement('style')
        styleEl.id = styleId
        styleEl.textContent = `
          [data-canopy-path] { outline: 2px dashed rgba(79,70,229,0.6); outline-offset: 3px; cursor: pointer; }
        `
        document.head.appendChild(styleEl)
      }
    } else if (styleEl) {
      styleEl.remove()
    }
  }, [enabled])

  useEffect(() => {
    if (window.parent === window) return
    const handler = (event: MessageEvent) => {
      if (!isTrustedEditorMessage(event, editorOrigin)) return
      const msg = event.data as HighlightMessage
      if (msg?.type !== CANOPY_PREVIEW_HIGHLIGHT) return
      setEnabled(Boolean(msg.enabled))
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [editorOrigin])

  // Reported after the render that turned highlighting on, whenever the marks change (content
  // rendered after hydration), and after every trusted draft even when they do not: the editor checks a
  // report against its draft as it stood when the report arrived, so a block whose template
  // changed under unchanged marks needs a fresh one.
  useEffect(() => {
    if (!enabled || window.parent === window) return
    const target = resolveMessageOrigin(editorOrigin)
    if (isOpaqueOrigin(target)) return
    let reported: string | undefined
    const report = () => {
      const marks = document.querySelectorAll<HTMLElement>('[data-canopy-path]')
      const paths = new Set<string>()
      for (const mark of marks) {
        if (paths.size === MARK_REPORT_LIMITS.paths) break
        const path = mark.getAttribute('data-canopy-path') ?? ''
        if (path.length <= MARK_REPORT_LIMITS.pathLength) paths.add(path)
      }
      const msg: PreviewMarksMessage = {
        type: CANOPY_PREVIEW_MARKS,
        count: marks.length,
        paths: [...paths],
      }
      const key = JSON.stringify([msg.count, msg.paths])
      if (key === reported) return
      reported = key
      window.parent.postMessage(msg, target)
    }
    report()
    // A trailing throttle, so steady DOM churn cannot hold the report back, on a timer rather
    // than requestAnimationFrame, which a hidden frame never runs. It also gives a draft time to
    // render before the report it triggers.
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      timer ??= setTimeout(() => {
        timer = undefined
        report()
      }, 100)
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributeFilter: ['data-canopy-path'],
    })
    const onDraft = (event: MessageEvent) => {
      if (!isTrustedEditorMessage(event, editorOrigin)) return
      if ((event.data as { type?: unknown })?.type !== CANOPY_PREVIEW_MESSAGE) return
      reported = undefined
      schedule()
    }
    window.addEventListener('message', onDraft)
    return () => {
      observer.disconnect()
      window.removeEventListener('message', onDraft)
      clearTimeout(timer)
    }
  }, [enabled, editorOrigin])

  return enabled
}

const REVEALED_ATTR = 'data-canopy-revealed'
/** How long a revealed element stays marked. */
const REVEAL_MARK_MS = 1500
/** A field just opened may render after its reveal arrives, so a miss is tried once more. */
const REVEAL_RETRY_MS = 300
/** How long the page's scrolling must pause before a smooth scroll counts as arrived. */
const REVEAL_SCROLL_SETTLE_MS = 150
/** The longest a smooth scroll is waited for before the mark's time starts anyway. */
const REVEAL_SCROLL_WAIT_MS = 3000

/**
 * The rendered elements marked for `path`, else those inside it in page order, such as a list
 * marked item by item, else those for its nearest marked ancestor: a list item, then its list or
 * block. Compares values, never builds a selector: the path is untrusted.
 * @internal Exported for tests.
 */
export const findRevealTargets = (path: string, root: ParentNode = document): HTMLElement[] => {
  const byPath = new Map<string, HTMLElement[]>()
  for (const element of root.querySelectorAll<HTMLElement>('[data-canopy-path]')) {
    if (element.getClientRects().length === 0) continue
    const key = normalizeCanopyPath(element.getAttribute('data-canopy-path') ?? '')
    byPath.set(key, [...(byPath.get(key) ?? []), element])
  }
  const segments = parseCanopyPath(path)
  const field = formatCanopyPath(segments)
  if (!field) return []
  const exact = byPath.get(field)
  if (exact) return exact
  const inside = [...byPath]
    .filter(([key]) => key.startsWith(`${field}.`) || key.startsWith(`${field}[`))
    .flatMap(([, elements]) => elements)
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  if (inside.length > 0) return inside
  for (let length = segments.length - 1; length > 0; length--) {
    const found = byPath.get(formatCanopyPath(segments.slice(0, length)))
    if (found) return found
  }
  return []
}

const CLIPPING = new Set(['hidden', 'clip', 'auto', 'scroll'])

/** Where `element` can show: the window, clipped by each ancestor whose overflow clips. */
const shownRect = (
  element: HTMLElement,
): { top: number; bottom: number; left: number; right: number } => {
  const shown = { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
  for (let at = element.parentElement; at && at !== document.body; at = at.parentElement) {
    const style = getComputedStyle(at)
    const overflow = [style.overflowX, style.overflowY, ...style.overflow.split(' ')]
    if (!overflow.some((value) => CLIPPING.has(value))) continue
    const clip = at.getBoundingClientRect()
    shown.top = Math.max(shown.top, clip.top)
    shown.bottom = Math.min(shown.bottom, clip.bottom)
    shown.left = Math.max(shown.left, clip.left)
    shown.right = Math.min(shown.right, clip.right)
  }
  return shown
}

/** As much of `element` shows as can: all of it, or all the room there is for a larger one. */
const isInView = (element: HTMLElement): boolean => {
  const rect = element.getBoundingClientRect()
  const room = shownRect(element)
  // A clipping box off the page has no room at all, so nothing in it shows.
  if (room.bottom <= room.top || room.right <= room.left) return false
  const tall = Math.min(rect.bottom, room.bottom) - Math.max(rect.top, room.top)
  const wide = Math.min(rect.right, room.right) - Math.max(rect.left, room.left)
  return (
    tall >= Math.min(rect.height, room.bottom - room.top) - 1 &&
    wide >= Math.min(rect.width, room.right - room.left) - 1
  )
}

/**
 * Hook for preview pages to bring the element the editor's form is on into view and mark it
 * briefly, whether or not highlighting is on. It leaves focus where it is, and an element already
 * as much in view as it can be where it is.
 */
export const usePreviewReveal = (opts?: { editorOrigin?: string }) => {
  const editorOrigin = opts?.editorOrigin
  useEffect(() => {
    if (window.parent === window) return
    const styleId = 'canopycms-preview-reveal-style'
    if (!document.getElementById(styleId)) {
      const styleEl = document.createElement('style')
      styleEl.id = styleId
      // Two attributes, so it outranks the highlight outline.
      styleEl.textContent = `[data-canopy-path][${REVEALED_ATTR}] { outline: 3px solid #4338ca; outline-offset: 3px; }`
      document.head.appendChild(styleEl)
    }
    let marked: HTMLElement | undefined
    let unmarkTimer: ReturnType<typeof setTimeout> | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let stopWaiting: (() => void) | undefined
    const unmark = () => {
      stopWaiting?.()
      clearTimeout(unmarkTimer)
      marked?.removeAttribute(REVEALED_ATTR)
      marked = undefined
    }
    // The mark's time starts once the scrolling that holds `target` pauses, so a slow smooth
    // scroll can't use it up; another scroller on the page, such as a carousel, doesn't count.
    const unmarkAfterScroll = (target: HTMLElement, smooth: boolean) => {
      if (!smooth) {
        unmarkTimer = setTimeout(unmark, REVEAL_MARK_MS)
        return
      }
      const arrived = () => {
        stopWaiting?.()
        unmarkTimer = setTimeout(unmark, REVEAL_MARK_MS)
      }
      let settle = setTimeout(arrived, REVEAL_SCROLL_SETTLE_MS)
      const cap = setTimeout(arrived, REVEAL_SCROLL_WAIT_MS)
      const onScroll = (event: Event) => {
        const from = event.target
        if (from !== document && !(from instanceof Node && from.contains(target))) return
        clearTimeout(settle)
        settle = setTimeout(arrived, REVEAL_SCROLL_SETTLE_MS)
      }
      document.addEventListener('scroll', onScroll, true)
      stopWaiting = () => {
        clearTimeout(settle)
        clearTimeout(cap)
        document.removeEventListener('scroll', onScroll, true)
        stopWaiting = undefined
      }
    }
    const reveal = (path: string): boolean => {
      const targets = findRevealTargets(path)
      if (targets.length === 0) return false
      // Mid-scroll, a mark passed on the way only looks in view.
      if (!stopWaiting && targets.some(isInView)) return true
      const target = targets[0]
      const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      target.scrollIntoView({
        // One taller than the page shows its top.
        block: target.getBoundingClientRect().height > window.innerHeight ? 'start' : 'center',
        inline: 'nearest',
        // `instant`, not `auto`, which a page's `scroll-behavior: smooth` animates.
        behavior: smooth ? 'smooth' : 'instant',
      })
      unmark()
      // An attribute and a stylesheet only: the page's own styles are never written to.
      marked = target
      target.setAttribute(REVEALED_ATTR, '')
      unmarkAfterScroll(target, smooth)
      return true
    }
    const handler = (event: MessageEvent) => {
      if (!isTrustedEditorMessage(event, editorOrigin)) return
      const msg = event.data as Partial<PreviewRevealMessage> | null
      if (msg?.type !== CANOPY_PREVIEW_REVEAL) return
      const path = msg.path
      if (typeof path !== 'string' || path.length > MARK_REPORT_LIMITS.pathLength) return
      clearTimeout(retryTimer)
      if (!reveal(path)) retryTimer = setTimeout(() => reveal(path), REVEAL_RETRY_MS)
    }
    window.addEventListener('message', handler)
    return () => {
      window.removeEventListener('message', handler)
      clearTimeout(retryTimer)
      unmark()
    }
  }, [editorOrigin])
}

/**
 * `browser` when the browser opens the link elsewhere, else this origin (`navigate`) or another
 * (`open`); `undefined` for no link, this page itself, or a scheme other than http(s).
 */
type LinkClick = { kind: 'browser' } | { kind: 'navigate' | 'open'; href: string }

const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

const linkClick = (event: MouseEvent): LinkClick | undefined => {
  // The composed path reaches a link inside a shadow root, which the retargeted `target` hides.
  const anchor = event
    .composedPath()
    .find((node): node is Element => node instanceof Element && node.matches('a[href], area[href]'))
  if (!anchor) return undefined
  let url: URL
  try {
    url = new URL(anchor.getAttribute('href') ?? '', document.baseURI)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  const here = new URL(window.location.href)
  if (url.href.split('#')[0] === here.href.split('#')[0]) return undefined
  const target =
    anchor.getAttribute('target') ?? document.querySelector('base[target]')?.getAttribute('target')
  if (!isPlainClick(event) || (target && target !== '_self') || anchor.hasAttribute('download')) {
    return { kind: 'browser' }
  }
  return { kind: url.origin === here.origin ? 'navigate' : 'open', href: url.href }
}

const isInMark = (event: MouseEvent) =>
  event
    .composedPath()
    .some((node) => node instanceof Element && node.hasAttribute('data-canopy-path'))

/** Clicks `usePreviewLinkNavigation` followed itself, so click-to-focus leaves them be. */
const followedLinkClicks = new WeakSet<Event>()

/**
 * Hook for preview pages to keep link clicks off public pages that may refuse framing. Captured on
 * the window, so it runs before the page's own handlers, a client router's included.
 */
const usePreviewLinkNavigation = (opts: { editorOrigin?: string; highlighting: boolean }) => {
  const editorOrigin = opts.editorOrigin
  const highlighting = useRef(opts.highlighting)
  useEffect(() => {
    highlighting.current = opts.highlighting
  })
  useEffect(() => {
    if (window.parent === window) return
    const targetOrigin = resolveMessageOrigin(editorOrigin)
    if (isOpaqueOrigin(targetOrigin)) return
    // Links stay the browser's until the editor speaks: a frame that isn't a trusted editor, such
    // as a site embedding a public page, would drop the message and leave every link dead.
    let connected = false
    const handleMessage = (event: MessageEvent) => {
      const type = (event.data as { type?: unknown } | null)?.type
      if (type !== CANOPY_PREVIEW_HIGHLIGHT && type !== CANOPY_PREVIEW_MESSAGE) return
      if (isTrustedEditorMessage(event, editorOrigin)) connected = true
    }
    const handleClick = (event: MouseEvent) => {
      if (!connected || event.defaultPrevented) return
      const link = linkClick(event)
      if (!link) return
      // While fields are outlined, a marked link is a field to pick, which click-to-focus does.
      if (highlighting.current && isPlainClick(event) && isInMark(event)) {
        event.preventDefault()
        return
      }
      if (link.kind === 'browser') return
      event.preventDefault()
      followedLinkClicks.add(event)
      if (link.kind === 'open') {
        window.open(link.href, '_blank', 'noopener,noreferrer')
        return
      }
      const msg: PreviewNavigateMessage = { type: CANOPY_PREVIEW_NAVIGATE, href: link.href }
      window.parent.postMessage(msg, targetOrigin)
    }
    window.addEventListener('message', handleMessage)
    window.addEventListener('click', handleClick, true)
    return () => {
      window.removeEventListener('message', handleMessage)
      window.removeEventListener('click', handleClick, true)
    }
  }, [editorOrigin])
}

/**
 * Hook for preview pages to emit focus messages when elements with data-canopy-path are clicked.
 * A click that follows a link, ours or the browser's, goes to another page, not to a field.
 */
export const usePreviewFocusEmitter = (entryPath: string, opts?: { editorOrigin?: string }) => {
  const editorOrigin = opts?.editorOrigin
  useEffect(() => {
    if (window.parent === window) return
    const handleClick = (event: MouseEvent) => {
      if (followedLinkClicks.has(event) || (!event.defaultPrevented && linkClick(event))) return
      const target = event.target as HTMLElement | null
      if (!target) return
      const el = target.closest<HTMLElement>('[data-canopy-path]')
      const fieldPath = el?.dataset.canopyPath
      if (!fieldPath) return
      const targetOrigin = resolveMessageOrigin(editorOrigin)
      if (isOpaqueOrigin(targetOrigin)) return
      const msg: PreviewFocusMessage = {
        type: CANOPY_PREVIEW_FOCUS,
        entryPath,
        fieldPath,
      }
      window.parent.postMessage(msg, targetOrigin)
    }
    document.addEventListener('click', handleClick)
    return () => document.removeEventListener('click', handleClick)
  }, [entryPath, editorOrigin])
}
