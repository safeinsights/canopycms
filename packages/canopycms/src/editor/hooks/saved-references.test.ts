/**
 * A draft holds each reference as the read that opened it gave it: a whole target. Whatever a
 * browser has stored in that shape saves to the file as if the ids had been typed.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { CONTENT_ROUTES } from '../../api/content'
import type { ApiRequest } from '../../api/types'
import { createCheckBranchAccess } from '../../authorization'
import { createTestContentAccess, unsafeAsPermissionPath } from '../../authorization/test-utils'
import { flattenSchema, type FieldConfig, type RootCollectionConfig } from '../../config'
import { defineCanopyTestConfig } from '../../config-test'
import { generateId } from '../../id'
import { unsafeAsBranchName, unsafeAsLogicalPath, unsafeAsSlug } from '../../paths/test-utils'
import { createMockApiContext, createMockBranchContext, mockConsole } from '../../test-utils'
import type { EditorEntry } from '../Editor'
import {
  createApiClientWrapper,
  setupMockApiClient,
  setupMockHistory,
  setupMockLocation,
} from './__test__/test-utils'
import { draftStorageKey, useDraftManager } from './useDraftManager'
import { useEntryManager } from './useEntryManager'

vi.mock('../../api', async () => ({
  ...(await vi.importActual<object>('../../api')),
  createApiClient: vi.fn(),
}))
vi.mock('@mantine/notifications', () => ({ notifications: { show: vi.fn(), hide: vi.fn() } }))

const fields: FieldConfig[] = [
  { name: 'title', type: 'string' },
  { name: 'related', type: 'reference', list: true, collections: ['open', 'closed'] },
  {
    name: 'sections',
    type: 'block',
    templates: [
      { name: 'card', fields: [{ name: 'link', type: 'reference', collections: ['open'] }] },
    ],
  },
]
const collection = (name: string, entryType: string, schema: FieldConfig[]) => ({
  name,
  path: name,
  entries: [{ name: entryType, format: 'json' as const, schema }],
})
const schema: RootCollectionConfig = {
  collections: [
    collection('pages', 'page', fields),
    collection('open', 'part', [{ name: 'title', type: 'string' }]),
    collection('closed', 'part', [{ name: 'title', type: 'string' }]),
  ],
}
const user: ApiRequest['user'] = { type: 'authenticated', userId: 'u1', groups: [] }

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-saved-references-'))
  setupMockLocation()
  setupMockHistory()
  window.localStorage.clear()
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

it('saves a draft stored with whole targets as their ids', async () => {
  // The missing target is warned about.
  const spy = mockConsole()
  onTestFinished(() => spy.restore())
  const [open, closed, missing, home] = Array.from({ length: 4 }, () => generateId())
  const put = async (dir: string, file: string, data: unknown) => {
    await fs.mkdir(path.join(root, 'content', dir), { recursive: true })
    await fs.writeFile(path.join(root, 'content', dir, file), JSON.stringify(data, null, 2) + '\n')
  }
  await put('open', `part.a.${open}.json`, { title: 'Open' })
  await put('closed', `part.b.${closed}.json`, { title: 'Closed', secret: 'kept out' })
  const page = {
    title: 'Home',
    related: [open, closed, missing],
    sections: [{ _key: 'k1', template: 'card', value: { link: open } }],
  }
  await put('pages', `page.home.${home}.json`, page)

  const checkBranchAccess = createCheckBranchAccess('allow')
  const ctx = createMockApiContext({
    services: {
      config: defineCanopyTestConfig({
        defaultBranchAccess: 'allow',
        defaultPathAccess: 'allow',
        schema,
      }),
      checkBranchAccess,
      ...createTestContentAccess({
        checkBranchAccess,
        loadPathPermissions: vi.fn().mockResolvedValue([
          {
            path: unsafeAsPermissionPath('content/closed/**'),
            read: { allowedGroups: ['insiders'] },
          },
        ]),
        defaultPathAccess: 'allow',
        mode: 'dev',
        getSettingsBranchRoot: () => Promise.resolve(root),
      }),
    },
    branchContext: {
      ...createMockBranchContext({ branchName: 'main', baseRoot: root, branchRoot: root }),
      flatSchema: flattenSchema(schema, 'content'),
    },
  })
  const params = {
    branch: unsafeAsBranchName('main'),
    path: unsafeAsLogicalPath('content/pages/home'),
  }
  const client = await setupMockApiClient()
  client.content.read.mockImplementation(() => CONTENT_ROUTES.read.handler(ctx, { user }, params))
  client.content.write.mockImplementation((_params, body) =>
    CONTENT_ROUTES.write.handler(ctx, { user }, params, body as never),
  )

  const read = (await CONTENT_ROUTES.read.handler(ctx, { user }, params)).data!
  const targets = read.data.related as Array<Record<string, unknown>>
  expect(targets).toMatchObject([
    { id: open, title: 'Open' },
    { id: closed, reason: 'restricted' },
    { id: missing, reason: 'missing' },
  ])
  // What an earlier editor left in the browser: targets of every kind, whole.
  window.localStorage.setItem(
    draftStorageKey('u1', 'main'),
    JSON.stringify({
      v: 2,
      baseVersions: { [home]: read.version },
      drafts: { [home]: { ...read.data, title: 'Edited', related: [...targets].reverse() } },
    }),
  )

  const entry: EditorEntry = {
    path: params.path,
    contentId: home,
    label: 'Home',
    collectionPath: unsafeAsLogicalPath('content/pages'),
    collectionName: 'pages',
    slug: unsafeAsSlug('home'),
    type: 'entry',
    format: 'json',
    schema: fields,
  }
  const { result } = renderHook(
    () => {
      const entries = useEntryManager({
        initialEntries: [entry],
        branchName: 'main',
        collections: [],
        resolvePreviewSrc: () => undefined,
        setBusy: vi.fn(),
      })
      const drafts = useDraftManager({
        userId: 'u1',
        branchName: 'main',
        selectedPath: entry.path,
        currentEntry: entry,
        entries: [entry],
        loadEntry: entries.loadEntry,
        saveEntry: entries.saveEntry,
        getEntryVersion: entries.getEntryVersion,
        setBusy: vi.fn(),
      })
      return { entries, drafts }
    },
    { wrapper: createApiClientWrapper(client) },
  )
  await waitFor(() => expect(result.current.drafts.drafts[home]?.title).toBe('Edited'))
  await act(async () => {
    const loaded = await result.current.entries.loadEntry(entry)
    result.current.drafts.setLoadedValues({ [home]: loaded })
  })
  await act(() => result.current.drafts.handleSave())

  expect(client.content.write).toHaveBeenCalledTimes(1)
  const expected = { ...page, title: 'Edited', related: [missing, closed, open] }
  expect(client.content.write.mock.calls[0][1]).toMatchObject({ data: expected })
  const file = await fs.readFile(path.join(root, 'content/pages', `page.home.${home}.json`), 'utf8')
  expect(file).toBe(JSON.stringify(expected, null, 2) + '\n')
})
