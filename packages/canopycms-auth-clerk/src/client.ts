'use client'

import { useClerk } from '@clerk/nextjs'
import { UserButton } from '@clerk/nextjs'
import type { CanopyClientConfig } from 'canopycms/client'
import { ClerkSignIn } from './ClerkSignIn'
import { useSkipClerkSetActiveAction } from './skip-set-active-action'

export { ClerkSignIn, type ClerkSignInProps } from './ClerkSignIn'
export { useSkipClerkSetActiveAction } from './skip-set-active-action'

export interface ClerkAuthConfigOptions {
  /** Where `onLogoutClick` goes after sign-out. Defaults to the editor page it was clicked on. */
  afterSignOutUrl?: string
}

/**
 * Clerk's auth handlers and components for the editor, including the sign-in screen
 * (`ClerkSignIn`), with or without `clerkMiddleware`. Customize it at module scope:
 * `SignInComponent: (p) => <ClerkSignIn {...p} signInProps={...} />`.
 *
 * The account button is Clerk's `<UserButton>`, which follows only your `<ClerkProvider>`'s
 * `afterSignOutUrl`: set it to the editor's URL. `onLogoutClick` runs if you replace that button.
 *
 * @example
 * ```tsx
 * import { useClerkAuthConfig } from 'canopycms-auth-clerk/client'
 * import config from '../../canopycms.config'
 *
 * export default function EditPage() {
 *   const clerkAuth = useClerkAuthConfig()
 *   const editorConfig = config.client(clerkAuth)
 *   return <CanopyEditorPage config={editorConfig} />
 * }
 * ```
 */
export function useClerkAuthConfig(
  options: ClerkAuthConfigOptions = {},
): Pick<CanopyClientConfig, 'editor'> {
  const { signOut } = useClerk()
  useSkipClerkSetActiveAction()

  return {
    editor: {
      AccountComponent: UserButton,
      SignInComponent: ClerkSignIn,
      onLogoutClick: async () => {
        try {
          await signOut({
            redirectUrl: options.afterSignOutUrl ?? window.location.href.split('#')[0],
          })
        } catch (error) {
          console.error('Failed to sign out:', error)
        }
      },
    },
  }
}
