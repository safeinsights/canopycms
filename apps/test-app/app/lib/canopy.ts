import { createNextCanopy } from 'canopycms-next'
import { createDevAuthPlugin } from 'canopycms-auth-dev'
import config from '../../canopycms.config'
import { entrySchemaRegistry } from '../schemas'

export { previewView } from 'canopycms-next'

/**
 * Dev auth plugin for local development and E2E testing.
 * - Supports user switching via X-Test-User header (for tests)
 * - Supports user switching via canopy-dev-user cookie (for UI)
 * - Compatible with existing test fixtures
 */
export const { readByUrlPath, createPreviewPage, routeHandlers } = createNextCanopy({
  config: config.server,
  authPlugin: createDevAuthPlugin(),
  entrySchemaRegistry,
})
