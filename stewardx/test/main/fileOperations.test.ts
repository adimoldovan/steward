import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createEntry, renameEntry, trashEntry } from '../../src/main/fileOperations.ts'
import type { TrashItem } from '../../src/main/fileOperations.ts'

/**
 * One real `mkdtemp` for the whole file, then a plain `mkdir` per test for `root`/`outside` inside
 * it — `mkdtemp` (unique-name probing) is the expensive half; a fresh subdirectory of an
 * already-real path is not. Cuts this file's real filesystem churn without weakening isolation:
 * every test still gets its own empty pair, gone at the end of that test.
 */
let base: string
let root: string
let outside: string
let counter = 0

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'stewardx-fileops-'))
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true }).catch(() => undefined)
})

beforeEach(async () => {
  counter += 1
  root = join(base, `root-${counter}`)
  outside = join(base, `outside-${counter}`)
  await mkdir(root)
  await mkdir(outside)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
  await rm(outside, { recursive: true, force: true }).catch(() => undefined)
})

describe('createEntry', () => {
  it('creates an empty file', async () => {
    const result = await createEntry(root, root, 'file', 'notes.txt')
    expect(result).toEqual({ kind: 'created', path: join(root, 'notes.txt') })
    expect(await readdir(root)).toEqual(['notes.txt'])
  })

  it('refuses an invalid name without touching the disk', async () => {
    const result = await createEntry(root, root, 'file', '')
    expect(result).toEqual({ kind: 'failed', message: 'Enter a name.' })
    expect(await readdir(root)).toEqual([])
  })

  it('refuses a name that already exists, with the friendly pre-check message', async () => {
    await writeFile(join(root, 'notes.txt'), 'existing')
    const result = await createEntry(root, root, 'file', 'notes.txt')
    expect(result).toEqual({ kind: 'failed', message: '“notes.txt” already exists in this folder.' })
  })

  it('creates a folder non-recursively — a missing parent fails rather than being created', async () => {
    const result = await createEntry(root, join(root, 'missing-parent'), 'folder', 'child')
    expect(result.kind).toBe('failed')
    expect(await readdir(root)).toEqual([])
  })

  it('creates a folder when the parent exists', async () => {
    const result = await createEntry(root, root, 'folder', 'src')
    expect(result).toEqual({ kind: 'created', path: join(root, 'src') })
    expect((await stat(join(root, 'src'))).isDirectory()).toBe(true)
  })

  it('refuses a directory the workspace root does not contain', async () => {
    const result = await createEntry(root, outside, 'file', 'notes.txt')
    expect(result.kind).toBe('failed')
    expect(await readdir(outside)).toEqual([])
  })
})

describe('renameEntry', () => {
  it('an untouched field (whitespace aside) is a silent no-op, not a rename or a "no change" error', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const result = await renameEntry(root, join(root, 'notes.txt'), '  notes.txt  ')
    expect(result).toEqual({ kind: 'unchanged' })
  })

  it('rejects an invalid new name', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const result = await renameEntry(root, join(root, 'notes.txt'), 'a/b')
    expect(result).toEqual({ kind: 'failed', message: 'A name can’t contain “/”.' })
  })

  it('refuses a same-named collision with a different entry', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    await writeFile(join(root, 'other.txt'), 'y')
    const result = await renameEntry(root, join(root, 'other.txt'), 'notes.txt')
    expect(result).toEqual({ kind: 'failed', message: '“notes.txt” already exists in this folder.' })
  })

  it('lets a case-only rename through the collision check, onto the case-insensitive filesystem', async () => {
    await writeFile(join(root, 'readme.txt'), 'x')
    const result = await renameEntry(root, join(root, 'readme.txt'), 'README.txt')
    expect(result.kind).toBe('renamed')
    if (result.kind === 'renamed') expect(await readdir(root)).toEqual(['README.txt'])
  })

  it('renames on success', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const result = await renameEntry(root, join(root, 'notes.txt'), 'ideas.txt')
    expect(result).toEqual({ kind: 'renamed', path: join(root, 'ideas.txt') })
    expect(await readdir(root)).toEqual(['ideas.txt'])
  })

  it('refuses a path the workspace root does not contain', async () => {
    await writeFile(join(outside, 'notes.txt'), 'x')
    const result = await renameEntry(root, join(outside, 'notes.txt'), 'ideas.txt')
    expect(result.kind).toBe('failed')
    expect(await readdir(outside)).toEqual(['notes.txt'])
  })
})

describe('trashEntry', () => {
  function recordingTrashItem(calls: string[]): TrashItem {
    return async (path: string) => {
      calls.push(path)
    }
  }

  it('calls the injected trashItem and never touches the file itself — fs.rm/unlink are never reached', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const calls: string[] = []
    const message = await trashEntry(root, join(root, 'notes.txt'), recordingTrashItem(calls))
    expect(message).toBeNull()
    expect(calls).toEqual([join(root, 'notes.txt')])
    // A real unlink/rm would have removed this; the fake trashItem above never touches disk, so its
    // survival is the proof that trashEntry didn't reach for a hard delete of its own.
    expect(await readdir(root)).toEqual(['notes.txt'])
  })

  it('surfaces a failure from trashItem as a message', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const failing: TrashItem = async () => {
      throw new Error('boom')
    }
    const message = await trashEntry(root, join(root, 'notes.txt'), failing)
    expect(message).toBe('Couldn’t move notes.txt to the Trash: boom')
  })

  it('refuses a path the workspace root does not contain, without calling trashItem', async () => {
    await writeFile(join(outside, 'notes.txt'), 'x')
    const calls: string[] = []
    const message = await trashEntry(root, join(outside, 'notes.txt'), recordingTrashItem(calls))
    expect(message).not.toBeNull()
    expect(calls).toEqual([])
  })
})
