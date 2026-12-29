import { createNextCanopy } from 'canopycms-next'
import { createDevAuthPlugin } from 'canopycms-auth-dev'
import config from '../../canopycms.config'
import { entrySchemaRegistry } from '../schemas'

// Dev auth plugin -- this fixture only needs to prove the static/cms build
// split, not exercise a real auth provider. Anonymous reads are allowed via
// canopycms.config.ts's defaultPathAccess so the CMS build's `/` route can
// be curled without signing in first.
//
// `read` is phase-selecting: admin build context (bypasses ACLs) during `next
// build`'s static-generation phase, branch-aware ACL-enforced context at
// request time. See README.md "Phase-Selecting readByUrlPath / read".
export const { read, routeHandlers } = createNextCanopy({
  config: config.server,
  authPlugin: createDevAuthPlugin(),
  entrySchemaRegistry,
})
