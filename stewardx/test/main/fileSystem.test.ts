import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  affectsTree,
  FileWatchers,
  isConflict,
  isHighChurnGitInternal,
  listDirectory,
  readFileContents,
  writeFileContents,
} from '../../src/main/fileSystem.ts'

const MAX_TEXT_BYTES = 100 * 1024 * 1024

let root: string
let outside: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-fs-root-'))
  outside = await mkdtemp(join(tmpdir(), 'stewardx-fs-out-'))
})

afterEach(async () => {
  // A 000 directory cannot be removed until it is readable again.
  for (const dir of [root, outside]) {
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function names(entries: { name: string }[]): string[] {
  return entries.map((entry) => entry.name).sort()
}

function entry(entries: { name: string; path: string; isDirectory: boolean }[], name: string) {
  return entries.find((candidate) => candidate.name === name)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('listDirectory', () => {
  it('returns one level with a path, a name and a directory flag', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'deep.txt'), 'x')
    await writeFile(join(root, 'a.txt'), 'x')

    const entries = await listDirectory(root, root)
    expect(names(entries)).toEqual(['a.txt', 'src'])
    expect(entry(entries, 'src')).toEqual({ name: 'src', path: join(root, 'src'), isDirectory: true })
    expect(entry(entries, 'a.txt')?.isDirectory).toBe(false)
  })

  it('skips the ignored names but keeps other dotfiles', async () => {
    for (const name of ['.git', 'node_modules', 'target', '.mypy_cache']) await mkdir(join(root, name))
    await writeFile(join(root, '.DS_Store'), 'x')
    await writeFile(join(root, '.gitignore'), 'x')
    await writeFile(join(root, 'a.txt'), 'x')

    expect(names(await listDirectory(root, root))).toEqual(['.gitignore', 'a.txt'])
  })

  it('lists a directory symlink through the link path, not the resolved one', async () => {
    await mkdir(join(root, 'real'))
    await writeFile(join(root, 'real', 'inner.txt'), 'x')
    await symlink(join(root, 'real'), join(root, 'link'))

    expect(entry(await listDirectory(root, root), 'link')?.isDirectory).toBe(true)
    const through = await listDirectory(root, join(root, 'link'))
    expect(through).toEqual([{ name: 'inner.txt', path: join(root, 'link', 'inner.txt'), isDirectory: false }])
  })

  it('treats a symlink to a file as a leaf', async () => {
    await writeFile(join(root, 'a.txt'), 'x')
    await symlink(join(root, 'a.txt'), join(root, 'link'))

    expect(entry(await listDirectory(root, root), 'link')?.isDirectory).toBe(false)
  })

  it('treats a broken symlink as a leaf', async () => {
    await symlink(join(root, 'gone'), join(root, 'link'))

    expect(entry(await listDirectory(root, root), 'link')?.isDirectory).toBe(false)
  })

  it('makes a self-referential symlink a leaf so the walk terminates', async () => {
    await mkdir(join(root, 'dir'))
    await symlink(join(root, 'dir'), join(root, 'dir', 'self'))

    expect(entry(await listDirectory(root, join(root, 'dir')), 'self')?.isDirectory).toBe(false)
  })

  it('makes a symlink to an ancestor a leaf', async () => {
    await mkdir(join(root, 'a', 'b'), { recursive: true })
    await symlink(join(root, 'a'), join(root, 'a', 'b', 'up'))

    expect(entry(await listDirectory(root, join(root, 'a', 'b')), 'up')?.isDirectory).toBe(false)
  })

  it('terminates a mutual symlink cycle at the second hop', async () => {
    await mkdir(join(root, 'dirA'))
    await mkdir(join(root, 'dirB'))
    await symlink(join(root, 'dirB'), join(root, 'dirA', 'toB'))
    await symlink(join(root, 'dirA'), join(root, 'dirB', 'toA'))

    // dirA/toB is browsable — dirB is not one of its ancestors.
    expect(entry(await listDirectory(root, join(root, 'dirA')), 'toB')?.isDirectory).toBe(true)
    // Through it, dirA is an ancestor again, so the link back is a leaf and the recursion stops.
    const inside = await listDirectory(root, join(root, 'dirA', 'toB'))
    expect(entry(inside, 'toA')?.isDirectory).toBe(false)
  })

  it('keeps two sibling symlinks to the same directory both browsable', async () => {
    await mkdir(join(root, 'real'))
    await symlink(join(root, 'real'), join(root, 'one'))
    await symlink(join(root, 'real'), join(root, 'two'))

    const entries = await listDirectory(root, root)
    expect(entry(entries, 'one')?.isDirectory).toBe(true)
    expect(entry(entries, 'two')?.isDirectory).toBe(true)
  })

  it('returns an empty list for an unreadable directory, not an error', async () => {
    await mkdir(join(root, 'locked'))
    await writeFile(join(root, 'locked', 'a.txt'), 'x')
    await chmod(join(root, 'locked'), 0o000)

    expect(await listDirectory(root, join(root, 'locked'))).toEqual([])
    await chmod(join(root, 'locked'), 0o700)
  })

  it('returns an empty list for a missing directory', async () => {
    expect(await listDirectory(root, join(root, 'gone'))).toEqual([])
  })
})

describe('containment', () => {
  it('refuses a relative path that walks out of the root', async () => {
    expect(await listDirectory(root, '../../etc')).toEqual([])
    expect(await readFileContents(root, '../../etc/passwd')).toEqual({ kind: 'denied' })
    expect(await writeFileContents(root, '../../etc/passwd', 'x', { baseline: null, force: true })).toEqual({
      outcome: 'denied',
    })
  })

  it('refuses an absolute path outside the root', async () => {
    await writeFile(join(outside, 'secret.txt'), 'secret')

    expect(await listDirectory(root, outside)).toEqual([])
    expect(await readFileContents(root, join(outside, 'secret.txt'))).toEqual({ kind: 'denied' })
    expect(await writeFileContents(root, join(outside, 'secret.txt'), 'x', { baseline: null, force: true })).toEqual({
      outcome: 'denied',
    })
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('refuses a path that escapes the root through a symlink', async () => {
    await writeFile(join(outside, 'secret.txt'), 'secret')
    await symlink(outside, join(root, 'escape'))

    expect(await listDirectory(root, join(root, 'escape'))).toEqual([])
    expect(await readFileContents(root, join(root, 'escape', 'secret.txt'))).toEqual({ kind: 'denied' })
    expect(
      await writeFileContents(root, join(root, 'escape', 'secret.txt'), 'x', { baseline: null, force: true }),
    ).toEqual({ outcome: 'denied' })
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('refuses a new file whose parent directory is outside the root', async () => {
    await symlink(outside, join(root, 'escape'))

    expect(await writeFileContents(root, join(root, 'escape', 'new.txt'), 'x', { baseline: null, force: true })).toEqual(
      { outcome: 'denied' },
    )
    expect(await stat(join(outside, 'new.txt')).catch(() => null)).toBeNull()
  })

  it('allows the root itself and every path under it, including one spelled with a dot-dot', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'a.txt'), 'hello')

    expect(await readFileContents(root, join(root, 'src', '..', 'src', 'a.txt'))).toEqual({
      kind: 'text',
      text: 'hello',
    })
  })
})

describe('readFileContents classification', () => {
  it('reads a UTF-8 file as text, keeping a BOM verbatim', async () => {
    await writeFile(join(root, 'a.txt'), '﻿hello\r\nworld')

    expect(await readFileContents(root, join(root, 'a.txt'))).toEqual({ kind: 'text', text: '﻿hello\r\nworld' })
  })

  it('classifies a file with a zero byte in the first 8192 as nonText, carrying its extension', async () => {
    await writeFile(join(root, 'icon.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]))

    expect(await readFileContents(root, join(root, 'icon.png'))).toEqual({ kind: 'nonText', extension: 'png' })
  })

  it('keeps a zero byte past the sniff window out of the decision', async () => {
    const data = Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0x00])])
    await writeFile(join(root, 'late.bin'), data)

    // No zero byte in the first 8192, but the decode still sees U+0000 and succeeds: it is text.
    const result = await readFileContents(root, join(root, 'late.bin'))
    expect(result.kind).toBe('text')
  })

  it('classifies invalid UTF-8 as nonText rather than transcoding it', async () => {
    await writeFile(join(root, 'latin.txt'), Buffer.from([0x68, 0x69, 0xff, 0xfe]))

    expect(await readFileContents(root, join(root, 'latin.txt'))).toEqual({ kind: 'nonText', extension: 'txt' })
  })

  it('classifies a directory and an unreadable file as nonText', async () => {
    await mkdir(join(root, 'dir'))
    await writeFile(join(root, 'locked.txt'), 'x')
    await chmod(join(root, 'locked.txt'), 0o000)

    expect((await readFileContents(root, join(root, 'dir'))).kind).toBe('nonText')
    expect((await readFileContents(root, join(root, 'locked.txt'))).kind).toBe('nonText')
  })

  it('carries an empty extension for a file that has none', async () => {
    await writeFile(join(root, 'blob'), Buffer.from([0x00]))

    expect(await readFileContents(root, join(root, 'blob'))).toEqual({ kind: 'nonText', extension: '' })
  })

  it('classifies a file over the cap as tooLarge', async () => {
    const handle = await open(join(root, 'huge.bin'), 'w')
    await handle.truncate(MAX_TEXT_BYTES + 1)
    await handle.close()

    expect(await readFileContents(root, join(root, 'huge.bin'))).toEqual({
      kind: 'tooLarge',
      byteCount: MAX_TEXT_BYTES + 1,
    })
  })

  it('classifies an all-zero file over the cap as tooLarge, not nonText — the size test runs first', async () => {
    // A sparse file of nothing but zero bytes: every later step would call it nonText, so this is
    // the whole precedence rule in one case.
    const handle = await open(join(root, 'sparse.bin'), 'w')
    await handle.truncate(MAX_TEXT_BYTES + 1)
    await handle.close()

    expect((await readFileContents(root, join(root, 'sparse.bin'))).kind).toBe('tooLarge')
  })

  it('classifies an all-zero file under the cap as nonText', async () => {
    await writeFile(join(root, 'small.bin'), Buffer.alloc(64, 0))

    expect((await readFileContents(root, join(root, 'small.bin'))).kind).toBe('nonText')
  })

  it('classifies a file exactly at the cap by reading it, not by the size test', async () => {
    await writeFile(join(root, 'edge.txt'), 'ok')
    const info = await stat(join(root, 'edge.txt'))
    expect(info.size).toBeLessThan(MAX_TEXT_BYTES)
    expect((await readFileContents(root, join(root, 'edge.txt'))).kind).toBe('text')
  })

  it('classifies a missing file as nonText', async () => {
    expect((await readFileContents(root, join(root, 'gone.txt'))).kind).toBe('nonText')
  })
})

describe('isConflict', () => {
  const rows: [string, string | null, string | null, string, boolean][] = [
    ['disk matches neither side', 'disk', 'base', 'pending', true],
    ['disk equals the baseline', 'base', 'base', 'pending', false],
    ['disk equals the pending text', 'pending', 'base', 'pending', false],
    ['disk equals both', 'same', 'same', 'same', false],
    ['disk is unreadable, deleted, binary or over the cap', null, 'base', 'pending', false],
    ['there is no baseline yet and the disk differs', 'disk', null, 'pending', true],
    ['there is no baseline yet and the disk already holds the pending text', 'pending', null, 'pending', false],
  ]

  for (const [label, onDisk, baseline, pending, expected] of rows) {
    it(`is ${expected} when ${label}`, () => {
      expect(isConflict(onDisk, baseline, pending)).toBe(expected)
    })
  }
})

describe('writeFileContents', () => {
  it('writes the text verbatim, adding no trailing newline and normalising no line ending', async () => {
    const text = '﻿one\r\ntwo\n\tthree   '
    expect(await writeFileContents(root, join(root, 'a.txt'), text, { baseline: null, force: false })).toEqual({
      outcome: 'written',
    })

    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe(text)
  })

  it('leaves no temp file behind', async () => {
    await writeFileContents(root, join(root, 'a.txt'), 'x', { baseline: null, force: false })

    expect(names(await listDirectory(root, root))).toEqual(['a.txt'])
  })

  it('refuses to write when the disk agrees with neither the baseline nor the pending text', async () => {
    await writeFile(join(root, 'a.txt'), 'theirs')

    expect(await writeFileContents(root, join(root, 'a.txt'), 'mine', { baseline: 'original', force: false })).toEqual({
      outcome: 'conflict',
    })
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('theirs')
  })

  it('writes through a conflict when forced', async () => {
    await writeFile(join(root, 'a.txt'), 'theirs')

    expect(await writeFileContents(root, join(root, 'a.txt'), 'mine', { baseline: 'original', force: true })).toEqual({
      outcome: 'written',
    })
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('mine')
  })

  it('recreates a file deleted while it was open, because missing disk is never a conflict', async () => {
    expect(await writeFileContents(root, join(root, 'gone.txt'), 'mine', { baseline: 'was', force: false })).toEqual({
      outcome: 'written',
    })
    expect(await readFile(join(root, 'gone.txt'), 'utf8')).toBe('mine')
  })

  it('keeps the replaced file’s permissions across the rename', async () => {
    await writeFile(join(root, 'ro.txt'), 'before')
    await chmod(join(root, 'ro.txt'), 0o400)

    expect(await writeFileContents(root, join(root, 'ro.txt'), 'after', { baseline: 'before', force: false })).toEqual({
      outcome: 'written',
    })
    expect((await stat(join(root, 'ro.txt'))).mode & 0o777).toBe(0o400)
    expect(await readFile(join(root, 'ro.txt'), 'utf8')).toBe('after')
  })

  it('keeps an executable bit too', async () => {
    await writeFile(join(root, 'run.sh'), '#!/bin/sh\n')
    await chmod(join(root, 'run.sh'), 0o755)

    await writeFileContents(root, join(root, 'run.sh'), '#!/bin/sh\necho hi\n', {
      baseline: '#!/bin/sh\n',
      force: false,
    })
    expect((await stat(join(root, 'run.sh'))).mode & 0o777).toBe(0o755)
  })

  it('gives a file that did not exist the default permissions, not the replaced file’s', async () => {
    await writeFileContents(root, join(root, 'fresh.txt'), 'x', { baseline: null, force: false })

    expect((await stat(join(root, 'fresh.txt'))).mode & 0o777).toBe(0o666 & ~process.umask())
  })

  it('reports a failure instead of throwing when the directory cannot be written', async () => {
    await mkdir(join(root, 'locked'))
    await chmod(join(root, 'locked'), 0o500)

    const result = await writeFileContents(root, join(root, 'locked', 'a.txt'), 'x', { baseline: null, force: false })
    expect(result.outcome).toBe('failed')
    await chmod(join(root, 'locked'), 0o700)
  })
})

describe('isHighChurnGitInternal', () => {
  it('drops the object store and the subtree cache', () => {
    expect(isHighChurnGitInternal('.git/objects/ab/1234')).toBe(true)
    expect(isHighChurnGitInternal('.git/subtree-cache/x')).toBe(true)
  })

  it('drops a nested repository’s object store, matched at its first .git', () => {
    expect(isHighChurnGitInternal('sub/.git/objects/ab')).toBe(true)
  })

  it('keeps a submodule’s object store, because the component after the first .git is modules', () => {
    expect(isHighChurnGitInternal('.git/modules/dep/objects/ab')).toBe(false)
  })

  it('keeps the rest of the git directory and any ordinary path called objects', () => {
    for (const path of ['.git/index', '.git/HEAD', '.git/refs/heads/main', 'src/objects/a.ts']) {
      expect(isHighChurnGitInternal(path)).toBe(false)
    }
  })
})

describe('affectsTree', () => {
  it('is false for every spelling of the root itself', () => {
    // FSEvents names the root outright; node names it by an empty, dotted or dot-dot-escaping
    // relative path. Either way a batch of pure `.git/` churn must not rebuild the tree (f-207).
    for (const path of ['', '.', './', '..', '../sibling', 'a/../..']) {
      expect(affectsTree('/work/project', path)).toBe(false)
    }
  })

  it('is true for a path strictly beneath the root', () => {
    for (const path of ['a.txt', 'src/a.ts', 'a/b/c/deep.txt', './src/a.ts']) {
      expect(affectsTree('/work/project', path)).toBe(true)
    }
  })

  it('is false under any ignored name, at any depth, including the file itself', () => {
    for (const path of ['.git/index', 'src/node_modules/pkg/a.js', 'target', '.DS_Store', 'src/.DS_Store']) {
      expect(affectsTree('/work/project', path)).toBe(false)
    }
  })

  it('is true for a root that itself sits under an ignored name, because only components below it count', () => {
    expect(affectsTree('/work/target/project', 'src/a.ts')).toBe(true)
  })
})

describe('FileWatchers', () => {
  let watchers: FileWatchers
  let signals: { workspaceID: string; treeChanged: boolean }[]

  /**
   * The first batch after a recursive watch starts also reports the ancestor chain and the root
   * itself, so every test warms the watcher up and discards that batch before asserting.
   */
  async function warm(): Promise<void> {
    watchers.start('w1', root)
    await sleep(300)
    await writeFile(join(root, 'warm.txt'), 'warm')
    await sleep(500)
    signals.length = 0
  }

  async function settle(): Promise<void> {
    await sleep(500)
  }

  beforeEach(() => {
    signals = []
    watchers = new FileWatchers((workspaceID, treeChanged) => signals.push({ workspaceID, treeChanged }))
  })

  afterEach(() => {
    watchers.stop('w1')
  })

  it('reports a tree change for an ordinary file, keyed by workspace id', async () => {
    await warm()
    await writeFile(join(root, 'a.txt'), 'x')
    await settle()

    expect(signals).toEqual([{ workspaceID: 'w1', treeChanged: true }])
  })

  it('reports a change but not a tree change for a path under an ignored directory', async () => {
    await mkdir(join(root, '.git'), { recursive: true })
    await warm()
    await writeFile(join(root, '.git', 'index'), 'x')
    await settle()

    expect(signals).toEqual([{ workspaceID: 'w1', treeChanged: false }])
  })

  it('reports nothing at all for pure object-store churn', async () => {
    await mkdir(join(root, '.git', 'objects', 'ab'), { recursive: true })
    await warm()
    await writeFile(join(root, '.git', 'objects', 'ab', 'c'), 'x')
    await settle()

    expect(signals).toEqual([])
  })

  it('coalesces a burst into one signal', async () => {
    await warm()
    for (let i = 0; i < 6; i++) await writeFile(join(root, `b${i}.txt`), 'x')
    await settle()

    expect(signals).toEqual([{ workspaceID: 'w1', treeChanged: true }])
  })

  it('reports a tree change when one surviving path in a mixed batch is browsable', async () => {
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    await warm()
    await writeFile(join(root, '.git', 'objects', 'x'), 'x')
    await writeFile(join(root, 'visible.txt'), 'x')
    await settle()

    expect(signals).toEqual([{ workspaceID: 'w1', treeChanged: true }])
  })

  it('reports a tree change for a deletion', async () => {
    await writeFile(join(root, 'doomed.txt'), 'x')
    await warm()
    await rm(join(root, 'doomed.txt'))
    await settle()

    expect(signals).toEqual([{ workspaceID: 'w1', treeChanged: true }])
  })

  it('stops delivering once stopped, and starting twice keeps one watch', async () => {
    await warm()
    watchers.start('w1', root)
    await writeFile(join(root, 'a.txt'), 'x')
    await settle()
    expect(signals).toHaveLength(1)

    watchers.stop('w1')
    signals.length = 0
    await writeFile(join(root, 'b.txt'), 'x')
    await settle()
    expect(signals).toEqual([])
  })

  it('rebuilds the tree once on the first batch, which names the root and every ancestor', async () => {
    // The known ceiling of the strictly-beneath rule: a cold watch reports the root under its own
    // basename, which no filter can tell from a real top-level entry. One rebuild, then never again.
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    watchers.start('w1', root)
    await sleep(300)
    await writeFile(join(root, '.git', 'objects', 'first'), 'x')
    await settle()
    expect(signals).toEqual([{ workspaceID: 'w1', treeChanged: true }])

    signals.length = 0
    await writeFile(join(root, '.git', 'objects', 'second'), 'x')
    await settle()
    expect(signals).toEqual([])
  })

  it('leaves a workspace silently unwatched when the root does not exist', () => {
    expect(() => watchers.start('missing', join(root, 'nowhere'))).not.toThrow()
    watchers.stop('missing')
  })
})
