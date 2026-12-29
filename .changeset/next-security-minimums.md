---
'canopycms-next': minor
---

### Next 15.5.29 and Next 16.4.5 are the new minimums — **breaking (peer range), security fix**

<!-- migration
area: Ops
action: Next 15/16 below minimum
row: Next minimums raised to 15.5.29 and 16.4.5
-->

**What changed.** `canopycms-next`'s `next` peer range is `^13.5.7 || ^14.2.25 || ^15.5.29 || ^16.4.5`. Releases before 15.5.28 and 16.4.1 have critical published advisories, among them remote code execution in image optimization (GHSA-2464-fhr4-w9xw, GHSA-2xp9-vwfh-vxw4); the minimums also clear the medium ones. Next 13 and 14 stay in the range but have no release that fixes the critical ones.

**To adopt.** Set `next` to `^15.5.29` or `^16.4.5` in your `package.json` and reinstall. On 16.0.x or 16.1.x, read [Known-bad version: Next 16.2.x](../README.md#known-bad-version-next-162x) before your first `next dev --turbopack`: later versions have not been checked for that bug.
