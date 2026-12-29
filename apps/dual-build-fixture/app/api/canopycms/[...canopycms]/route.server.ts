import { routeHandlers } from '../../../lib/canopy'

// CMS-only catch-all API route -- `.server.ts` so the static export build
// never sees it (the whole point of this fixture is proving that).
export const { GET, POST, PUT, PATCH, DELETE } = routeHandlers
