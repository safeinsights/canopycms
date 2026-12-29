import type { CanopyOperatingMode } from '../config'

/**
 * Which auth the editor uses: Clerk unless the resolved operating mode is `dev` and `override` is
 * not `'clerk'`. Dev auth verifies no credential, so the override can only make a dev run stricter.
 *
 * Call it on both sides of the editor, each with its own values, because a server on Clerk refuses
 * a browser sending dev headers:
 * - server: `config.server.mode` and `process.env.CANOPY_AUTH_MODE`
 * - browser: `config.client().mode` and `process.env.NEXT_PUBLIC_CANOPY_AUTH_MODE`
 */
export function editorAuthMode(
  mode: CanopyOperatingMode,
  override: string | undefined,
): 'clerk' | 'dev' {
  return mode === 'dev' && override !== 'clerk' ? 'dev' : 'clerk'
}
