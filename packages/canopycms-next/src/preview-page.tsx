import type { ReactElement, ReactNode } from 'react'
import type { CanopyConfig } from 'canopycms'
import {
  authenticatedAssetBase,
  readAssetBase,
  setServerPreviewAssetBaseGetter,
  type CanopyContext,
} from 'canopycms/server'
import type { CanopyPreviewProps } from './preview'
import type { PreviewRouteProps } from './preview-route'
import { cache } from './request-cache'

type ReadEntry = NonNullable<Awaited<ReturnType<CanopyContext['readByUrlPath']>>>

/**
 * The entry a `load` receives. It carries no `meta.physicalPath`, so a loader that returns its
 * whole `entry` cannot send the server's filesystem layout to the browser.
 */
export interface PreviewEntry {
  data: unknown
  /** The entry's slug within its collection, as `listEntries` computes it (`index` for an index entry). */
  slug: ReadEntry['meta']['slug']
  /** The entry's URL path with no query, as `listEntries` computes it (`/docs` for an index entry). */
  urlPath: string
  /** A link back to this entry on the branch read: the percent-encoded URL path plus `?branch=`. */
  path: string
  entryType: string
  entryId?: ReadEntry['meta']['entryId']
}

/** What a `load` receives. */
export interface PreviewLoadContext {
  /** The entry the route is rendering, as read from the requested branch. */
  entry: PreviewEntry
  /** The request-scoped context the entry was read through: authenticated and ACL-checked. */
  canopy: CanopyContext
  /** The `?branch=` the editor named, to pass on to further reads. */
  branch: string | undefined
}

/**
 * A view and the server loader that feeds its `extras` prop. Make one with `previewView`.
 *
 * `load` runs on the server, once per request, after the entry is read and its view found, so an
 * entry type with no view never runs one. It may throw, or call `notFound()`: either
 * rejects the page rather than rendering.
 *
 * Its result reaches the browser like any RSC prop, so it must be RSC-serializable: plain data
 * or React elements. A server-rendered element such as `<RelatedPosts />` is fine, which lets a
 * view reuse a server component for a section that need not update live. The result is a
 * snapshot of the request and does not follow the editor's live draft; only `data` does.
 */
export interface PreviewViewWithLoader<X> {
  view: (props: CanopyPreviewProps<never, X>) => ReactNode
  load: (ctx: PreviewLoadContext) => X | Promise<X>
}

/**
 * The form `views` holds, with `X` erased. `view` takes `extras?: never`, so a view of any `X`
 * is assignable (its parameter is only wider), and `load` returns `unknown`, so any loader is
 * too. That drops the check that `load`'s result is what `view` expects, which `previewView`
 * restores where each pair is written.
 */
interface ErasedPreviewViewWithLoader {
  view: (props: CanopyPreviewProps<never, never>) => ReactNode
  load: (ctx: PreviewLoadContext) => unknown
}

type PreviewView = (props: CanopyPreviewProps<never>) => ReactNode

/**
 * Pairs a view with its loader, so TypeScript checks that `load`'s result is what the view's
 * `extras` prop expects. A record of views cannot infer a distinct `X` per key, so this identity
 * function infers it for each entry on its own.
 */
export function previewView<X>(entry: PreviewViewWithLoader<X>): PreviewViewWithLoader<X> {
  return entry
}

function hasLoader(
  entry: PreviewView | ErasedPreviewViewWithLoader,
): entry is ErasedPreviewViewWithLoader {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    Object.prototype.hasOwnProperty.call(entry, 'load')
  )
}

/** What a `layout` receives. */
export interface PreviewLayoutProps {
  children: ReactNode
  chrome: boolean
  /** The `?branch=` the editor named. */
  branch: string | undefined
  /** The entry the route is rendering, as read from that branch. */
  entry: PreviewEntry
}

export interface CreatePreviewPageOptions {
  /**
   * The view for each entry type the preview route serves, keyed by entry type name, each made by
   * `withCanopyPreview` (`canopycms-next/preview`) in a `'use client'` module, or a
   * `previewView({ view, load })` pair when the view needs more than the entry. For an
   * entry whose type has no view, the editor says it has no preview.
   */
  views: Record<string, PreviewView | ErasedPreviewViewWithLoader>
  /**
   * Editor origin to trust, for an editor on another origin. Defaults to the page's own. A
   * request without the viewer's session is a 404, and a `SameSite=Lax` session cookie reaches a
   * framed page only from an editor on the same site, so a cross-site editor previews nothing.
   */
  editorOrigin?: string
  /**
   * Wraps every view on the server, so a preview can show the site's header and footer. It
   * receives the view as `children`, and `chrome`: whether to render them. Given a layout, the
   * editor's preview toolbar offers a "Show site header and footer" toggle, which adds
   * `?chrome=1` to the preview's URL; without it, `chrome` is `false` and the layout renders the
   * page alone. `branch` and `entry` say what is being previewed, so a header built from content
   * can read that branch with `onBranch(branch)`. They are plain data, never the context, so a
   * `'use client'` layout works. It renders with the page, not on each draft edit.
   */
  layout?: (props: PreviewLayoutProps) => ReactNode
}

/**
 * The asset prefix of the request being rendered, set once it is known to be a preview. React's
 * `cache` scopes it to one server request, and outside one it is a fresh, empty object, so a
 * render that is not a preview, or a static build, reads `undefined`. Server output rendered
 * during a preview request carries it, so keep that out of cross-request caches.
 */
interface PreviewRequest {
  assetBase?: string
}
let previewRequestScope: (() => PreviewRequest) | undefined
// Created on first use, so this module loads where React has no `cache` (React 18); one instance
// serves every request.
const previewRequest = () => (previewRequestScope ??= cache((): PreviewRequest => ({})))()
const readPreviewRequestAssetBase = (): string | undefined => previewRequest().assetBase

/**
 * The page for an entry whose type has no view. The frame's status and body are unreadable to an
 * editor on another origin, so the page posts that there is none, from client code. Importing a
 * client module here would ship it with every public page, so the first of the adopter's own views
 * posts it: `withCanopyPreview` renders no view for `previewNoView`. `undefined` with no views.
 */
const noViewPage = ({
  views,
  editorOrigin,
}: CreatePreviewPageOptions): ReactElement | undefined => {
  const [first] = Object.values(views)
  if (!first) return undefined
  const View = (hasLoader(first) ? first.view : first) as (
    props: CanopyPreviewProps<undefined> & PreviewRouteProps,
  ) => ReactNode
  return <View initialData={undefined} editorOrigin={editorOrigin} previewNoView />
}

/** The props Next passes a `[[...path]]` page. */
export interface PreviewPageProps {
  params: Promise<{ path?: string[] }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

/**
 * The page for a `[[...path]]` route mounted at `editor.previewPrefix`: it reads the entry at
 * the route's path from the `?branch=` the editor names and renders its view.
 *
 * The read goes through the request-scoped `getCanopy()`, never the build context: it is
 * authenticated and ACL-checked, and a branch other than the active one is only loaded, never
 * created. An anonymous request, a missing, unreadable or malformed branch, and a path no entry
 * publishes, are all a 404, so a hidden branch looks the same as a missing one.
 *
 * On a `deployedAs: 'static'` deployment every request is a 404: reads there skip access checks,
 * so the route would show any branch to anyone.
 * @internal Exported for tests.
 */
export function createPreviewPageFor(
  getCanopy: () => Promise<CanopyContext>,
  options: CreatePreviewPageOptions,
  config: Partial<Pick<CanopyConfig, 'deployedAs' | 'basePath'>> = {},
): (props: PreviewPageProps) => Promise<ReactElement> {
  return async function CanopyPreviewPage({ params, searchParams }) {
    // Imported here, and by this name: plain Node cannot resolve it at load, and Turbopack gives
    // `next/navigation.js` the client build, which breaks the build of a route handler.
    const { notFound } = await import('next/navigation')
    if (config.deployedAs === 'static') return notFound()
    const [{ path = [] }, query] = await Promise.all([params, searchParams])
    const branch = query.branch
    if (Array.isArray(branch)) return notFound()
    const Layout = options.layout
    const canopy = await getCanopy()
    // Branch ACLs can grant an anonymous user the base branch, and this route is deployed like the
    // editor's routes (canopycms-cdk's `attachTo` `previewPrefix`), outside any site-wide gate.
    if (canopy.user.type === 'anonymous') return notFound()
    const result = await canopy.readByUrlPath<never>(`/${path.join('/')}`, { branch })
    if (!result) return notFound()
    const { entryType } = result.meta
    const viewEntry = Object.prototype.hasOwnProperty.call(options.views, entryType)
      ? options.views[entryType]
      : undefined
    if (!viewEntry) return noViewPage(options) ?? notFound()
    // From here the response is a preview, so its `/assets/t/` URLs go behind the signed-in route:
    // server components (a `load`, `extras`) through the getter, the view through its prop.
    const previewAssetBase = readAssetBase(authenticatedAssetBase(config.basePath))
    previewRequest().assetBase = previewAssetBase
    setServerPreviewAssetBaseGetter(readPreviewRequestAssetBase)
    const previewSiteChrome = Layout ? true : undefined
    const { meta } = result
    const entry: PreviewEntry = {
      data: result.data,
      slug: meta.slug,
      urlPath: meta.urlPath,
      path: result.path,
      entryType: meta.entryType,
      entryId: meta.entryId,
    }
    const inLayout = (view: ReactElement): ReactElement =>
      Layout ? (
        <Layout chrome={query.chrome === '1'} branch={branch} entry={entry}>
          {view}
        </Layout>
      ) : (
        view
      )
    if (!hasLoader(viewEntry)) {
      const View: (props: CanopyPreviewProps<never> & PreviewRouteProps) => ReactNode = viewEntry
      return inLayout(
        <View
          initialData={result.data}
          editorOrigin={options.editorOrigin}
          previewAssetBase={previewAssetBase}
          previewSiteChrome={previewSiteChrome}
        />,
      )
    }
    const extras = await viewEntry.load({ entry, canopy, branch })
    // The record erases `view` to `extras?: never`, so it cannot check `load`'s result against the
    // view; `previewView` does, where a pair is written.
    const View = viewEntry.view as (
      props: CanopyPreviewProps<never, unknown> & PreviewRouteProps,
    ) => ReactNode
    return inLayout(
      <View
        initialData={result.data}
        editorOrigin={options.editorOrigin}
        extras={extras}
        previewAssetBase={previewAssetBase}
        previewSiteChrome={previewSiteChrome}
      />,
    )
  }
}
