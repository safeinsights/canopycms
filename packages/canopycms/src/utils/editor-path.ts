import { stripTrailingSlashes } from './url-prefix'

export interface IsEditorPathOptions {
  /**
   * The editor build's Next `assetPrefix` (`withCanopy`'s `editorAssetPrefix`, such as
   * `'/edit-assets'`), to count requests for the editor's own chunks as the editor's too.
   */
  assetPrefix?: string
}

/**
 * Whether `pathname` is the editor's rather than the site's: `/edit` or anything below it, such as
 * a preview route at `/edit/preview`. `/editorial` is the site's.
 *
 * For a shared layout, analytics or a consent banner that must leave the editor alone. Asset paths
 * are the site's unless you pass `assetPrefix`: no page is ever at one, and canopycms cannot know
 * the prefix a deployment chose. `pathname` has no `basePath`, as `usePathname()` returns it.
 */
export function isEditorPath(
  pathname: string | null | undefined,
  options: IsEditorPathOptions = {},
): boolean {
  if (!pathname) return false
  if (pathname === '/edit' || pathname.startsWith('/edit/')) return true
  const assetPrefix = stripTrailingSlashes(options.assetPrefix ?? '')
  return assetPrefix !== '' && pathname.startsWith(`${assetPrefix}/`)
}
