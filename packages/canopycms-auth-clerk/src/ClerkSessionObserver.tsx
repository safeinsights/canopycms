'use client'

import { useEffect } from 'react'
import { useAuth } from '@clerk/nextjs'
import type { EditorSessionObserverProps } from 'canopycms/client'

/**
 * Clerk's `editor.SessionObserver`. `userId` is undefined until Clerk loads and again from the
 * moment a sign-out starts, before Clerk's own requests; it is null once nobody is signed in.
 */
export function ClerkSessionObserver({ onUserChange }: EditorSessionObserverProps) {
  const { userId } = useAuth()
  useEffect(() => onUserChange(userId), [userId, onUserChange])
  return null
}
