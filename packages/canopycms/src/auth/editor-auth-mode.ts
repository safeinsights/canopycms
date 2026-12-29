import type { CanopyOperatingMode } from '../config'

/** Clerk or dev auth, failing closed. The server and the browser must both decide with this. */
export function editorAuthMode(
  mode: CanopyOperatingMode,
  override: string | undefined,
): 'clerk' | 'dev' {
  return mode === 'dev' && override !== 'clerk' ? 'dev' : 'clerk'
}
