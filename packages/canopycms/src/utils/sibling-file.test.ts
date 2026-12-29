import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it("reads the entry's own sibling as text, and null for one it does not have", async () => {
    await write(`${ID}.notes.v2.txt`, 'naïve ✓')
    expect(await read('profile.json')).toBe('{"rows":3}')
    expect(await read('notes.v2.txt')).toBe('naïve ✓')
    expect(await read('absent.json')).toBeNull()
  })

  it('returns null for a name that is not one plain filename part', async () => {
    // Several of these exist, so for them null means refused rather than absent.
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
      `${'a'.repeat(200)}.json`,
      'json',
      'profile.',
      `profile.${'.json'.repeat(2)}`,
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
    await expect(read(`post.other.${OTHER_ID}.json`)).rejects.toThrow(/like an entry's filename/)
    for (const name of [`${OTHER_ID}.profile.json`, '.collection.json', 'collection.json']) {
      expect(await read(name)).toBeNull()
    }
  })

  it('returns nothing that is itself an entry, whatever id and type its name spells', async () => {
    // 'announcement' is both a valid id and a plausible entry type.
    await write('post.mine.announcement.json', '{}')
    await write(`announcement.secret.${OTHER_ID}.json`, 'TOPSECRET')
    await write('announcement.json', 'TOPSECRET')
    await write('announcement.profile.json', 'mine')
    const mine = {
      entryFile: path.join(dir, 'post.mine.announcement.json'),
      entryId: 'announcement',
    }
    await expect(read(`secret.${OTHER_ID}.json`, mine)).rejects.toThrow(/like an entry's filename/)
    expect(await read('json', mine)).toBeNull()
    expect(await read('profile.json', mine)).toBe('mine')
  })

  it('says so when an ordinary word in the name reads as an id', async () => {
    await write(`${ID}.demographics.json`, '{}')
    await expect(read('demographics.json')).rejects.toThrow(/Rename it/)
  })

  it('returns nothing when another entry in the directory has the id, in any case', async () => {
    await write(`post.secret.${ID}.json`, '{}')
    expect(await read('profile.json')).toBeNull()

    await fs.rm(path.join(dir, `post.secret.${ID}.json`))
    expect(await read('profile.json')).toBe('{"rows":3}')
    await write(`note.low.${ID.toLowerCase()}.md`, '')
    expect(await read('profile.json')).toBeNull()
  })

  it('asks for the exact spelling, as a case-sensitive filesystem would', async () => {
    expect(await read('PROFILE.json')).toBeNull()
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
    await fs.writeFile(path.join(outside, `post.hello.${ID}.json`), '{}')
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

  it('stops at the cap when the file grows after its size is read', async () => {
    const file = path.join(dir, `${ID}.grows.txt`)
    await fs.writeFile(file, '')
    const open = fs.open
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      const stat = handle.stat.bind(handle)
      vi.spyOn(handle, 'stat').mockImplementation((async () => {
        const stats = await stat()
        await fs.appendFile(file, 'x'.repeat(MAX_SIBLING_BYTES + 1))
        return stats
      }) as typeof handle.stat)
      return handle
    })
    await expect(read('grows.txt')).rejects.toThrow(/larger than/)
  })

  it('refuses a directory swapped for a symlink between the check and the open', async () => {
    const outside = path.join(tmp, 'elsewhere')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, `${ID}.profile.json`), 'TOPSECRET')
    const open = fs.open
    const swap = async () => {
      await fs.rename(dir, `${dir}-moved`)
      await fs.symlink(outside, dir)
    }
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      await swap()
      return open(...args)
    })
    // The next attempt finds the directory a symlink.
    expect(await read('profile.json')).toBeNull()

    // Swapped back before the last check, so only the file's identity gives it away.
    await fs.rm(dir)
    await fs.rename(`${dir}-moved`, dir)
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      await swap()
      const handle = await open(...args)
      await fs.rm(dir)
      await fs.rename(`${dir}-moved`, dir)
      return handle
    })
    await expect(read('profile.json')).rejects.toThrow(/changed while it was being read/)
  })

  it('reads again when the file is replaced as it is being read', async () => {
    const file = path.join(dir, `${ID}.profile.json`)
    const open = fs.open
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args)
      await fs.writeFile(`${file}.new`, 'replaced')
      await fs.rename(`${file}.new`, file)
      return handle
    })
    expect(await read('profile.json')).toBe('replaced')
  })

  it('gives up after three attempts at a file that keeps changing', async () => {
    const file = path.join(dir, `${ID}.profile.json`)
    const open = fs.open
    const opened = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      await fs.copyFile(file, `${file}.new`)
      await fs.rename(`${file}.new`, file)
      return handle
    })
    await expect(read('profile.json')).rejects.toThrow(/changed while it was being read/)
    expect(opened).toHaveBeenCalledTimes(3)
  })

  it('refuses a file swapped for a symlink after it is seen to be a regular one', async () => {
    const outside = path.join(tmp, 'outside.json')
    await fs.writeFile(outside, 'TOPSECRET')
    const file = path.join(dir, 'plain.json')
    await fs.writeFile(file, 'plain')
    const lstat = fs.lstat
    vi.spyOn(fs, 'lstat').mockImplementationOnce((async (target: string) => {
      const stats = await lstat(target)
      await fs.rm(file)
      await fs.symlink(outside, file)
      return stats
    }) as typeof fs.lstat)
    expect(await readRegularFile(file, 'plain.json')).toBeNull()
  })

  it.each(['ENOENT', 'ENOTDIR', 'ELOOP'])('reads %s as no such file', async (code) => {
    vi.spyOn(fs, 'open').mockRejectedValue(Object.assign(new Error(code), { code }))
    expect(await read('profile.json')).toBeNull()
  })

  it('readRegularFile leaves the path out of its own errors', async () => {
    vi.spyOn(fs, 'open').mockRejectedValue(
      Object.assign(new Error(`EIO '${dir}'`), { code: 'EIO', path: dir }),
    )
    const err = await readRegularFile(path.join(dir, `${ID}.profile.json`), 'x').catch((e) => e)
    expect(serialized(err)).toContain('x could not be read (EIO)')
    expect(serialized(err)).not.toContain(tmp)
  })

  it.each(['realpath', 'readdir', 'lstat', 'open'] as const)(
    'throws rather than report a file missing when %s fails, without the path',
    async (method) => {
      for (const code of ['EMFILE', 'EIO', 'ESTALE', 'EACCES']) {
        vi.spyOn(fs, method).mockRejectedValue(
          Object.assign(new Error(`${code}: ${method} '${dir}'`), { code, path: dir }),
        )
        const err = await read('profile.json').catch((e: unknown) => e)
        expect(serialized(err)).toContain(`could not be read (${code})`)
        expect(serialized(err)).not.toContain(tmp)
        vi.restoreAllMocks()
      }
    },
  )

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
