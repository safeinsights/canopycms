---
'canopycms': minor
---

### A read limits how much its references bring in — **behaviour change**

<!-- migration
area: Refs
action: Check very large lists
row: Limits what one entry's references may resolve to
-->

**What changed.** The references of one entry may bring in about 2 MB in all, each target counted at
every place it is used, and those of one listing, tree or AI export about 100 MB.

- **Saving** an entry that would pass the limit is refused, naming the field. Saving a target is not:
  one that grows can put the entries that use it over.
- **An entry already over it** opens in the editor with a notice, and can be cut down and saved.
- **Reading it with its references** throws a `ContentStoreError` that names the entry and field, so
  its page shows the site's error page. A listing, tree, build or AI export that includes it fails with the
  same message.

The editor also saves references as ids, so an entry whose targets are large no longer fails to
save; a target is opened by its known path, which makes long lists much faster; and a reference list
shows 300 rows at a time.

**To adopt.** Nothing, unless a page embeds a great deal: then pass `resolveReferences: false` and
read the targets it needs. The entries we measured use under a twentieth of the limit.
