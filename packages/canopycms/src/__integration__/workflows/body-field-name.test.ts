/**
 * An md/mdx body field is the one marked `isBody: true`, whatever its name: read into the form,
 * edited there, saved through the API and read again, the edit is in the file's body.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { EntrySchema, RootCollectionConfig } from '../../config'
import type { WriteContentBody } from '../../api/content'
import type { ApiResponse } from '../../api/types'
import { buildWritePayload, normalizeContentPayload } from '../../editor/editor-utils'
import { createMockAuthPlugin } from '../test-utils/multi-user'
import { createApiClient } from '../test-utils/api-client'
import { createTestWorkspace, type TestWorkspace } from '../test-utils/test-workspace'

const fields: EntrySchema = [
  { name: 'title', type: 'string' },
  { name: 'content', type: 'markdown', isBody: true },
]
const schema: RootCollectionConfig = {
  collections: [
    { name: 'posts', path: 'posts', entries: [{ name: 'post', format: 'mdx', schema: fields }] },
  ],
}
const url = '/api/canopycms/feature-body/content/posts/hello'

type Doc = { data: Record<string, unknown>; body: string; version: number }

describe('a body field not named body, through the API', () => {
  let workspace: TestWorkspace
  let client: Awaited<ReturnType<typeof createApiClient>>

  const read = async () => (await (await client.get(url)).json<ApiResponse<Doc>>()).data!

  beforeEach(async () => {
    workspace = await createTestWorkspace({ schema })
    client = await createApiClient({
      config: workspace.config,
      authPlugin: createMockAuthPlugin('editor'),
      schema,
    })
    await client.post('/api/canopycms/branches', { branch: 'feature/body', title: 'Body' })
    const created = await client.put(url, {
      format: 'mdx',
      data: { title: 'Hello' },
      body: 'First',
    })
    expect(created.status).toBe(200)
  })
  afterEach(() => workspace.cleanup())

  it('saves an edit to it as the body', async () => {
    const doc = await read()
    const form = normalizeContentPayload(doc, fields)
    expect((form.content as string).trim()).toBe('First')

    const payload = buildWritePayload(
      { format: 'mdx', schema: fields },
      { ...form, content: 'Second' },
    ) as unknown as WriteContentBody
    const saved = await client.put(url, { ...payload, expectedVersion: doc.version })
    expect(saved.status).toBe(200)

    const after = await read()
    expect(after.body.trim()).toBe('Second')
    expect(after.data).toEqual({ title: 'Hello' })
  })
})
