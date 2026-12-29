---
'canopycms': patch
'canopycms-cdk': patch
---

### Patched `sharp`, `sanitize-html`, `image-size` and AWS SDK — **security fix**

<!-- migration
area: Ops
action: Optional
row: Patched image, SVG and AWS SDK dependencies
-->

**What changed.** `canopycms` now requires `sharp` 0.35.5, `sanitize-html` 2.18.2 and `image-size` 2.0.3 or later, the first versions that fix their published advisories. The `canopycms-cdk` worker bundle carries `@smithy/core` 3.44.0 in place of 3.29.7 and 3.35.2, which npm deprecates because they can pass credentials unredacted to a custom SDK logger. CanopyCMS sets no custom logger. With `image-size` 2.4.0, a newly uploaded PNG that carries an EXIF rotation records its width and height as displayed, as a rotated JPEG already does.

**To adopt.** Upgrade, and deploy the worker as usual. Two fixes depend on your own lockfile: `js-yaml` 3.15.2 or later (`gray-matter` brings it in and already allows it), and, if you are on Next 15, `next` 15.5.29 or later.
