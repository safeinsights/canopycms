'use client'

import { useEffect } from 'react'
import type { EditorSessionObserverProps } from 'canopycms/client'
import { observeDevUser } from './cookie-utils'

/** Dev auth's `editor.SessionObserver`. */
export function DevSessionObserver({ onUserChange }: EditorSessionObserverProps) {
  useEffect(() => observeDevUser(onUserChange), [onUserChange])
  return null
}
