/**
 * An entry whose references bring in more than one read may hold: every way of reading it stops
 * with a message naming the entry and field, except the editor's, which opens it to be put right.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generateAIContent } from '../ai/generate'
import { flattenSchema, type RootCollectionConfig } from '../config'
import { createCheckBranchAccess } from '../authorization'
import { createTestContentAccess } from '../authorization/test-utils'
import { defineCanopyTestConfig } from '../config-test'
import { listEntries } from '../content-listing'
import { ContentStore } from '../content-store'
import { buildContentTree } from '../content-tree'
import { generateId } from '../id'
import { unsafeAsBranchName, unsafeAsLogicalPath, unsafeAsSlug } from '../paths/test-utils'
import type { ContentId } from '../paths/types'
import { createMockApiContext, createMockBranchContext } from '../test-utils'
import { mockConsole } from '../test-utils/console-spy'
import { MAX_ENTRY_REFERENCE_COST } from '../utils/reference-budget'
import { CONTENT_ROUTES } from './content'
import { ENTRY_ROUTES } from './entries'
import { RESOLVE_REFERENCES_ROUTES } from './resolve-references'
import type { ApiContext, ApiRequest } from './types'

const schema: RootCollectionConfig = {
  collections: [
    {
      name: 'pages',
      path: 'pages',
      entries: [
        {
          name: 'page',
          format: 'json',
          schema: [
            { name: 'title', type: 'string' },
            { name: 'author', type: 'reference', collections: ['parts'] },
            {
              name: 'sections',
              type: 'block',
              templates: [
                {
                  name: 'cards',
                  fields: [
                    { name: 'items', type: 'reference', list: true, collections: ['parts'] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: 'parts',
      path: 'parts',
      entries: [{ name: 'part', format: 'json', schema: [{ name: 'text', type: 'string' }] }],
    },
  ],
}
const flatSchema = flattenSchema(schema, 'content')

/** Four uses of a large part fit in one entry, and five do not. */
const LARGE = Math.floor(MAX_ENTRY_REFERENCE_COST / 4.5)

const BRANCH = unsafeAsBranchName('main')
const PAGES = unsafeAsLogicalPath('content/pages')
const HOME = unsafeAsLogicalPath('content/pages/home')
const user: ApiRequest['user'] = { type: 'authenticated', userId: 'u1', groups: ['Admins'] }

let root: string
let large: ContentId
let small: ContentId

const pageOf = (items: readonly string[], title = 'Home') => ({
  title,
  author: small,
  sections: [{ template: 'cards', value: { items } }],
})
const uses = (count: number) => Array.from({ length: count }, () => large as string)

const createCtx = (): ApiContext => {
  const config = defineCanopyTestConfig({
    defaultBranchAccess: 'allow',
    defaultPathAccess: 'allow',
    schema,
  })
  const checkBranchAccess = createCheckBranchAccess('allow')
  const access = createTestContentAccess({
    checkBranchAccess,
    loadPathPermissions: vi.fn().mockResolvedValue([]),
    defaultPathAccess: 'allow',
    mode: 'dev',
    getSettingsBranchRoot: () => Promise.resolve(root),
  })
  return createMockApiContext({
    services: { config, checkBranchAccess, ...access },
    branchContext: {
      ...createMockBranchContext({ branchName: 'main', baseRoot: root, branchRoot: root }),
      flatSchema,
    },
  })
}

const store = () => new ContentStore(root, flatSchema)

/** Writes the page as git would, past the save's own check. */
const storePage = async (items: readonly string[]) => {
  await fs.writeFile(
    path.join(root, 'content/pages', `page.home.${generateId()}.json`),
    JSON.stringify(pageOf(items)),
  )
}

const open = async () => {
  const res = await CONTENT_ROUTES.read.handler(
    createCtx(),
    { user },
    { branch: BRANCH, path: HOME },
  )
  expect(res.status).toBe(200)
  return res.data!
}

const save = (data: Record<string, unknown>, expectedVersion: number | null) =>
  CONTENT_ROUTES.write.handler(
    createCtx(),
    { user },
    { branch: BRANCH, path: HOME },
    { format: 'json', data, expectedVersion },
  )

const itemsOf = (data: Record<string, unknown>) =>
  (data.sections as Array<{ value: { items: unknown[] } }>)[0].value.items

const NAMES_BOTH = /"sections\[0\]\.items" of content\/pages\/home bring in more content/

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-reference-limit-'))
  await fs.mkdir(path.join(root, 'content/pages'), { recursive: true })
  await fs.mkdir(path.join(root, 'content/parts'), { recursive: true })
  large = generateId()
  small = generateId()
  const part = (slug: string, id: string, text: string) =>
    fs.writeFile(
      path.join(root, 'content/parts', `part.${slug}.${id}.json`),
      JSON.stringify({ text }),
    )
  await part('large', large, 'x'.repeat(LARGE))
  await part('small', small, 'Ada')
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('an entry whose references fit', () => {
  it('resolves every use, each its own copy', async () => {
    await storePage(uses(4))
    const { data, referencesOverLimit } = await open()
    const items = itemsOf(data) as Array<{ id: string; text: string }>

    expect(items.map((item) => item.id)).toEqual(uses(4))
    items[0].text = 'changed'
    expect(items[1].text).toHaveLength(LARGE)
    expect(referencesOverLimit).toBeUndefined()
  })
})

describe('an entry stored over the limit', () => {
  beforeEach(() => storePage(uses(8)))

  it('is listed, opened as ids, cut down in steps and then resolved again', async () => {
    const list = await ENTRY_ROUTES.list.handler(createCtx(), { user }, { branch: BRANCH })
    expect(list.data?.entries.map((entry) => entry.slug)).toContain('home')

    const opened = await open()
    expect(opened.referencesOverLimit).toBe(true)
    expect(opened.data).toMatchObject(pageOf(uses(8)))

    const step = await save(pageOf(uses(6)), opened.version!)
    expect(step.status).toBe(200)
    expect(step.data?.referencesOverLimit).toBe(true)
    expect(step.data?.validationWarnings).toEqual([
      {
        level: 'warning',
        fieldPath: 'sections[0].items',
        message:
          'still brings in more content than its page can load. Remove more of these references.',
      },
    ])

    const last = await save(pageOf(uses(4)), step.data!.version!)
    expect(last.status).toBe(200)
    expect(last.data?.validationWarnings).toBeUndefined()
    expect(last.data?.referencesOverLimit).toBeUndefined()
    const repaired = await open()
    expect(repaired.referencesOverLimit).toBeUndefined()
    expect(itemsOf(repaired.data)[0]).toMatchObject({ id: large, slug: 'large' })
  })

  it('keeps another edit, but no more references', async () => {
    const { version } = await open()
    const worse = await save(pageOf(uses(9)), version!)
    expect(worse.status).toBe(422)

    const retitled = await save(pageOf(uses(8), 'New title'), version!)
    expect(retitled.status).toBe(200)
    expect(retitled.data?.validationWarnings).toHaveLength(1)
  })

  it('fails a page read, a listing and a tree by name', async () => {
    await expect(store().read(PAGES, unsafeAsSlug('home'))).rejects.toThrow(NAMES_BOTH)
    await expect(
      listEntries(root, flatSchema, 'content', { resolveReferences: true }),
    ).rejects.toThrow(NAMES_BOTH)
    await expect(
      buildContentTree(root, flatSchema, 'content', { resolveReferences: true }),
    ).rejects.toThrow(NAMES_BOTH)
  })

  it('fails the AI export rather than leaving the entry out', async () => {
    await expect(
      generateAIContent({ store: store(), flatSchema, contentRoot: 'content' }),
    ).rejects.toThrow(/"items" of content\/pages\/home bring in more content/)
  })

  it('leaves a read that does not resolve references as it was', async () => {
    const doc = await store().read(PAGES, unsafeAsSlug('home'), { resolveReferences: false })
    expect(itemsOf(doc.data)).toEqual(uses(8))
  })
})

describe('a save that would put an entry over the limit', () => {
  it('is refused though it holds as many references as the entry within it', async () => {
    await storePage(Array.from({ length: 8 }, () => small))
    const { version } = await open()
    expect((await save(pageOf(uses(8)), version!)).status).toBe(422)
  })

  it('is refused, naming the field, and writes nothing', async () => {
    const res = await save(pageOf(uses(5)), null)
    expect(res).toMatchObject({
      status: 422,
      fieldErrors: [
        {
          fieldPath: 'sections[0].items',
          message:
            'These references bring in more content than a page can load. Remove some of them.',
        },
      ],
    })
    expect(await fs.readdir(path.join(root, 'content/pages'))).toEqual([])
  })
})

describe('a target', () => {
  const targetNow = async (reader: ContentStore) =>
    (await reader.read(PAGES, unsafeAsSlug('home'))).data.author

  /** A reader whose index is built, then a change to the target by another process. */
  const afterChange = async (change: (dir: string) => Promise<void>) => {
    await storePage([])
    const reader = store()
    expect(await targetNow(reader)).toMatchObject({ id: small, slug: 'small' })
    await change(path.join(root, 'content/parts'))
    return targetNow(reader)
  }

  it('is still found once another process has renamed it', async () => {
    const renamed = await afterChange((dir) =>
      fs.rename(
        path.join(dir, `part.small.${small}.json`),
        path.join(dir, `part.new.${small}.json`),
      ),
    )
    expect(renamed).toMatchObject({ id: small, slug: 'new', urlPath: '/parts/new', text: 'Ada' })
  })

  it('is missing once deleted, even where another entry has taken its slug', async () => {
    const spy = mockConsole()
    try {
      const taken = await afterChange(async (dir) => {
        await fs.unlink(path.join(dir, `part.small.${small}.json`))
        await fs.writeFile(path.join(dir, `part.small.${generateId()}.json`), '{"text":"Other"}')
      })
      expect(taken).toEqual({ id: small, unavailable: true, reason: 'missing' })
      expect(spy).toHaveWarned(small)
    } finally {
      spy.restore()
    }
  })

  it('is still found once its collection has moved to another directory', async () => {
    const moved = await afterChange((dir) => fs.rename(dir, `${dir}.${generateId()}`))
    expect(moved).toMatchObject({ id: small, slug: 'small', text: 'Ada' })
  })

  it('is opened by the path the index holds, without listing its directory', async () => {
    await storePage(uses(1))
    const reader = store()
    await reader.idIndex()
    const listed = vi.spyOn(fs, 'readdir')
    try {
      await reader.read(PAGES, unsafeAsSlug('home'))
      const dirs = listed.mock.calls.map(([dir]) => path.basename(String(dir)))
      expect(dirs).toContain('pages')
      expect(dirs).not.toContain('parts')
    } finally {
      listed.mockRestore()
    }
  })
})

describe('the resolve-references route', () => {
  it('answers with what fits and leaves out the rest', async () => {
    const spy = mockConsole()
    try {
      const ids: ContentId[] = []
      for (let i = 0; i < 6; i++) {
        const id = generateId()
        ids.push(id)
        await fs.writeFile(
          path.join(root, 'content/parts', `part.p${i}.${id}.json`),
          JSON.stringify({ text: 'x'.repeat(LARGE) }),
        )
      }
      const res = await RESOLVE_REFERENCES_ROUTES.post.handler(
        createCtx(),
        { user },
        { branch: BRANCH },
        { ids: [ids[0], ids[0], ...ids, small] },
      )
      expect(Object.keys(res.data!.resolved).sort()).toEqual([...ids.slice(0, 4), small].sort())
      expect(res.data!.overLimit).toEqual(ids.slice(4))
    } finally {
      spy.restore()
    }
  })
})
