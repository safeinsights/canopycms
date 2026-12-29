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

**What changed.** `canopycms` now requires `sharp` 0.35.5, `sanitize-html` 2.18.2 and `image-size` 2.2.0 or later, which fix their published advisories. The `canopycms-cdk` worker bundle carries `@smithy/core` 3.44.0 in place of 3.29.7 and 3.35.2, which npm deprecates because they can pass credentials unredacted to a custom SDK logger. CanopyCMS sets no custom logger. A newly uploaded PNG that carries an EXIF rotation records its width and height as displayed, as a rotated JPEG already does.

**To adopt.** Upgrade, and deploy the worker as usual. These fixes depend on your own lockfile: `js-yaml` 3.15.2 or later (`gray-matter` brings it in and already allows it); `@smithy/core` outside 3.24.0 to 3.38.0 (the S3 asset store's AWS SDK brings it in); and `next` 15.5.29 or later on Next 15, or 16.4.5 or later on Next 16. Next 13 and 14 have no release with every fix.
