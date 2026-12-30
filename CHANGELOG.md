# Changelog

What changed in CanopyCMS, what you must do to adopt it, and **what you can now delete**. The five
packages release together, at one version.

## How to use this document

Each entry has up to three parts:

- **What changed**: the package-side change.
- **To adopt**: what you do in your repo.
- **Now deletable**: the kind of local code the change supersedes. **This part is the point.**
  Adding the new API without removing what it replaces leaves two implementations to drift apart.

**Read the copy your build ships.** From the first `0.1.0` prerelease on, every published version carries this file as
`node_modules/canopycms/CHANGELOG.md`, assembled for that build: its **This build** section lists
what is new since the previous int on the same branch, or on a stable release links its entries, and its links point at the commit the build
came from. The copy in the repository holds released history and the entries from before changesets;
every entry written since is a file in [`.changeset/`](.changeset/README.md) until a stable release
moves it here.

**Find your starting point.** From a stable pin, start at the first version under **Released**
newer than it, and below `0.0.63` read the notes for `0.0.62 and earlier` too. From an int
prerelease such as `0.0.68-int.101`, read only the **Unreleased** entries, or labelled parts of
entries, carrying a higher int number (the table lists later parts in parentheses). Moving from
an int prerelease to a stable release, read that release's section the same way: its entries keep
their int labels.

**Find your target.** `npm view canopycms version` reports the `latest` dist-tag, the newest
stable release. On the int channel, the target's own `CHANGELOG.md` is the one to read.

**Read every window between the two, oldest first.** Deletable-code lists compound. Where a later
entry replaces an earlier one's advice, the earlier one points to it.

---

## Unreleased

**int** is the first int prerelease carrying an entry, and each part of the entry is labelled
`(int.N)` the same way; a number in parentheses after a change is a later int that added a part.
**Action** says who must act. **Template first** means the int's CMS image or worker bundle needs
something only the stack template adds (a grant, an environment variable, a resource or a unit
setting): deploy the template, and any grant you write yourself for a bucket you bring, before CI
rolls that int's image or, with `workerCode: { source: 'parameter' }`, its bundle. The
worker-contract gate checks only the bundle, so for the image this label is the only signal. With
the default `workerCode` and an image the stack builds, one `cdk deploy` moves all three
together; an image or bundle that CI sets as a parameter keeps its value through `cdk deploy`.

Nothing in this section is edited by hand: each entry is a `.changeset/` file, which a build
assembles here and labels with the first int that carries it, and a stable release moves the
entries under **Released**.

---

## Released

### 0.16.0

#### Next 15.5.29 and Next 16.4.5 are the new minimums — **breaking (peer range), security fix**

<!-- changeset: next-security-minimums -->

_First in 0.16.0._

**What changed.** `canopycms-next`'s `next` peer range is `^13.5.7 || ^14.2.25 || ^15.5.29 || ^16.4.5`. Releases before 15.5.28 and 16.4.1 have critical published advisories, among them remote code execution in image optimization (GHSA-2464-fhr4-w9xw, GHSA-2xp9-vwfh-vxw4); the minimums also clear the medium ones. Next 13 and 14 stay in the range but have no release that fixes the critical ones.

**To adopt.** Set `next` to `^15.5.29` or `^16.4.5` in your `package.json` and reinstall. Next 15.5.21 to 15.5.28, 16.0, 16.1, and 16.3.0 to 16.4.4 are now outside the range. If `next dev --turbopack` starts processes without end, delete `.next`: [this was reproduced on 16.1.7 and 16.2.4](README.md#turbopack-dev-server-starting-processes-without-end), and 16.4.5 is not shown to be fixed. After a change of project root it can also answer `Could not parse module … file not found`; try the same remedy (untested).

### 0.15.1

<!-- changeset: catch-up-with-0-15-0 -->

#### Permission rules and content paths have limits — **behaviour change**

<!-- changeset: bounded-paths-and-rules -->

_First in 0.15.1._

**What changed.** Saving permissions refuses a new rule that is over 1,024 characters; uses `{ }`,
`[:` or groups such as `+(a|b)`; uses `*` or `[` more than twice in one folder or entry name; uses
`**` more than twice; or has other wildcards in more than five names. The message names the rule
and what to change. The Permissions panel writes no such rule for ordinary folder names. Stored rules
stay in force, and the server logs each one a save would refuse. The CMS API also refuses a content
path over 1,024 characters or a name in it over 255, and direct content reads refuse an entry name
over 255.

**To adopt.** If the log reports a stored rule, replace it: read the rules with
`GET /permissions` on the CMS API as an admin, and send the corrected list with
`PUT /permissions`. Keep the order: the first rule that matches decides.

### 0.15.0

<!-- changeset: refusal-and-preview-copy -->
<!-- changeset: sunny-wasps-fold -->
<!-- changeset: tall-paws-poke -->

#### `assetSrcSet` returns `undefined` for an image it cannot resize — **behaviour change**

<!-- changeset: asset-src-set-undefined -->

_First in 0.15.0._

**What changed.** For a src that is not a resizable asset URL (a file in `public/`, an SVG, an off-site URL), `assetSrcSet` listed that one file once per width, and a browser then took each `w` as its real width. It now returns `undefined`, so its return type is `string | undefined`.

**To adopt.** Nothing where the result goes straight to `srcSet`: React omits an undefined attribute. Where you store it as a `string`, widen the type, and handle `undefined` before you call a string method on it.

**Now deletable.** A check for `/assets/t/` before calling `assetSrcSet`.

#### Signing out removes the editor from the page at once — **security fix**

<!-- changeset: session-observer -->

_First in 0.15.0._

**What changed.** The editor learned of a sign-out only when a request came back 401. Where Clerk returns to the editor's own URL after sign-out, that is a client-side navigation, so the last person's content and drafts could stay on screen for whoever used the browser next. The editor now unmounts as soon as the auth provider starts a sign-out or reports another user, before any request, and reopens only for someone the server accepts. A session cookie that outlives its sign-out does not reopen it. If a session ends mid-edit, unsaved field edits come back when the same person signs in again; other unsaved state, such as an open dialog, does not.

**To adopt.** Nothing for `useClerkAuthConfig()` or `useDevAuthConfig()`. A custom provider sets `editor.SessionObserver` to a component that renders nothing and calls its `onUserChange` prop on each change: with the user id the API uses, `null` when nobody is signed in, or `undefined` while it is loading or signing someone out (type `EditorSessionObserverProps` from `canopycms/client`). See [Protect editor routes](README.md#5-protect-editor-routes).

#### `withCanopy` switches a dual-build site, and sign-out returns to the editor — **behaviour change**

<!-- changeset: with-canopy-build-option -->

_First in 0.15.0._

**What changed.**

- `withCanopy(config, { build, editorAssetPrefix })` sets `output`, the page variants and, for the CMS build only, `assetPrefix`.
- `canopycms init --auth clerk --dual-build` also writes `edit/layout.server.tsx`: `ClerkProvider` with the run-time key, no provider without a key, and `afterSignOutUrl="/edit"`.
- `useClerkAuthConfig()`'s `onLogoutClick` returns to the editor page instead of `/`; `{ afterSignOutUrl }` overrides it.

**To adopt.** In `next.config.ts`, pass `{ build: process.env.CANOPY_BUILD, editorAssetPrefix: '/edit-assets' }` in place of `staticBuild`; `'static'` and `'cms'` are the values it accepts. In your editor layout, set `afterSignOutUrl="/edit"` on `<ClerkProvider>`, which is what Clerk's account button follows, and return the children alone when there is no key: a layout that always mounts the provider answers 500 in `next dev` with dev auth. See [Dual Build Support](docs/deploying-to-aws.md#dual-build-support).

**Now deletable.** The `output` and `assetPrefix` conditionals in `next.config.ts`.

#### Text that starts or ends with blanks keeps its line breaks in YAML

<!-- changeset: blank-line-strings -->

_First in 0.15.0._

**What changed.** In a `yaml` entry, and in frontmatter edited in place, some text of several lines read back
changed: a long line after a leading space lost its line break, and a string of only blanks and line breaks
could leave the file unreadable. Each is now written in a style that reads back as saved.

#### A branch's write lock is never taken over from a live writer unnoticed, and large entries save faster — **behaviour change**

<!-- changeset: write-lock-lease -->

_First in 0.15.0._

**What changed.**

- A save prepares its file before it takes the branch's write lock, so the lock is held only to check and write. A writer that loses the lock, however that happens, writes nothing more, and never reports success.
- Saving an entry takes time in proportion to its size.
- The editor's save refuses an entry whose structured data holds more than 50,000 values, counting every list item and field, or nests more than 30 levels deep.

One case is as before: if the worker dies while it updates a branch, a save to an existing entry made
before it recovers the branch can be discarded. The worker's log names the
files, except any the update had in conflict.

**To adopt.** Nothing, unless one of your entries is that large; split it.

#### Render MDX drafts without running them — **security fix, behaviour change**

<!-- changeset: mdx-safe-render -->

_First in 0.15.0._

**What changed.** `canopycms/mdx` renders an MDX body to React elements from its syntax tree, so nothing an editor
typed can run in the preview: `renderMdx(body, { components, allow, remarkPlugins, rehypePlugins })`
returns `{ content, issues, failed }`, with a placeholder wherever your `mdxAllow` or the base policy
refuses something. `renderMdxAsync` takes asynchronous plugins, and `requireMdx(result)` throws on a
refused body, for published pages.

The save check shares the renderer's rules, and is stricter for it: regular expression and bigint values
in `{…}` are refused, as are more names and values on elements and components. A field already
holding something now refused saves while unchanged.

**To adopt.** If your preview compiles drafts with `@mdx-js/mdx`'s `evaluate`, replace it: see
[Rendering MDX without running it](README.md#rendering-mdx-without-running-it).

**Now deletable.** A hand-written non-executing MDX renderer, its copy of the `mdxAllow` list, and
any test holding the two lists equal.

##### Added in 0.15.0

<!-- changeset: mdx-animation-rules -->

**What changed.** The save check and `canopycms/mdx` judge every element by one set of rules, whether
an author wrote it or a plugin made it. They now also refuse:

- a component's value or list item that is `script`, `style` or `iframe`, a `script` or `iframe` key,
  and a value such as `form`, `embed` or `base` beside an off-site address;
- SVG animation of links, handlers, styles and targets;
- `target` other than `_blank` and `_self`, `rel` types not meant for a link, `position: fixed` and
  `sticky`, and non-raster `data:` addresses, save a plugin's images;
- ids and names that frameworks, React or scripts look up;
- directives such as `x-init` and `wire:click`, and most `on…` and `form…` props;
- `<style>` and `<iframe>` elements made by a plugin.

`mdxAllow.propValues` closes one prop to the values it lists, or says with `'text'` that the prop is only
shown, on top of `components`. A field's entry replaces the
site's for the same prop.
`renderMdx` takes a field's own allowlist as `fieldAllow`. A field already holding something now refused
saves while unchanged.

**To adopt.** These rules cover the HTML authors and plugins can produce, and the values that reach a
component's props, not what it does with them. If one picks its element from a prop, list that
prop's values: `propValues: { Heading: { as: ['h2', 'h3'] } }`. If one spreads its props onto an element,
list them all, in `components.<Name>.props`, and your other components beside it (`Callout: {}`), as an
unlisted one is then refused. One that puts a prop into raw HTML, a script or evaluated code
is outside the guarantee even then. If a prop only shows text and may hold a word such as `Style` or `Object`,
say so, even where `components` says `'string'`: `propValues: { Callout: { title: 'text' } }`. See
[MDX content cannot run code](README.md#mdx-content-cannot-run-code). If a plugin makes a frame or a
`<style>`, have it name one of your components instead.

##### Added in 0.15.0

<!-- changeset: mdx-parse-limits -->

**What changed.** A markdown or MDX body that would take the parser many seconds is refused at save and by
`renderMdx`: one over 100,000 characters, one with a stretch of about 28,000 characters and no blank line
in it (fewer with many links or marks, or in one line), or one with thousands of table cells or list items, or long `{…}` values. One entry's markdown may
hold 150,000 characters in all. The message quotes where the costly part starts. `import` and `export` are
refused without being read, so the rest of such a body is still checked and shown. A field already holding
such a body saves while unchanged. An edit to one may be written without keeping its formatting, and a merge of one both sides changed may
be a conflict.

**To adopt.** Nothing, unless a body is that large: divide it, or put blank lines in its longest list or
paragraph and make two of a long table.

#### Previews survive a draft that breaks the view — **behaviour change**

<!-- changeset: preview-draft-helpers -->

_First in 0.15.0._

**What changed.** `withCanopyPreview` renders its view inside an error boundary. In the editor's preview, a draft the view throws on shows a sentence in its place and an alert in the editor; the next draft is tried again, and the alert clears once one renders. Outside a frame the error is rethrown, so a public page fails as before. `PreviewBody` (or the hook `usePreviewBody`) renders a draft body through your own renderer, keeps the last content that parsed while the author is mid-tag, and reports your renderer's issues against the body's field. `canopycms/preview` exports both, and `PreviewErrorBoundary`; `canopycms-next/preview` re-exports them. `reportError` also keeps errors per field: `reportError(null, 'intro')` clears that field's error only and brings back another still standing. `reportError(null)` clears every error you reported yourself, never one a helper reported.

**To adopt.** Nothing for the boundary; a boundary of your own inside the view still catches first. For your own message, pass `withCanopyPreview(View, { errorFallback: (error) => <p>{error.message}</p> })`, or `errorFallback: false` for no boundary. For a body, render `<PreviewBody body={data.body} render={renderBody} reportError={reportError} />`, where `renderBody` returns `{ content, issues, failed }` and never executes the draft ([Live Preview](README.md#live-preview)).

**Now deletable.** An error boundary around preview views that calls `reportError`, and a component that holds the last draft body that parsed.

#### The preview layout is told the branch and entry

<!-- changeset: preview-layout-context -->

_First in 0.15.0._

**What changed.** `createPreviewPage`'s `layout` also receives `branch` and `entry`, so navigation
built from content can follow the previewed branch: `onBranch(branch).buildContentTree()`. Existing
layouts work unchanged.

#### Entries with nothing to preview say so — **behaviour change**

<!-- changeset: preview-off-and-no-view -->

_First in 0.15.0._

**What changed.** When `createPreviewPage` has no view for an entry's type, the preview pane says "No preview for this entry." instead of framing a 404. The route answers 200 with a page that tells the editor so, and still 404s for anything missing or forbidden. The new `editor.preview` switches previews off by config: `false` for every entry, or `{ default?: boolean, entryTypes?: Record<string, boolean> }`. The most specific rule wins: a root entry's own `previewBase` key, then `entryTypes`, then its collection's `previewBase` key, then `default`.

**To adopt.** Nothing for a missing view, as long as `withCanopyPreview` makes every view in `views`: the route has the first one tell the editor. To switch every preview off, set `editor: { preview: false }`; to preview only posts, `editor: { preview: { default: false, entryTypes: { post: true } } }` ([Preview URLs](README.md#editor-customization)). Off does not say an entry has no page, so the editor still shows its URL; keep `previewBase: false` for entries with none.

**Now deletable.** A list of collections each mapped to `previewBase: false` to keep a pane without a preview route quiet, and the test that keeps it complete. A `previewBase: false` that stands only for a missing view.

#### Helpers for code every site was writing by hand — **behaviour change**

<!-- changeset: adopter-helpers -->

_First in 0.15.0._

**What changed.** New exports, client-safe from `canopycms` unless noted:

- `editorAuthMode(mode, override)`: `'clerk'` in prod or when the override is `'clerk'`, else `'dev'`.
- `isEditorPath(pathname, { assetPrefix })`: `/edit` and below; the editor's chunks only with `assetPrefix`.
- `s3MediaFromEnv({ bucket, region, uploadUrl })`: S3 `media`, `undefined` when none is set, an error when only some are.
- `parseTransformSrc(src)`: an image src's directives, hash and slug, or `undefined`.
- `findMarkdownSafetyIssues` from `canopycms/server`: the editor's save-time markdown check.
- `fallbackOgImage` on `entryToMetadata` and `extractSeoFields`, beside `fallbackTitle`. An `image` field's crop now applies to the social image too, the entry's own included.

**To adopt.** Replace your own version with the import. Use `editorAuthMode` on both sides: `config.server.mode` with `CANOPY_AUTH_MODE` in `canopy.ts`, `config.client().mode` with `NEXT_PUBLIC_CANOPY_AUTH_MODE` in the edit page. See [Media Configuration](README.md#media-configuration) for what `s3MediaFromEnv` may be given.

**Now deletable.** An auth-mode predicate, an `/edit` path test, an all-or-none media-from-environment function, a regex over `/assets/t/` URLs, a deep import of `dist/validation/markdown-safety.js`, and code that fills in an empty `ogImage` before calling `entryToMetadata`.

#### Entry reads and writes refuse symbolic links — **behaviour change**

<!-- changeset: entry-files-not-links -->

_First in 0.15.0._

**What changed.** A symbolic link in a branch's content reads as not found, whether it is an entry
file, a `.collection.json`, a collection directory or the content root, and nothing is written
through one. A build whose content root is a link fails and says so. A branch whose `.canopy-meta`
is a link can't be opened.

**To adopt.** If your content holds symbolic links, replace each with the file it points to.

#### Frontmatter is YAML or JSON

<!-- changeset: frontmatter-languages -->

_First in 0.15.0._

**What changed.** An `md` or `mdx` entry's frontmatter is read as YAML, or as JSON after `---json`. A
file that names another language after its opening `---` can't be read.

**To adopt.** Nothing, unless an entry's first line names one: rewrite its frontmatter as YAML.

#### One call replaces the `lib/canopy.ts` wrappers, and reads check the entry type

<!-- changeset: next-canopy-reads -->

_First in 0.15.0._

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
`onBranch(branch)` from a `previewView` `load`. See [Live Preview](README.md#live-preview).
A test double typed as `CanopyContext` or `CanopyBuildContext` needs an `onBranch`, and a [`readSibling`](#read-a-file-beside-an-entry-with-that-entrys-access-rules).

**Now deletable.** Hand-written functions that only await the context, the five route exports,
`meta.entryType` guards after `readByUrlPath`, entry-type parsing from `meta.physicalPath`, and
helpers that pass `branch` through each read.

#### Plain Node can import `canopycms-next` — **fix**

<!-- changeset: next-imports-in-plain-node -->

_First in 0.15.0._

**What changed.** Importing `canopycms-next` outside a bundler failed with `Cannot find module 'next/server'`, and on React 18 with a missing `cache` export. It now loads, so a script or a test can use `entryToMetadata` and the rest directly.

**Now deletable.** `canopycms-next` in Vitest's `server.deps.inline`. Keep `canopycms` there if a test imports `canopycms/client`, which loads CSS.

#### Read errors no longer include file paths — **behaviour change**

<!-- changeset: read-errors-without-paths -->

_First in 0.15.0._

**What changed.** At request time, a content read that fails on the file itself (unreadable, or not
valid JSON or YAML) throws a `ContentStoreError` with the code `UNREADABLE` and a fixed message.
The server log has the cause. A requested branch whose metadata is damaged reads as a missing
branch. In a content read, errors for a missing remote or an unknown base branch name no path
either, and neither does loading an unreadable settings file. A build still gets the original error.

**To adopt.** If you match on the text of a read error, check `code` instead.

#### Read a file beside an entry, with that entry's access rules

<!-- changeset: read-sibling -->

_First in 0.15.0._

**What changed.** `readSibling(urlPath, name)` returns the text of `<entryId>.<name>` in the
entry's directory, or `null`. It is on `getCanopy()`, on `createNextCanopy`'s functions and on
`onBranch(branch)`, so a preview `load` can use it. It checks branch and path access as a read of
the entry does, follows no symlink, and throws on a file over 5 MB.

**To adopt.** Replace a filesystem read built from `meta.physicalPath`, which checks no access,
with `await readSibling(urlPath, 'profile.json')`, and parse the result. Rename a file not named
`<entryId>.<name>`. A test double typed as `CanopyContext` or `CanopyBuildContext` needs a
`readSibling`, and an [`onBranch`](#one-call-replaces-the-libcanopyts-wrappers-and-reads-check-the-entry-type).

**Now deletable.** Code that takes the entry id or directory from `meta.physicalPath`.

#### A base branch that changes `.canopy-meta/` is not synced — **behaviour change**

<!-- changeset: canopy-meta-commits -->

_First in 0.15.0._

**What changed.** While new commits on the base branch add or change files in `.canopy-meta/`, the worker
brings in nothing from it, as it already did for commits pushed to a branch. The retired
`schema-cache.json` there is the exception, now for both. That directory is CanopyCMS's own state and is
never committed. The message in System health names the files and the fix. The base branch syncs again once it drops them; a branch made while it had them may need repair.

**To adopt.** If your repository tracks `.canopy-meta/`, do this before you upgrade, with no branch waiting to be merged: run `git rm -r --cached .canopy-meta`, add
`.canopy-meta/` to `.gitignore`, and commit.

### 0.14.3

<!-- changeset: catch-up-with-0-14-2 -->

#### A request with an oversized list can no longer exhaust the CMS server's memory — **security fix**

<!-- changeset: request-lists-bounded-zod-4 -->

_First in 0.14.3._

**What changed.** A signed-in user could send a few megabytes of wrong list items and make the CMS server use gigabytes of memory while it refused them. The cost of checking a request's lists is now bounded, on `zod` 4 (4.6.6 or later) in place of `zod` 3. One request may hold at most 2,000 path-permission rules, 2,000 groups and 2,000 entry types; a save above that is refused. Apart from [`defaultBaseBranch`](#simple-git-4-and-git-that-is-killed-counts-as-failed--security-fix), the same configs pass validation. Some generic messages for a wrong config or request read differently: a missing key says `Invalid input: expected string, received undefined` where it said `Required`. A page that bundles your CanopyCMS config grows by about 14 KB compressed.

**To adopt.** Nothing, unless you use the config schemas `canopycms` exports, such as `CanopyConfigSchema`, with your own `zod`. They are `zod` 4 schemas now: move that code to `zod` 4, and read `error.issues` in place of `error.errors`.

#### simple-git 4, and git that is killed counts as failed — **security fix**

<!-- changeset: simple-git-4 -->

_First in 0.14.3._

**What changed.** `canopycms` now depends on simple-git 4, which clears four published advisories (GHSA-x6jw-m9v5-85vh, GHSA-g4wm-2vf7-vfgr, GHSA-858h-whjf-mvg5, GHSA-v5rq-49vh-5v5c). Nothing an editor can send was found to reach any of them. A merge, push or other git command that the system kills, for example when memory runs out, now fails and is retried or reported instead of being recorded as done. A settings workspace that git cannot open, because its `.git` is damaged or another user owns it, now keeps its `.git` and any unpushed commits. A CMS process that has to open it answers 503, except `/admin` for bootstrap admins, until you repair it, or move the whole workspace aside to have it cloned again. A `defaultBaseBranch` that is not a valid branch name is refused when the config loads.

**To adopt.** Nothing, unless your `defaultBaseBranch` is not a valid branch name. The `canopycms` commands and the dev server no longer pass on `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_SSH_COMMAND` or an editor or pager variable to git; your identity, trace variables and `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM` and `GIT_CONFIG_COUNT` still apply to git run in your project.

#### The rich-text editor is updated for upstream security fixes — **security fix, behaviour change**

<!-- changeset: markdown-editor-security-update -->

_First in 0.14.3._

**What changed.** `@mdxeditor/editor` is raised to 4.6.8, which has the upstream fixes for GHSA-jwgv-rqr8-p4q2 and GHSA-hrjm-r92m-hrg3. HTML tags the rich-text editor reads in a plain markdown field or body follow [the tag and attribute rules MDX already has](README.md#mdx-content-cannot-run-code): a save adding a tag or attribute outside the safe set is refused, naming the tag and its line. Tags in backticks or a fenced code block are text, and a field saved unchanged keeps what it holds. A production build warns about such HTML already stored.

**To adopt.** Nothing, unless editors need other HTML, such as an `<iframe>`, in a plain markdown field: `executable: true` on the field turns the check off and makes its editors code authors.

#### Patched `sharp`, `sanitize-html`, `image-size` and AWS SDK — **security fix**

<!-- changeset: dependency-security-floors -->

_First in 0.14.3._

**What changed.** `canopycms` now requires `sharp` 0.35.5, `sanitize-html` 2.18.2 and `image-size` 2.2.0 or later, which fix their published advisories. The `canopycms-cdk` worker bundle carries `@smithy/core` 3.44.0 in place of 3.29.7 and 3.35.2, which npm deprecates because they can pass credentials unredacted to a custom SDK logger. CanopyCMS sets no custom logger. A newly uploaded PNG that carries an EXIF rotation records its width and height as displayed, as a rotated JPEG already does.

**To adopt.** Upgrade, and deploy the worker as usual. These fixes depend on your own lockfile: `js-yaml` 3.15.2 or later (`gray-matter` brings it in and already allows it); `@smithy/core` outside 3.24.0 to 3.38.0 (the S3 asset store's AWS SDK brings it in); and `next` 15.5.29 or later on Next 15, or 16.4.5 or later on Next 16. Next 13 and 14 have no release with every fix.

### 0.14.2

#### An md/mdx body field need not be named `body` — **behaviour change**

<!-- changeset: body-field-any-name -->

_First in 0.14.2._

**What changed.** The editor shows and saves the file's body through the field marked
`isBody: true`, whatever its name. Before, a field not named `body` opened empty, the live
preview got the body as `body`, and a save dropped what was typed there without an error. A
content write whose `data` holds the body field with another value than `body` is now refused with
a 422 instead of dropping it, unless it is the file's own key sent back unchanged.

**To adopt.** Nothing. When you rename a body field, ask editors to save first: unsaved text typed
under the old name can't be shown in the form. A save that could lose it is refused, and hands the
text back to copy.

#### Unsaved drafts stay with the person who made them — **security fix**

<!-- changeset: drafts-belong-to-their-user -->

_First in 0.14.2._

**What changed.** Unsaved edits are kept in the browser, and were kept per branch only: the next person to sign in on the same browser saw the previous person's edits as their own unsaved changes, and could save them under their own name. They are now kept per user and branch, so each person sees only their own and finds them again on signing back in. Signing in as someone else in another tab no longer lets an editor already open send the first person's edits under the new sign-in: the editor names its user on each request, the CMS API refuses a request from another user's editor (412, code `EDITOR_USER_MISMATCH`), and the open tab switches to the new user's own editor and says so.

**To adopt.** Nothing in code; requests that don't come from the editor are not checked. Edits left unsaved before the upgrade stay in browser storage but no longer appear, so ask editors to save first. Drafts remain in the browser's own storage after sign-out, as before: on a shared machine, separate browser profiles are still the way to keep them from someone who inspects that storage.

#### Deleting or restoring an entry keeps another editor's reorder

<!-- changeset: order-keeps-other-editors-changes -->

_First in 0.14.2._

**What changed.** Deleting an entry, or restoring a deleted one, now changes only that entry's place
in its collection's manual order. Before, either wrote back the whole order as it stood when the
request began, undoing a reorder, delete or restore another editor made meanwhile. A delete
or restore the server could not confirm, because it lost the branch's lock once the file had
changed, now tries to update the order too.

### 0.14.1

#### The EC2 worker and GitHub gateway start again — **fix**

<!-- changeset: worker-bundle-starts-again -->

_First in 0.14.1._

**What changed.** From 0.12.1 through 0.14.0 the worker bundle failed at load with `Cannot find module './impl/format'`, so the worker and the GitHub gateway exited at startup and systemd restarted them in a loop: no sync, no publish. The bundle now carries all of `jsonc-parser`, and CI starts each bundle this package ships under Node away from any `node_modules`, so a bundle that cannot load fails CI instead of a deployment.

**To adopt.** Upgrade `canopycms-cdk` and deploy as usual; nothing else changes.

### 0.14.0

#### Branch creators and the people they share with manage a branch's access list — **security fix, behaviour change**

<!-- changeset: branch-sharing-access-model -->

_First in 0.14.0._

**What changed.** A branch's access list now follows one set of sharing rules, enforced by the server:

- **Who changes it.** The branch's creator manages the list while they still have access. People on the list can add others but remove only the people they added. Admins can do everything, and can leave a list to admins alone.
- **Removals stick.** A person the creator or an admin removes can't open the branch, even through a group, unless they're an admin or reviewer. The creator can let back the people and groups they removed; an admin can let back anyone. Other people on the list can't add a removed person or group back. A creator an admin locked out or left off the list can no longer change it, add themselves back, or delete the branch.
- **Lists never reopen.** A shared branch stays restricted to its list even when the list is emptied.
- **Who can be added.** Non-admins can add only people who already work in this CMS, or anyone with an account where `branchSharing.searchable` is `'all-users'`, and only groups they belong to.
- **Who sees the list.** Anyone who may open a branch now sees its whole list.
- **Errors.** A refused change, or a refused branch request, carries a `code` such as `BRANCH_ACCESS_DENIED` or `USER_EXCLUDED`.
- **Request shape.** `PATCH /:branch/access` takes the change (people to add and remove) instead of the whole list, and so does the `access` field of a branch create.

**To adopt.** Nothing is required. To let only a branch's creator add people, set `branchSharing: { whoCanAdd: 'owner' }`; see [the configuration reference](README.md#configuration-reference).

#### Branch sharing: coded refusals everywhere, and fixes from its final review — **behaviour change**

<!-- changeset: branch-sharing-final-review -->

_First in 0.14.0._

**What changed.**

- **Codes for API callers.** Content and entry routes (read, save, validate references, rename, list, delete, restore, resolve a conflict), and Withdraw, Submit, Get latest changes and Delete, now refuse someone the branch's access check turns away with `code: 'BRANCH_ACCESS_DENIED'`, or `'BRANCH_LOCKED_DOWN'` for someone a lockdown alone keeps out, still as a 403. The content and entry routes check branch access first, so such a caller gets that 403 even for a path they couldn't otherwise use.
- **`'all-users'` search.** Where `branchSharing.searchable` is `'all-users'`, non-admins can add by name anyone the search finds, as they share or create a branch.
- **Rules.** An admin's removal of someone the owner already removed makes it an admin's, which only an admin can lift. People on a list can remove the people they added while only the owner may add.
- **Find and change agree.** Both take addresses with non-ASCII letters, and refuse an archived or base branch with the same code.
- **The Share dialog.** Opening a branch to everyone says that the people removed from it stay out. The warning about limiting a branch names, from `GET /:branch/access`'s new `losingAccess`, only people who would really lose access. "Who has access" lists an unlisted branch's owner on closed sites and keeps Esc working after Tab. Refusals, lookups and warnings reach screen readers.
- **`canopycms init`.** The config template says an admin must add an edit rule before editors can create branches.

#### Find people to share a branch with, by name or exact email address — **security fix**

<!-- changeset: branch-sharing-finding-people -->

_First in 0.14.0._

**What changed.** The API can now find people to share a branch with, for the share dialog to come:

- **Who has access.** `GET /:branch/access` names everyone on a branch's list. Admins and reviewers see full email addresses; everyone else sees masked ones (`b•••@example.org`), and only for people who work in this CMS.
- **Finding people.** Names match from the start of a word; an email address needs an exact match. `POST /:branch/access/find` and, for a branch not yet created, `POST /branches/access/find` take the query in the body. Each person gets 20 email lookups per 10 minutes on each server, and each lookup is logged without the address.
- **Adding by email.** `PATCH /:branch/access` and a branch create accept `add.emails`, which, under the default `addableByEmail`, can add someone who has never opened the editor.
- **Who counts as working in this CMS** now includes anyone who opened the editor while in a non-reserved internal group, or a provider group a path permission names. An admin can remove that record with `DELETE /admin/people/:userId/seen`.
- **Creating branches** follows the path permissions (read from the settings branch) and `defaultPathAccess`: admins, reviewers, anyone the edit default allows, and anyone some rule's edit target admits. Before, anyone signed in could create branches wherever the base branch held no path rules.
- **Auth plugins** may implement `findUserByEmail`; the Clerk and dev plugins do.

**To adopt.** If your site has no `edit` rule and its edit default isn't `'allow'` (for example `defaultPathAccess: { read: 'allow' }`), only admins and reviewers can now create branches: as an admin, add an `edit` rule for your editors in the Permission Manager. Other sites need nothing. `branchSharing.searchable` (default `'cms-users'`) and `branchSharing.addableByEmail` (default `'all-users'`; `'cms-users'` is stricter) choose whom people can find; see [the configuration reference](README.md#configuration-reference).

#### Branch sharing: repairing a branch's metadata keeps who can open it — **security fix, behaviour change**

<!-- changeset: branch-sharing-repair-keeps-access -->

_First in 0.14.0._

**What changed.** System health's "Repair" used to reset a corrupt branch's access, opening a private branch to everyone where `defaultBranchAccess` is `'allow'` and letting removed people back in. Repair now rebuilds the file field by field, keeping every field that still reads, the status, pull request, creator and the markers that hold a delete or a push included. An unreadable field takes its most restrictive value where it holds something back, and is otherwise dropped: an unreadable or missing status becomes `archived` when the file records an archive or merge time, and otherwise `submitted`, which Withdraw undoes; the merge and GitHub markers hold the delete and the push; an archive time becomes the repair time; an unreadable or missing creator becomes unknown, which grants nothing. Unknown fields carry over. Nothing that decides who can open, edit or delete the branch widens; review and merge rights can, in four cases, and the worker's GitHub sync loses any record it can't read. When the access can't be read, or the file isn't JSON, only admins and reviewers can open the branch, keeping readable removals and any lockdown, and unreadable removals leave re-adding to admins. The base branch, which takes no list, and in development the active branch while its creator reads stay open unless the file may have limited them, which locks them. The response to `POST /admin/branch-dirs/:dirName/repair-metadata` reports what it kept and reset, answers 409 when another write created the metadata mid-repair, and restores the corrupt file when its own write fails to land; System health says what an admin must check.

#### Share a branch from its card

<!-- changeset: branch-sharing-share-dialog -->

_First in 0.14.0._

**What changed.** A branch card's "…" menu offers "Share…" to anyone who may add people to the branch, and its "Access" line is now a button. Both open the Share dialog: find people by name or exact email address, add groups you belong to, remove people with Undo, and send every change at once with "Update access". Owners and admins also choose who can add people and, where branches are open by default, whether only listed people may open this one. Anyone else who may open the branch gets a read-only "Who has access" list. A save refused because the branch is no longer open to you now says so, and points to "Branches". A refused change to the list names the people it concerns (`ids`), never one found only by an address; the exclusion cap and a list changed meanwhile get their own codes, `EXCLUSION_CAP` and `LIST_CHANGED`; and someone removed can be allowed back by id, even from outside this CMS, by an admin or, unless an admin removed them, by the owner.

#### Share the open branch from the top bar, and a new branch as you create it

<!-- changeset: branch-sharing-top-bar -->

_First in 0.14.0._

**What changed.** The top bar leads its actions with the open branch's sharing control: who has access as avatars (a globe when everyone who can sign in may open it) and "Share…", or "Who has access" for someone who may open the branch but not add people. Below the `md` breakpoint it moves into the branch menu. The New branch form has an optional "Share with" field, and once the branch exists the Branches drawer, or the toast if the drawer has closed, offers "Share…" for it. A create refused because you may not create branches, or because of someone you chose, now says why in the form and keeps what you typed; the refusal carries the new code `BRANCH_CREATE_FORBIDDEN`. Someone found by their full email address who doesn't work in this CMS is now added in a form the server accepts, rather than refused as out of scope. The people picker no longer offers admins, who open every branch already, and "Who has access" says who may add people as the server's rules stand.

### 0.13.0

#### Focus stays in "Show changes" after an entry-level conflict choice

<!-- changeset: conflict-entry-choice-focus -->

_First in 0.13.0._

**What changed.** After "Keep it", "Keep it deleted", "Restore entry" or "Keep your version" on a
conflict card, a status line says what happened. Focus moves to "Restore entry" while the entry
stays deleted, and otherwise to the drawer's title, instead of dropping to the page.

#### "Keep it deleted" on a conflict checks that the entry is still gone

<!-- changeset: conflict-keep-deleted-check -->

_First in 0.13.0._

**What changed.** If an entry came back after "Show changes" opened (from another tab, or a
restore whose answer was lost), "Keep it deleted" no longer clears its conflicts. The card reloads
and shows what is left to choose.

#### "Use latest version" never changes another list item

<!-- changeset: conflict-use-latest-other-item -->

_First in 0.13.0._

**What changed.** In a list whose items look alike, a save could give one item the key of an item
you had removed. That item's conflict card then offered "Use latest version", which overwrote the
look-alike, and showed it as your version. The card now shows that item as removed, and its
latest version can't be placed: change it in the form by hand, then choose "Mark resolved".

#### "Get latest changes" works in dev mode

<!-- changeset: dev-get-latest-changes -->

_First in 0.13.0._

**What changed.** In dev mode, "Get latest changes" now shows on an editing branch. The request
runs the worker's merge for that branch alone and answers before it returns, so the result and
any conflicts show at once. It brings in the local remote's base; a branch cloned from another
remote is told so and left as it is. Prod still queues the request for the CMS worker, as before.

#### A refused "Get latest changes" that is a conflict shows yellow

<!-- changeset: get-latest-refusal-colour -->

_First in 0.13.0._

**What changed.** When "Get latest changes" is refused because of the branch's state, for example
a branch in review or one busy with a save, the message now shows yellow, as other conflicts do.
Other failures stay red.

#### "Latest changes waiting" in the branch bar

<!-- changeset: latest-changes-waiting -->

_First in 0.13.0._

**What changed.** The automatic sync still skips a branch with saved but uncommitted work and
commits nothing on a timer. When the base has moved on meanwhile, the branch bar now shows "Latest
changes waiting", whose tooltip points to "Get latest changes". It clears once the branch holds the
base again.

#### Approve and Request changes pin the commit the reviewer saw — **behaviour change**

<!-- changeset: review-pins-the-commit-seen -->

_First in 0.13.0._

**What changed.** Approve and Request changes now send the commit the reviewer's page showed, and
the API refuses either one when the branch has moved since: "This branch changed since you opened
it. Review the latest changes." The editor then reloads the branch, keeping a Request changes
note for the next try. An approval records its commit, and the worker sends an approved branch
back to review when commits come in that are more than that commit with the base merged in. An editor tab opened before this
release is refused the same way until the page is reloaded.

#### A "CanopyCMS conflicts" status on pull requests — **new GitHub App permission**

<!-- changeset: conflicts-commit-status -->

_First in 0.13.0._

**What changed.** The worker sets a `CanopyCMS conflicts` commit status on each pull request's
head: it fails with the number of choices still open in the editor, and passes once none are.
Make it a required check in branch protection to stop a by-hand merge of undecided content, on a
branch the CMS opens every pull request into: other pull requests never get it.
`init-github-app` now asks for the "Commit statuses: read and write" permission, and `verify`
reports an installation without it. Until an installation has it, only the status is refused, and
System health says so.

**To adopt.** On an existing GitHub App, its owner adds "Commit statuses: read and write" in the
App's permissions on GitHub, an owner of the account it is installed on accepts the request in the
installation's settings, then `canopycms init-github-app verify` confirms it. A fine-grained token
needs "Commit statuses: read and write"; a classic token's `repo` scope already covers it. See
[Submitting for Review](README.md#submitting-for-review).

#### List items rewritten to read like one deleted item no longer conflict as a whole list

<!-- changeset: fm-list-items-rewritten-alike -->

_First in 0.13.0._

**What changed.** When one side of a merge rewrote two or more list items to read exactly like an
item it deleted, the field merge raised a conflict on the whole list. Each rewritten item now
merges as the item its key names. Where that side also copied an item it rewrote this way, the
copy now stays a new item instead of being read as the original and dropped.

#### Update branch on GitHub no longer leaves list items under keys that name other items

<!-- changeset: fm-rekey-update-branch -->

_First in 0.13.0._

**What changed.** When "Update branch" on a pull request merges the base into a branch, git keeps each list item under the key the branch's copy held, which can name another item once the base changed it. Later merges could then misread the item and undo a deletion or miss a conflict. The worker now takes such a merge in with one more commit that gives those items the keys the field merge would, and moves the branch's comment threads with them. The commit changes item keys only, so an approved branch stays approved. On GitHub it is a new push to the pull request, which dismisses approvals where the repository dismisses stale approvals.

#### "Get latest changes" reports the conflicts a merge of GitHub's commits leaves

<!-- changeset: get-latest-answer-after-github-merge -->

_First in 0.13.0._

**What changed.** When the latest changes reached a branch through its pull request on GitHub, for example after Update branch, "Get latest changes" merged them, then answered "You already have the latest changes" a cycle later, even where the merge left values for a person to choose. Where that merge holds the base, it now answers as a merge of the base does, with the conflicts to resolve, and the "Latest changes waiting" badge clears at once.

#### An item moved into a list no longer takes the identity of the copy beside it

<!-- changeset: merge-moved-in-item-keeps-identity -->

_First in 0.13.0._

**What changed.** When an editor duplicated a list item, moved the copy to another list, and later moved the original into that list above the copy, the field merge could read the original as the copy. The base's edit of the copy then landed on the original with no conflict shown, and a base deletion of the copy was reported against the wrong item. An item now takes another's identity from a look-alike key only where no item on its side holds that item's own key, and never when the key belongs to an item of another list. Such a moved-in item is also no longer merged into an alike item the other side added to that list, so neither is lost.

#### A rebased branch publishes only the commits the rebase made

<!-- changeset: rewrite-publish-rebased-tip -->

_First in 0.13.0._

**What changed.** After rebasing a branch it had already published onto the base, the worker publishes the rewritten history to the workspace's remote and GitHub. It read the branch's head for that a few steps after the rebase. If the worker had lost its lock and the editor committed saved work in that moment, that unsubmitted work was published too. The worker now publishes the commit the rebase made, and saved work committed after it stays unpublished until it is submitted.

#### An entry deleted or renamed in the editor no longer comes back when GitHub's commits are taken in

<!-- changeset: take-in-keeps-saved-deletes -->

_First in 0.13.0._

**What changed.** When a branch's copy on GitHub had commits the editor's workspace lacked, such as an Update branch or a maintainer's fix, the worker brought them in and wrote back any entry the editor had deleted, or the old path of one it had renamed, while that change was not yet submitted. The deletion was lost, or a renamed entry ended up twice. The worker now waits instead, as it already does for a saved edit to a file those commits change. An editing branch that lacks the base shows that the latest changes are waiting, and the deletion merges with GitHub's commits once it is committed, by "Get latest changes" or a submit.

#### Saved work stays off GitHub until it is submitted — **behaviour change**

<!-- changeset: unsubmitted-work-stays-unpublished -->

_First in 0.13.0._

**What changed.** When the worker brings the base branch, or commits made on GitHub, into a branch
that holds saved work its author has not submitted, the merge stays in the branch's clone: neither
the worker's own repository nor GitHub receives it until the author submits, whose push carries it.
This holds for a withdrawn branch, one sent back with "Request changes", and one whose GitHub branch
was deleted, which the worker no longer recreates with that work. Finishing an interrupted rewrite
of a published branch publishes only the rewritten history, never a commit made since.

### 0.12.1

<!-- changeset: field-merge-engine -->
<!-- changeset: fm-catch-up-main -->
<!-- changeset: fm-deleted-entry-conflict-card -->
<!-- changeset: fm-latest-changes-after-publish -->
<!-- changeset: fm-r1-stale-key-guard -->
<!-- changeset: fm-stale-first-save-keys -->
<!-- changeset: fm-trade-off-regression -->
<!-- changeset: fm-twin-stale-keys -->

#### `canopycms backfill-item-keys` writes every list item's key

<!-- changeset: backfill-item-keys -->

_First in 0.12.1._

**What changed.** A new command writes the `_key` of every object-list item and block into your content, exactly as an editor save of the unedited entry would. Until a file holds its keys, an editor's first save adds `_key` lines beside the real edit, and those lines can conflict with changes the base branch makes to the same entry meanwhile. `--check` writes nothing and exits 1 when any file needs keys. See [Keying list items](README.md#keying-list-items).

**To adopt.** Once, on a clean checkout of your base branch: run `npx canopycms backfill-item-keys`, review the files it lists as also normalised, and commit the result on its own, with nothing else in the commit. Optionally gate CI on `npx canopycms backfill-item-keys --check`.

#### A damaged conflict record holds its branch until an admin releases it

<!-- changeset: field-merge-conflict-record-hold -->

_First in 0.12.1._

**What changed.** When a branch's record of conflicting changes can't be read, the worker sets it
aside and the branch waits: Submit for review and Approve refuse, rather than going ahead as if
nothing needed a choice. Everyone sees "Needs action" in the branch bar, with Submit for review held
and the reason; an admin also gets "Release hold", whose confirm says which choices are lost. A
later merge from the base leaves the hold in place, as it can't find the lost choices again. A
record written in another format is left as it is: Submit and Approve refuse until a developer deals
with it.

#### A conflict in a list without item keys shows the latest version

<!-- changeset: field-merge-conflict-value-paths -->

_First in 0.12.1._

**What changed.** When the base edited an item in a list whose items carry no keys, the conflict
card couldn't find the latest version's value: it read as empty, and only editing by hand was
offered. The merge now records where each version holds the value, so the card shows all three
versions and "Use latest version" works there too.

#### Submit and approve wait until conflicting changes are resolved

<!-- changeset: field-merge-conflicts-api -->

_First in 0.12.1._

**What changed.** A field that a merge from the base found changed differently on both sides stays
open until someone chooses a value. Saving the entry with that choice resolves it, and an entry
that one side deleted or that can't be merged field by field is resolved by keeping, deleting,
restoring or taking the latest version. While any conflict is open, Submit for review and Approve
answer 409 and say why. The catch-all route serves the conflicts to the editor, so adopters add
nothing.

#### "Get latest changes" brings the base branch into an editing branch on request

<!-- changeset: get-latest-changes -->

_First in 0.12.1._

**What changed.** An editing branch's bar and card offer "Get latest changes" (prod). It commits
the branch's saved work locally, then asks the worker to bring the base branch in at once instead
of at its next sync. The form is read-only while the worker works, for up to two minutes, and a
toast reports the result. Withdrawing the open branch from review when it conflicts with its base gets
the latest changes too. A worker that archives a merged pull request also syncs the other branches
soon after. Dev mode runs no worker, so it doesn't offer the button.

**Deploy order.** Deploy the worker before the CMS image. An older worker fails the new
`sync-branch` task, and the request is then answered only by its next regular sync.

#### Choose what to keep when you and someone else changed the same field

<!-- changeset: field-merge-conflict-ui -->

_First in 0.12.1._

**What changed.** When the latest changes come into a branch and a value was changed both there
and on the branch, "Show changes" opens with a "Conflicts" group above the entry's changes. Each card
shows how the value read before, in the latest version and in yours, and offers "Use latest version",
"Keep your version" or "Edit". A value one side removed offers "Remove it" or "Keep it", and long text
gets one card per changed passage, with "Use both". A choice is saved with the entry. The entry
says how many fields need a choice, "Submit for review" waits until none do, and the "Get latest
changes" message counts them. Authors never see a branch name in this copy.

#### A branch in review takes in its base when no field clashes

<!-- changeset: field-merge-review-branches -->

_First in 0.12.1._

**What changed.** When GitHub reports that a submitted or approved branch's pull request conflicts
with its base, the worker now merges the base in field by field instead of holding the branch. A
submitted branch stays submitted. An approved branch returns to review, since the merge settled
what git could not and no reviewer has seen that. A field changed differently on both sides, or
anything else a person must decide, still holds the branch with "Needs action", and its author
withdraws it to choose, as before.

#### Base changes are no longer reverted when a branch takes in its base

<!-- changeset: field-merge-worker -->

_First in 0.12.1._

**What changed.** When the base branch moves and an editing branch has changed the same entry,
the worker merges the two field by field instead of keeping the branch's whole file. Edits to
different fields, list items or body paragraphs all come in, schema changes made on the base stay,
and a field changed differently on both sides keeps the author's value and is flagged on the entry,
as before. An entry renamed on one side and edited on the other merges at the new name. A branch with no
merge commit still rebases where git takes the base in cleanly and the field merge agrees; any
other takes the base in with a merge commit.

### 0.12.0

#### Undo a branch's saved changes from "Show changes"

<!-- changeset: undo-branch-changes -->

_First in 0.12.0._

**What changed.** The "Show changes" drawer can now set saved changes back to the base branch. Each changed field, list item or block has "Undo change", and the entry has "Undo all changes". An undo is an unsaved edit in the form: "Redo change" or "Discard changes" reverses it, and Save keeps it. A change the form has edited since can't be undone or redone until that edit is saved or discarded, so no edit is lost. List and block items are matched by item key, so a removed item comes back in its old place with its comment threads, and an item the branch added goes, its threads moving to the entry as a Remove does. An entry added on the branch offers "Delete entry", and one deleted on it "Restore entry", which puts the base's file back with its content id, so references and comment threads find it again. It puts the entry back in its collection's manual order, and refuses while another entry holds the URL, past the type's `maxItems`, or when the type's format has changed since. The controls follow the form's rules: disabled with the lock's reason on a branch in review, approved or otherwise read-only, and hidden without edit access. An entry type change can't be undone here, and undo leaves a moved entry where it is.

### 0.11.1

#### A comment thread you can't resolve shows Resolve disabled, with the reason

<!-- changeset: resolve-disabled-with-reason -->

_First in 0.11.1._

**What changed.** On a thread someone else started, a user outside Reviewers and Admins used to see Reply but no Resolve, with nothing to say why. Resolve now stays in place, disabled, and its tooltip explains that only the person who started the thread or a reviewer can resolve it, and suggests replying to let them know it's done. Who may resolve a thread is unchanged.

### 0.11.0

#### The preview follows the form to the field you're on

<!-- changeset: preview-follows-form -->

_First in 0.11.0._

**What changed.** Focusing a field in the form, or opening its comments, scrolls the preview to the element the page marks for that field with `fieldProps`, else to the first mark inside it, else to its nearest marked ancestor, and outlines it briefly. Nothing moves when the element already shows as much as it can, focus stays in the form, focus coming back to the same field leaves the preview where you scrolled it, and reduced motion jumps instead of scrolling. It is on by default; the preview toolbar's "Scroll the preview to the field you're on" toggle turns it off, remembered per browser like the other preview controls. The editor sends a new `canopycms:preview:reveal` message, which a page accepts only from its editor, as it does the others.

**To adopt.** Nothing for a page on `useCanopyPreview` or `withCanopyPreview` once it runs this version of `canopycms/preview`. A page on an older version ignores the message, so the preview just doesn't follow. A page that wires the bridge's hooks itself adds `usePreviewReveal({ editorOrigin })` beside `usePreviewHighlight`.

**Now deletable.** Nothing.

### 0.10.0

#### Archived branches move out of the way, with optional retention

<!-- changeset: archived-branches-list -->

_First in 0.10.0._

**What changed.** The branch list shows live branches first, newest first, then a collapsed "Archived (n)" section, with a filter box past 10 branches. A pull request closed without merging shows a "PR closed" badge, and an admin can archive that branch without recording a merge (`POST /:branch/archive`). System health gains "Delete merged archived branches older than N days". The new `archivedBranchRetentionDays` prop on `CanopyCmsService` (`CANOPYCMS_ARCHIVED_BRANCH_RETENTION_DAYS` on the worker), off by default, has the worker delete merged branches' workspaces and comments that many days after archiving. Neither way touches a GitHub branch, a branch archived without merging, or one that may hold unpublished commits.

**To adopt.** Nothing is required. To turn retention on, set `archivedBranchRetentionDays` on `CanopyCmsService` to a whole number of days and deploy the stack.

### 0.9.0

#### A `date` field for a day with no time and no zone

<!-- changeset: date-field-type -->

_First in 0.9.0._

**What changed.** A new scalar field type, `date`, holds a calendar day as a `YYYY-MM-DD` string, edited with a day picker. `datetime` stores an instant, so a day picked in one zone can read as the day before in another; a `date` is the same day everywhere. A save and a production build refuse a value that is not a real day, such as `2026-02-30` or `2026-5-1`; YAML rolls an unquoted `2026-02-30` forward first, so quote hand-written days. A hand-written unquoted `2024-05-01` in md or mdx frontmatter reads as that day in every zone, and survives a save on its own line. `list: true` is refused on a `date`; use an object list with a `date` field inside, which `itemTitleField` may name. `stampOnPublish` stays on `datetime`, and `datetime` values and checks are unchanged. Editor field errors now meet 4.5:1 contrast.

**To adopt.** Change `type: 'string'` to `type: 'date'` on a field that holds `YYYY-MM-DD`: `TypeFromEntrySchema` still gives `string`, and every `YYYY-MM-DD` value stays as it is. A production build lists any entry whose value is not a real day, such as `2026-5-1`; fix those by hand. A custom field type that was named `date` keeps its `customRenderers` entry but is now checked as a `date`, so rename it if its values differ. See [Field Types](.changeset/README.md#field-types).

**Now deletable.** A `string` field with a hand-written `YYYY-MM-DD` format check, and site code that reads a `datetime` back into a day.

### 0.8.3

#### Dev pages load for non-admin users under `defaultBranchAccess: 'deny'`

<!-- changeset: dev-active-branch-readable-under-deny -->

_First in 0.8.3._

**What changed.** In `dev` mode with `defaultBaseBranch` set, a page rendered on a git branch other than the base failed with `Forbidden: branch access denied (no_acl)` for any user outside `admins` and `reviewers`, because CanopyCMS provisions that branch's workspace itself and so nobody counted as its creator. The active branch the dev server provisions now passes branch access the way the base branch does: readable and, subject to path permissions, editable, but not submittable by a user who has no other grant. Prod and branches people create are unchanged.

#### `canopycms sync` reaches the workspace the dev server reads for a branch with a slash

<!-- changeset: sync-resolves-branch-like-dev-server -->

_First in 0.8.3._

**What changed.** `sync` resolves a branch name the way the dev server does. On a branch such as `fix/header`, `push` used to report success but write to a nested `.canopy-dev/content-branches/fix/header` that nothing reads, so the dev site never changed; it now writes to `fix-header`, the workspace the dev server serves, and `pull`, `both` and `abort` read from it. `--branch` also takes an editor branch's short name or its workspace directory name. `sync` refuses a workspace that belongs to a different branch, and a directory under `content-branches/` that is not its own git repository. Short names honour `branchNamespace` from `canopycms.config.ts`; if the config cannot be used, `sync` warns and uses the defaults.

### 0.8.2

#### The editor says when a pull request is stuck, and what to do

<!-- changeset: editor-shows-held-prs -->

_First in 0.8.2._

**What changed.** A branch could sit stuck with nothing in the editor to say why. The branch bar and the branch card now show a "Needs action" badge, with what's wrong and what this person can do about it, and System health shows the same.

- A branch in review that conflicts with its base: the line gives its author, a reviewer and anyone else their own way forward.
- A pull request retargeted to another base on GitHub that has fallen behind it or conflicts with it: update it on the pull request, or ask an admin.
- A branch force-pushed on GitHub: submit is blocked, as nothing can reach GitHub until an admin sorts it out.
- A submit that failed before its pull request step ran: the line says the pull request may not have the latest changes, and how to finish it. The failure now stays until the submit is retried or made again, where another task's success could clear it.
- A branch in review with a failed sync now says it won't update from its base until it syncs.

#### Commits made on a pull request's branch on GitHub now reach the editor

<!-- changeset: github-commits-into-clones -->

_First in 0.8.2._

**What changed.** After Update branch or a maintainer's fix on GitHub, submitting a branch that had returned to editing failed for good with a 409 saying to try again shortly. Each sync now brings those commits into the branch's workspace, so the submit goes through.

- If both sides changed a file, the editor's version is kept and the pull request lists the file.
- A commit that isn't the base catching up sends an approved branch back to review.
- A branch that has merged GitHub's commits catches up with its base by merging it rather than rebasing, so nothing it settled is undone. So does a branch whose push failed for good, whose commits GitHub never received.
- A branch force-pushed on GitHub is left alone, and nothing more is pushed for it, so a commit removed there stays removed. System health says what a developer needs to do.
- A submit or push GitHub rejects because its branch moved runs again after the next sync, unless the branch has moved on since.

**Rolling back.** Don't roll the worker back past this version once it has run. An older worker rebases editing branches, and a rebase drops the merge commits this one makes: a version kept over GitHub's is replaced by GitHub's, and the result is force-pushed to the pull request. If you have to, first merge or delete every editing branch holding a merge commit, and let the task queue drain.

#### Pull requests from the editor stay up to date with their base

<!-- changeset: keep-editor-prs-current -->

_First in 0.8.2._

**What changed.** Where a repository requires branches to be up to date before merging, a pull request from the editor no longer waits behind its base for someone to click Update branch. When GitHub reports it behind, the next sync merges the base into it.

- Each update is a new commit, so required checks run again.
- An approval in CanopyCMS stays, because the pull request's changes are the same. In our test, GitHub kept an approval through a merge of the base that left the diff unchanged, under both "dismiss stale approvals" and "require approval of the most recent push". That test used a person's push under classic branch protection, so check it against your own rules.
- A pull request that conflicts with its base stays as it is. Withdraw it from review to resolve the conflict.
- Repositories that don't require up-to-date branches see no change.

#### A branch whose submit failed can't be approved, and a merge that may miss commits is flagged

<!-- changeset: unfinished-submit-rulings -->

_First in 0.8.2._

**What changed.** Approve is disabled while a branch's last submit has failed, with the reason beside it, and the API refuses it with a 409, because what's approved may not be what the pull request holds. Request changes stays open. A submit that fails after an approval sends the branch back to review and clears the verdict from the pull request. A submit that couldn't be queued counts as failed, and says to submit again.

If a pull request merges before a submit finishes, commits from that submit may not be in the merge. Archiving now records that. System health's Overview names the branch until an admin dismisses the warning or deletes the branch, the branch shows "Needs action", and only an admin can delete it meanwhile.

### 0.8.1

#### Content reads stop re-reading and re-parsing the schema cache

<!-- changeset: schema-cache-read-once -->

_First in 0.8.1._

**What changed.** An adopter's request measured every `read()` and `readByUrlPath()` reading and parsing the branch's whole schema cache file, up to five times per page. Each process now keeps the schema it parsed and reuses it while the file is unchanged, still checking its freshness on every read. `readByUrlPath()` resolves the branch's schema once for both of the paths it tries. A build resolves the schema once per process instead of on every read. The cache file is written without indentation, under half its former size.

### 0.8.0

<!-- changeset: merge-main-0-7-1-into-int-e -->

#### New branches are created in the branch namespace, and pull request links carry their short names — **behaviour change**

<!-- changeset: branches-created-in-namespace -->

_First in 0.8.0._

**What changed.** A branch an editor creates is named with the deployment's
[branch namespace](#the-github-gateway-writes-only-its-deployments-branch-namespace--security-fix-template-first) in front of the typed name, sanitized: typing
`spring/update` creates `canopycms/prod/spring-update` by default. Its short name
(`spring-update`) is what the branch listing returns as `shortName`, what `?branch=` links in pull
request bodies carry, and what a pull request without a title is named after (`Submit
spring-update`); `?branch=` and the API's `/:branch` segment accept it or the full name. A branch
outside the namespace is reached by its full name, or only by its exact form, `~<name>`, when a
namespace branch's short name is that name. Creation refuses a short name that another branch already has (the
base, the active branch, a branch outside the namespace, an exact name the gateway protects), one equal to
an API route (`admin`, `assets`, …), one kept for settings (`canopycms-settings-…` or the settings
branch), a name typed with the namespace in front, a name the remote holds a branch inside
(`spring/draft` for `spring`), and any name while the CMS and the gateway resolve different
namespaces or the remote has a branch named after part of the namespace. The gateway refuses a push
into the namespace while GitHub has a branch named after part of it or inside the one pushed.

**To adopt.** Update any CI workflow, ruleset or script that matches the names of branches the
editor creates, for example to skip them with `branches-ignore: ['canopycms/**']`. Branches that
already exist keep their names.

#### The editor shows a branch by its short name

<!-- changeset: editor-short-branch-names -->

_First in 0.8.0._

**What changed.** For a branch in the [branch namespace](#new-branches-are-created-in-the-branch-namespace-and-pull-request-links-carry-their-short-names--behaviour-change), the
editor shows `spring` where it showed `canopycms/prod/spring`: on the branch pill, the Branches
drawer, the Submit for review, Withdraw, Approve, Request changes and Delete dialogs, the comments
panel and the toasts. The editor's `?branch=` carries the short name too, as do the preview and its
page link; an old link with the full name still opens the branch, and the editor shortens it. A
branch outside the namespace, or nested deeper in it, is shown and linked by its full name, except
that one named like a namespace branch's short name is linked as `~<name>` (`%7E<name>` in the
address bar), its exact form, which only those links show; System health keeps the full ref and
workspace directory. The editor's API requests name a listed branch by its exact form, an internal
detail: `~` and the full name, each `/` as `~` (`/~canopycms~prod~spring/entries`). Git allows no
`~` in a branch name, so the form reaches the branch shown even when another answers to its short
name. Drafts saved in a browser stay with the branch, whichever name opened it.

The New branch field says "Will be named …" only when sanitizing changed what was typed, and shows
why a name is refused under the field, where it used to toast. A name with no letter
(a–z) or digit, such as `_`, is now refused. The "still being set up" answer a create or
open can get names the branch by its short name, not its workspace directory.

**To adopt.** Nothing. A script that reads the editor's `?branch=` gets the short name; the API
accepts it and the full name alike.

#### Pull request bodies show the CanopyCMS review state

<!-- changeset: pr-body-review-state -->

_First in 0.8.0._

**What changed.** The pull request body now shows whether a reviewer approved the branch or requested changes in CanopyCMS, and who, since an approval in CanopyCMS is not a GitHub review. It says "Not yet reviewed" until a reviewer acts, is updated when one does, and starts fresh when the branch is submitted or withdrawn.

#### `legacyBranches` keeps branches from outside the namespace publishing, and System health names any that cannot — **template first**

<!-- changeset: legacy-branches-and-unpublishable-warning -->

_First in 0.8.0._

**What changed.** `CanopyCmsService` takes `legacyBranches`: exact names of branches outside
[the gateway's namespace](#the-github-gateway-writes-only-its-deployments-branch-namespace--security-fix-template-first) that editors are still working on, which
the GitHub gateway may still write. It writes them, comma-separated, to the gateway's
`CANOPYCMS_LEGACY_BRANCHES`, and refuses at synth any list the gateway would refuse at boot,
such as an entry holding `*` or a comma, inside the resolved namespace, a branch the namespace
sits under, or repeated. Each git sync, the worker checks every editor branch against the
gateway's policy, and System health lists by full name the ones it would refuse to publish, with
what to do. The gateway now returns a pull request's body only when it would update that pull
request: its head is in the namespace or on `legacyBranches`, not protected, and in this
repository. For any other pull request it returns the merge state alone. So a legacy branch's
pull request keeps its comment and review blocks current, as a namespace branch's does.

**To adopt.** Before deploying, open the editor's branch list and pass every open branch whose
name is outside the namespace as `legacyBranches`; a hand install sets `CANOPYCMS_LEGACY_BRANCHES`
in `gateway.env` instead. After the deploy, System health names any you missed. Remove an entry
once its branch is merged or deleted.

#### The Content panel lists what a branch changes — **behaviour change**

<!-- changeset: content-panel-changed-filter -->

_First in 0.8.0._

**What changed.** The Content panel's filter now offers All, Unsaved and Changed. Unsaved is the
filter that used to be called Changed: entries with edits not yet saved. Changed lists the entries
that differ from the base branch, marked New, Edited or Moved, with deleted entries beneath the
tree, so a reviewer can see what a submitted branch changes without leaving the editor. It reads
the new `GET /:branch/changes` endpoint, which the catch-all API route already serves.

#### Show changes on a changed entry

<!-- changeset: entry-show-changes -->

_First in 0.8.0._

**What changed.** Reviewers and editors can open "Show changes" on a changed entry to see each
changed field's old and new values against the base branch, with text differences highlighted.
It opens from the entry header, and from each entry the Content panel's Changed filter lists as
deleted. It reads the new `GET /:branch/changes/...entryPath` endpoint, which the catch-all API
route already serves.

#### The GitHub gateway writes only its deployment's branch namespace — **security fix, template first**

<!-- changeset: gateway-branch-namespace -->

_First in 0.8.0._

**What changed.** The GitHub gateway now pushes, force-pushes, deletes and opens pull requests only
for branches in its namespace and the exact names in a new legacy list. The namespace is a template
ending with `/`, where `{deployment}` stands for the deployment name: `canopycms/{deployment}/` by
default, so `canopycms/prod/`. It is set by `CanopyCmsService`'s new `branchNamespace` prop (or
`CANOPYCMS_BRANCH_NAMESPACE`, then `branchNamespace` in `canopycms.config.ts`), and the gateway
reads it from its own environment only. Of the settings branches it pushes only this deployment's
own, as before: no lease, deletion or pull request. It updates, closes or drafts a pull request only
after GitHub shows that its head is such a branch of this repository, so a compromised CMS Lambda
cannot aim it elsewhere. System health says when the CMS and gateway resolve different namespaces.

**To adopt.** Deploy the stack template first: it now writes `CANOPYCMS_DEPLOYMENT_NAME`,
`CANOPYCMS_SETTINGS_BRANCH` and `CANOPYCMS_BRANCH_NAMESPACE`, which the gateway now reads, to
`gateway.env` too (a hand install adds them, as `gateway.env.example` shows). The bundle needs
worker contract 3, which an older template's roll gate refuses. Roll the worker bundle
(`canopycms-cdk`) with or before the CMS image, which creates no branch until the worker reports its
namespace. Stacks sharing a repository keep `{deployment}` in one template. Then list every open
branch outside the namespace, as [`legacyBranches`](#legacybranches-keeps-branches-from-outside-the-namespace-publishing-and-system-health-names-any-that-cannot--template-first)
describes. Until listed, a branch's publishes, pull request updates and deletion fail permanently,
naming the list. A rolled-back worker can rename namespace branches, breaking their links and open
editors; this release's worker restores them on its next sync. Submit none while rolled back: that
pushes the branch under its directory name, without its earlier commits, which this release
publishes only if `legacyBranches` lists it.

### 0.7.1

<!-- changeset: worker-platform-ci -->

#### An alarm for a running worker whose git syncs all fail

<!-- changeset: worker-sync-failing-alarm -->

_First in 0.7.1._

**What changed.** The worker-down alarm counts the line every git-sync cycle logs as it starts, so a running worker whose every sync failed stayed green. The worker now also logs `Git sync complete` when a cycle runs to its end. With `alarmTopic` set, `CanopyCmsService` adds `workerSyncFailingAlarm`, which notifies the topic, and again on recovery, when cycles keep starting and none completes for an hour. A GitHub outage is the usual cause, and the alarm's description says to check GitHub's status first.

**To adopt.** Nothing, in the default asset mode. With `workerCode: { source: 'parameter' }`, roll the bundle within the hour of deploying the template: an older bundle never logs `Git sync complete`, so the alarm fires until it rolls.

### 0.7.0

<!-- changeset: playwright-1-64-ubuntu-26-04 -->

#### The editor opens on the deployment's own default branch — **breaking (client config)**

<!-- changeset: editor-starts-on-server-branch -->

_First in 0.7.0._

**What changed.** `/edit` with no `?branch=` now opens on the branch the server names as its
default: `defaultActiveBranch`, else the base branch, as that deployment resolves them. Before,
it opened on the branch the config evaluated in the browser named. In the browser a value read
from an environment variable falls back to its literal, so a deployment whose base differs from
that literal opened on the wrong branch. `config.client()` and `CanopyClientConfig` no longer
carry `defaultBaseBranch` or `defaultActiveBranch`, and `CanopyEditor` without a `branchName`
starts branchless and adopts the server's default, as `CanopyEditorPage` does. If the branch
list fails to load, both panes say so and the form offers Retry.

**To adopt.** Nothing, unless your code reads `config.client().defaultBaseBranch` or
`.defaultActiveBranch`. Read the branch from the server config instead (`config.server`, on the
server), or from the branches API's `defaultBranch` in the browser. To open the editor on a
particular branch, link to `/edit?branch=<name>`.

**Now deletable.** A `NEXT_PUBLIC_` copy of the base-branch variable, or an `/edit` link that adds
`?branch=` only to work around the editor opening on the wrong branch.

#### Pull request bodies show the editor's open comments

<!-- changeset: pr-body-comment-state -->

_First in 0.7.0._

**What changed.** The pull request a submit opens now lists the branch's unresolved editor comment threads: where each one is, the first line of its first comment (80 characters at most) and a link to it in the editor. Once every thread is resolved, it says so. The list is updated whenever a comment is added, replied to or resolved, as well as on submit. Comment excerpts are visible to everyone who can read the pull request, which on a public repository means everyone. Open threads do not block the merge or keep the pull request in draft. A pull request opened before this release shows no list until its branch is next submitted.

**To adopt.** Nothing, if your deploy replaces the worker along with the CMS, as `cdk deploy` of the canopycms-cdk stack does with the default `workerCode`. A worker on an earlier release fails each update of the list and marks the branch's sync failed until a later task succeeds, so a pipeline that leaves the worker behind must roll it no later than the CMS: see [Rolling the worker from CI](docs/deploying-to-aws.md#rolling-the-worker-from-ci).

#### Pull request bodies link back to the editor

<!-- changeset: pr-body-editor-links -->

_First in 0.7.0._

**What changed.** The pull request a submit opens links to the branch in the editor, and each changed entry to that entry. A notice tells reviewers that comments on the pull request do not reach the editor, so the author will not see them. The links use the editor's URL from the submit, accepted only when its host is the one the request was addressed to (`X-Forwarded-Host`, else `Host`), which holds behind `canopycms-cdk`'s CloudFront distribution as it stands.

**To adopt.** Nothing, unless a proxy in front of the CMS sets neither header to the editor's public host: then set `editorUrl` in your Canopy config to the editor page's URL, e.g. `editorUrl: 'https://cms.example.org/edit'`. See [the config reference](README.md#definecanopyconfig-options).

#### CloudFront origin read timeout accepted up to 120 s; the editor waits 135 s

<!-- changeset: cdk-origin-read-timeout-120 -->

_First in 0.7.0._

**What changed.** `CanopyCmsDistribution` and `attachTo` accepted an origin read timeout of at most 60 s, but CloudFront's default quota for "Response timeout per origin" is 120 s. Both now accept up to 120 s and refuse more at synth, with an error that names the quota. A raised quota does not lift the limit, because the editor's request deadline is set just above it: the standard deadline is now 135 s and a branch create's is 150 s, so a standard request that never answers shows its timeout message after 135 s rather than 75 s. Long requests, such as submit, admin scans and an upload the CMS proxies, still wait 180 s.

**To adopt.** Nothing is required; the default Lambda timeout is still 60 s. To allow slower requests, pass `timeout: Duration.seconds(120)` (at most) to `CanopyCmsService` and `originReadTimeout: cmsService.timeout` to `CanopyCmsDistribution`.

#### Approve and Request changes in the editor

<!-- changeset: review-approve-request-changes -->

_First in 0.7.0._

**What changed.** Reviewers and admins can now Approve a submitted branch, and Request changes with an optional note, from the top bar and the branch card. The branch's creator never gets them, and a reviewer on the branch's access list finds them only in the branch card's menu. Approve is a CanopyCMS status and does not approve the pull request on GitHub, which stays open for someone with access to merge. Request changes also works on an approved branch. It converts the pull request to a draft, and its note is saved as a comment on the branch.

#### Markdown typed in "Edit source" saves in Prettier's markers

<!-- changeset: source-mode-markdown-export-style -->

_First in 0.7.0._

**What changed.** A markdown body typed in a markdown field's "Edit source" mode used to be written as typed, so `*italic*` and `*` bullets failed a required `prettier --check`. A save now restyles every new or edited block in place to Prettier's style: `-` bullets, `_` emphasis, `**` strong, `---` rules, `#` headings, backtick fences, padded tables, and one blank line between blocks. This applies whichever editor mode produced the block, and to a new entry's body. Only markers and whitespace change, plus an escaped `_` between two letters, which Prettier also unescapes. Text, links, entities and other escapes stay as typed. Untouched blocks keep their bytes, and a block is restyled only if it still means exactly what was typed. Cases Prettier still flags are listed in [#1116](https://github.com/safeinsights/canopycms/issues/1116).

#### Fix the App links `init-github-app create` prints for an organisation

<!-- changeset: init-github-app-org-links -->

_First in 0.7.0._

**What changed.** For an organisation-owned repository, `canopycms init-github-app create` printed App settings and install links under `github.com/settings/apps/…`, which 404 for an organisation's App. It now prints the `github.com/organizations/<owner>/settings/apps/…` form; user-owned repositories are unchanged. The command's output is also laid out for scanning, with bold headings, a permissions list, green ticks for progress and red crosses for failures, and is plain text on a stream that is piped (unless `FORCE_COLOR` turns colour on) or when `NO_COLOR` is set.

#### Faster first request to a new editor deployment

<!-- changeset: settings-workspace-first-clone -->

_First in 0.7.0._

**What changed.** A new deployment's first request builds the settings workspace without
writing the base branch's files into it, so it no longer spends an EFS write and a delete on
every file of the site, and cold starts arriving together share that one build. If the process building it dies, the others
build their own after waiting at most 15 seconds. The `provision dir=settings` log line gives the
time each step took.

#### Live preview shows a list reference's picks on load

<!-- changeset: preview-list-reference-targets -->

_First in 0.7.0._

**What changed.** The editor loads an entry with its references resolved, so a `list: true`
reference arrives as its targets. Live preview used to hand the view `null` for each of them until
the list was edited; it now passes each loaded target through, as it already did for a single
reference.

#### The worker keeps syncing past one corrupt branch on git 2.56 and later

<!-- changeset: worker-fetch-past-a-corrupt-branch -->

_First in 0.7.0._

**What changed.** From git 2.56, `git bundle unbundle` fails when any branch in `remote.git` has a
corrupt object in its history. Because the worker used it for every GitHub fetch, one torn
object on the shared filesystem would have failed every sync cycle until an operator repaired the
repository. The worker now checks that each prerequisite of the bundle is a commit and indexes
the pack itself, so the sync skips only the damaged branch, as it did on git 2.55. Three kinds of
damage still stop every fetch, as they did on 2.55: a corrupt object in `remote.git` that the
incoming pack also carries, a prerequisite whose object header is torn, and a corrupt commit in
a branch's first-parent history, which the fetch walks to tell GitHub what `remote.git` already
has before the first fetch has written its tracking refs
([#1104](https://github.com/safeinsights/canopycms/issues/1104)).

### 0.6.0

#### Clerk organizations-as-groups is a deployment setting, and survives a Clerk instance without Organizations — **behaviour change**

<!-- changeset: clerk-orgs-as-groups -->

_First in 0.6.0._

**What changed.** `CanopyCmsService` takes `clerkOrganizationsAsGroups` (default `true`, unchanged), which the worker honours; in a deployment it, not the plugin's `useOrganizationsAsGroups`, decides the groups. When Clerk refuses the organization list with a 403 (Organizations disabled), the refresh now writes users with no groups and logs a warning, instead of failing whole; any other failure still keeps the last snapshot. Memberships are fetched instance-wide rather than per user. The scaffolds write `false` explicitly: `useOrganizationsAsGroups` in `canopycms init`'s `canopy.ts`, and `clerkOrganizationsAsGroups` in `canopycms init-deploy aws`'s CDK stack.

**To adopt.** On a Clerk instance without Organizations, set `clerkOrganizationsAsGroups: false` on `CanopyCmsService` and `useOrganizationsAsGroups: false` in `createClerkAuthPlugin`. See [Deploying to AWS](docs/deploying-to-aws.md).

### 0.5.0

#### Reorderable list references, and `maxItems` on list fields — **behaviour change: a build fails on a list over its cap**

<!-- changeset: reference-list-reorder-and-max-items -->

_First in 0.5.0._

**What changed.** A `type: 'reference', list: true` field now edits as rows in stored order, like an `object` list: drag a row or use its "…" menu to move or remove it, open a row to swap its entry in place, and pick from Add under the rows to append. Neither control offers an entry the list already holds. Any `list: true` field, and any `block` field, takes `maxItems`. The editor stops adding at the cap and says why, a save over it is refused, and a production build fails on an entry over it, naming the entry, field, count and cap. Adding `maxItems` to a list that already holds more therefore fails the build until an editor removes the extra items. `maxItems` on a field that holds no items is refused when the entry schema registry is created.

**To adopt.** Set `maxItems: 3` on the list field in its entry schema. See [Field Types](README.md#field-types).

#### SEO field location moves into config; reference pickers mark hidden entries and take a sort order — **breaking: `createNextCanopyContext({ seo })` and `AIContentConfig.seo` are removed**

<!-- changeset: seo-config-hidden-picks-option-sort -->

_First in 0.5.0._

**What changed.** `defineCanopyConfig` takes `seo: { group?, fields? }`, the one place every surface reads an entry's `noindex` flag: the sitemap and `entryToMetadata` that `createNextCanopyContext` returns, AI content and the editor's reference picker. A per-call `seo`/`group`/`fields` still overrides it. The free `generateContentSitemap` takes `seo` as an argument and refuses to run without it when the config sets one; `createNextCanopyContext` and the AI content config refuse a leftover `seo`. A reference picker now badges an entry hidden from search as "Hidden from search", and picking one adds a note naming the setting on that entry's form, since a page listing only indexed entries won't show it. A reference field takes `optionSort`: `'label'` (the default), `'collection'`, or `{ field, direction }`. Point `field` at an ISO date, since strings compare as text.

**To adopt.** Move `seo` from `createNextCanopyContext({ seo })` and from `defineAIContentConfig({ seo })` into `defineCanopyConfig({ seo })`. See [Sitemap and SEO Metadata](README.md#sitemap-and-seo-metadata) and [How References Work in the Editor](README.md#how-references-work-in-the-editor).

**Now deletable.** A shared `seo` constant passed separately to the Next context and the AI content config.

### 0.4.0

#### Link-only references to json/yaml entries leave out the body — **behaviour change (resolved data and types)**

<!-- changeset: link-only-references-omit-data-body -->

_First in 0.4.0._

**What changed.** A reference field without `includeBody: true` now resolves a json or yaml
target without that target's `isBody` field, as it already resolved an md/mdx target without its
body. A long body is no longer copied into every entry that merely links to it. A field that is
only named `body`, with no `isBody`, is ordinary data and still resolves. The live-preview resolve
endpoint and the AI export's `referenceLink` target follow the same rule, and `referenceLink`
now receives a json/yaml target's `isBody` field as `context.body`. Live preview resolves every
reference link-only, so an `includeBody: true` reference to a json/yaml target now previews
without its body, as one to an md/mdx target already did.

With `resolvedSchema`, the target's `isBody` field is now optional in the resolved type unless
the reference sets `includeBody: true`. This applies to md/mdx targets too, which already
resolved without it.

**To adopt.** Where a reference renders its target's prose, set `includeBody: true` on that
reference field. Code that reads the body from a link-only reference's resolved type now sees
`string | undefined`; either set `includeBody: true` or handle the missing value. See
[Resolving References in a Listing](README.md#resolving-references-in-a-listing).

### 0.3.3

#### Bare URLs in a markdown body survive a save

<!-- changeset: bare-urls-keep-their-text -->

_First in 0.3.3._

**What changed.** The rich-text editor reads a bare URL (`www.example.org`, `https://example.org`
or an email address) as GFM does. Opening an entry no longer marks it modified, and saving a
frontmatter change keeps the body byte for byte. Before, every bare URL was rewritten as an
explicit link, and a sentence's period went into the href (`[www.example.org.](https://www.example.org.)`).
A URL typed in the editor is saved with the trailing punctuation GFM leaves out of a link
(`.`, `,`, `:`, `;`, `!`, `?`, `*`, `_`, `~`, an unbalanced `)`) outside it. Editing a bare URL's
text updates its href; a bare URL given a label keeps its link.

### 0.3.2

#### The content panel's header lines up with the entry header

<!-- changeset: shell-header-heights -->

_First in 0.3.2._

**What changed.** The content panel's header and the entry header beside it now share one fixed
height, so their bottom borders line up whatever the height of the controls inside each.

### 0.3.1

#### The branch list shows exactly the branches you can open

<!-- changeset: branch-list-follows-access-check -->

_First in 0.3.1._

**What changed.** The branch list now includes a branch only when branch access grants it, so
the two can no longer disagree. Under `defaultBranchAccess: 'allow'`, a colleague's branch with
no ACL now appears in your list, and opening it no longer shows "Not available · read-only" with
Save locked while its content loads. A branch whose explicit ACL leaves out its own creator no
longer appears in that creator's list, matching the access check that already refused them.

### 0.3.0

#### The branch bar's tooltips open beside their controls

<!-- changeset: bar-tooltips-beside-controls -->

_First in 0.3.0._

**What changed.** The tooltips on the bar's unsaved count, Save all and the branch-actions caret
no longer open a fixed distance below the bar, where a bar wrapped to several rows put them over
the entry's Save and breadcrumb, and a one-row bar over the preview toolbar. The unsaved count's
and the caret's open at their control. Save all's opens to its left, in the bar's free middle,
and below it when the left edge has no room. The unsaved count's tooltip now reads "Show unsaved
entries in the content panel".

#### The top bar becomes the branch bar — **behaviour change**

<!-- changeset: branch-bar-layout -->

_First in 0.3.0._

**What changed.** The branch pill moves to the start of the top bar, and its menu opens from
there. The actions on the branch sit at the bar's other end: the warning that drafts could not
be stored on this device, then Save all, then Submit for review or Withdraw from review. Below
the `md` breakpoint, on a branch you can edit, Save all and the review action share one split
button: Save all is the button, and its caret holds Submit or Withdraw. A branch with no review
action draws no caret. The confirm dialog returns focus to the review action, and focus follows
that action when a submit or withdraw moves it between the caret and a button of its own.

#### The branch bar states a locked branch's status, replacing the lock banner — **breaking (operatingStrategy().supportsStatusBadge removed) / behaviour change**

<!-- changeset: branch-bar-status -->

_First in 0.3.0._

**What changed.** The banner under the top bar is gone. A branch's lasting state now shows
once, beside the branch pill, at every width: "Loading branch…", "Protected · read-only", "In
review · read-only", "Approved · read-only", "Archived · read-only", "Details unavailable ·
read-only" when branch details failed to load, "Not available · read-only" when the branch list
has no such branch for you, or "Protected" for a protected branch that still takes edits. Screen
readers hear the status with its reason when a lock arrives. The pill no longer carries a status
badge, and on a phone it shows the branch name, truncated, with the full name heading its menu.
The bar offers the way forward: New branch…, which opens Branches on its new-branch form, on the
protected base branch; Withdraw from review on a branch in review; Refresh branch when details
failed to load; and Switch branch… otherwise. Below the `md` breakpoint a locked branch has no
Save all: its way forward leads, with Submit or Withdraw in its caret unless Withdraw is that way.
Someone who may not withdraw gets Switch branch…, with the blocked Withdraw and its reason in the
caret. The status badge's feature flag goes with the pill's badge: `supportsStatusBadge()` is
removed from `ClientSafeStrategy`, so the strategy that `operatingStrategy(mode)` returns from
`canopycms/server` no longer has it.

**To adopt.** Where you call `operatingStrategy(mode).supportsStatusBadge()`, drop the call. It
is a type error, or a `TypeError` at run time without type checking. The editor shows the status
itself now.

#### The content panel lists unsaved entries under a Changed filter, replacing the pill's list — **behaviour change**

<!-- changeset: changed-filter -->

_First in 0.3.0._

**What changed.** The branch pill's menu no longer lists the unsaved entries. It keeps Switch
branch…, Refresh branch and Discard all changes. The unsaved count leaves the pill, and Save all
no longer carries it: "N unsaved" beside the branch's status opens the content panel filtered to
Changed, with any search cleared, in the overlay on a narrow window. The panel's All / Changed
choice lists only entries with unsaved changes, under the collections that hold them, and
combines with the search field. Enter opens the first one. Changed says when nothing is unsaved,
when no unsaved entry matches the search, when some entries are still being listed, and when the
entry list failed to load; an unsaved entry outside the content tree is offered beneath it.
Finding an entry with Mod+P, or switching branch, goes back to All. The entry menu gains "Show
in content panel": it opens the panel on All, with the search cleared, and focuses the entry's
row.

#### Save moves into a header over the open entry, and Save all becomes its own button — **behaviour change**

<!-- changeset: entry-header-save -->

_First in 0.3.0._

**What changed.** A header above the preview and form holds the open entry's breadcrumb, entry
menu, unsaved dot, "Read-only" chip and Save. It stays in view while the preview is maximized,
and with no entry open Save stays there, blocked, saying to open one; while entries load, the
crumb is a placeholder. "Save all" leaves Save's
menu for a button of its own in the top bar, showing the unsaved count and then its progress,
and waits while any entry is saving. Save waits while Save all runs, and says why. The warning
that drafts could not be stored on this device now shows whenever anything on the branch is
unsaved, not only the open entry.

#### EntryNavigator's `revealCollection` prop is replaced by `reveal` — **breaking (EntryNavigator props)**

<!-- changeset: entry-navigator-props -->

_First in 0.3.0._

**What changed.** `EntryNavigatorProps` loses `revealCollection` and gains `reveal`, a
`ContentPanelReveal` (a new export of `canopycms/client`). `EntryNavItem` gains an optional
`route`. The other additions are all optional: `onChangedOnlyChange`, `changedOnly`,
`unsavedCount`, `unsavedEntries`, `entryListFailed`, `branchNotAvailable`, `onSwitchBranch`,
`onFilterEnter`, `onFilterEscape`, `onRowMenuOpen`, `filterRef` and `filterShortcut`. No prop
became required, and the editor's own use of the navigator needs no change. Only code that
renders `EntryNavigator` directly is affected.

**To adopt.** Where you pass `revealCollection={{ path, seq }}`, pass
`reveal={{ kind: 'collection', path, seq }}` instead. `reveal` also takes
`{ kind: 'entry', path, seq }` for an entry's row and `{ kind: 'changed', seq }` to clear the
query for the Changed filter. `onRevealed` is unchanged. A `reveal` of kind `collection` or
`entry` calls `onChangedOnlyChange(false)`, so a controlled `changedOnly` returns to All.

#### A branch you can't open says so everywhere, and locked drafts say why they wait

<!-- changeset: no-access-branch-and-locked-drafts -->

_First in 0.3.0._

**What changed.** On a branch the branch list doesn't include for you ("Not available ·
read-only" in the bar), once its content fails to load, the content panel and the form pane say
"You don't have access to this branch, or it no longer exists." and offer Switch branch…, which
opens Branches; the preview pane says the same. They used to read "No content" and "Select an
item to start editing." No failed load is toasted on that branch. On any other branch, a failed
content load keeps its "Could not load content" toast with Retry, now in plain words, with any
diagnostic behind a "Details" disclosure. On a locked branch, the bar's "N unsaved" tooltip says
the edits are in this browser and what lets them be saved: "Withdraw to save them." in review or
approved, for someone who may withdraw; a pointer to "Refresh branch" when details failed to
load; and, on a protected or archived branch, that they can only be discarded.

#### One search: Mod+P opens the content panel's "Find entries" field, and the quick-open dialog is gone — **behaviour change**

<!-- changeset: one-entry-search -->

_First in 0.3.0._

**What changed.** Finding an entry has one place, the content panel's field, now called "Find
entries" and showing its shortcut (⌘P on macOS, Ctrl+P elsewhere). Mod+P focuses it from
anywhere, a form field included; pressed in the field, it selects the text. With the docked panel
closed, Mod+P opens it only until Enter opens the first match, Escape is pressed in the empty
field, or focus moves elsewhere; opening a row's menu or pressing Content keeps it open. That
Enter moves focus to the opened entry's first field. The quick-open dialog, the panel's
magnifier button and the rail's Open entry button are removed; the Content button's tooltip names
the shortcut. Each tree row's second line now shows the entry's route after its type, as in
"Landing page · /contact" (the type alone when the entry has no page), in full on hover or focus
when it is cut off.

##### Added in 0.3.0

<!-- changeset: one-entry-search-focus-polish -->

**What changed.** The form pane, when it takes focus after Enter opens an entry with no fields, draws the
editor's focus ring inside its edges, above the form's sticky header. On keyboard focus, a tree
row's cut-off line shows in full after a short delay, below the row (above it when
there is no room), never over the row's title, and Escape hides it. The field's shortcut hint takes
the placeholder's colour, and its clear buttons read "Clear search".

#### The rail drops its Branches button and moves the layout toggle up — **behaviour change**

<!-- changeset: rail-polish -->

_First in 0.3.0._

**What changed.** The activity rail now runs Content, Comments and Media, then a divider, then the
layout toggle; Settings and Account stay at the bottom. Arrow keys move across the divider without
stopping on it. Content shows an unsaved dot while its panel is closed, and its name says how many
entries are unsaved ("Content, 3 unsaved"). The Branches button is gone: the branch pill's Switch
branch… opens the Branches drawer.

### 0.2.0

#### Removing a file from the media library hides it, and an admin can restore it — **breaking (assets.delete, AssetStore) / behaviour change; template first**

<!-- changeset: ef-g-media -->

_First in int.119._

**What changed.** "Remove from library" no longer deletes the file's metadata, so every image
size and crop keeps working wherever the file is used, including `materialize-assets`. It writes
a marker under the new `asset-hidden/` prefix instead. Admins can turn on "Show removed files" in
the media library and restore a file, and uploading the same file again restores it too.

**To adopt.**

- `assets.delete` and `DELETE /assets` are removed (`DELETE /assets` answers 410); use
  `assets.hide` / `POST /assets/hide` and `assets.restore` / `POST /assets/restore`.
- A custom `AssetStore` drops `deleteMeta` and must implement `hideAsset` and `unhideAsset`; a
  custom `AssetPrefixes` must set `hidden`.
- `AssetSupport.grantUploadAccess()` and `CanopyCmsService`'s `assetBucket` grant `s3:PutObject`
  and `s3:DeleteObject` on `asset-hidden/*` and no longer grant delete on `asset-meta/*`. If you
  write the CMS role's bucket policy yourself, do the same (no `s3:GetObject` is needed), and if
  it scopes `s3:ListBucket` by prefix, include `asset-hidden/`.
- Deploy those grants before CI rolls this release's CMS image: the stack template, built with
  this release's `canopycms-cdk`, and your own bucket policy if you write one. On the old grants,
  removing a file is denied, and a policy that scopes `s3:ListBucket` by prefix without
  `asset-hidden/` fails every media library page. Between the deploy and the image roll,
  removing a file is denied too.
- Files removed before this release lost their metadata. Uploading the same bytes again recreates
  it, recorded under the re-uploader's name.

#### Stacked layout docks the content panel beside the form

<!-- changeset: ef-a-shell -->

_First in int.119._

**What changed.** In a wide window the content panel docks beside the form row in the stacked layout too, keeping the preview full width; in a narrow window it slides in over the form, unless the user prefers reduced motion. Both pane dividers share one width, and a branch banner has a line beneath it.

#### The editor opens the home page and names single-entry types by their type — **behaviour change**

<!-- changeset: ef-b-identity -->

_First in int.119._

**What changed.** With no entry in the URL, the editor opens the entry routed at `/`, else the first with a preview. An entry type limited to one entry (`maxItems: 1`) with a label is named by that label, though entry links and search still use its title. Content tree rows show the type on a second line, quick open shows type and route, "Rename…" is "Change URL…" ("Change slug…" for an entry with no page), and the "All content" crumb, the form header's title and the rail's site button are gone.

#### Compact drawer headers, jumpable comment headings and a steadier owner chip

<!-- changeset: ef-c-drawers -->

_First in int.119._

**What changed.** The Branches, Comments, Media and staged-changes drawers take the content panel's compact header with no subtitle. In the Comments drawer, each thread's heading is the one control that jumps to it. The Branches drawer no longer offers "New branch comment" or "+ New", since new branch comments start in the Comments drawer. A person's chip keeps its avatar and a long name on one line.

#### An object's Clear moves into its "…" menu, with an inline Undo

<!-- changeset: ef-d-clear -->

_First in int.119._

**What changed.** An optional object's Clear is now an item in a "…" menu on its label row, named
for the object ("Clear "SEO""). After a clear, the label row offers "Undo clear" in the menu's
place, with focus on it, until it can no longer put the object back where it was (the object was
filled in again, or the item holding it moved or went), another entry or branch opens, or the entry
is saved or its draft discarded. It has no timer, and Clear no longer raises a toast; list item and block removals keep
theirs. Their Undo, and the inline one, now survive edits to other items in an enclosing list.

**To adopt.** A UI test that clicked an object's "Clear" button now opens the object's
"Actions for …" menu and chooses the "Clear" item, then finds "Undo clear" in the label row instead of a toast.

#### The top bar shows one unsaved mark and a status only when it matters — **behaviour change**

<!-- changeset: ef-f-topbar -->

_First in int.119._

**What changed.** The branch pill's unsaved count is the same dot as the entry's, with a number, in the brand colour the content tree also uses. "Unsaved · kept on this device" moved into Save's tooltip and description; the bar shows it only as a warning when drafts could not be stored. The pill drops the default "Editing" status and shows In review, Approved, Archived or Protected. The "Read-only" chip no longer repeats a branch-wide lock the banner already explains; it stays for an entry read-only for its own reason.

#### Previews can show the site header and footer, and the preview stays put between entries

<!-- changeset: ef-e-preview -->

_First in int.119._

**What changed.** `createPreviewPage` takes an optional `layout`, a server component that wraps every view and receives `{ children, chrome }`. Given one, the preview toolbar offers a "Show site header and footer" toggle, remembered per device, which adds `?chrome=1` to the preview's URL and sets `chrome`. Without the toggle on, `chrome` is `false`. A page that never connects with them, such as one whose layout throws, is shown without them, and the toggle says so. Switching entries keeps the preview pane and its toolbar in place: the last page stays, dimmed, until the next entry's data arrives.

**To adopt.** Pass the component your public pages use for their header and footer:

```tsx
export default createPreviewPage({
  layout: ({ children, chrome }) =>
    chrome ? <SiteChrome>{children}</SiteChrome> : <main>{children}</main>,
  views: { post: PostPreview },
})
```

A preview page built on `useCanopyPreview` alone can pass `siteChrome: true` when it renders the header and footer for `?chrome=1`.

#### Media-library thumbnails are stored at upload and cached by the browser — **breaking (AssetStore.presignPublicObjectRead) / behaviour change**

<!-- changeset: editor-thumbnails-cached -->

_First in int.121._

**What changed.** Finalizing a raster upload also stores the three widths the editor shows it at (`assets/t/w=80`, `w=160`, `w=320`), so the media library's first view reads stored objects instead of transforming in the request. Uploading a file that already exists stores any of those widths it lacks. Animated images are skipped; their first view transforms them as before. This adds roughly 0.1 s to a typical photo's upload; a failure is logged and never fails the upload. On S3, the authenticated asset route's redirect to a presigned URL is now `private, max-age` until the end of the hour rather than `no-store`, and the URL stays the same for that hour, so reopening the media library fetches no thumbnails. A cached redirect can outlive a sign-out by at most that hour; it points only at a public-prefix object under an unguessable key. A streamed object stored without a `Cache-Control` is now sent as `private, max-age=31536000, immutable`, since every public-prefix key is content-addressed.

**To adopt.** Only a custom `AssetStore` that implements `presignPublicObjectRead` changes: it returns `PresignedRead` (`{ url, maxAgeSeconds }`, from `canopycms/server`) or `null`, instead of a URL string. `maxAgeSeconds` is how long a browser may reuse that URL; return `0` to keep the old `no-store` behaviour.

#### Image fields are bordered cards, and Crop explains itself and works without `aspect`

<!-- changeset: image-field-cards -->

_First in int.121._

**What changed.** An image field is now a bordered card: the label row holds Replace, Crop and Remove, so each action sits with its image, and the thumbnail and alt text sit inside. Crop stays visible when it can't apply and says why on hover, focus and touch: a file outside the media library, or an SVG. A read-only form omits it. A field without `aspect` no longer hides Crop: a pick isn't cropped, and Crop afterwards is a free-form rectangle of any shape. A field with `aspect` still crops on pick, locked to that shape; a picked SVG now commits without a crop step. Applying a crop that covers the whole frame stores no crop, which is also how to take one off. The crop step uses `react-image-crop` (ISC) in place of `react-easy-crop`, so it has no zoom slider: resize the box instead. A field's label row now wraps its actions under the label on a narrow form, instead of squeezing the label. The stored `crop` and `width`/`height` are unchanged.

**To adopt.** Nothing. `canopycms/client` now imports `react-image-crop`'s stylesheet through the editor theme, so a bundler that handles the Mantine stylesheets handles it too.

#### A locked branch shows a lock where a row's "…" menu would be

<!-- changeset: locked-row-lock -->

_First in int.121._

**What changed.** On a protected, in-review or approved branch the content tree no longer drops a row's "…" menu without a trace. Each row that would have had a menu shows a lock of the same size, and its tooltip gives the branch's reason ("This branch is in review. Withdraw it to make changes."), on hover, keyboard focus and touch. An entry a path rule locks keeps its own lock beside its title and gets none in the menu slot.

#### Links clicked in the preview open their entry instead of leaving the editor — **behaviour change**

<!-- changeset: preview-links-stay-in-editor -->

_First in int.121._

**What changed.** A plain click on a link in the editor's preview no longer navigates the frame off its preview route to a public page, which could refuse to be framed. A link to another page of the site opens that page's entry in the editor, keeping the draft of the one left, and focus follows into its page. A page no entry has, such as a listing, opens in a new tab, and a note naming it says so; a link to another site opens in a new tab. Cmd/Ctrl/Shift/Alt and middle clicks, links with `download` or a `target` other than `_self`, links to the same page and `mailto:`/`tel:` links behave as they do outside the editor. A click that follows a link no longer also focuses the field it sits in, except while fields are highlighted, when a click on a marked link picks its field instead. The preview takes over links only once the editor has connected, so a public page embedded elsewhere keeps its links. Pages using `useCanopyPreview` or `withCanopyPreview` get this with no change.

#### The browser's Back and Forward move between entries in the editor — **behaviour change**

<!-- changeset: editor-back-forward-entries -->

_First in 0.2.0._

**What changed.** Opening an entry in the editor adds a browser history entry, whether it is opened from the content panel, quick open, a comment, a preview link or a new entry's creation, and so does switching branch. Back and Forward then open the entry their URL names, without reloading the page; the preview follows, focus moves to the entry's menu in the top bar, and drafts are kept, as on any switch. Choosing the open entry again adds nothing, and the editor's own corrections, such as the home page it opens at load or the URL it fixes after a rename or delete, replace the URL instead. An entry since deleted or renamed opens the home page, with a note saying so. A Back onto another branch switches to it, asking first when there are unsaved changes; staying, or a branch no longer listed, returns to the entry the Back left.

#### A locked branch's row lock shows on the hovered, focused or selected row

<!-- changeset: row-lock-on-hover -->

_First in 0.2.0._

**What changed.** The lock in a content-tree row's menu slot was drawn on every row, repeating the branch pill and banner. It now appears on the row under the pointer, the focused row, the row with focus inside it, and the selected row, so a touch user sees the row they tapped. The slot stays reserved so rows do not shift, and the lock stays in the tab order and the accessibility tree on every row.

#### The dev content watcher waits for a save to finish before comparing

<!-- changeset: dev-watcher-waits-for-writes -->

_First in 0.2.0._

**What changed.** In `dev` mode, the watcher that warns when working-tree content has diverged from the served branch clone now acts on a new or changed file only once its size has held still for 100 ms. A save that truncates and then writes could reach the watcher as one event between the two steps. The check then read a half-written file and warned of a divergence that nothing later retracted. Now any warning about a half-finished save is retracted once the save completes.

### 0.1.0

<!-- changeset: legacy-unreleased -->
<!-- changeset: nice-boxes-battle -->

#### Preview URLs take one prefix, follow `trailingSlash`, and load each entry's own page — **breaking (env)**

**What changed.**

- (int.94) `editor.previewPrefix` (a path or `https://` URL) goes in front of every preview URL,
  site-relative `previewBase` routes included. Preview URLs follow `trailingSlash`, and the preview
  bridge matches a page with or without one. `CANOPY_API_TRAILING_SLASH` is renamed
  `CANOPY_TRAILING_SLASH`.
- (int.98) The preview pane loads each entry's `urlPath`: `content/about` previews `/about`, not
  `/`. A `previewBase` value of `false` marks an entry with no page, and the pane says so.

**To adopt.** Set `editor: { previewPrefix: '/preview' }` once that route exists (next entry), and
drop the prefix from any `previewBase` value that spells it. Rename a `CANOPY_API_TRAILING_SLASH`
you set yourself. Key an entry without a page `false` (`'content/settings': false`). A root entry
served at `/` without an `index` slug needs `'content/<slug>': '/'`, or re-model it as a root index
([0.0.64](#sitemap-pathfor-and-modelling-a-page-served-at--as-a-root-index-entry)).

**Now deletable.** `previewBase` keys that only added a shared prefix or restate a root entry's own
URL.

#### The preview route and `/preview` entries — **breaking (imports)**

**What changed.**

- (int.94) The context's `createPreviewPage({ views })` serves a `[[...path]]` route at
  `editor.previewPrefix`, rendering `?branch=` through `views[entryType]`, so a static-export site
  can preview a branch.
- (int.95) `previewView({ view, load })` feeds a view server-read `extras`.
- (int.101) `withCanopyPreview` and `CanopyPreviewViewProps` come from `canopycms-next/preview`, and
  preview hooks like `useCanopyPreview` from `canopycms/preview`. The `/client` entries are the
  editor: they put Mantine's unlayered CSS over the site's styles in the preview, and ship the
  editor to public pages.
- (int.103) On that route a `withCanopyPreview` view is not server-rendered. It renders right after
  hydration with its `/assets/t/` URLs behind the signed-in asset route, so a crop no build made
  never returns 403; server components from `load` get the same prefix. Until hydration the view's
  area is empty, so content below it can shift. A view that throws fails in the browser, and its
  effects run after the preview's ready message. Pages calling `useCanopyPreview` themselves are
  unchanged.

**To adopt.**

1. Import preview APIs, and point their test mocks, at the `/preview` entries. A
   `vi.mock('canopycms-next/client', …)` silently stops applying.
2. For a branch preview: wrap views with `withCanopyPreview` in a `'use client'` module, add
   `app/preview/[[...path]]/page.server.tsx`, set `editor.previewPrefix: '/preview'`, and serve that
   route with `frame-ancestors 'self'`, not `X-Frame-Options: DENY` (see
   [Live Preview](README.md#live-preview)).
3. A test reading view content from the route's server HTML must load the page in a browser.
   Server output rendered during a preview request carries the signed-in asset prefix; keep it out
   of cross-request caches (`unstable_cache`, module memos).

**Now deletable.** A hand-built branch-preview route, and CSS layer or specificity workarounds that
kept site styles ahead of Mantine's in the preview.

#### Preview `fieldProps` is typed, with server-safe helpers — **breaking (types and schemas)**

**What changed.** (int.109) `fieldProps` checks each path against the view's content type, and
`canopycms` exports `FieldProps`, `FieldAttrs`, `fieldAttrs` and `scopeFieldProps`, callable from
server components. A string path marks the form's spelling (`'a.0.b'` marks `a[0].b`), and an empty
path marks nothing. The editor counts and logs marks naming no field. `createEntrySchemaRegistry`
refuses a field name that is empty, all digits or contains `.`, `[` or `]`. See
[Live Preview](README.md#live-preview).

**To adopt.** Fix each path that stops compiling; the error lists valid ones. Rewrite computed paths
as literal segments, or type that component's prop as plain `FieldProps`. Pass `fieldProps` as
`undefined` on public pages. Rename refused fields and their content keys.

**Now deletable.** A local `FieldProps` type, `fieldAttrs`/`scopeFieldProps` helpers and no-op
`fieldProps` defaults; schema-walking tests for misspelled mark paths, once components are typed
(the editor flags another block template's field).

#### A reference resolves to its target, a restricted stub, or a missing stub — **security fix; breaking (types and build)**

**What changed.**

- (int.94) A target the reader may not read resolves to
  `{ id, slug, collection, urlPath, title, unavailable: true, reason: 'restricted' }`
  (`RestrictedReference`), never its data. Static builds are unchanged. A schema may not declare a
  top-level field named `unavailable`.
- (int.106) An id naming no entry resolves to `{ id, unavailable: true, reason: 'missing' }`
  (`MissingReference`), not `null`, and a production build fails on one, naming entry, field path
  and id. Saving the referring entry keeps the id; a save adding a new dangling id is refused.
- (int.106) The live preview resolves references inside objects, object lists and blocks too. One
  still resolving is `null`, even in an entry's first draft. `isLoading` mirrors the data at depth,
  typed `PreviewLoadingState<T>`, so a reference's entry is `boolean | undefined`.

A `resolvedSchema` reference infers as `Target | UnavailableReference | null` (`RestrictedReference`
before int.106).

**To adopt.** Narrow on `unavailable`, then on `reason`; only a restricted reference has a title
and URL:

```tsx
if (!ref) return null
if (ref.unavailable) {
  return ref.reason === 'restricted' ? <a href={ref.urlPath}>{ref.title}</a> : null // 'missing'
}
```

`isResolvedReference(ref)` (from `canopycms`) is true only for the target itself. Test
`reason === 'missing'` where you tested `null`, and write `Exclude<…, UnavailableReference>` where
you wrote `Exclude<…, RestrictedReference>`. Rename any `unavailable` field. Repoint or clear each
reference the build lists, or set `danglingReferences: 'warn'`. Make a prop fed from `isLoading`
optional if it was required.

**Now deletable.** Hand-written reference narrowing (string id, `null`, `unavailable` checks), a
content-integrity test checking reference fields against entry ids, and top-level-only reference
fields kept for the preview's sake.

#### AI content links a reference to its target — **behaviour change for `/ai` output and AI config callbacks**

**What changed.** (int.106) A `reference` field renders as a link to its target, not the stored id:
a byline reading `**Author:** 5NVkkrB1MJUv` now links the name `Alice` to that entry's page, then to
its markdown copy under the AI config's new `mountPath` (default `/ai`). A gone target renders as
`(missing entry <id>)`, one left out by `exclude` as `(unavailable entry <id>)`. An md/mdx entry's
object or block field renders as a section, not `[object Object]`.

`where` predicates and transforms receive an `AIReferenceValue` (from `canopycms/ai`), not the id:

```ts
// before
where: (entry) => entry.data.author === ALICE_ID
// after
where: (entry) => (entry.data.author as AIReferenceValue | undefined)?.id === ALICE_ID
```

**To adopt.** `entry.data` is untyped, so an old comparison still compiles and silently stops
matching: search your AI config for each reference field's name.

**Now deletable.** A `fieldTransforms` entry that looked up a reference id to print its title.

#### AI content leaves out `noindex` entries — **behaviour change for `/ai` output**

**What changed.** (int.114) AI content leaves out entries marked `noindex`, both from
`generate-ai-content` and from the `/ai` route, using the same predicate as the sitemap and robots
metadata. An inline body `entry:` link to an entry the export leaves out (by `exclude`, `noindex`
or a failed render) renders as its plain text, with no URL; any other form of the link points at
`#`.

**To adopt.** To keep exporting `noindex` entries, set `exclude: { noindex: false }`. If your SEO
fields are nested or renamed, pass the AI config's `seo` the same object you pass
`createNextCanopyContext({ seo })`, so the sitemap and AI content read the flag from the same
place. A field that links to a hidden section by plain URL needs a field transform; the README
shows [the recipe](README.md#ai-content-configuration).

**Now deletable.** An `exclude.where` that re-read the `noindex` flag by hand.

#### Deleting a referenced entry asks first — **behaviour change on the delete API**

**What changed.** (int.106) Deleting an entry that other entries reference (by field or `entry:`
link) returns 409 with `data.referencedBy`: the referencing entries the user may read, and a
`hiddenCount` of the rest. `?confirmReferenced=true` deletes anyway; the editor's dialog offers
**Delete anyway**.

**To adopt.** Only scripts calling the delete endpoint: pass the flag or handle the 409.

#### `mdx` content that runs code is refused at save — **breaking (behaviour)**

**What changed.** (int.108) An `mdx` field or body refuses `{…}` expressions other than comments and
plain values, `import`/`export`, and tags, attributes and URL schemes outside a safe set; other
markdown refuses those URLs. New: field option `executable`; type `MarkdownFieldConfig`. (int.109)
A `markdown` field with `renderAs: 'mdx'` is checked as MDX, and `mdxAllow` narrows the safe set per
field or site-wide. New: field options `renderAs`, `mdxAllow`; config key `mdxAllow`; type
`MdxAllowlist`. (int.110) A component prop allowance can be `'string'` (or
`{ type: 'string', maxLength }`): a quoted value only, never bare or `{…}`. See
[MDX content cannot run code](README.md#mdx-content-cannot-run-code).

**To adopt.** Set `renderAs: 'mdx'` on each `markdown` field your site compiles as MDX, and
`mdxAllow` to what your renderer takes. Set `executable: true` only on a field whose editors you
trust as code authors; an entry type with no `isBody` field needs one declared to opt its body out.
Content already there is kept, with a warning, while its field is saved unchanged; a production
build lists it.

**Now deletable.** A `validateEntry` rule refusing expressions, ESM, tags, components or
`javascript:` links in MDX or markdown rendered as MDX, and the path-prefix matching behind its
entry-type gate. Keep a rule checking that the body compiles.

#### A save rewrites only what changed

**What changed.**

- (int.101) In YAML and JSON entries and md/mdx frontmatter, untouched values, comments, blank
  lines and (in `.yaml` and `.json` files) CRLF line endings stay as written, and an edited `>-`,
  `|` or quoted value keeps that style where it can. Anchors, aliases and rare layouts still
  re-serialise the whole file. This extends [0.0.64's comment
  preservation](#editor-saves-keep-comments-and-report-content-keys-the-schema-does-not-define-29).
- (int.103) An md/mdx body save keeps every untouched block verbatim (markers, escapes, JSX, blank
  lines, CRLF), so `prettier --check` passes. New and edited blocks use Prettier's markers (`-`,
  `_emphasis_`, `---`); a new entry's body starts after a blank line. A hard break or a bare URL
  before punctuation still changes on the first edit. A body with text after a nested list in a
  list item opens as source.

**To adopt.** Nothing.

**Now deletable.** A formatter pass or `.prettierignore` entry over CMS-written content that only
undoes the editor's re-folding, restyling or date rewriting.

#### The markdown editor runs MDXEditor 4.3

**What changed.** (int.105) `@mdxeditor/editor` is `^4.3.2` (Lexical 0.48), up from `^3.52.4`.
Two-paragraph list items, multi-block quotes and code fences in any language edit in rich text.

**To adopt.** Nothing, unless your app depends on `@mdxeditor/editor` or `lexical` directly: align
those versions so one copy loads.

#### Unsaved group and permission changes show, and closing asks first

**What changed.** (int.113) Manage Groups and Manage Permissions still save as one batch, but now
mark unsaved changes, keep the save bar in view, and ask before closing or leaving drops them. The
group dialog's buttons read "Add" and "Apply", since neither saves.

**To adopt.** Nothing.

#### Field editing: descriptions, list-card titles, and `public/` images

**What changed.**

- (int.93) An `object` field with `list: true` takes `itemTitleField`, naming a direct `string` or
  `number` child whose value titles each card (else `<label> #N`). Cards no longer repeat the label
  as an inner legend.
- (int.96) A field's `description` renders under its label for every type; a list field shows it
  once, never per item. A block template's `description` still does not render.
- (int.103) An `image` field whose `src` is outside `/assets/`, such as `/logos/x.svg`, previews at
  that src and has no Crop button: a crop never applies outside the asset store.

**To adopt.** Nothing. Read your existing descriptions, which editors now see. To crop a `public/`
image, upload a raster copy to the media library. For card titles:
`{ type: 'object', list: true, itemTitleField: 'label', fields: [...] }`.

**Now deletable.** Editor hints worked into a field's `label` because `description` never showed.

#### Content reads: listings take a `branch`, and reads report `slug` and `urlPath`

**What changed.**

- (int.93) `listEntries()`/`buildContentTree()` accept `branch`, like `read()`.
- (int.102) `read()`/`readByUrlPath()` return `meta.slug` and `meta.urlPath`, and a preview `load`
  gets `entry.slug` and `entry.urlPath`, each computed as `listEntries` computes them.

**To adopt.** Index pages pass `searchParams`' `branch` through, so editor previews list that
branch.

**Now deletable.** Code parsing a slug or URL back out of `path` or `entry.path`.

#### Path-permission rules now take effect below the content root — **security fix; breaking for rules written with on-disk names**

**What changed.** (int.93) Rules match an entry's logical path (`content/blog/my-post`). Enforcement
checked the id-suffixed on-disk path, so collection and entry rules matched nothing; only a glob
that also matched on-disk names, such as `content/**`, worked. Renaming also requires edit access
at the new path.

**To adopt.** Review your rules (Settings → Manage Permissions) before upgrading: collection rules
that never took effect will start to. Rewrite any rule naming an id-suffixed directory or a file
extension in logical form (`content/blog/**`, `content/about`).

**Now deletable.** A content-root grant working around inert collection grants.

#### Reads never create a requested branch — **security fix; breaking for some direct `createContentReader` callers**

**What changed.** (int.94) A branch other than the active one must exist and be readable by the
user, or `read()`/`readByUrlPath()` treat it as not found; no workspace is created per `?branch=`
value. `createContentReader` defaults `allowCreateBranch` to `false`.

**To adopt.** Nothing via `getCanopy()`. A script creating a branch through `createContentReader`
passes `allowCreateBranch: true`, never with a request's branch.

**Now deletable.** Checks that allow-list `?branch=` before it reaches `read()`.

#### Fast, crash-safe branch creation — **behaviour change: branch clones hold only the content root**

**What changed.** (int.100) A branch is built under a staging name and appears only when complete.
The worker repairs branch directories an interrupted create or delete left wedged, and owns
`remote.git`'s gc config and repacking. A content branch's clone checks out only the content root,
`.canopy-meta` and root-level files, so request-time reads elsewhere in it find nothing. The editor
recovers a create that timed out instead of reporting an HTTP 504.

**To adopt.** Upgrade `canopycms` and `canopycms-cdk` together; no config, no deploy order. A
changed `contentRoot` reaches existing clones within a worker cycle of the API restarting.

**Now deletable.** Manual EFS cleanup of provisioning locks or half-made branch directories, and
`remote.git` gc scripts.

#### `.canopy-meta/` must not be committed, and System health says so

**What changed.** (int.93) The schema cache lives in each branch clone's `.git/canopycms/`. Sync,
editor submits and `canopycms sync` ignore `.canopy-meta/`, and System health shows the base
branch's refresh outcome and warns when your repo tracks `.canopy-meta/`.

**To adopt.** If `git ls-files .canopy-meta` lists anything, run `git rm -r --cached .canopy-meta`,
add `.canopy-meta/` to `.gitignore`, and commit. The base branch's workspace follows by itself; an
editing branch whose copy of that state changed shows a rebase failure until its workspace is
repaired or re-created.

**Now deletable.** Any local step that resets or reformats `.canopy-meta/` files before a commit or
a format check.

#### Commits name their editors, and submit refuses a branch with nothing to submit

**What changed.**

- (int.93) Submit commits gain an `Edited-by: Name (id)` trailer; PR bodies gain a section that
  re-submits replace, keeping human text. Options: `gitEditedByTrailers`, `gitCoAuthoredByTrailers`
  ([reference](README.md#definecanopyconfig-options)).
- (int.110) Submit-commit trailers name every user who saved since the last submit commit, and
  the PR-body section every user who edited the branch, not only the submitter; settings commits
  (permissions, groups) carry the acting user's trailer.
- (int.108) Submit answers 400 when a branch's saved content matches its base. `BranchMetadata`
  gains optional `submittedAt` and `pushedToGitHubAt`.

**To adopt.** Scripts calling submit: save a change first, or handle the 400.

#### Settings saves only push the settings branch — **breaking (config): `autoCreateSettingsPR` is removed**

**What changed.** (int.93) The orphan settings branch can never get a PR, so groups and permissions
saves only push the branch, and no failing PR task lands in System health.

**To adopt.** Delete `autoCreateSettingsPR` from `canopycms.config.ts`.

**Now deletable.** Filters that hid the failed settings-PR tasks.

#### A schema the running code lacks costs one entry type, and holds the worker — **behaviour change**

**What changed.** (int.107) When synced content names an entry schema the running code lacks, only
that entry type goes unavailable: the editor says so, and its entries answer 503 with
`code: 'SCHEMA_UNAVAILABLE'`. Builds, static deploys and `generate-ai-content` still fail. The
worker holds the base branch for up to 30 minutes while that lasts; see
[New schemas wait for the editor deploy](docs/deploying-to-aws.md#new-schemas-wait-for-the-editor-deploy).
Public types gain optional `unavailable` on `EntryTypeConfig` and `FlatSchemaItem`, optional
`ApiResponse.code`, and a required `SchemaResolutionResult.issues`.

**To adopt.** Code that builds a `SchemaResolutionResult` adds `issues`. A custom worker entrypoint
can pass `schemaHoldMaxMs` to `CmsWorker`.

#### `canopycms-cdk`: the worker drains before replacement and runs on-demand — **breaking (props): `spotMaxPrice` is removed; behaviour and cost change**

**What changed.** (int.108) The worker is one on-demand `t4g.nano` by default (about $3 a month,
against spot's $1–2); a spot shortage could leave no worker: on a first deploy the editor's API answers 503 "CMS worker not
ready", and later publishes wait. Spot is
opt-in: `workerCapacity: { type: 'spot' }`, a mixed-instances policy that still cannot guarantee a
worker. A terminating lifecycle hook (`canopycms-worker-drain`, heartbeat
`workerTerminationHeartbeat`, default 5 minutes) lets the old worker finish in-flight work for up
to 90 seconds and requeue the rest with no retry spent. The systemd unit gains `KillMode=mixed`,
`TimeoutStopSec=120` and exit status 75 handling; the worker role may complete its own group's hook.

**To adopt.** Replace `spotMaxPrice: '…'` with `workerCapacity: { type: 'spot', maxPrice: '…' }`,
or drop it. A hand-installed unit copies the new lines from `worker/canopy-worker.service`. The
drain applies from the deploy after this one.

**Now deletable.** Any override stripping `InstanceMarketOptions` from the worker's launch template.

#### `canopycms-cdk`: the worker instance is hardened — **an existing stack upgrades in two deploys; behaviour and cost change**

**Upgrade an existing stack in two deploys:**

1. Deploy with `efsEnforceIamAndTls: false` on `CanopyCmsService`. The worker is replaced by one
   that mounts EFS with IAM, and no file-system policy exists yet.
2. Remove the prop and deploy again. The policy lands while every client already uses IAM and TLS.

In a single deploy, CloudFormation updates the file system's policy before it replaces the worker.
The outgoing worker still holds an anonymous mount then, and if its connection drops, its NFS calls
hang until the drain heartbeat lets termination continue. Its in-flight task is retried later. A
new stack needs no steps.

**What changed.** (int.109) Detailed in
[The worker instance](docs/deploying-to-aws.md#the-worker-instance): IMDSv2 with a hop limit of 1; the
bundle is one file whose sha256 user data checks, readable as that one object; a file-system policy
refusing clients without TLS or IAM, replacing the worker's
`AmazonElasticFileSystemClientReadWriteAccess`; an encrypted gp3 root volume; a boot-time upgrade to
the latest AL2023 release; a weekly replacement (`workerMaxInstanceLifetime`); a sandboxed systemd
unit; and daily EFS backups (`efsBackup`, billed per GB-month).

**To adopt.** The two deploys above. Anything else that mounts this file system needs `tls,iam` and
`elasticfilesystem:ClientMount`. A hand-installed unit copies the sandbox lines from
`worker/canopy-worker.service`. If your account encrypts EBS by default with a customer-managed
key, grant the Auto Scaling service-linked role on it. Pass `workerMaxInstanceLifetime: null` or
`efsBackup: false` to opt out.

**Now deletable.** Any override adding `MetadataOptions`, an encrypted root volume or an EFS
`FileSystemPolicy`, or narrowing the worker role's asset-bucket grant.

#### `canopycms-cdk`: the worker needs a state directory — **deploy the template before the bundle**

**What changed.** (int.110) The worker's git keeps the GitHub credential in a private mirror
under the unit's `StateDirectory=`, and the worker does not start without it.

**To adopt.** Default `workerCode`: nothing. `workerCode: { source: 'parameter' }`: `cdk deploy` the
new template before CI rolls an int.110 or later bundle; a parameter-only change set never applies
the new unit, so the new bundle exits at start. A hand-installed unit needs
`StateDirectory=canopy-worker` under `[Service]`.

#### A poisoned `remote.git` re-clones itself

**What changed.** (int.112) A `remote.git` missing its base branch is re-cloned unless an unpushed ref would be
lost; the refusal names those refs. A tampered config still refuses and needs an operator.

**To adopt.** Nothing.

#### A failed or stopped worker says why — **behaviour change on the not-ready 503; new worker APIs**

**What changed.** (int.109) While the latest start's recorded failure stands, the prod not-ready 503
is `WORKER_FAILED`: no `Retry-After`, the failure named to admins, account ids masked.
`CmsWorker.selfStopped` settles when the worker stops itself (a lost EFS lock); the `canopycms-cdk`
entrypoint then exits 69. `recordWorkerStartupFailure` records a failure before `start()`.

**To adopt.** A hand-written entrypoint calls `recordWorkerStartupFailure` on a pre-`start()`
failure and exits non-zero on `selfStopped`, with a code outside `RestartPreventExitStatus=`.

**Now deletable.** A watchdog that restarts an idle worker process.

#### `canopycms-cdk`: CI can roll the worker with a parameter, and alarm when it stops syncing — **new, opt-in**

**What changed.** (int.109)

- `workerCode: { source: 'parameter' }` on `CanopyCmsService` selects the worker bundle by a
  sha256 template parameter (its logical id is the `WorkerBundleSha256ParameterName` stack output), from a bucket the construct creates. The package ships the bundle
  with its hash, as `worker/dist/index.js` and `index.js.sha256`. The default, `'asset'`, is
  unchanged.
- `CanopyCmsService` alarms when the worker logs no git sync for 30 minutes. See
  [Worker-down alarm](docs/deploying-to-aws.md#worker-down-alarm).

**To adopt.** Optional. For parameter-only change sets, see
[Rolling the worker from CI](docs/deploying-to-aws.md#rolling-the-worker-from-ci). For the alarm, pass
`alarmTopic`.

**Now deletable.** A manual `cdk deploy` after each canopycms bump whose only purpose is moving the
worker, and a hand-built alarm on the worker log group.

#### `canopycms-cdk`: a `t4g.nano` worker boots reliably — **behaviour change: a deploy replaces the worker**

**What changed.** (int.112) The boot's `dnf upgrade` could be OOM-killed on every retry. A 1 GiB
swap file now goes on first; an upgrade that still fails starts the worker unpatched and notifies
`alarmTopic` if set; a retried step names itself when it gives up. See
[The worker instance](docs/deploying-to-aws.md#the-worker-instance).

**To adopt.** Deploy, which replaces the worker instance. The bundle needs none of this, so it is
not Template first and the worker contract stays at 1.

**Now deletable.** An instance type above `t4g.nano` chosen only to get the boot through.

#### `canopycms-cdk`: the worker's log is root-owned — **security fix**

**What changed.** (int.112) `/var/log/canopy-worker` and `worker.log` are root-owned, and the unit
drops `LogsDirectory=`. systemd opens the log as root, following symlinks, before the sandbox
applies, so a worker owning the directory could swap `worker.log` for a symlink and have its
output appended to any file on the instance. The log stays readable without `sudo`.

**To adopt.** Deploy, which replaces the worker instance. It is not Template first, and the worker
contract is unchanged. A hand-installed unit needs the same change:

1. Delete its `LogsDirectory=` line, which chowns the directory on every start.
2. `systemctl daemon-reload`.
3. `chown root:root` the directory and `worker.log*`.
4. `chmod 0755` the directory.
5. Restart.

**Now deletable.** Nothing.

#### The worker never pushes the base or default branch — **security fix**

**What changed.** (int.112) The worker refuses to push, plainly or replacing history, to the base
branch or GitHub's default branch, whatever a task asks, and fails the task permanently.
CanopyCMS never queues such a push, but a compromised CMS Lambda can write the task queue.

(int.114) It protects what the construct's `protectedBranches` prop lists (at most 1024, no settings
branch), never deletes or opens a pull request from a protected or settings branch, and re-reads
GitHub's default branch every 10 minutes.

**To adopt.** Upgrade, and roll the worker. Protect your base branch on GitHub with a rule or
ruleset CanopyCMS's credential cannot bypass. A repository admin's classic token often can: check
its bypass list. Set `CANOPYCMS_BASE_BRANCH` (the construct's `baseBranch`) explicitly: without
it, the gateway protects only GitHub's default branch and your list; the worker still refuses the
base it detected, warning when that base is neither.

#### The worker's push logs say whether GitHub moved

**What changed.** (int.113) `Pushed … to GitHub` is logged only when the branch moved, saying
where from; an unmoved branch logs at debug level. An unchanged settings branch is not pushed.

**To adopt.** Nothing.

#### The worker hands git its GitHub credential in a per-command file — **security fix; dev behaviour change**

**What changed.** (int.113) The token leaves git URLs: each GitHub fetch and push reads it from a
`0600` file named by `GIT_CONFIG_GLOBAL`, deleted afterwards. For those commands the file replaces
your global git config and clears credential helpers, so a global `http.proxy` or `http.sslCAInfo`
stops applying and no keychain credential is tried.

**To adopt.** Nothing in production. In dev, move a global-config proxy or CA to `HTTPS_PROXY` or
`GIT_SSL_CAINFO`.

#### The worker moves objects between GitHub and `remote.git` as bundles

**What changed.** (int.114) The worker moves objects between GitHub and
`remote.git` as git bundles. A new instance's first sync fetches the whole repository from GitHub,
and operations may reuse GitHub fetches under 30 seconds old.

**To adopt.** Nothing. Seeding `remote.git` stages a copy of the repository beside the gateway's
mirror, so the root volume needs room for two
([details](docs/deploying-to-aws.md#the-worker-instance)).

#### The worker follows a rebased or deleted GitHub branch

**What changed.** (int.114) When a branch is rebased and force-pushed on GitHub, or deleted there, the
worker now updates or deletes its own copy of it instead of warning about it on every sync. A rebased
branch's copy that holds editor work is left as it is: the worker warns once, and System
health lists it with what to do.

**To adopt.** Nothing.

#### `canopycms-cdk`: a worker bundle states the template it needs — **template first for the gate only**

**What changed.** (int.112) The worker unit carries a contract version
(`Environment=CANOPYCMS_WORKER_CONTRACT=<n>`). Parameter mode outputs it as `WorkerContract`, and
the package ships the bundle's need as `worker/dist/index.js.contract`. A bundle refuses to start
under an older unit, logging `template too old for this bundle`; an unstamped unit with
`StateDirectory=` (int.110 and later) counts as contract 1, so it runs this bundle. A new bundle
changes the template too (the fallback bundle's key and hash), so only the contract says whether a
bundle-only roll is safe.

**To adopt.** Parameter mode: gate bundle-only rolls on the contract
([recipe](docs/deploying-to-aws.md#rolling-the-worker-from-ci)). The gate refuses a stack without the
`WorkerContract` output, so `cdk deploy` the template once, which adds it. A hand-installed unit
copies its `Environment=CANOPYCMS_WORKER_CONTRACT=` line from `worker/canopy-worker.service`.

**Now deletable.** Deciding from the template diff whether a bundle-only roll is safe.

#### `canopycms-cdk`: the worker holds no secret — **security fix; template first (contract 2)**

**What changed.** (int.114) The worker runs with no network and no secret. `canopy-github`, a gateway
service under its own user with no view of EFS, holds the GitHub credential and the Clerk key, and
is the only CanopyCMS process that can reach the instance's AWS role. Core dumps are off. User data picks the
units from the bundle's contract: 2 gets the split, an older bundle the single unit.

**To adopt.** Default `workerCode`: one `cdk deploy` does both. Parameter mode: `cdk deploy` the
template, then roll the bundle; on an older template it stops with `template too old for this
bundle`. Inspect EFS only through `sudo /opt/canopy-worker/canopy-inspect <command>`, never from a root shell. A hand install
takes `worker/`'s three units and `gateway.env.example`
([steps](docs/deploying-to-aws.md#installing-the-units-by-hand)). After the first deploy, run the
[checklist](docs/deploying-to-aws.md#first-deploy-checklist).

#### `canopycms-cdk`: `CanopyCmsService.attachTo`, and editor response headers — **behaviour change if you frame the CMS**

**What changed.** (int.94) `cmsService.attachTo(distribution, { viewerRequestFunction?, behaviorOverrides? })`
adds the editor's behaviors (`/edit`, `/edit/*`, `/api/canopycms/*`) to a distribution you already
own: OAC, the Lambda's timeout as the origin-read timeout, no caching, `x-forwarded-host`, and a
response headers policy. `CanopyCmsDistribution` sends the same headers: `frame-ancestors 'self'`,
`X-Frame-Options: SAMEORIGIN`, `nosniff`, HSTS and `X-Robots-Tag: noindex`. Unless your app sends
its own framing headers, no other origin can frame the editor or any page the CMS domain serves. Every such page is
marked `noindex`. The editor's default preview is same-origin and unaffected. See
[Serving the editor from a distribution you already own](docs/deploying-to-aws.md#serving-the-editor-from-a-distribution-you-already-own).

**To adopt.** If you wired the Function URL into your own distribution by hand, delete those
behaviors and call `attachTo`, passing your CMS build's `assetPrefix` as `editorAssetPrefix` and a
path `editor.previewPrefix` as `previewPrefix`; synth fails while a hand-wired `/edit*`, `/api/*` or
asset-prefix behavior still sits ahead of it. Take the editor routes out of any HTTP Basic-auth
gate, and read the synth warning if your distribution has custom error responses.

**Now deletable.** Hand-wired `/edit*`, API, preview and asset-prefix behaviors, the origin, OAC and
`x-forwarded-host` function made for them, and any response-headers policy added only to stop
framing.

#### `unauthenticatedStatus`: answer signed-out API calls with 419

**To adopt.** (int.102) Set `unauthenticatedStatus: 419` if your pages sit behind HTTP Basic auth on
the editor's origin; the editor still detects sign-out. Otherwise nothing.

#### Auth plugins look users up in batches

**What changed.** (int.111) `AuthPlugin` gains an optional `getUsersMetadata(userIds)`, and the
editor batches its user-badge lookups.

**To adopt.** Nothing. A custom auth plugin may implement it; otherwise the server falls back to
bounded single lookups.

#### The CMS image builds a prod editor, and a mode mismatch blocks the editor — **behaviour change: a hand-built image can fail its build**

**What changed.** (int.111) `Dockerfile.cms` defaults `NEXT_PUBLIC_CANOPY_MODE` to `prod`, not
`dev`, and fails its build on any value but `prod` or `dev`. An editor built for the other mode than its
server runs now gets a blocking screen naming that variable, not a sign-in that never succeeds.

**To adopt.** A hand-built image running a dev-mode server passes
`--build-arg NEXT_PUBLIC_CANOPY_MODE=dev`.

#### Prod detects an unset `defaultBaseBranch` instead of assuming `main` — **behaviour change: startup can fail**

**What changed.** (int.110) Unset, prod reads the base branch from the HEAD of the workspace's `remote.git`,
which the worker points at the branch it uses. Before the worker creates `remote.git`, requests
answer the not-ready 503. A HEAD naming no branch, or a network remote, fails service creation with
an error naming `defaultBaseBranch`. `CanopyCmsService` stamps `CANOPYCMS_BASE_BRANCH` only when
`baseBranch` is set; unset, the worker uses GitHub's default branch. A stack that relied on the
implicit `'main'` behaves as before when its repository's default branch is `main`.

**To adopt.** If your base branch is not the repository's default, set `defaultBaseBranch`. Prod
does not follow a later change of GitHub's default branch, so set it before a cutover.

**Now deletable.** A `defaultBaseBranch: 'main'` in a repository whose default branch is `main`.

#### The prod workspace defaults to `/mnt/efs` — **behaviour change if you run prod without `CANOPYCMS_WORKSPACE_ROOT`**

**What changed.** (int.100) With `CANOPYCMS_WORKSPACE_ROOT` unset, prod mode keeps its branches,
settings, task queue and auth cache under `/mnt/efs` instead of `/mnt/efs/workspace`
(`DEFAULT_PROD_WORKSPACE`). `CanopyCmsService` sets the variable to `/mnt/efs` in the Lambda and
the worker, so CDK deployments are unaffected.

**To adopt.** If you run prod without the CDK and without `CANOPYCMS_WORKSPACE_ROOT`, set it to
`/mnt/efs/workspace` to keep your existing workspace, or move that directory's contents up to
`/mnt/efs`.

#### System health shows which build is running

**What changed.** (int.94) System health gains a Build section (canopycms version, source revision,
worker version, media-storage state) and warns when API and worker versions differ.

**To adopt.** Optional; without it the revision reads "not set". Copy the template changes
(`init-deploy aws` overwrites whole files): `Dockerfile.cms` (runner-stage `ARG`/`ENV`/`LABEL` for
`CANOPY_SOURCE_SHA`), `infrastructure/lib/cms-stack.ts` (`sourceRevision` prop, passed in
`buildArgs`), `infrastructure/bin/app.ts`, and `.github/workflows/deploy-cms.yml`
(`CANOPY_SOURCE_SHA: ${{ github.sha }}`).

**Now deletable.** Hand-rolled version or commit stamping, or a build-info endpoint.

#### The AWS example workflow gains the template's triggers and dependency checks

**What changed.** (int.111) Like the one `init-deploy aws` writes, `examples/aws-deployment/deploy-cms.yml`
now deploys on `next.config.*`, `middleware.ts` and `public/**` changes, and checks `canopycms` and
`aws-cdk` are installed.

**To adopt.** If you copied it by hand, add those `paths:` and packages.

#### `GET /admin/branch-health` scans for duplicate content IDs only on request — **behaviour change**

**What changed.** (int.111) The duplicate-ID scan runs only with `?duplicates=1`, under a 20 s
budget. Each healthy entry then carries `duplicateIdScan` (`none`, `found` or `unknown`), replacing
`duplicateContentIds`, and `duplicateIdScan.truncated` says whether the budget cut the scan short.

**To adopt.** Scripts reading `duplicateContentIds`: pass `duplicates=1`, read `duplicateIdScan`.

#### `canopycms-cdk`: `AssetSupport` serves images from S3 only — **breaking**

**What changed.** (int.100) `/assets/*` and `/assets/t/*` come from the bucket alone, with an
optional `replicaBucket` for 5xx failover. An unmaterialized URL is a 403; no transform Lambda or
`assets/t/` expiry exists, and `transformFunction`/`transformLogGroup`/`transformFunctionUrl` are
`undefined`. `transformRole`, `transformReservedConcurrency`, `transformOutputRetention`,
`transformLogGroupName` and `transformLogRetention` throw: drop them, or set
`lazyPublicTransforms: true`.

**To adopt.** Until your pipeline runs both steps in the next entry, set
`lazyPublicTransforms: true`. Only the Lambda's writes expire, tagged `canopy-transform=lazy`; older
ones never do. On a bucket you pass in, also pass `transformOutputRetention` and filter your expiry
rule on that tag; cross-account, grant the transform role `s3:PutObjectTagging`. Then remove the
opt-in and those props, and pass `replicaBucket` if you replicate `assets/`.

**Now deletable.** Your `assets/t/` expiry rule, before leaving lazy mode.

#### `collect-asset-refs` and `materialize-assets` store a build's images before release

**What changed.** (int.100) `canopycms collect-asset-refs <outDir>` writes the image keys a static
build references to `<outDir>/canopy-asset-refs.json`. `canopycms materialize-assets --refs <file>`
transforms and stores whichever of them the configured store lacks. (int.104) `collect-asset-refs`
reads a page's inline RSC payload whole, so a URL Next splits across inline scripts is never
truncated into a wrong key (`logo.sv`); a script naming `self.__next_f` that is not Next's own push
fails, naming the file and offset.

**To adopt.** Run `collect-asset-refs` after the static build, before any step that lists its files.
Run `materialize-assets` before the release is served, with the S3 grants the README lists. Every
`/assets/t/` URL a page can request must appear as text in the build output.

**Now deletable.** A pre-release warm-up step that requests image URLs to get them transformed.

#### The editor and its live preview load images through the signed-in asset route

**What changed.** (int.100) The editor loads asset-store images from
`GET /api/canopycms/assets/raw/…` under your `basePath`, which transforms on demand and, on S3,
answers with a short-lived redirect to a presigned S3 read. `CanopyClientConfig.assetBaseUrl` is
gone. Inside a same-origin live preview, `assetUrl` puts `/assets/t/…` URLs behind that route
instead of your `baseUrl`.

**To adopt.** Usually nothing. The `<img>` requests authenticate with the editor's session cookie,
so the editor and its preview must share an origin with `/api/canopycms`. A Content-Security-Policy
on those pages must allow `img-src` from your bucket's S3 endpoint, and a bucket policy denying
requests that bypass CloudFront blocks the presigned reads. An off-origin preview gets no route
prefix, so under `AssetSupport`'s S3-only default it shows only stored derivatives; serve it
same-origin or set `lazyPublicTransforms: true`.

**Now deletable.** Code passing `assetBaseUrl` into the editor.

#### `assetUrl` applies an image value's crop — **behaviour change for cropped images**

**What changed.** (int.100) `assetUrl`/`assetSrcSet` apply an `image` value's `crop`; `opts.crop`
overrides.

**To adopt.** Scale `<img>` `width`/`height` by `crop.w`/`crop.h`.

**Now deletable.** Copying `value.crop` into `opts.crop`.

#### `media.publicBaseUrl` is removed, and image limits are wider — **breaking (config)**

**What changed.** (int.100) Nothing read `media.publicBaseUrl`, and the strict `media` schema fails a
config that sets it. Uploads go up to 24 MP (6000×4000), up from 16.7 MP. Widths are any integer up
to 8192 everywhere but the lazy Lambda, whose allowlist gains 32, 48, 64, 96 and 128 and which has
2048 MB. An `orig` over 10 MiB is accepted.

**To adopt.** Delete `publicBaseUrl`. Pass `baseUrl` to `assetUrl`/`assetSrcSet` to prefix public
asset URLs.

**Now deletable.** Anything that only fed `publicBaseUrl`, and rounding widths to a multiple of 160.

#### AI content can withhold or redirect a link to an entry with no page

<!-- changeset: ai-reference-link-hook -->

_First in int.115._

**What changed.** The AI export linked every exported reference target to its page URL, even
when the site gives that entry no page. A new `AIContentConfig.referenceLink(target, { body,
defaultUrl })` decides where links to an exported entry point. The decision covers both reference
fields and body `entry:` links, so the two kinds of link agree. Return a URL to link there
instead. Return `false` when the target has no page: its title then renders as plain text, with
no page link and no markdown-version link, and an inline `entry:` link becomes its text. Return
`undefined` to keep the default. `body` is the target's stored MD/MDX body, and none of it reaches the entries that link to it. The callback runs once per target per run, may be async, and never sees a missing target or
one the exclusions leave out. A throw or any other return is logged and treated as `false`.

**To adopt.** If your site's routes, sitemap or bylines decide that some entries have no page,
apply the same rule here, for example `referenceLink: (target, { body }) =>
!body?.trim() ? false : undefined` in `defineAIContentConfig` from `canopycms/ai`. See
[AI Content Configuration](README.md#ai-content-configuration).

**Now deletable.** A `fieldTransforms` entry that re-renders a reference field only to drop or
change its link.

#### `toPlainText` takes an entry body and keeps prose after a leading `---` — **behaviour change**

<!-- changeset: to-plain-text-body-only -->

_First in int.115._

**What changed.** `toPlainText` from `canopycms/ai` no longer parses front matter. It used to,
so a body that opened with a `---` thematic break was read as the start of a front-matter block
and everything after it was dropped: `toPlainText('---\n\nA bio.\n')` returned `''`, so a
"has prose" check judged the entry empty and a search index got no text for it. A body whose
opening `---` was followed by lines that are not valid YAML made it throw. It now returns
`'A bio.'`, and never parses YAML. Front matter in the input is read as prose.

**To adopt.** Pass the value of the entry's body field, such as `entry.data.body` when the schema
names that field `body`. The content store has already split it from its front matter. A caller
holding a whole `.md`/`.mdx` file splits it first:

```ts
import matter from 'gray-matter'
import { toPlainText } from 'canopycms/ai'

const text = toPlainText(matter(file, {}).content)
```

#### People without a name show "Name unavailable"

<!-- changeset: people-without-a-name-show-name-unavailable -->

_First in int.115._

**What changed.** The Clerk plugin no longer uses the Clerk user id as a user's name: a user with no full name or username has an empty name, and the editor shows "Name unavailable" wherever that person appears. Core and the editor also treat a blank name, or one equal to the user id, as no name: `/users/:userId`, `/users/batch` and the `users` lists on comments and branches return an empty `name` for that person. The users snapshot the worker writes follows the same rule.

#### Branch access lists stay with admins and reviewers — **behaviour change**

<!-- changeset: branch-access-list-withheld-from-non-privileged -->

_First in int.115._

**What changed.** Every branch response (the listing, create, the workflow actions, status and
access updates) sends a caller who is not an admin or reviewer only the `access.allowedUsers` and
`access.allowedGroups` entries naming them or their groups, and counts the rest in a new
`withheldAccess` field. A branch card's access list shows the people the viewer can name, then
"and N others", instead of a row of "Name unavailable" avatars.

#### A branch lockdown outranks the branch's access list — **security fix**

<!-- changeset: branch-lockdown-outranks-branch-acl -->

_First in int.115._

**What changed.** A branch whose `access.managerOrAdminAllowed` is `true` admits only admins and
reviewers, whatever its `allowedUsers` and `allowedGroups` list. An access list used to switch the
lockdown off, so a listed editor, or a creator who listed themselves, could read, edit, comment
on, submit and withdraw a locked branch. The branch list hides a locked branch from editors, and
the editor's Submit and Withdraw controls follow the same rule.

**To adopt.** Nothing, unless a site relied on an access list admitting editors to a locked
branch: those editors lose access. To give it back, set `managerOrAdminAllowed` to `false` in
that branch's `branch.json`, and the access list decides again.

#### The base-branch conflict notice stays until the branch merges — **behaviour change**

<!-- changeset: conflict-notice-persists-until-merge -->

_First in int.115._

**What changed.** When the CMS brings a branch up to date and keeps the branch's version of an
entry the base branch also changed, the "updated on the base branch" notice and the branch's
conflict count now stay until the branch merges, so a reviewer still sees which entries replaced a
base change. They used to clear on the next sync, about five minutes later. README's new [Drafts
and Unpublishing](README.md#drafts-and-unpublishing) section covers long-lived branches and
unpublishing.

#### The editor calls the content drawer "All content"

<!-- changeset: all-content-label -->

_First in int.115._

**What changed.** The first breadcrumb segment and the file menu item that opens the content drawer say "All content" instead of "All entries", since the drawer holds collections as well as entries.

**To adopt.** Nothing, unless your browser tests find either by the text "All entries".

#### The Branches drawer shows one action per branch, and comments reply in place

<!-- changeset: branches-drawer-and-comment-replies -->

_First in int.115._

**What changed.** The drawer lists the open branch first, with one action per card and the rest
in a "…" menu, in the editor's vocabulary. A thread's Reply opens a box under it.

**To adopt.** Nothing, unless your browser tests click the old drawer buttons or labels. Every
form has a "Field comments" button, so tests that find buttons by `/comment/i` may match more than
one; and the editor listens for Ctrl+Alt+M (⌘⌥M on macOS) on the whole document, taking it while a
form is open.

#### An object's Clear offers Undo, and refusals say why

<!-- changeset: clear-undo-and-clearer-refusals -->

_First in int.115._

**What changed.** An optional object's Clear raises the same Undo toast as a list item's Remove,
and Undo returns focus to the object. A Remove toast says when the item's open comment threads moved
to "Comment on this entry". A collection your path permissions refuse new entries in says "You can't
add entries here." in place of its hidden menu. The group and permission managers show a version
conflict in yellow; the API marks it with the new error code `SETTINGS_CHANGED`.

`sanitizeHref` returns its fallback for `undefined` or `null`, which a live preview's draft can
pass for a link field it doesn't hold yet, instead of throwing.

#### The collection dialog says what saves at once

<!-- changeset: collection-dialog-says-what-saves -->

_First in int.115._

**What changed.** Editing a collection, entry-type changes still save to the branch at once, and
the dialog now says so; name, label and slug save from "Save collection details". The dismiss
button reads "Discard changes", "Close" or "Cancel" to match what it does. Entry-type results show
inline instead of as toasts.

**To adopt.** Nothing, unless browser tests click the old buttons or wait for those toasts.

#### Comments and branches name their people for every editor — **behaviour change on two APIs**

<!-- changeset: comments-and-branches-name-their-people -->

_First in int.115._

**What changed.** `GET /:branch/comments` adds `users`: the id, name and avatar URL, never the
email, of everyone who wrote or resolved a thread the requester may read. `GET /branches` adds the
same for each listed branch's creator, but not its access list. Every editor now sees those names.
Your auth plugin answers through the `/users/batch` cache; a failed lookup leaves the names out.

**To adopt.** Nothing, unless you call either API yourself: read `data.users`.

#### A date picker, a form header, and a toolbar that wraps

<!-- changeset: date-picker-form-header-wrapping-toolbar -->

_First in int.115._

**What changed.** A `datetime` field is a Mantine `DateTimePicker`, still stored as ISO UTC. The
form has a sticky header with the entry's title and type, an "Outline" of its fields and rows to
jump to, and Expand or Collapse all lists. The markdown toolbar wraps in a narrow form. canopycms
now depends on `@mantine/dates` and `dayjs`, and loads `@mantine/dates/styles.css` with its other
editor styles.

**To adopt.** Nothing. Browser tests that typed into a `datetime-local` input pick a date instead.

#### Editor colours reach 4.5:1 in light and dark mode

<!-- changeset: editor-colours-reach-contrast-in-both-schemes -->

_First in int.115._

**What changed.** The editor theme draws each colour's text, light and subtle variants at 4.5:1,
uses primary shade 7 in light mode, fills primary Buttons and Badges at 4.5:1 under white text in
both schemes (`--canopy-primary-fill`), and sets placeholders,
dark-mode dimmed text, input borders (3:1), destructive and error text, and editor panels from
scheme-aware variables, so `colorScheme="dark"` leaves no light surface behind. Every Tooltip
opens on keyboard focus. Date-time fields follow the browser's 12- or 24-hour clock and read a
date-only value as local midnight; empty header menus show a focusable item saying why.

**To adopt.** Nothing, unless visual snapshots or browser tests assert the old colours, or click
the navigator's "Delete…" or "Delete collection…", now "Delete entry" and "Delete collection". A
`themeOverride` setting `primaryShade` or `components.Tooltip.defaultProps.events` replaces these
defaults.

**Now deletable.** Local overrides that darkened light buttons, badges, placeholders or input
borders for contrast.

#### Editor contrast, and blocked buttons stay focusable

<!-- changeset: editor-contrast-and-focusable-blocked-buttons -->

_First in int.115._

**What changed.** Dimmed editor text is `gray.7`, or `dark.1` in dark mode. Filled red buttons
are `red.8`; filled orange, `orange.6` with black text. A blocked Save, Submit, Withdraw, Purge or
menu item is `aria-disabled`, not `disabled`, so its reason shows on focus. The header's entry
menu says "Reload entry" and "Discard changes".

**To adopt.** A `themeOverride` setting `components.Button.vars` replaces the editor's filled red
and orange Button resolver, and one setting `components.Alert.vars` replaces the resolver that
gives a light yellow Alert's title, icon and close button the text colour.
Browser tests check `aria-disabled`; Playwright's `toBeDisabled` reads it. Tests that click the
old "Reload File" or "Discard File Draft" use the new labels.

**Now deletable.** Local overrides that darkened the same text or buttons.

#### Editor focus rings and checked controls reach 3:1 for any brand

<!-- changeset: editor-focus-ring-and-control-contrast -->

_First in int.115._

**What changed.** Focus rings, focused borders, checked controls and the active tab draw in
`--canopy-focus-ring`, the first step of your primary colour at 3:1 on the editor's surfaces, so
a dark brand such as `#1e3a8a` is lightened in dark mode and a checked control's tick turns black
where white would not show. Unchecked Checkbox, Radio and Switch borders take
`--canopy-input-border`. Selected options and dates sit on `--canopy-primary-fill`. Badges are
sentence case, coloured badges use their light variant, dark-mode dimmed text and input
descriptions are italic, the navigator's entry badge shows the entry type's label, count badges show
their tint instead of the primary colour, and Markdown popups have a border in dark mode.

**To adopt.** Nothing, unless visual snapshots or browser tests assert the old colours or badge
text, such as the System Health panel's "corrupt metadata", now "Corrupt metadata". A
`themeOverride` that sets `primaryShade` moves where the ring starts.

#### Editor requests time out instead of hanging

<!-- changeset: editor-requests-time-out -->

_First in int.115._

**What changed.** Every editor API request has a deadline: 75 s, 90 s for branch create, and 180
s for submit, admin branch scans and repairs, and the proxied upload. Past it the editor says so.
A save keeps your changes. A write with no answer, or a gateway's error page, may still have gone
through, so the editor says that rather than inviting a blind retry, and reloads what it can. The
content and branch-list load failures offer Retry. A comments panel or popover held open by a
write in flight says why.

**To adopt.** Nothing, unless browser tests hold an API response for longer than a deadline to
observe a busy state; keep such holds under it.

#### Field editing: descriptions, list-card titles, and public/ images, continued

<!-- changeset: list-card-titles-and-block-descriptions -->

_First in int.115._

Continues [Field editing: descriptions, list-card titles, and public/ images](#field-editing-descriptions-list-card-titles-and-public-images).

**What changed.** A list card with no `itemTitleField`, or whose `itemTitleField` value is blank,
takes its title from its first non-blank `string` field, then "Item N" (or its `itemLabel`, as in
"Team member N"). A block template's `description` now renders; see
[List items and blocks collapse](#list-items-and-blocks-collapse-and-reorder-from-one-menu).

#### List items and blocks collapse, and reorder from one menu

<!-- changeset: list-items-and-blocks-collapse -->

_First in int.115._

**What changed.** Object-list items and block sections are collapsible rows with a drag handle
and a "…" menu: Move up, Move down, Duplicate, Remove. Blocks are added from "Add section" or the
"+" above any block; both menus show each template's `description`, as does an open block. A
`list: true` object takes an optional `itemLabel` ("team member") naming its items.

**To adopt.** Optionally set `itemLabel`. Browser tests that clicked a row's "Remove", "Move block
up" or the "Add block..." select use the row's `Actions for <title>` menu (`Actions for <title>, <secondary>` when the row shows
a second value) or "Add section".

**Now deletable.** Template labels that repeated the template's description.

#### "Add entry" follows path permissions; admin panels and labels tidied

<!-- changeset: navigator-add-follows-path-access-and-ux-batch2-rest -->

_First in int.115._

**What changed.** The entries listing (`GET /:branch/entries`) gains `collectionAccess`, one
`canAddEntry` per listed collection, and the navigator offers "Add entry…" only where it is true.
The group and permission managers always name people, never show a raw id, confirm before their
save bar's "Discard changes", and keep Delete off the built-in groups. A read-only toggle can be
focused and announces its state. The sync-failed badge's reason opens on focus and touch. Editor
labels such as "All entries", "Manage permissions" and "Create group" are now in sentence case.
Discarding an entry's changes toasts only for a read-only branch's hidden draft, where the form shows
no change.

#### Quick open, a navigator filter, title-first new entries, and media search

<!-- changeset: quick-open-navigator-filter-media-search -->

_First in int.115._

**What changed.** Ctrl+P (⌘P on macOS) opens a quick-open list of entries from anywhere in the
editor, even inside a text field, unless another dialog is open (the Content drawer gives way to
it), so the browser's print shortcut never prints while the editor
is open. The navigator filters by title or slug. "Add entry" asks for the title first, when the
entry type has a title field, and derives the slug from it until the slug is edited. The media
library searches, sorts and filters all its files, in a grid or a list.

**To adopt.** Nothing, unless browser tests add an entry by typing only a slug: fill in "Title"
too when the entry type has one.

#### A save never brings back a deleted or moved entry — **behaviour change**

<!-- changeset: save-never-recreates-deleted-entry -->

_First in int.115._

**What changed.** A save of an entry that was deleted or moved since it was opened is now refused
with a 409 (code `ENTRY_GONE`) instead of quietly re-creating it, which undid the other editor's
delete or left a second copy beside a renamed entry. For a renamed entry the editor opens it under
its new name with the changes still in the form, ready to save again. For a deleted one it keeps
the changes and offers "Save as new entry", a deliberate create. This also covers an editor's own
delete or rename that got no answer. Creating an entry is unchanged.

#### Submit names unsaved entries; unanswered writes recover more

<!-- changeset: submit-warns-unsaved-and-unanswered-writes-recover -->

_First in int.115._

**What changed.** Submitting a branch with unsaved edits names the entries the submit leaves
out, and its confirm reads "Submit anyway". After a write the server never answered, the editor
re-reads what it touched: a comment the reload shows counts as posted, otherwise it is a yellow
warning; a rename the re-list shows under its new name keeps that entry selected, otherwise the
rename dialog warns in yellow; and a collection create or details save fills its dialog in again
on the next open, unless a fresh read then shows it landed (a create only once a read rules it
out). The save-outcome toasts name their
entry. A lookup sent as a POST that times out says to try again. Removing a staged entry type
from a new collection goes at once, with Undo in the dialog.

#### Unlabelled fields and block templates show their names as words

<!-- changeset: unlabelled-fields-read-as-words -->

_First in int.115._

**What changed.** A field, group or block template with no `label` shows its name in sentence case,
`metaText` as "Meta text", in its form label, the outline, comment and validation breadcrumbs, the
block picker and the Remove toast.

**To adopt.** Nothing, unless your browser tests find such a field by its raw name. Give it a
`label` to choose the words yourself.

#### Stable releases follow the changes they carry, and ship their changelog

<!-- changeset: stable-releases-from-changesets -->

_First in int.115._

**What changed.** A stable version is now chosen by what it carries: a minor when an entry asks
adopters to act, a patch otherwise. The first one is `0.1.0`. Each stable build ships this
changelog as `node_modules/canopycms/CHANGELOG.md`, with its links pinned to the release commit,
as int builds already do.

**To adopt.** Nothing. With `0.1.0` and later, a `^0.1.0` range takes patches without action.

#### List items and blocks carry a `_key`, and field comments follow it — **behaviour change**

<!-- changeset: list-items-and-blocks-carry-keys -->

_First in int.115._

**What changed.** Every object-list item and block now has a `_key`, a short string that names it
among its list's items. A move or an edit keeps it; Add, insert and Duplicate get new ones. The
editor writes keys into the file on the next save, so the first save of an entry adds a `_key`
line to each of its list items and blocks. Until then, reads give an item without one a key made
from its content. A comment on a field inside a list item or block now follows that item. A
comment whose item was removed stays on the entry, under "Comment on this entry", marked "On a
removed item".

Reads return `_key`, and so does the data a `validateEntry` hook is given: `TypeFromEntrySchema`
types it as an optional `_key?: string` on list items and blocks. A block keeps it beside
`template`, never inside `value`. The unknown-field warnings never report it.

**To adopt.** Rename any schema field named `_key`: the config now refuses it. If your code,
a `validateEntry` hook included, checks content against a strict schema, allow `_key` on list
items and blocks. Don't spread a list item onto a DOM element (`<li {...item}>`), or it renders
a `_key` attribute. `_key` also suits React's `key` when rendering a list.

#### `stampOnPublish` dates a new entry at its first submit

<!-- changeset: datetime-stamp-on-publish -->

_First in int.115._

**What changed.** A top-level `datetime` field can set `stampOnPublish: true`. When Canopy first
submits an entry the base branch does not have, it fills that field, if empty, with the submit's
time, in the commit it pushes. A set value is never overwritten, and an entry already on the base
branch, even renamed or moved, or merged without a Canopy submit, is never stamped. The field's description
states the rule, the submit toast counts the entries dated, and after a submit that succeeds the
editor carries an unsaved draft of a stamped entry onto its stamped version.
The flag is refused off a top-level `datetime`, on `list: true`, and with `required: true`.

**To adopt.** Add `stampOnPublish: true` to the date field your site sorts or labels by, such as
`{ name: 'publishedAt', type: 'datetime', stampOnPublish: true }`. See [Stamping a publication date](README.md#stamping-a-publication-date).

**Now deletable.** A build step or hook that writes a missing publication date into new entries.

#### A left activity rail and a docked content panel

<!-- changeset: editor-activity-rail -->

_First in 0.1.0._

**What changed.** A rail down the editor's left edge opens the content panel, quick open, the
Branches and Comments drawers and the media library, with Settings and the account control at its
foot. Comments open from the rail only, with the unresolved count on the button, and the media
library has its own button instead of a Settings menu item. In a wide side-by-side window the
content panel docks beside the preview and stays open as you move between entries. Its width and
whether it is open survive a reload. Narrower than 1024px, or stacked, it lays over the form
only, so the preview stays in view. Below 1024px the editor also starts stacked until you choose
a layout. Notifications moved to the bottom-right corner, opposite the rail.

#### `editor.subtitle` removed; the tab names the open entry — **breaking (`editor.subtitle` removed)**

<!-- changeset: editor-subtitle-removed-tab-title -->

_First in 0.1.0._

**What changed.** `editor.subtitle` is no longer a config option, and `Editor` no longer takes
`subtitle` or `siteSubtitle`: nothing has shown them since the top bar replaced the old header.
While the editor is mounted, the browser tab reads "Entry label · Site title", or the site title
with no entry open, and your page's own title comes back when it unmounts, unless a page navigated to has set its own.

**To adopt.** Delete `editor.subtitle` from your config; it was no longer shown.

#### The editor takes over the window — **breaking (`EditorPanes` export removed)**

<!-- changeset: editor-takes-over-the-window -->

_First in 0.1.0._

**What changed.** The editor renders as one full-window layer above your page, so a header or
footer your root layout renders no longer pushes it down or makes the page scroll. While it is
mounted, its sign-in and loading screens included, your layout's elements are hidden and out of
the Tab order, and the page does not scroll; unmount restores them. The footer is gone: the version and an "About CanopyCMS" link are
in the Settings menu. The two read-only banners sit in their own row under the header. The
preview/form divider is now keyboard-resizable within the same 15–85% the split was always
stored at, and `react-split-pane` is no longer a dependency.
`EditorPanes`, `EditorPanesProps`, the `PaneLayout` type and the `SPLIT_PERCENT_*` and `DEFAULT_*_SPLIT_PERCENT` constants are
no longer exported from `canopycms/client`. See
[Your root layout](README.md#editor-customization).

**To adopt.** Nothing, unless you import `EditorPanes` or those constants: render `CanopyEditor`
instead, which lays out its own panes. Hiding your site chrome on the editor route is now
optional, but keeping analytics and global fetches out of it is still worthwhile.

**Now deletable.** A wrapper that drops the site header and footer on the editor route only to
stop them shifting the editor.

#### The editor's top bar, with Save all — **behaviour change**

<!-- changeset: editor-top-bar-and-save-all -->

_First in 0.1.0._

**What changed.** The editor's header is a 48px top bar. Its breadcrumb's crumbs navigate: "All
content" opens the content panel, and a collection crumb opens it on that collection. The open
entry's crumb holds the entry menu, whose "Reload entry" is now "Refresh from server". A
"Read-only" chip says why the entry or branch takes no edits. The branch pill shows the branch,
its status and how many entries are unsaved, and its menu lists them; its "Reload all entries" is
now "Refresh branch" and re-reads the entry list too. Beside Save, a caret offers "Save all", which
saves every unsaved entry on the branch and names any it could not save, with the reason, keeping
their changes. The site title and `editor.subtitle` no longer appear in the header; the rail's
monogram carries the site title. Below 62em the breadcrumb takes its own row and the actions wrap, so no control is clipped. A content save refused because the
branch is mid-rebase now carries `code: 'BRANCH_SYNCING'`.

**To adopt.** Nothing, unless your browser tests find the header by its old text: "Reload entry",
"Reload all entries", "Recently modified", "No entry selected", or the file menu's "All content"
item, which the breadcrumb's "All content" replaces.

#### Rename and delete from the entry menu; Save says "Saved" itself — **behaviour change**

<!-- changeset: entry-menu-rename-delete-inline-saved -->

_First in 0.1.0._

**What changed.** The open entry's menu, on its name in the top bar, offers "Rename…" and
"Delete entry", through the same dialogs as the content panel's. On a locked branch both stay in
the menu, blocked, with the reason; for an entry a path rule refuses they are hidden, as in the
content panel. A Save reads "Saving…" on the button, then "Saved" for two seconds, announced to
screen readers, instead of a green "Saved" toast; on a phone the button shows a spinner, then a
check. Failures still show their toast or alert, and Save all its result. Save is the top bar's
one filled button; "Submit for review" and "Withdraw from review" are tinted. From either menu,
deleting the open entry leaves no entry open instead of opening the first, and renaming it keeps
it open under its new name. The delete dialog names the entry.

**To adopt.** Nothing, unless your browser tests wait for a "Saved" toast after Save: wait for the
save request's response, or for the Save button to read "Saved".

#### The preview has a toolbar with device widths, reload and the saved version

<!-- changeset: preview-toolbar -->

_First in 0.1.0._

**What changed.** A toolbar above the editor's preview shows the page's path on your site
(without `editor.previewPrefix` or `?branch=`), which copies on click. Its width selector
renders the page at Fit, Desktop (1280 px), Tablet (768 px) or Mobile (390 px): the iframe takes
exactly that CSS width, so your site's own breakpoints apply, scaled down when the pane is
narrower. The choice persists per browser. Reload reloads the preview, the same action as the
"Live updates off" Retry. "Open saved version" opens the page's `?branch=` URL in a new tab,
which shows the branch's last saved state, without unsaved edits. A preview error now sits
between the toolbar and the page instead of over it, naming the field by its labels. A custom
`renderPreview` gets no toolbar. `PreviewFrame` takes two new optional props, `iframeStyle` and
`onReload`.

#### The preview toolbar holds the highlight toggle and maximizes the preview; the layout toggle moves to the rail

<!-- changeset: preview-toolbar-controls -->

_First in 0.1.0._

**What changed.** The highlight toggle moves from the strip at the editor's right edge into the
preview toolbar, and the layout toggle into the rail, above Settings, so it works with any
preview or none; the strip is gone. The layout button shows the current layout and switches to
the other; while the preview is maximized it says to restore the preview first. Layout, preview
width and highlights persist per browser. Maximize lays the preview over the preview and form
area, without reloading it, and drafts keep reaching it. Restore brings the form back, and so
does Esc unless focus is inside the page. Anything that needs the form restores it too: a click
on a highlighted element, which scrolls to its field, opening the content panel over the form,
or a save refused for field errors. Dragging the divider between preview and form shows the
preview's width over it, and resizing the panes, by drag or key, switches the width to Fit.
Admins with highlights on see an "N unmapped" chip when the page marks fields that don't exist
in the entry. It explains what that means and points to the browser console, which names the
nearest field of each. Editors see no such diagnostics. A custom `renderPreview`, and an entry
with no preview page, get no toolbar.

#### Linear-time mount paths and push refusals, and a fixed message for non-Error gateway failures — **security fix**

<!-- changeset: codeql-release-alerts -->

_First in 0.1.0._

**What changed.** The AI export trims slashes from `AIContentConfig.mountPath`, and the worker
and its GitHub gateway recognise GitHub's refusal of a workflow push, in time linear in their
length; a long run of slashes or a repeated phrase took seconds before. When the gateway fails with
a thrown value that is not an `Error`, the worker gets a fixed message and the gateway's log gets
the value, scrubbed and capped, since it could hold a stack.

### 0.0.67

#### Clerk sign-in works behind CloudFront OAC

**What changed.** `@clerk/nextjs`'s provider makes every `setActive` (sign-in, account or org
switch) wait on a Server Action, whose POST 403s behind `CanopyCmsDistribution`'s OAC, so the wait
never ended. `canopycms-auth-clerk` skips it while the editor is mounted, and exports
`useSkipClerkSetActiveAction()` for Clerk components elsewhere in the CMS build.

**To adopt.** Nothing for the editor, if your edit page uses `useClerkAuthConfig()` or
`ClerkSignIn`. If your CMS build renders `<SignIn>`, `UserButton` or `OrganizationSwitcher` on your
own pages, mount the hook as in
[Clerk components on your own pages](packages/canopycms-auth-clerk/README.md#clerk-components-on-your-own-pages).
Your own Server Actions in the CMS build still 403 behind OAC.

**Now deletable.** Any local patch of `window.__internal_onBeforeSetActive` (or 6.x's
`__unstable__onBeforeSetActive`), and any edge function added only to make Clerk sign-in finish.

#### The editor handles signed-out users itself, so `clerkMiddleware` is optional

**What changed.** The editor treats a 401 from the CMS API as signed out and shows the auth
provider's sign-in screen, over the open editor when a session ends mid-edit, so unsaved edits
survive signing back in. `useClerkAuthConfig()` and `useDevAuthConfig()` supply that screen. The
API verifies tokens from `CLERK_JWT_KEY` alone. `init --auth clerk` writes the same passthrough
`middleware.ts` as dev auth, with `clerkMiddleware` as a commented opt-in.

**To adopt.** Nothing, if your edit page passes one of those hooks into `config.client(...)`. A
custom auth provider adds `editor.SignInComponent`, which receives `EditorSignInProps`. `init` keeps
an existing `middleware.ts` unless you confirm or pass `--force`; either replaces an active
`clerkMiddleware`, so re-apply the commented snippet if you want the edge check.

**Now deletable.**

- A signed-out gate around the editor page, such as `<SignedOut>` wrappers or a `useAuth()` check
  rendering `<RedirectToSignIn />`, and reload-on-401 or "session expired" handling.
- A `clerkMiddleware` kept only to send signed-out visitors to sign-in, or written by an earlier
  `init` if you never chose the edge check, and with it `CLERK_SECRET_KEY` in the deployed CMS runtime.

#### A worker credential can be one field of a JSON secret

**What changed.** The EC2 worker can read one field of a Secrets Manager secret whose value is a
JSON document. Unset, the secret's whole string is the credential, byte for byte; a secret that
parses as a JSON object with no field configured logs a warning. With a field set, every miss fails
fast naming the ARN, the field and the keys present, never a value.

| `CanopyCmsService` prop         | Worker env var                             | Names a field in          |
| ------------------------------- | ------------------------------------------ | ------------------------- |
| `githubTokenSecretJsonField`    | `CANOPYCMS_GITHUB_TOKEN_SECRET_JSON_FIELD` | `githubTokenSecretArn`    |
| `clerkSecretKeySecretJsonField` | `CLERK_SECRET_KEY_SECRET_JSON_FIELD`       | `clerkSecretKeySecretArn` |

**To adopt.** Nothing, unless one of those secrets holds a JSON document: then set the matching
prop. The scaffolded stack fills them from the repository _variables_
`CANOPY_GITHUB_TOKEN_SECRET_JSON_FIELD` and `CLERK_SECRET_KEY_SECRET_JSON_FIELD`
([why the prefix](docs/deploying-to-aws.md#repository-secrets-and-variables)); a stack scaffolded earlier
adds the props to `infrastructure/bin/app.ts` and `infrastructure/lib/cms-stack.ts` and the two `env`
lines to `.github/workflows/deploy-cms.yml`, or re-runs the generator and diffs. `cdk synth` refuses a `…JsonField` prop without its `…SecretArn`, and an ARN carrying the ECS `:KEY::` suffix
(also in `secretsArns`). Don't use CDK's `secretValueFromJson`: it resolves the plaintext into the deployed
resource's configuration, readable by anyone who can describe it. Only `CLERK_SECRET_KEY` goes through Secrets Manager; `CLERK_JWT_KEY` and the publishable
key are public material ([Security Model](docs/deploying-to-aws.md#security-model)).

**Now deletable.** A wrapper that fetches the secret, parses it and re-exports one field into the
worker's environment, such as a `jq` step in user data or a wrapper entrypoint around
`canopy-worker`.

#### The worker can authenticate to GitHub as an App

**What changed.** The worker can act as a GitHub App installation instead of using a token.
`githubToken` is not deprecated and stays the documented default; `canopycms` neither depends on
nor imports `@octokit/auth-app`. Register one App per site, not one shared across repositories:
anyone holding an App's key can mint a token for any of its installations
([why](ARCHITECTURE.md#why-one-github-app-per-site-not-one-shared-across-an-organisation)).

**To adopt with `canopycms-cdk`** (existing stacks need no edit). `CanopyCmsServiceProps` takes
`githubAppId`, `githubAppInstallationId`, `githubAppPrivateKeySecretArn` and
`githubAppPrivateKeySecretJsonField`, and the worker entrypoint builds the credential:

1. Register the App under your organisation, install it on the content repository with
   **Contents: read & write** and **Pull requests: read & write**, and store its PEM private key in
   Secrets Manager. `canopycms init-github-app create -- <command>` does this from a manifest: it
   pipes the key to your command's standard input (or `--key-out <path>` writes a `0600` file), and
   `verify` checks an existing installation's permissions: run it, since an App missing a
   permission only shows up later, as `sync-failed`. `create` needs an interactive terminal and
   never edits an existing JSON secret (create one and point the JSON-field prop at it)
   ([details](docs/deploying-to-aws.md#register-it-with-canopycms-init-github-app)).
2. Set the three props and **remove `githubTokenSecretArn`** (with its JSON field). A partial set
   of the three is refused at synth, and so is an App alongside a token.
3. In the generated workflow, store them as `CANOPY_GITHUB_APP_ID`,
   `CANOPY_GITHUB_APP_INSTALLATION_ID` and `CANOPY_GITHUB_APP_PRIVATE_KEY_SECRET_ARN`: GitHub refuses
   an Actions secret or variable whose name starts with `GITHUB_`. The workflow maps each onto the
   unprefixed variable the CDK app reads. A workflow, `app.ts` or `cms-stack.ts` scaffolded before
   0.0.67 has none of this wiring: re-run `init-deploy aws` and diff.

The private key is ARN-only; passing the key itself is refused at synth. Its ARN joins the worker's
IAM policy automatically, so you need not add it to `secretsArns`. See
[Authenticating as a GitHub App](docs/deploying-to-aws.md#authenticating-as-a-github-app).

```bash
canopycms init-github-app create -- \
  aws secretsmanager create-secret --name canopycms/github-app-key --secret-string file:///dev/stdin
```

**To adopt from your own `CmsWorker` entrypoint.** Supply `githubAppAuth` _instead of_
`githubToken`; both is rejected.

```ts
import { createAppAuth } from '@octokit/auth-app' // YOUR dependency, not canopycms's
import { CmsWorker, normalizeGitHubAppPrivateKey } from 'canopycms/worker/cms-worker'

// ONE instance: it holds the installation-token cache, so sharing it keeps the REST
// and git halves on the same hourly token.
const appAuth = createAppAuth({
  appId,
  installationId,
  privateKey: normalizeGitHubAppPrivateKey(rawPrivateKey),
})

new CmsWorker({
  ...rest,
  githubAppAuth: {
    mintInstallationToken: async () => (await appAuth({ type: 'installation' })).token,
    // A closure, not `authStrategy: createAppAuth` — that would have Octokit build a
    // SECOND instance with its own separate cache.
    octokitAuth: { authStrategy: () => appAuth, auth: {} },
  },
})
```

`normalizeGitHubAppPrivateKey` repairs `\n` escapes and base64-wrapped PEMs, converts PKCS#1 to
PKCS#8, and throws where the key is configured. The worker's git remote and REST client target
github.com. `GitHubService` stays static-token-only.

**Now deletable.** A hand-written entrypoint that existed only to get App auth onto a CDK
deployment; user-data steps that fetched the PEM into the worker's environment; your own PEM
conversion; code that mints a token at boot and holds it (installation tokens last about an hour);
a wrapper that catches and re-throws a mint failure, which drops the HTTP status the task
classifier reads, so a bad key burns every publish's retry budget; and a runbook step that
downloads the `.pem` from the App's settings page.

#### A rotated secret reaches the running worker, without an instance replacement

**What changed.** The worker re-reads a Secrets Manager secret (the GitHub token or the Clerk secret
key) when the operation using it fails. Timings, costs and the store-before-revoke order are in
[Rotating a secret](docs/deploying-to-aws.md#rotating-a-secret).

**To adopt.** Nothing for credentials from `*_SECRET_ARN`, which is every scaffolded deployment. A
GitHub App private key is still read only at boot: store the new key, replace the instance, and
only then delete the old key on GitHub. A plain env var (`CANOPYCMS_GITHUB_TOKEN`,
`CLERK_SECRET_KEY`) is never re-read.

A custom `CmsWorker` entrypoint can pass `refreshGitHubToken?: () => Promise<string | undefined>`,
returning the new token or `undefined` for nothing to do. Core calls it after a failed git sync or
task, at most once per `refreshGitHubTokenMinIntervalMs` (default `60000`; `0` disables it), and
abandons a call still unsettled after `taskTimeoutMs`. Clerk's cache refreshes through
`refreshAuthCache`. `packages/canopycms-cdk/worker/credential-refresh.ts` is the worked example.

**Now deletable.** Automation that runs `cdk deploy` or an instance refresh after rotating a secret
only to pick it up, unless it is for a GitHub App private key.

#### `assetUploadBehavior()` builds the upload route from a bucket alone

**What changed.** `canopycms-cdk` exports a free function taking the same options as
`AssetSupportProps.uploadBehavior` plus the `bucket`:

```ts
import { assetUploadBehavior } from 'canopycms-cdk'

const uploads = new cloudfront.Distribution(this, 'AssetUploads', {
  defaultBehavior: assetUploadBehavior(this, { bucket: assetBucket }),
})
// media.uploadUrl = `https://${uploads.distributionDomainName}/`
```

**To adopt.** Optional. Don't move an existing deployment from `AssetSupport.uploadBehavior()` to
the function: its three CloudFront resources would get new logical IDs and be replaced.

**Now deletable.** An `AssetSupport` instantiated only to reach `uploadBehavior()`. Cross-account,
also check the bucket policy for its grant.

#### The CMS image builds without git, `CanopyCmsService` defaults to arm64, and the CDK app is type-checked — **breaking (deploy), for a stack that sets `platform` without `architecture`**

**What changed.** Mostly for stacks from an earlier `canopycms init-deploy aws` or a hand-copied
`Dockerfile.cms.template`:

1. `next build` reads content from the build context's working tree, never git, a branch clone or
   `.canopy-dev`. The generated `Dockerfile.cms` builder stage installs no git, commits no snapshot
   repository, and sets `ENV CANOPY_BUILD_MODE=true`; the runner stage still installs git.
2. The pnpm Dockerfile copies `pnpm-workspace.yaml` before installing; pnpm 11 keeps its
   `allowBuilds` decisions there.
3. `init-deploy aws` keeps `infrastructure/` out of the app's `tsconfig.json` and `.dockerignore`,
   and the generated workflow type-checks it with `tsc --noEmit -p infrastructure` (tsx, which
   `cdk.json` runs, drops a misspelled prop silently).
4. `CanopyCmsService` defaults to `Architecture.ARM_64` and passes it to the function, from which
   CDK derives a `fromImageAsset` image's platform; the workflow runs on `ubuntu-24.04-arm`.
5. `withCanopy()` adds sharp's libvips to Next's file tracing (not for a static export) and, on
   Next 16 and later, sets `turbopack: {}` when your config has neither `turbopack` nor your own
   `webpack` and it can read your Next version. A webpack build still fails its image transforms
   ([Dual Build Support](docs/deploying-to-aws.md#dual-build-support)).

**Breaking:** a stack setting `platform` on `fromImageAsset` without `architecture` gets an arm64
function while `platform` still decides the image, so `Platform.LINUX_AMD64` builds an image the
function cannot run. A stack setting neither moves to arm64 with a matching image, built under QEMU
on an x86 host ([Where the image is built](docs/deploying-to-aws.md#where-the-image-is-built)).

**To adopt.**

1. Delete `platform` from `fromImageAsset` with its `Platform` import; set `architecture` on
   `CanopyCmsService` only if you want x86_64.
2. Re-run `canopycms init-deploy aws`. It asks before replacing each existing file
   (`--non-interactive` skips them, `--force` replaces everything, including an edited stack), and
   always adds `infrastructure/tsconfig.json`, and the `exclude` entry unless `tsconfig.json` is
   missing, isn't plain JSON, or inherits `exclude` through `extends` (it then tells you to add it). In files you keep, bring
   across: the workflow's "Type-check the CDK app" step before "Configure AWS credentials", with
   `tsconfig.json` in `on.push.paths` (`examples/aws-deployment/deploy-cms.yml` has both);
   `runs-on: ubuntu-24.04-arm`; an `infrastructure` line in `.dockerignore`; and, with pnpm,
   `pnpm-workspace.yam[l]` in the Dockerfile's first `COPY`.
3. A hand-copied `Dockerfile.cms` builds as before; when convenient, delete the builder's git
   install and snapshot commit and add `ENV CANOPY_BUILD_MODE=true` before the build command.

**Now deletable.** The builder's git install and snapshot commit, and any step creating or checking
out the base branch so the build could find it; CI steps attaching a detached HEAD for the same
reason; `platform` on `fromImageAsset`; and, with `withCanopy()`, a hand-written
`outputFileTracingIncludes` entry for libvips and a `turbopack: {}` added only for Next 16's error
(unless under Yarn PnP, where `withCanopy()` cannot read your Next version).

### 0.0.66

#### `media.uploadUrl` routes presigned uploads through your own CDN (#44)

**What changed.** `media.uploadUrl` (s3 adapter; an absolute http(s) URL or a site-relative path)
replaces the `url` that `beginUpload()` returns, leaving the presign's `fields` untouched, so
uploads can be same-origin. See [Media Configuration](README.md#media-configuration) for the
CloudFront behavior it expects.

**To adopt.** Optional. Set it from an environment variable: a site-relative value works only where
that path routes to the bucket, so it 404s under `next dev`.

**Now deletable.** The bucket CORS rule naming your editor's origin, once uploads are same-origin.
`AssetSupport`'s `editorOrigins` is then unused; standalone mode still needs either it or
`uploadBehavior`.

#### `media` config rejects unknown keys

**What changed.** Each branch of `mediaSchema` is `.strict()`, so a misspelled key under `media`
fails validation, naming it.

**To adopt.** Fix or remove the key.

#### `AssetSupport` and `CanopyCmsService` take an execution role, so its ARN is derivable without a construct reference (#42)

**What changed.** `CanopyCmsServiceProps.lambdaRole?: iam.Role` (and
`AssetSupportProps.transformRole`, which since [S3-only assets](#canopycms-cdk-assetsupport-serves-images-from-s3-only--breaking)
needs `lazyPublicTransforms: true`) let you pass a deterministically named role, so a cross-account
bucket's stack computes `arn:aws:iam::<account>:role/<name>` from literals instead of a
`Fn::GetStackOutput` reference only the CDK CLI resolves. The constructs re-attach
`AWSLambdaBasicExecutionRole` (and the VPC policy) that `lambda.Function` drops from a role you
pass. See [Cross-account asset bucket](docs/deploying-to-aws.md#cross-account-asset-bucket).

**To adopt.** Optional:

```ts
const roleName = `canopy-cms-${tier}` // derive it however you name things
const role = new iam.Role(this, 'CmsRole', {
  roleName,
  assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
})
new CanopyCmsService(this, 'Cms', { /* ... */ lambdaRole: role })

// In the bucket's stack, in the other account - no reference, just literals:
const principal = new iam.ArnPrincipal(`arn:aws:iam::${tierAccount}:role/${roleName}`)
```

A named role needs `CAPABILITY_NAMED_IAM` and cannot be replaced in place without a rename. The type
is `iam.Role`, not `IRole`: `addManagedPolicy` does nothing on an imported role, so create the role
in the compute's stack rather than passing `Role.fromRoleArn`.

**Now deletable.** A `Fn::GetStackOutput`-producing cross-stack reference, a `CfnOutput`-plus-manual
wiring step, or an asset grant scoped to the whole compute account because the role could not be
named.

#### `AssetSupport.attachTo()` and `CanopyCmsDistribution`'s `assetSupport` prop order the asset behaviors for you (#41)

**What changed.** CloudFront takes the first matching behavior, so `/assets/*` listed before
`/assets/t/*` (as alphabetizing does) sends every derivative to the wrong behavior.
`AssetSupport.attachTo(distribution, overrides?)` adds `/assets/t/*` then `/assets/*`, merging
`overrides` (`Partial<cloudfront.AddBehaviorOptions>`) into both. `CanopyCmsDistribution` takes
`assetSupport` and `assetBehaviorOverrides` and calls it for you. Its synth checks refuse
`/assets/*` before `/assets/t/*`, the literal `assets`/`assetsTransform` keys spread from
`assetBehaviors()`, `assetSupport` while `additionalBehaviors` still lists an asset pattern, and
`assetBehaviorOverrides` without `assetSupport`. `assetBehaviors()` is unchanged, and a bespoke
`cloudfront.Distribution` calls `attachTo()` directly.

**To adopt.** Optional, but don't do half of it. Replace a hand-written

```typescript
additionalBehaviors: {
  '/assets/t/*': assetSupport.assetBehaviors().assetsTransform,
  '/assets/*': assetSupport.assetBehaviors().assets,
},
```

with the prop, carrying any per-behavior options (such as a tier's basic-auth viewer-request
function, without which `/assets/*` is anonymously readable) as overrides:

```ts
new CanopyCmsDistribution(this, 'Dist', {
  ...yourExistingDistributionProps,
  assetSupport,
  assetBehaviorOverrides: {
    functionAssociations: [{ function: tierAuthFn, eventType: FunctionEventType.VIEWER_REQUEST }],
  },
})
// on a bespoke distribution, pass the same object as attachTo's second argument
```

**Now deletable.** The hand-ordered `additionalBehaviors` block, and comments reminding you of the
order. Keep `assetBehaviors()` only if the two behaviors must differ, with your own assertion on
the synthesized `CacheBehaviors` order.

#### `canopycms-auth-clerk` supports Clerk Core 3 (`@clerk/nextjs` 7.x, `@clerk/backend` 3.x)

**What changed.** Peer ranges are `@clerk/nextjs: ^6.0.0 || ^7.0.0` and
`@clerk/backend: ^2.0.0 || ^3.0.0`. Networkless `verifyToken` PEM verification still works.

**To adopt.** Optional. Core 3 needs `<ClerkProvider>` inside `<body>`, not around `<html>`
(`apps/example1/app/layout.tsx`); a dual-build editor layout is already inside `<body>`. If you
render `AccountComponent` yourself with `afterSignOutUrl`/`signOutUrl`, move them to
`ClerkProvider`'s `afterSignOutUrl` or a `SignOutButton`. If you keep `clerkMiddleware`, it needs a non-empty `secretKey`.
`CLERK_ENCRYPTION_KEY` does not apply to
the scaffold's commented `clerkMiddleware` snippet, which passes only `jwtKey`. Node must be >= 22.12.0 for every CanopyCMS
package regardless.

```tsx
<html lang="en">
  <body>
    <ClerkProvider>{children}</ClerkProvider>
  </body>
</html>
```

#### `CanopyCmsService` gains `settingsBranch`, and the generated stack derives both branches from `canopycms.config.ts` (#39)

**What changed.** `settingsBranch` sets the worker's `CANOPYCMS_SETTINGS_BRANCH`; it and
`baseBranch` are checked against git's branch-name rules at synth. The generated
`infrastructure/lib/cms-stack.ts` imports `canopycms.config.ts` and passes
`baseBranch: canopyConfig.server.defaultBaseBranch` and
`settingsBranch: canopyConfig.server.settingsBranch`.

**To adopt.** Regenerate `cms-stack.ts` or copy the import and two lines; your own stack sets both
props to match `canopycms.config.ts`. **Do this now if your default branch is not `main` or you set
`settingsBranch`**: the worker otherwise exits at start or syncs a different settings branch than
the Lambda writes. From int.110, prod detects an unset base branch from the repository's
default branch ([Prod detects an unset `defaultBaseBranch`](#prod-detects-an-unset-defaultbasebranch-instead-of-assuming-main--behaviour-change-startup-can-fail)).

**Now deletable.** Runbook steps keeping `CANOPYCMS_BASE_BRANCH` or a settings-branch override in
sync with `canopycms.config.ts` by hand.

#### `CLERK_JWT_KEY` is a repository **variable**, not a secret (#37)

**What changed.** The generated `deploy-cms.yml` reads `${{ vars.CLERK_JWT_KEY }}`: it is Clerk's
public JWKS PEM, used only to verify signatures.

**To adopt.** If you regenerate or copy the workflow, move `CLERK_JWT_KEY` from repository secrets
to variables (Settings → Secrets and variables → Actions → Variables); `bin/app.ts` refuses the
deploy at synth while it is unset. Check that `bin/app.ts` passes `CLERK_SECRET_KEY` as
`clerkSecretKeySecretArn` (read by the worker), never in the Lambda's `environment`, unless you keep
`clerkMiddleware` ([Security Model](docs/deploying-to-aws.md#security-model)).

#### `readByUrlPath` answers only where `listEntries` publishes — **breaking (routing)**

**What changed.** For every entry, `readByUrlPath(item.urlPath)` reaches it and no other URL does.
These now return `null`: `/<collection>/<entryTypeName>` (which reached the collection's index
entry) and `/<collection>/<entryTypeName>/<slug>`; and an entry whose type token on disk its
collection does not declare (a type renamed without renaming files, or a collection declaring no
entry types); such entries were already missing from listings, static params and the sitemap.
Those entries stay editable, renameable and deletable. `read({ entryPath: 'content/home' })` still
addresses a singleton, defaulting the slug to the entry type's name. A legacy untyped file
(`overview.json`) is still readable by URL but invisible to listings; rename it into the
`{type}.{slug}.{id}.{ext}` grammar.

**To adopt.** On a catch-all route, request `/<collection>/<entryTypeName>` and
`/<collection>/<entryTypeName>/<some-slug>` for a few type names and confirm a 404 (under
`next dev` or `output: 'standalone'` they were served). If you renamed an entry type without
renaming its files, rename them or declare the type. A build does not flag them; they are the files missing from
`listEntries()`.

**Now deletable.** Per-route `entryType` gates that only reject a URL that should not have resolved
(keep a branch that dispatches between templates), catch-all filters dropping entry-type names, and
tests asserting a specific phantom URL returns `null`.

#### Static exports are reproducible: `CANOPY_BUILD_ID` pins the build id, and the AI manifest stops baking a wall clock — **breaking (type-level)**

**What changed.** `withCanopy(..., { staticBuild: true })` uses `CANOPY_BUILD_ID` as Next's build id
(your own `generateBuildId` still wins; non-static builds ignore it). `generate-ai-content` records
`buildId` from it in `public/ai/manifest.json`, and pins `generated` to `SOURCE_DATE_EPOCH`, or
omits it when a build id is set without one. `AIManifest.generated` is `string | undefined`.

**To adopt.** Guard reads of `AIManifest.generated`. To make an export reproducible, export
`CANOPY_BUILD_ID` for both `next build` and `generate-ai-content`, and `SOURCE_DATE_EPOCH` to keep
the manifest's timestamp. The id is 1-255 characters of `[A-Za-z0-9._-]`, not `.` or `..`; an
unusable value is ignored with a warning. Derive it from a tree hash, not a commit SHA or date,
which a rebase changes for an identical tree.

**Now deletable.** A `generateBuildId: () => process.env.<YOUR_VAR> || null` line, **only if** you
pass `{ staticBuild: true }` (on other builds it un-pins the id). Written with `??`, such a line
ships an empty build id from an empty variable. Also a post-build step rewriting the manifest's
`generated`.

### 0.0.65

#### `canopycms-cdk`: CloudFront waits as long as the CMS Lambda, and the worker boots from AL2023's Node 22

**What changed.**

- `CanopyCmsDistribution` takes `originReadTimeout`, defaulting to 60 seconds, the CMS Lambda's
  default `timeout` (`cmsService.timeout` exposes the actual one); synth refuses more than 60
  seconds. Without a `certificate`, it refuses a stack region other than `us-east-1`, where
  CloudFront needs its certificate, when the region is known at synth.
- The worker installs Node 22 with `dnf` and runs `/usr/bin/node-22`; a failed boot step shuts the
  instance down so the group replaces it. Its IAM policy covers `githubTokenSecretArn` and
  `clerkSecretKeySecretArn` as well as `secretsArns`. The bot token never stays in
  `remote.git`'s config on EFS, and one an earlier worker left there is scrubbed.
- An `/assets/t/` URL whose slug is not the asset's own answers 404; `assetUrl` keeps the stored
  `src`'s slug, so the URLs it builds are unaffected.
- `canopycms worker run-once` exits 1 on an unknown `CANOPY_AUTH_MODE`.

**To adopt.** If you override `CanopyCmsService`'s `timeout`, pass
`originReadTimeout: cmsService.timeout` (the generated stack does). A hand-installed worker runs
`dnf install -y nodejs22` and sets `ExecStart=/usr/bin/node-22 index.js`. The generated
workflow reads the bot-token ARN from the secret `CANOPY_GITHUB_TOKEN_SECRET_ARN` (GitHub refuses
`GITHUB_`-prefixed names): store it under that name. In a kept `Dockerfile.cms`, change both
`node:20-slim` stages to `node:22-slim`; in `deploy-cms.yml`, set `node-version: 22`.

#### `canopycms init` scaffold fixes

**What changed.** `init` writes `middleware.ts` in the app directory's parent (`src/` for
`--app-dir src/app`), leaves an existing `next.config.js`/`.mjs` alone and prints the wiring,
creates `.gitignore` with `.canopy-dev/` when absent, and the generated workflow deploys on
`next.config.*`, `middleware.ts` and `public/**` changes.

**To adopt.** Check what an earlier `init` left: a `middleware.ts` at the root of a `src/app`
project, which Next never loads (move it into `src/`); a `next.config.ts` beside a `.js`/`.mjs`
config, which Next ignores (wrap the loaded one in `withCanopy` and delete it); `.canopy-dev/`
missing from `.gitignore`; and those three paths missing from `deploy-cms.yml`'s `on.push.paths`.

### 0.0.64

#### `basePath` deployments are supported, and `assetUrl`'s `baseUrl` is now safe for path prefixes (#24)

**What changed.** `assetUrl()`/`assetSrcSet()`'s `baseUrl` accepts a same-origin path prefix
(`'/preview-123'`): an absolute `src` is returned untouched, and a prefix without a leading slash is
normalized. A top-level `basePath` config key makes the editor's API calls and preview pane work
under a Next.js `basePath`.

**To adopt.** Under a `basePath`, state it in your Canopy config too (CanopyCMS cannot read
`next.config`):

```typescript
// canopycms.config.ts
basePath: process.env.NEXT_PUBLIC_BASE_PATH,
```

Then pass `baseUrl` to `assetUrl` only if Next serves `/assets` (local adapter, `next dev`, S3 with
no distribution): `assetUrl(image, { width: 960, baseUrl: BASE_PATH })`. Assets on CloudFront via
`AssetSupport` stay at the distribution root; pass no `baseUrl` (mount table under "Where `/assets`
is mounted" in [Media Configuration](README.md#media-configuration)). Two traps:

- Don't pass a deployment `basePath` to `contentStaticParams({ basePath })`; that option filters by
  a nested route prefix and emits zero params, building green.
- Body images bypass `assetUrl()`; under a `basePath` they need the README's `img` override, which
  roots a page-relative src onto the base, so make those root-relative first.

**Now deletable.** A prefixing wrapper re-exporting `assetUrl`/`assetSrcSet`, and a local "strip
trailing slashes" helper (`stripTrailingSlashes` is in `canopycms/server`).

#### `select` fields infer their own options — **breaking (type-level)**

**What changed.** `TypeFromEntrySchema` infers a `select` as the literal union of its options'
values (`'draft' | 'published'`), not `string | number`. Options must be literals at the type level
(`defineEntrySchema` or `as const`); an array typed `SelectOption[]`, or no options, falls back to
`string`. `''` is not in the union, though the validator accepts it for any field not marked
`required: true`: compare cleared
values before they reach the typed surface, or add `''` to the options.

**To adopt.** Fix comparisons against strings that are not options (now "no overlap" errors), and
assignments of a plain `string` into a select value. Rename a custom field type's own `options`
property, which is now a reserved key. Grep for `typeof value === 'number'` branches, which now
narrow to `never` silently.

**Now deletable.** Casts or allowlists re-narrowing a select value to the app's own union, and
`typeof v === 'string'` guards that only stripped `number`.

#### Listings resolve references, and a resolved reference carries `urlPath` and optionally its body (#16) — **breaking (type-level)**

**What changed.**

- `listEntries()`, `buildContentTree()` and `collectRoutableEntries` take `resolveReferences`
  (default `false`; `read()`'s is `true`), resolving references at any depth, including in blocks,
  at one read per distinct target per call. Path ACLs are not applied to resolved targets, as with
  `read()`.
- Every resolved reference carries `urlPath`, the same URL `listEntries` publishes.
- `includeBody: true` on a reference field adds the target's body, under the target type's body
  field name.
- `TypeFromEntrySchema` adds `ResolvedReferenceMeta` (`id`, `slug`, `collection`, `urlPath`), which
  are reserved: they win over target fields of those names; read the target directly for its own
  field.
- A save collapses a resolved reference back to its id. A reference saved through the editor on an
  earlier version may hold an object instead of a 12-character id (replace it with its own `id`), or
  `null` where its target had been deleted (the id is only in git history).

For what a target the reader may not see, or a missing one, resolves to, see
[References](#a-reference-resolves-to-its-target-a-restricted-stub-or-a-missing-stub--security-fix-breaking-types-and-build).

**To adopt.** Turn on `resolveReferences` for surfaces that read inside references (search indexes,
feeds); leave it off for static params and sitemaps. Add `& ResolvedReferenceMeta` (from
`canopycms`) where an exact-shape type stops compiling. Set `includeBody: true` on fields whose
target prose you render, or leave the body field out of `resolvedSchema`.

```ts
const entries = await ctx.listEntries({ resolveReferences: true })
```

**Now deletable.** A second `read()` pass over a listing to resolve ids, a surface rebuilt on
per-entry `read()` to dodge the gap, a contentId → URL index built by a second content pass,
`resolveReferences: false` forced by that index, and a follow-up `read()` only for a target's body.

#### Editor saves keep comments, and report content keys the schema does not define (#29)

**What changed.** A save re-serialises onto the file's parsed document, so YAML and frontmatter
comments survive ([int.101 extends this to formatting](#a-save-rewrites-only-what-changed)). Unknown
content keys come back as `validationWarnings` on save ("Saved with warnings"), and a production
build's `collectStaticPaths`/`collectRoutableEntries` print one warning listing them by path. Nothing
is rejected or stripped.

**To adopt.** Expect the first build to list keys you no longer use: add each to the schema or
delete it.

**Now deletable.** Conventions keeping notes out of content files, scripts diffing content keys
against a schema, and `?? fallback`s kept because nobody knew whether a field was populated.

#### An `index` entry answers only at its collection's URL, and a contested URL fails the build — **breaking (routing)**

**What changed.** `readByUrlPath('/guides/index')` (any case) returns `null`; the index entry
answers at `/guides`. A collection named `index` resolves at `/x/index` to its own index entry. A
production build fails when two entries compute the same `urlPath`, listing each; creating or
renaming an entry into one is refused with 409, renaming a collection into one with 400. An entry
beside a same-named sibling collection with no index entry is not contested. A save of an entry
already contested still succeeds. `read()`/`readByUrlPath()` `path` collapses an index slug and
strips the content root from root-level entries.
[0.0.66](#readbyurlpath-answers-only-where-listentries-publishes--breaking-routing) closes the
remaining extra URLs.

**To adopt.** A `shape: 'single'` (`[slug]`) static-params route no longer emits the collection's
index entry, so that page can silently stop building: move it to the collection's own route
(`app/posts/page.tsx`). For a contested URL, rename or remove one of each pair. A hand-rolled
`generateStaticParams` over `listEntries` doesn't fail; call `findDuplicateUrlPaths` there, over
`listEntries()` (`collectRoutableEntries()` drops the `entryPath` naming the offenders):

```ts
import { findDuplicateUrlPaths } from 'canopycms/server'

const canopy = await getCanopyForBuild()
const duplicates = findDuplicateUrlPaths(await canopy.listEntries())
```

**Now deletable.** Route guards rejecting a `.../index` URL, duplicate-URL integrity tests, and
editor-side checks for a contested URL.

#### Sitemap `pathFor`, and modelling a page served at `/` as a root `index` entry

**What changed.** An entry with slug `index` answers at its collection's path (`/` at the root). For a URL that
can't be modelled, `generateContentSitemap` takes `pathFor: (entry) => string | null`, keeping the
entry's `noindex`, `lastModified` and `priority` handling; `null` keeps the structural path, and an
empty string throws. `extraUrls` is for URLs with no entry behind them.

**To adopt.** To re-model a singleton served at its collection's path (such as home at `/`):

1. `git mv home.home.<id>.json home.index.<id>.json`; type and id are unchanged.
2. Change `read({ entryPath: 'content/home' })` to `readByUrlPath('/')` (`'/<collection>'`
   elsewhere), or pass `slug: 'index'`.
   Otherwise the build is green with a 404 at `/`: check the emitted HTML.
3. Drop the sitemap workaround and check `sitemap.xml`; redirect the old URL if it was indexed.

```ts
pathFor: (entry) =>
  entry.entryType === 'article' ? entry.urlPath.replace(/^\/articles\//, '/blog/') : null,
```

**Now deletable.** An `exclude` plus `extraUrls` pair re-adding a page's real URL, and hand-derived
`noindex`/`lastModified` beside an extra URL.

#### A slug that cannot round-trip through a URL fails the build, and the CMS refuses to create one — **breaking (build)**

**What changed.** A slug must be lowercase letters, numbers and hyphens, starting with a letter or
number, and at most 64 characters. A production build fails listing every entry whose slug isn't (such as
`post.getting.started.guide.<id>.md`, which built and then 404'd), and a create or rename to one is
refused with 400. Existing entries stay readable and renameable.

**To adopt.** Build once; rename the slug segment of each listed file
(`post.getting-started-guide.<id>.md`), in the editor or with `git mv`, and fix hand-written links.
Slugify generated content the same way.

**Now deletable.** CI checks walking filenames for unservable slugs, and editor-side slug checks.

### 0.0.63

#### `required: false` infers an optional property (#14) — **breaking (type-level)**

**What changed.** `TypeFromEntrySchema` emits an explicitly `required: false` field as `name?: T`,
at every level, instead of `name: T | undefined`. A field omitting `required` is still required.

**To adopt.** Change hand-written interfaces declaring `subheading: string | undefined` to
`subheading?: string` (or derive them from the schema). Audit `Required<…>` on schema-derived types.
Under `exactOptionalPropertyTypes: true`, omit keys instead of assigning `undefined`, and use
`skipLibCheck: true` (the Next.js default): with `skipLibCheck: false` the package does not compile.

**Now deletable.** `: undefined,` lines that only satisfied a `required: false` field.

#### Sitemap and SEO metadata helpers (#10, #10a)

**What changed.** `collectRoutableEntries`, `extractSeoFields`, `isNoindexEntry`, `resolveSeoUrl`,
`withTrailingSlash` and `isAbsoluteUrl` from `canopycms/server`; `defineSeoFieldGroup()` from
`canopycms`; `generateContentSitemap` and `entryToMetadata` from `canopycms-next`, bound on
`createNextCanopyContext`'s result. See
[Sitemap and SEO Metadata](README.md#sitemap-and-seo-metadata). Every routable entry type is in
the sitemap unless `exclude`d or `noindex`; one `noindex` predicate drives both robots metadata and
sitemap exclusion. `trailingSlash` is never inferred. `lastModified` defaults to `updatedAt`, a
filesystem mtime. An empty SEO field counts as unset. `siteUrl` must be absolute, colliding URLs are
deduped with a warning, and a schema-invalid or unparseable content file fails a production build,
sitemap included.

**To adopt.**

```ts
// app/lib/canopy.ts — bind the sitemap helper once
export const contentSitemap = async (options: GenerateContentSitemapOptions) => {
  const context = await canopyContextPromise
  return context.generateContentSitemap(options)
}

// app/sitemap.ts
export const dynamic = 'force-static' // required for output: 'export'
export default () =>
  contentSitemap({
    siteUrl: SITE_URL,
    trailingSlash: true, // match your framework's routing config
    exclude: (entry) => entry.entryType === 'author', // types with no page of their own
  })

// app/posts/[slug]/page.tsx — without the type argument `result.data` is `unknown`
const result = await readByUrlPath<PostContent>(`/posts/${slug}`)
return entryToMetadata(result?.data, {
  path: `/posts/${slug}`,
  siteUrl: SITE_URL,
  fallbackTitle: result?.data.title,
})
```

Exclude entry types with no page of their own. Pass `seo` once to `createNextCanopyContext`, not
per call. With `defineSeoFieldGroup({ group: 'seo' })`, include the same `group` in
that `seo` option. Add `defineSeoFieldGroup()` to schemas with SEO fields; map an existing group with
`seo: { fields: { title: 'yourName' } }` rather than keeping both. Pass a `lastModified` callback for a
real content date, or return `undefined` from it to omit `<lastmod>`. Write `app/robots.ts` yourself.

**Now deletable.** A sitemap over a hardcoded list of entry types, a hand-written `Metadata` mapper,
a local `withTrailingSlash`/`absoluteUrl` pair, and a content walk only for sitemap dates.

#### The build guard ignores files that were never entry-shaped

**What changed.** The build fails only on a file that could have been an entry: four or more
dot-separated segments, or three whose first names an entry type in that collection. A
`README.md` or a `5NVkkrB1MJUv.profile.json` sibling artifact builds clean; dot- and
underscore-prefixed files are skipped.

**To adopt.** Move back, or rename back, a sibling artifact you moved or renamed to dodge the guard;
`readSibling` reads it beside its entry.

#### `canopycms init` scaffolds `defaultBranchAccess: 'deny'` and public read

**What changed.** New scaffolds write `defaultBranchAccess: 'deny'` and
`defaultPathAccess: { read: 'allow' }`
([Public read on server deployments](README.md#public-read-on-server-deployments)).

**To adopt.** An older scaffold's `defaultBranchAccess: 'allow'` is wider than recommended;
consider `'deny'`. If you deleted `defaultPathAccess: { read: 'allow' }`, anonymous visitors get no content until you
restore it: `readByUrlPath` pages 404 and `read()` throws; non-admin signed-in users without a path rule get 403 from
the API.

#### Read and listing helpers replace hand-rolled parsing (#1, #2, #3, #4, #17)

**What changed.**

| API                                                        | From                 | Replaces                                                   |
| ---------------------------------------------------------- | -------------------- | ---------------------------------------------------------- |
| `parseTypedFilename(name, entryTypes?)`                    | `canopycms/server`   | splitting `{type}.{slug}.{id}.{ext}` filenames             |
| `defaultBuildPath(path, root, kind)`                       | `canopycms/server`   | a copy of `buildContentTree`'s default `buildPath`         |
| `meta.entryType`, `meta.entryId` on `read`/`readByUrlPath` | —                    | parsing type or id out of `meta.physicalPath`              |
| `updatedAt` on `listEntries` items                         | —                    | an `fs.stat` walk of the content root                      |
| `createBuildCanopy(config, options)`                       | `canopycms/server`   | a script's own services + context + admin-user boot        |
| `resolveEntryTitle(data, options)`                         | `canopycms(/server)` | a `title ?? name ?? humanize(slug)` chain                  |
| `toPlainText(markdown)`                                    | `canopycms/ai`       | a Markdown/MDX stripper that drops custom components' text |

`parseTypedFilename` returns `null` for an id that isn't 12-character Base58 (no `0 O I l`).
`meta.entryType` comes from the filename: for a legacy `{slug}.{ext}` file it is the collection's
default type and `entryId` is `undefined`, and it may name a type the schema no longer declares.
`updatedAt` is a filesystem mtime, reset by a fresh clone. `createBuildCanopy` bypasses all ACLs:
scripts only, never request handling. `buildPath` still replaces the default rather than composing
with it. Composing search documents is left to you; these are the shared pieces. To find a filename
parser, look for `.split('.')` or `lastIndexOf('.')` on content filenames, often in link-check or
slug-collision tests.

**To adopt.**

```ts
import { createBuildCanopy, resolveEntryTitle } from 'canopycms/server'
import { toPlainText } from 'canopycms/ai'

const canopy = await createBuildCanopy(config.server, { entrySchemaRegistry })
for (const entry of await canopy.listEntries()) {
  const title = resolveEntryTitle(entry.data, { schema: entry.schema })
  const body = typeof entry.data.body === 'string' ? toPlainText(entry.data.body) : ''
}
```

Dispatch on `result.meta.entryType` with a default case.

**Now deletable.** Each "Replaces" column above, plus route-level guard-and-delegate blocks that
re-checked an entry's type (a `switch` on `meta.entryType` can merge them into one catch-all).

#### `BlockComponentRegistry`: exhaustive block → component types (#13)

**What changed.** `BlockComponentRegistry<Blocks>` (types only, from `canopycms`; `BlockValueOf<Blocks, 'hero'>`
gives one template's value type) requires exactly
one component per block template name when written as an object literal. See
[Block Component Registries](README.md#block-component-registries) and
`apps/example1/app/components/PostView.tsx`.

```ts
import type { BlockComponentRegistry } from 'canopycms'

type Blocks = Page['blocks'][number]

const blockRegistry: BlockComponentRegistry<Blocks> = {
  hero: ({ data }) => <HeroSection headline={data.headline} />,
  cta: ({ data }) => <CtaSection title={data.title} />,
  // Missing a key here, or a key that doesn't match a template name, is a compile error.
}
```

**Now deletable.** A `switch (block.template)` with a silent `default`, and tests matching handled
templates against the schema.

#### Reusable field fragments, plus `defineFieldFragment()` (#15)

**What changed.** Spreading a `const` field array into several schemas, and nesting
`defineInlineFieldGroup()` inside a block template, are documented
([Reusable Field Fragments](README.md#reusable-field-fragments)); `defineFieldFragment()` is an
identity helper for them.

```ts
const ctaFields = defineFieldFragment([
  { name: 'ctaLabel', type: 'string' },
  { name: 'ctaHref', type: 'string' },
])
const heroSchema = defineEntrySchema([{ name: 'headline', type: 'string' }, ...ctaFields])
```

**Now deletable.** A field cluster spelled out by hand in several schemas; override a differing
field by composing from the same `const` field object.

#### Shared/referenced blocks are documented (#16)

A block template holding a `reference` field is a shared block; `read()`/`readByUrlPath()` resolve
it, and listings do with
[`resolveReferences`](#listings-resolve-references-and-a-resolved-reference-carries-urlpath-and-optionally-its-body-16--breaking-type-level)
(0.0.64). See [Shared / Referenced Blocks](README.md#shared--referenced-blocks).

**Now deletable.** A second `read()` in page code to unwrap a shared block's reference.

#### `checkPathAccess` removed from `CanopyServices`

**What changed.** It was bound with an empty rule set, so it always returned the default decision.

**To adopt.** Replace `context.services.checkPathAccess` with
`context.services.createContentAccessChecker(...)`, which resolves the real rules.

### 0.0.62 and earlier

Not retro-documented, apart from these:

- **`rich-text` was removed** (breaking). Change a `type: 'rich-text'` field to `type: 'markdown'`.
- **Content IDs are 12-character Base58** without `0 O I l`. An entry with a hand-rolled ID
  containing one never loads: it is skipped silently in the editor and `next dev`, and fails a
  production build. Use `generateId()` from `canopycms/server`.

#### The registry is keyed by entry-type name (0.0.42)

**What changed.** `createEntrySchemaRegistry` keys are the entry-type names that `.collection.json` files name in `entry.schema`, and `EntryTypesFromRegistry` derives the typed entry-type map from them. Schema-variable keys (`{ postSchema }`) still work but derive nothing; [README's registry convention](README.md#convention-why-key-the-registry-by-entry-type-name) says when to keep them.

**To adopt.**

1. Rename the keys in `schemas.ts`: `{ postSchema, authorSchema }` becomes `{ post: postSchema, author: authorSchema }`.
2. Rename every `entry.schema` string in `content/**/.collection.json` to match (`"schema": "postSchema"` becomes `"schema": "post"`), then confirm nothing is left with `grep -r 'Schema"' content/`.
3. Add `export type EntryTypes = EntryTypesFromRegistry<typeof entrySchemaRegistry>` and derive the per-schema aliases from it (`type PostContent = EntryTypes['post']`).
4. Pass `EntryTypes` as the second generic wherever you call `buildContentTree`, so `meta.indexEntry.data` narrows on `meta.indexEntry.entryType`.
5. Run `pnpm typecheck`. A `.collection.json` still naming an old key fails `next build` with `Schema reference "postSchema" ... not found in registry. Available schemas: ...`; in the editor, that entry type shows as unavailable.

Content files, frontmatter and `.canopy-meta/` caches are untouched; in dev, editing a `.collection.json` invalidates the schema cache.

**Now deletable.** A hand-written interface of `TypeFromEntrySchema<typeof xSchema>` members that existed only to type `buildContentTree`'s second generic.
