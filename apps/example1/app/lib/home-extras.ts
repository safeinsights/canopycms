import type { CanopyReads } from 'canopycms-next'
import type { HomeExtras } from '../components/HomeView'
import type { EntryTypes } from '../schemas'

// What the home view shows beyond its own entry. The public page and the preview route both call
// this, so a preview never shows a section the published page lacks.
export const loadHomeExtras = async (reads: CanopyReads<EntryTypes>): Promise<HomeExtras> => {
  const posts = await reads.listEntries({ rootPath: 'content/posts', entryType: 'post' })
  return {
    posts: posts
      .map((post) => ({ title: post.data.title || post.slug, href: post.urlPath }))
      .sort((a, b) => a.title.localeCompare(b.title)),
  }
}
