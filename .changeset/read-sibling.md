---
'canopycms': minor
'canopycms-next': minor
---

### Read a file beside an entry, with that entry's access rules

<!-- migration
area: Reading
action: Replace `physicalPath` file reads
row: `readSibling` for files kept beside an entry
-->

**What changed.** `readSibling(urlPath, name)` returns the text of `<entryId>.<name>` in the
entry's directory, or `null`. It is on `getCanopy()`, on `createNextCanopy`'s functions and on
`onBranch(branch)`, so a preview `load` can use it. It checks branch and path access as a read of
the entry does, follows no symlink, and throws on a file over 5 MB.

**To adopt.** Replace a filesystem read built from `meta.physicalPath`, which checks no access,
with `await readSibling(urlPath, 'profile.json')`, and parse the result. Rename a file not named
`<entryId>.<name>`. A test double typed as `CanopyContext` or `CanopyBuildContext` needs a
`readSibling`, and an [`onBranch`](./next-canopy-reads.md).

**Now deletable.** Code that takes the entry id or directory from `meta.physicalPath`.
