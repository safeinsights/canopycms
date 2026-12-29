'use client'

import { useClerk } from '@clerk/nextjs'
import { UserButton } from '@clerk/nextjs'
import type { CanopyClientConfig } from 'canopycms/client'
import { ClerkSessionObserver } from './ClerkSessionObserver'
import { ClerkSignIn } from './ClerkSignIn'
import { useSkipClerkSetActiveAction } from './skip-set-active-action'

export { ClerkSignIn, type ClerkSignInProps } from './ClerkSignIn'
export { useSkipClerkSetActiveAction } from './skip-set-active-action'

export interface ClerkAuthConfigOptions {
  /** Where `onLogoutClick` goes. Defaults to the current editor page. */
  afterSignOutUrl?: string
}

/**
 * Clerk's auth handlers and components for the editor, with or without
 * `clerkMiddleware`. Customize sign-in: `SignInComponent: (p) => <ClerkSignIn {...p} … />`.
 *
 * The account button, Clerk's `<UserButton>`, signs out to your `<ClerkProvider>`'s
 * `afterSignOutUrl`: set it to the editor's URL. `onLogoutClick` runs only with no `AccountComponent`.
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
      SessionObserver: ClerkSessionObserver,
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
