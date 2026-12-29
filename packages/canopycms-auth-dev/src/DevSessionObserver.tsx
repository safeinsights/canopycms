'use client'

import { useEffect, useSyncExternalStore } from 'react'
import type { EditorSessionObserverProps } from 'canopycms/client'
import { getDevSessionUser, subscribeToDevUser } from './cookie-utils'

const notKnownYet = () => undefined

/** Dev auth's `editor.SessionObserver`. */
export function DevSessionObserver({ onUserChange }: EditorSessionObserverProps) {
  const userId = useSyncExternalStore(subscribeToDevUser, getDevSessionUser, notKnownYet)
  useEffect(() => onUserChange(userId), [userId, onUserChange])
  return null
}
