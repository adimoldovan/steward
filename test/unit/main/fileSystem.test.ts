import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WatchSignal } from '../../../src/shared/fileSystem.ts'
import {
  affectsStatus,
  affectsTree,
  batchSignal,
  movesRef,
  FileWatchers,
  isConflict,
  isContained,
  isHighChurnGitInternal,
  isListableDirectory,
  listDirectory,
  pathKind,
  readFileBytes,
  readFileContents,
  writeFileContents,
} from '../../../src/main/fileSystem.ts'
import { until } from '../helpers/wait.ts'

const MAX_TEXT_BYTES = 100 * 1024 * 1024
const SNIFF_BYTES = 8192

let root: string
let outside: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steward-fs-root-'))
  outside = await mkdtemp(join(tmpdir(), 'steward-fs-out-'))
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

function entry(entries: { name: string; path: string; isDirectory: boolean; isSymlink?: boolean }[], name: string) {
  return entries.find((candidate) => candidate.name === name)
}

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

  it('marks a symlinked directory isSymlink — needed to word the trash confirmation, `isDirectory` alone can\'t tell it apart from a real one', async () => {
    await mkdir(join(root, 'real'))
    await symlink(join(root, 'real'), join(root, 'link'))

    const entries = await listDirectory(root, root)
    expect(entry(entries, 'real')?.isSymlink).toBeUndefined()
    expect(entry(entries, 'link')?.isSymlink).toBe(true)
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

  it('makes a symlink pointing out of the workspace a leaf, not an empty expandable folder', async () => {
    // `isDirectory` is what draws the disclosure triangle, and containment refuses to list through
    // this link, so a triangle here would open on nothing.
    await mkdir(join(outside, 'stuff'))
    await symlink(outside, join(root, 'escape'))

    expect(entry(await listDirectory(root, root), 'escape')?.isDirectory).toBe(false)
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

describe('isContained', () => {
  it('agrees with the other operations: true inside the root, false outside it and through an escaping symlink', async () => {
    await writeFile(join(root, 'a.txt'), 'x')
    await writeFile(join(outside, 'secret.txt'), 'secret')
    await symlink(outside, join(root, 'escape'))

    expect(await isContained(root, join(root, 'a.txt'))).toBe(true)
    expect(await isContained(root, outside)).toBe(false)
    expect(await isContained(root, join(root, 'escape', 'secret.txt'))).toBe(false)
  })
})

describe('isListableDirectory', () => {
  it('is true for a real directory, including through a symlink', async () => {
    await mkdir(join(root, 'src'))
    await symlink(join(root, 'src'), join(root, 'link'))

    expect(await isListableDirectory(root, root)).toBe(true)
    expect(await isListableDirectory(root, join(root, 'src'))).toBe(true)
    expect(await isListableDirectory(root, join(root, 'link'))).toBe(true)
  })

  it('is false for a missing path, a plain file, and a path outside the root — the three cases listDirectory cannot tell apart on its own', async () => {
    await writeFile(join(root, 'a.txt'), 'x')

    expect(await isListableDirectory(root, join(root, 'does-not-exist'))).toBe(false)
    expect(await isListableDirectory(root, join(root, 'a.txt'))).toBe(false)
    expect(await isListableDirectory(root, outside)).toBe(false)
  })

  it('is still true for a directory that exists but cannot be read — unlike listDirectory, this only asks whether it is a directory', async () => {
    await mkdir(join(root, 'locked'))
    await chmod(join(root, 'locked'), 0o000)

    expect(await isListableDirectory(root, join(root, 'locked'))).toBe(true)
    expect(await listDirectory(root, join(root, 'locked'))).toEqual([])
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

  it('reads a file of exactly the cap, because the test is over the cap and not at it', async () => {
    // Text in the sniff window, zero bytes after it — which decode as U+0000 and stay valid UTF-8.
    // At exactly MAX_TEXT_BYTES the size test must not fire, so this is the boundary itself and not
    // a file that merely happens to be small.
    const handle = await open(join(root, 'edge.txt'), 'w')
    await handle.write(Buffer.alloc(SNIFF_BYTES, 0x61))
    await handle.truncate(MAX_TEXT_BYTES)
    await handle.close()
    expect((await stat(join(root, 'edge.txt'))).size).toBe(MAX_TEXT_BYTES)

    const result = await readFileContents(root, join(root, 'edge.txt'))
    expect(result.kind).toBe('text')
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

describe('affectsStatus', () => {
  it('is false under a name a repository almost never commits', () => {
    expect(affectsStatus('/work/project', 'node_modules/pkg/index.js')).toBe(false)
    expect(affectsStatus('/work/project', 'a/b/.venv/lib/x.py')).toBe(false)
  })

  it('is true under a name the browser hides but a repository often tracks', () => {
    expect(affectsStatus('/work/project', 'Pods/Manifest.lock')).toBe(true)
    expect(affectsStatus('/work/project', 'target/out.class')).toBe(true)
  })

  it('is true inside .git, whose index, HEAD and refs are what status reads', () => {
    expect(affectsStatus('/work/project', '.git/index')).toBe(true)
    expect(affectsStatus('/work/project', '.git/refs/heads/main')).toBe(true)
  })

  it('is true for an ordinary file, and for a root that itself sits under a hidden name', () => {
    expect(affectsStatus('/work/project', 'src/a.ts')).toBe(true)
    expect(affectsStatus('/work/node_modules/project', 'src/a.ts')).toBe(true)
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

describe('movesRef', () => {
  it.each(['.git/HEAD', '.git/packed-refs', '.git/config', '.git/refs/heads/main', '.git/refs/remotes/origin/main', '.git/refs/tags/v1', '.git/worktrees/wt/HEAD'])(
    'is true for %s',
    (path) => expect(movesRef(path)).toBe(true),
  )

  it.each(['.git/index', '.git/modules/dep/config', 'HEAD', 'src/refs/a.ts', 'docs/packed-refs'])('is false for %s', (path) =>
    expect(movesRef(path)).toBe(false),
  )
})

describe('batchSignal', () => {
  const root = '/work/project'

  it('reports the touched paths as absolute, deduplicated', () => {
    expect(batchSignal(root, ['src/a.ts', 'src/a.ts', 'b.txt'])).toEqual({
      paths: ['/work/project/src/a.ts', '/work/project/b.txt'],
      treeChanged: true,
      statusChanged: true,
      refsChanged: false,
    })
  })

  it('reports a change but no tree change under an ignored directory', () => {
    expect(batchSignal(root, ['.git/index'])).toEqual({
      paths: ['/work/project/.git/index'],
      treeChanged: false,
      statusChanged: true,
      refsChanged: false,
    })
  })

  it('reports nothing at all for a batch of pure object-store churn', () => {
    expect(batchSignal(root, ['.git/objects/ab/1', '.git/subtree-cache/x'])).toBeNull()
  })

  it('rebuilds the tree when a cold batch names the root under its own basename', () => {
    // The known ceiling of the strictly-beneath rule: a cold watch may report the root itself,
    // which no filter can tell from a real top-level entry of that name, so a batch of nothing but
    // object-store churn rebuilds the tree anyway.
    expect(batchSignal(root, ['project', '.git/objects/ab/1'])).toEqual({
      paths: ['/work/project/project'],
      treeChanged: true,
      statusChanged: true,
      refsChanged: false,
    })
  })

  it('drops the churn but keeps the rest of a mixed batch, and calls the tree changed', () => {
    expect(batchSignal(root, ['.git/objects/ab/1', 'visible.txt'])).toEqual({
      paths: ['/work/project/visible.txt'],
      treeChanged: true,
      statusChanged: true,
      refsChanged: false,
    })
  })

  it('keeps a batch alive when only ignored paths survive the churn filter', () => {
    expect(batchSignal(root, ['.git/objects/ab/1', '.git/HEAD'])).toEqual({
      paths: ['/work/project/.git/HEAD'],
      treeChanged: false,
      statusChanged: true,
      refsChanged: true,
    })
  })

  it('reports every status change as a possible ref change when the root holds no .git directory', () => {
    expect(batchSignal(root, ['src/a.ts'], false)?.refsChanged).toBe(true)
    expect(batchSignal(root, ['node_modules/x.js'], false)?.refsChanged).toBe(false)
    expect(batchSignal(root, ['src/a.ts'])?.refsChanged).toBe(false)
  })

  it('reports no status change for a batch that only touches what the browser hides', () => {
    expect(batchSignal(root, ['node_modules/pkg/index.js', 'sub/.venv/lib/x.py'])).toEqual({
      paths: ['/work/project/node_modules/pkg/index.js', '/work/project/sub/.venv/lib/x.py'],
      treeChanged: false,
      statusChanged: false,
      refsChanged: false,
    })
  })

  it('reports a status change when one path of the batch is outside the hidden names', () => {
    expect(batchSignal(root, ['node_modules/pkg/index.js', 'src/a.ts'])?.statusChanged).toBe(true)
  })

  it('gives up the path set for an unknown filename, because it can no longer be trusted', () => {
    expect(batchSignal(root, [null])).toEqual({ paths: null, treeChanged: true, statusChanged: true, refsChanged: true })
    expect(batchSignal(root, ['a.txt', null])).toEqual({ paths: null, treeChanged: true, statusChanged: true, refsChanged: true })
  })

  it('calls the tree changed for an unknown filename even beside nothing but ignored paths', () => {
    // Failing safe: one wasted re-list beats a browser showing a tree that is gone.
    expect(batchSignal(root, ['.git/index', null])).toEqual({ paths: null, treeChanged: true, statusChanged: true, refsChanged: true })
  })

  it('reports nothing for an empty batch', () => {
    expect(batchSignal(root, [])).toBeNull()
  })
})

/**
 * An `fs.watch` stand-in for the two things a real one on macOS will not do on demand: fail, and
 * report a filename it cannot name. A real `FSWatcher` is an `EventEmitter` too, so this needs
 * nothing but a `close`.
 */
class FakeWatch extends EventEmitter {
  closed = false

  close(): void {
    this.closed = true
  }
}

describe('FileWatchers lifetime', () => {
  let watchers: FileWatchers
  let started: FakeWatch[]
  let signals: { workspaceID: string; signal: WatchSignal }[]

  beforeEach(() => {
    started = []
    signals = []
    watchers = new FileWatchers(
      (workspaceID, signal) => signals.push({ workspaceID, signal }),
      () => {
        const fake = new FakeWatch()
        started.push(fake)
        return fake
      },
    )
  })

  it('does not start a watch that was stopped while its root was still resolving', async () => {
    // Both ends run off workspace open and close, so a fast switch away lands exactly
    // here. Without the intent check the watch would outlive the workspace with nothing to stop it.
    const pending = watchers.start('w1', Promise.resolve(root))
    watchers.stop('w1')
    await pending

    expect(watchers.isWatching('w1')).toBe(false)
    expect(started).toEqual([])
  })

  it('starts once for two overlapping requests', async () => {
    await Promise.all([watchers.start('w1', root), watchers.start('w1', root)])

    expect(started).toHaveLength(1)
    expect(watchers.isWatching('w1')).toBe(true)
  })

  it('starts nothing when the root cannot be resolved', async () => {
    await watchers.start('w1', Promise.resolve(null))

    expect(watchers.isWatching('w1')).toBe(false)
  })

  it('closes a watch that errors and starts a new one, reporting everything as changed', async () => {
    await watchers.start('w1', root)
    const fake = started[0]!
    fake.emit('error', new Error('EMFILE'))

    expect(watchers.isWatching('w1')).toBe(false)
    expect(fake.closed).toBe(true)
    await until(() => signals.length > 0)
    expect(started).toHaveLength(2)
    expect(watchers.isWatching('w1')).toBe(true)
    expect(signals).toEqual([{ workspaceID: 'w1', signal: { paths: null, treeChanged: true, statusChanged: true, refsChanged: true } }])
  })

  it('does not restart an errored watch whose workspace was stopped meanwhile', async () => {
    await watchers.start('w1', root)
    await watchers.start('w2', root)
    started[0]!.emit('error', new Error('EMFILE'))
    started[1]!.emit('error', new Error('EMFILE'))
    watchers.stop('w1')

    // w2 is the positive control: its restart proves the delay has passed.
    await until(() => watchers.isWatching('w2'))
    expect(watchers.isWatching('w1')).toBe(false)
    expect(started).toHaveLength(3)
    expect(signals.map((s) => s.workspaceID)).toEqual(['w2'])
  })

  it('doubles the wait after each error in a row, and gives up after the fifth restart', async () => {
    // Refs watched elsewhere skips the real `stat`, so `start` settles under fake timers.
    vi.useFakeTimers()
    try {
      await watchers.start('w1', root, true)
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        started.at(-1)!.emit('error', new Error('EMFILE'))
        const wait = 1000 * 2 ** (attempt - 1)
        await vi.advanceTimersByTimeAsync(wait - 1)
        expect(started).toHaveLength(attempt)
        await vi.advanceTimersByTimeAsync(1)
        expect(started).toHaveLength(attempt + 1)
      }
      signals.length = 0
      started.at(-1)!.emit('error', new Error('EMFILE'))
      await vi.advanceTimersByTimeAsync(60_000)

      expect(started).toHaveLength(6)
      expect(watchers.isWatching('w1')).toBe(false)
      // The batch the closed watch held is gone, so giving up asks for one full re-read.
      expect(signals).toEqual([{ workspaceID: 'w1', signal: { paths: null, treeChanged: true, statusChanged: true, refsChanged: true } }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps retrying when the restart itself cannot open a watch', async () => {
    vi.useFakeTimers()
    try {
      const opened: FakeWatch[] = []
      let calls = 0
      const flaky = new FileWatchers(
        () => {},
        () => {
          calls += 1
          if (calls === 2) throw new Error('EMFILE')
          const fake = new FakeWatch()
          opened.push(fake)
          return fake
        },
      )
      await flaky.start('w1', root, true)
      opened[0]!.emit('error', new Error('EMFILE'))
      await vi.advanceTimersByTimeAsync(1000)
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(2000)

      expect(calls).toBe(3)
      expect(flaky.isWatching('w1')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps doubling the wait across delivered events, so git writes after a restart cannot reset it', async () => {
    vi.useFakeTimers()
    try {
      await watchers.start('w1', root, true)
      started.at(-1)!.emit('error', new Error('EMFILE'))
      await vi.advanceTimersByTimeAsync(1000)
      started.at(-1)!.emit('change', 'change', '.git/index')
      started.at(-1)!.emit('error', new Error('EMFILE'))
      await vi.advanceTimersByTimeAsync(1999)
      expect(started).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)

      expect(started).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rescan gives a watch that was given up on a fresh set of restarts', async () => {
    vi.useFakeTimers()
    try {
      await watchers.start('w1', root, true)
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        started.at(-1)!.emit('error', new Error('EMFILE'))
        await vi.advanceTimersByTimeAsync(60_000)
      }
      expect(watchers.isWatching('w1')).toBe(false)
      expect(started).toHaveLength(6)
      signals.length = 0

      watchers.rescan()
      await vi.advanceTimersByTimeAsync(0)

      expect(started).toHaveLength(7)
      expect(watchers.isWatching('w1')).toBe(true)
      expect(signals).toEqual([{ workspaceID: 'w1', signal: { paths: null, treeChanged: true, statusChanged: true, refsChanged: true } }])
      started.at(-1)!.emit('error', new Error('EMFILE'))
      await vi.advanceTimersByTimeAsync(1000)
      expect(started).toHaveLength(8)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a revived watch in the retry chain when its first restart cannot open', async () => {
    vi.useFakeTimers()
    try {
      const opened: FakeWatch[] = []
      let throwing = false
      const flaky = new FileWatchers(
        () => {},
        () => {
          if (throwing) throw new Error('EMFILE')
          const fake = new FakeWatch()
          opened.push(fake)
          return fake
        },
      )
      await flaky.start('w1', root, true)
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        opened.at(-1)!.emit('error', new Error('EMFILE'))
        await vi.advanceTimersByTimeAsync(60_000)
      }
      throwing = true
      flaky.rescan()
      await vi.advanceTimersByTimeAsync(0)
      throwing = false
      await vi.advanceTimersByTimeAsync(1000)

      expect(flaky.isWatching('w1')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rescan reports everything as changed for each watched workspace only', async () => {
    await watchers.start('w1', root)
    await watchers.start('w2', root)
    watchers.stop('w2')
    watchers.rescan()

    expect(signals).toEqual([{ workspaceID: 'w1', signal: { paths: null, treeChanged: true, statusChanged: true, refsChanged: true } }])
  })

  it('closes the watcher it started when the workspace is stopped', async () => {
    // The live-watch suite's "stops delivering" case passes without this: `flush` looks the entry
    // up in a map `stop` has already emptied, so the emission stops whether or not the handle is
    // closed. Only this pins the handle itself, and with it the file descriptor.
    await watchers.start('w1', root)
    watchers.stop('w1')

    expect(started[0]!.closed).toBe(true)
    expect(watchers.isWatching('w1')).toBe(false)
  })

  it.each([
    { gitDir: true, elsewhere: false, refsChanged: false },
    { gitDir: false, elsewhere: false, refsChanged: true },
    { gitDir: false, elsewhere: true, refsChanged: false },
  ])('reports a saved file as a ref change only when nothing watches the refs (%o)', async ({ gitDir, elsewhere, refsChanged }) => {
    await (gitDir ? mkdir(join(root, '.git')) : writeFile(join(root, '.git'), 'gitdir: /elsewhere\n'))
    await watchers.start('w1', root, elsewhere)
    started[0]!.emit('change', 'change', 'src/a.ts')
    await until(() => signals.length > 0)

    expect(signals[0]?.signal.statusChanged).toBe(true)
    expect(signals[0]?.signal.refsChanged).toBe(refsChanged)
  })

  it('passes an unknown filename through as one', async () => {
    await watchers.start('w1', root)
    started[0]!.emit('change', 'rename', null)
    await until(() => signals.length > 0)

    expect(signals).toEqual([{ workspaceID: 'w1', signal: { paths: null, treeChanged: true, statusChanged: true, refsChanged: true } }])
  })
})

describe('pathKind', () => {
  it('names a file, a directory, and a path that is not there', async () => {
    await writeFile(join(root, 'a.txt'), 'x')
    await mkdir(join(root, 'src'))

    expect(await pathKind(root, join(root, 'a.txt'))).toBe('file')
    expect(await pathKind(root, join(root, 'src'))).toBe('directory')
    expect(await pathKind(root, join(root, 'gone.txt'))).toBe('missing')
  })

  // A link to a folder is a folder, exactly as the tree treats it.
  it('follows a symlink to its target', async () => {
    await mkdir(join(root, 'real'))
    await writeFile(join(root, 'real', 'a.txt'), 'x')
    await symlink(join(root, 'real'), join(root, 'linkDir'))
    await symlink(join(root, 'real', 'a.txt'), join(root, 'linkFile'))

    expect(await pathKind(root, join(root, 'linkDir'))).toBe('directory')
    expect(await pathKind(root, join(root, 'linkFile'))).toBe('file')
  })

  it('reports anything outside the root as missing, symlink or not', async () => {
    await writeFile(join(outside, 'secret.txt'), 'x')
    await symlink(join(outside, 'secret.txt'), join(root, 'escape'))

    expect(await pathKind(root, join(outside, 'secret.txt'))).toBe('missing')
    expect(await pathKind(root, join(root, '..', 'secret.txt'))).toBe('missing')
    expect(await pathKind(root, join(root, 'escape'))).toBe('missing')
  })
})

describe('readFileBytes', () => {
  it('returns the bytes untouched', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe])
    await writeFile(join(root, 'a.png'), bytes)

    expect([...(await readFileBytes(root, join(root, 'a.png')) ?? [])]).toEqual([...bytes])
  })

  it('refuses a path outside the root, a directory, and a file that is not there', async () => {
    await writeFile(join(outside, 'secret.txt'), 'x')
    await symlink(join(outside, 'secret.txt'), join(root, 'escape'))
    await mkdir(join(root, 'src'))

    expect(await readFileBytes(root, join(outside, 'secret.txt'))).toBeNull()
    expect(await readFileBytes(root, join(root, '..', 'secret.txt'))).toBeNull()
    expect(await readFileBytes(root, join(root, 'escape'))).toBeNull()
    expect(await readFileBytes(root, join(root, 'src'))).toBeNull()
    expect(await readFileBytes(root, join(root, 'gone.png'))).toBeNull()
  })

  // The same cap `readFileContents` applies, so nothing the classifier already called too large can
  // be pulled across the bridge whole by asking for its bytes instead.
  it('refuses a file over the editable cap', async () => {
    const handle = await open(join(root, 'huge.png'), 'w')
    await handle.truncate(MAX_TEXT_BYTES + 1)
    await handle.close()

    expect(await readFileBytes(root, join(root, 'huge.png'))).toBeNull()
  })
})
