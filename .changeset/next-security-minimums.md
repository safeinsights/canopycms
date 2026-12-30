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

**To adopt.** Set `next` to `^15.5.29` or `^16.4.5` in your `package.json` and reinstall. Next 15.5.21 to 15.5.28, 16.0, 16.1, and 16.3.0 to 16.4.4 are now outside the range. If `next dev --turbopack` starts processes without end, delete `.next`: [this was reproduced on 16.1.7 and 16.2.4](../README.md#turbopack-dev-server-starting-processes-without-end), and 16.4.5 is not shown to be fixed. After a change of project root it can also answer `Could not parse module … file not found`; try the same remedy (untested).
