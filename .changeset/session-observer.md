---
'canopycms': minor
'canopycms-auth-clerk': minor
'canopycms-auth-dev': minor
---

### Signing out removes the editor from the page at once — **security fix**

<!-- migration
area: Auth
action: Custom auth providers
row: Add `editor.SessionObserver` so sign-out clears the screen
-->

**What changed.** The editor learned of a sign-out only when a request came back 401. Where Clerk returns to the editor's own URL after sign-out, that is a client-side navigation, so the last person's content and drafts could stay on screen for whoever used the browser next. The editor now unmounts as soon as the auth provider starts a sign-out or reports another user, before any request, and reopens only for someone the server accepts. A session cookie that outlives its sign-out no longer reopens it. If a session ends mid-edit, unsaved field edits come back when the same person signs in again; other unsaved state, such as an open dialog, does not.

**To adopt.** Nothing for `useClerkAuthConfig()` or `useDevAuthConfig()`. A custom provider sets `editor.SessionObserver` to a component that renders nothing and calls its `onUserChange` prop on each change: with the user id the API uses, `null` when nobody is signed in, or `undefined` while it is loading or signing someone out (type `EditorSessionObserverProps` from `canopycms/client`). See [Protect editor routes](../README.md#5-protect-editor-routes).
