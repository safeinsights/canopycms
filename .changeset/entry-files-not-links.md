---
'canopycms': patch
---

### Entry reads and writes refuse symbolic links

<!-- migration
area: Reading
action: Optional
row: symbolic links in content read as absent
-->

**What changed.** A symbolic link in a branch's content reads as not found, whether it is an entry
file, a `.collection.json`, a collection directory or the content root, and nothing is written
through one. A build whose content root is a link fails and says so. A branch whose `.canopy-meta`
is a link can't be opened. Listings already left linked entries out; they did follow a
linked `.collection.json`.

**To adopt.** If your content holds symbolic links, replace each with the file it points to.
