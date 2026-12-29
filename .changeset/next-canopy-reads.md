---
'canopycms': minor
'canopycms-next': minor
---

### One call replaces the `lib/canopy.ts` wrappers, and reads check the entry type

<!-- migration
area: Reading
action: Optional
row: `createNextCanopy`, `entryType` on reads, `onBranch`
-->

**What changed.** `createNextCanopy` from `canopycms-next` returns the site's functions ready to
export, plus `routeHandlers` for the API route. `readByUrlPath` and `listEntries` take an
`entryType` (one or a list): a read of another type is `null`, a listing leaves it out unread. The
functions from `createNextCanopy` type `data` from that entry type's schema. `onBranch(branch)`
gives the reads fixed to one branch, access-checked as before, so a public page and its preview
share one loader. `createNextCanopyContext` still works.

**To adopt.** In `lib/canopy.ts`, replace `createNextCanopyContext` and its wrappers with
`export const { getCanopy, readByUrlPath, listEntries, routeHandlers } = createNextCanopy({ config: config.server, authPlugin, entrySchemaRegistry })`,
naming what your site uses. In the API route, `export const { GET, POST, PUT, PATCH, DELETE } = routeHandlers`.
Type a loader's reads as `CanopyReads<EntryTypes>`; call it with `onBranch()` from a page and
`onBranch(branch)` from a `previewView` `load`. See [Live Preview](../README.md#live-preview).
A test double typed as `CanopyContext` or `CanopyBuildContext` needs an `onBranch`, and a [`readSibling`](./read-sibling.md).

**Now deletable.** Hand-written functions that only await the context, the five route exports,
`meta.entryType` guards after `readByUrlPath`, entry-type parsing from `meta.physicalPath`, and
helpers that pass `branch` through each read.
