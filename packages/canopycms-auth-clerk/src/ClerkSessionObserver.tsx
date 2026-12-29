'use client'

import { useEffect } from 'react'
import { useAuth } from '@clerk/nextjs'
import type { EditorSessionObserverProps } from 'canopycms/client'

/** Clerk's `editor.SessionObserver`: covers `<UserButton>`, another tab, and an ended session. */
export function ClerkSessionObserver({ onUserChange }: EditorSessionObserverProps) {
  const { isLoaded, userId } = useAuth()
  useEffect(() => {
    if (isLoaded) onUserChange(userId ?? null)
  }, [isLoaded, userId, onUserChange])
  return null
}
