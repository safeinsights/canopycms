import { describe, expect, it } from 'vitest'

import { addBroughtAndGone, sortAfterMerge, sortAfterRebase } from './recovery-sorting'

describe('sortAfterRebase', () => {
  const [tipBlob, baseBlob, savedBlob] = ['100644 a', '100644 b', '100644 c']
  const versions = new Map([
    ['theirs', new Set([baseBlob])],
    ['both', new Set([baseBlob])],
  ])
  const gone = (file: string) => ({ file, from: tipBlob, to: '' })
  const progress = {
    versions,
    detached: true,
    inIndex: new Set(['both', 'indexed']),
    ontoLacks: new Set(['ours']),
  }
  const attached = { ...progress, detached: false }

  it.each([
    ['an entry saved', { file: 'both', from: tipBlob, to: savedBlob }, progress, 'changed'],
    [
      'an entry as the base has it',
      { file: 'both', from: tipBlob, to: baseBlob },
      progress,
      'matched',
    ],
    ['a file mode changed', { file: 'both', from: tipBlob, to: '100755 a' }, progress, 'changed'],
    ['a new entry', { file: 'new', from: '', to: savedBlob }, progress, 'kept'],
    ['a base entry', { file: 'theirs', from: '', to: baseBlob }, progress, 'matched'],
    ['a base entry saved', { file: 'theirs', from: '', to: savedBlob }, progress, 'changed'],
    ['a deletion git’s index has', gone('indexed'), progress, 'deleted'],
    ['a submodule', { file: 'indexed', from: '160000 a', to: '' }, progress, 'matched'],
    ['a file yet to be replayed', gone('later'), progress, 'matched'],
    ['a deletion in the first checkout', gone('both'), attached, 'deleted'],
    ['what the first checkout removes', gone('ours'), attached, 'unclear'],
    [
      'a deletion with no index',
      gone('both'),
      { ...progress, inIndex: new Set<string>() },
      'unclear',
    ],
    ['a deletion with no known base', gone('both'), { ...progress, ontoLacks: null }, 'unclear'],
  ] as const)('puts %s in one list: %#', (_, change, had, list) => {
    const sorted = sortAfterRebase([change], had)
    expect(Object.entries(sorted).filter(([, files]) => files.length > 0)).toEqual([
      [list, [change.file]],
    ])
  })

  it('lists new files in the way of the branch’s, and leaves out canopycms’s own state', () => {
    const added = (file: string) => ({ file, from: '', to: savedBlob })
    const sorted = sortAfterRebase(
      [gone('a'), added('a/x'), gone('b/c/d'), added('b/c'), added('ab'), gone('.canopy-meta/x')],
      progress,
    )
    expect(sorted.changed).toEqual(['a/x', 'b/c'])
    expect(sorted.kept).toEqual(['ab'])
    expect(sorted.matched).toEqual(['a', 'b/c/d'])
  })
})

describe('sortAfterMerge', () => {
  const [tipBlob, targetBlob, savedBlob] = ['100644 a', '100644 b', '100644 c']
  const target = new Map([
    ['edited', targetBlob],
    ['added', targetBlob],
    ['removed', ''],
  ])
  const gone = (file: string) => ({ file, from: tipBlob, to: '' })
  const done = {
    target,
    filesDone: true,
    inIndex: new Set(['edited', 'added', 'mine', 'outside']),
    isOutsideCone: (file: string) => file === 'outside',
  }
  const partWay = { ...done, filesDone: false }

  it.each([
    // Where the merge writes.
    ['what it wrote', { file: 'edited', from: tipBlob, to: targetBlob }, partWay, 'matched'],
    ['what it added', { file: 'added', from: '', to: targetBlob }, partWay, 'matched'],
    ['a save over that', { file: 'edited', from: tipBlob, to: savedBlob }, done, 'changed'],
    ['a save over what it added', { file: 'added', from: '', to: savedBlob }, done, 'changed'],
    ['a save it was to remove', { file: 'removed', from: tipBlob, to: savedBlob }, done, 'changed'],
    ['a file mode changed', { file: 'edited', from: tipBlob, to: '100755 b' }, done, 'changed'],
    ['what it removed, once done', gone('removed'), done, 'matched'],
    ['what it removed, part-way', gone('removed'), partWay, 'unclear'],
    ['a deletion, once done', gone('edited'), done, 'deleted'],
    ['a deletion, part-way', gone('edited'), partWay, 'unclear'],
    ['a submodule', { file: 'edited', from: '160000 a', to: '' }, done, 'matched'],
    // Anywhere else.
    ['a save elsewhere', { file: 'mine', from: tipBlob, to: savedBlob }, partWay, 'kept'],
    ['a deletion elsewhere', gone('mine'), partWay, 'kept'],
    ['a new entry', { file: 'new', from: '', to: savedBlob }, partWay, 'kept'],
    ['a file missing outside the cone', gone('outside'), done, 'unclear'],
    ['a save outside the cone', { file: 'outside', from: tipBlob, to: savedBlob }, done, 'kept'],
  ] as const)('puts %s in one list: %#', (_, change, had, list) => {
    const sorted = sortAfterMerge([change], had)
    expect(Object.entries(sorted).filter(([, files]) => files.length > 0)).toEqual([
      [list, [change.file]],
    ])
  })

  it('lists new files in the way of what it writes only, and leaves out canopycms’s own state', () => {
    const added = (file: string) => ({ file, from: '', to: savedBlob })
    const sorted = sortAfterMerge(
      [gone('edited'), added('edited/x'), gone('mine'), added('mine/x'), gone('.canopy-meta/x')],
      done,
    )
    expect(sorted.changed).toEqual(['edited/x'])
    expect(sorted.kept).toEqual(['mine', 'mine/x'])
    expect(sorted.deleted).toEqual(['edited'])
  })
})

describe('addBroughtAndGone', () => {
  const none = { changed: [], deleted: [], unclear: [], matched: [], kept: [] }
  it.each([
    ['a person’s deletion', ['there'], false, false, { deleted: ['gone'] }],
    ['perhaps git’s, under its lock', ['there'], false, true, { unclear: ['gone'] }],
    ['perhaps an earlier run’s', ['there'], true, false, { unclear: ['gone'] }],
    ['all an earlier run’s', [], true, false, {}],
  ])('lists %s', (_, onDisk, ranBefore, indexLocked, expected) => {
    const sorted = structuredClone(none)
    const brought = ['gone', ...onDisk]
    addBroughtAndGone(sorted, brought, new Set(onDisk), { ranBefore, indexLocked })
    expect(sorted).toEqual({ ...none, ...expected })
  })
})
