import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MAX_SIBLING_BYTES, readEntrySibling, readRegularFile } from './sibling-file'

const ID = 'RRMDbToFJNTf'
const OTHER_ID = 'aB3cD4eF5gH6'

describe('readEntrySibling', () => {
  let tmp: string
  let root: string
  let dir: string
  const read = (name: string, over: Partial<Parameters<typeof readEntrySibling>[0]> = {}) =>
    readEntrySibling({
      root,
      entryFile: path.join(dir, `post.hello.${ID}.json`),
      entryId: ID,
      name,
      ...over,
    })
  const write = (name: string, text: string) => fs.writeFile(path.join(dir, name), text)

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'canopycms-sibling-'))
    root = path.join(tmp, 'root')
    dir = path.join(root, 'content/posts')
    await fs.mkdir(dir, { recursive: true })
    await write(`post.hello.${ID}.json`, '{"title":"entry"}')
    await write(`${ID}.profile.json`, '{"rows":3}')
  })
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }))

  it("reads the entry's own sibling as text, and null for one it does not have", async () => {
    await write(`${ID}.notes.v2.txt`, 'naïve ✓')
    expect(await read('profile.json')).toBe('{"rows":3}')
    expect(await read('notes.v2.txt')).toBe('naïve ✓')
    expect(await read('absent.json')).toBeNull()
  })

  it('returns null for a name that is not one plain filename part', async () => {
    // Each file a lax join would reach exists, so null means refused rather than absent.
    await fs.writeFile(path.join(root, 'secret.json'), 'TOPSECRET')
    await fs.mkdir(path.join(root, '.git'))
    await fs.writeFile(path.join(root, '.git/config'), 'TOPSECRET')
    await fs.mkdir(path.join(dir, `${ID}.sub`))
    await fs.writeFile(path.join(dir, `${ID}.sub/x.json`), 'TOPSECRET')
    await fs.mkdir(path.join(dir, `${ID}.`))
    await write(`${ID}..hidden`, 'TOPSECRET')
    await write(`${ID}. spaced`, 'TOPSECRET')
    const names = [
      '',
      '.',
      '..',
      '/',
      '../../secret.json',
      '/../../../secret.json',
      'x/../../../secret.json',
      'sub/x.json',
      'sub/../../../secret.json',
      '..\\..\\secret.json',
      'sub\\x.json',
      '.hidden',
      ' spaced',
      'profile..json',
      path.join(root, 'secret.json'),
      'C:\\secret.json',
      'file:///etc/passwd',
      '%2e%2e%2fsecret.json',
      '..%2f..%2fsecret.json',
      '/../../../.git/config',
      'profile.json\0',
      'profile.json\0.txt',
      'profile.json\n',
      'profile.json/',
      'profile.json:stream',
      '~/secret.json',
      '\u2025/secret.json',
      '\uFF0E\uFF0E/secret.json',
      'pro\u202Efile.json',
      'a'.repeat(5000),
    ]
    for (const name of names) expect([name, await read(name)]).toEqual([name, null])
    for (const name of [undefined, null, 7, ['profile.json'], { toString: () => 'profile.json' }]) {
      expect(await read(name as unknown as string)).toBeNull()
    }
  })

  it('cannot name another entry, its siblings, or the state files in the directory', async () => {
    await write(`post.other.${OTHER_ID}.json`, 'TOPSECRET')
    await write(`${OTHER_ID}.profile.json`, 'TOPSECRET')
    await write('.collection.json', 'TOPSECRET')
    for (const name of [
      `post.other.${OTHER_ID}.json`,
      `${OTHER_ID}.profile.json`,
      '.collection.json',
      'collection.json',
    ]) {
      expect(await read(name)).toBeNull()
    }
  })

  it('refuses a symlink, to a file, a directory, a missing file or another sibling', async () => {
    const outside = path.join(tmp, 'outside.json')
    await fs.writeFile(outside, 'TOPSECRET')
    for (const [name, target] of [
      ['absolute.json', outside],
      ['relative.json', '../../../outside.json'],
      ['dir.json', tmp],
      ['dangling.json', path.join(tmp, 'gone')],
      ['inside.json', `${ID}.profile.json`],
    ]) {
      await fs.symlink(target, path.join(dir, `${ID}.${name}`))
      expect([name, await read(name)]).toEqual([name, null])
    }
  })

  it('refuses a sibling reached through a symlinked directory, or outside the root', async () => {
    const outside = path.join(tmp, 'elsewhere')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, `${ID}.profile.json`), 'TOPSECRET')
    await fs.symlink(outside, path.join(root, 'content/linked'))
    const entryIn = (at: string) => ({ entryFile: path.join(at, `post.hello.${ID}.json`) })

    expect(await read('profile.json', entryIn(path.join(root, 'content/linked')))).toBeNull()
    expect(await read('profile.json', entryIn(outside))).toBeNull()
  })

  it('reads when the root itself is behind a symlink', async () => {
    const link = path.join(tmp, 'mount')
    await fs.symlink(root, link)
    expect(
      await read('profile.json', {
        root: link,
        entryFile: path.join(link, 'content/posts', `post.hello.${ID}.json`),
      }),
    ).toBe('{"rows":3}')
  })

  it('returns null for a directory or a FIFO, without hanging', async () => {
    await fs.mkdir(path.join(dir, `${ID}.folder.json`))
    execFileSync('mkfifo', [path.join(dir, `${ID}.pipe.json`)])
    expect(await read('folder.json')).toBeNull()
    expect(await read('pipe.json')).toBeNull()
  })

  it('reads up to the size cap and throws past it, naming no path and no content', async () => {
    await write(`${ID}.max.txt`, 'S'.repeat(MAX_SIBLING_BYTES))
    await write(`${ID}.over.txt`, 'S'.repeat(MAX_SIBLING_BYTES + 1))
    expect(await read('max.txt')).toHaveLength(MAX_SIBLING_BYTES)
    const err = await read('over.txt').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(serialized(err)).toContain(`${ID}.over.txt is larger than`)
    expect(serialized(err)).not.toContain(tmp)
    expect(serialized(err)).not.toContain('SSS')
  })

  it.skipIf(process.getuid?.() === 0)('hides the path of a file it may not open', async () => {
    await fs.chmod(path.join(dir, `${ID}.profile.json`), 0)
    const err = await read('profile.json').catch((e: unknown) => e)
    expect(serialized(err)).toContain(`${ID}.profile.json could not be read (EACCES)`)
    expect(serialized(err)).not.toContain(tmp)
  })

  it('readRegularFile applies no cap unless given one', async () => {
    await write('big.txt', 'x'.repeat(MAX_SIBLING_BYTES + 1))
    expect(await readRegularFile(path.join(dir, 'big.txt'), 'big.txt')).toHaveLength(
      MAX_SIBLING_BYTES + 1,
    )
  })
})

/** Everything a logger or error page could print of `err`, bar the stack's own source locations. */
function serialized(err: unknown): string {
  const { message, name, cause } = err as Error & { cause?: unknown }
  return JSON.stringify({ message, name, cause, ...(err as object) })
}
