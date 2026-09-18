import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createEntry, moveEntry, renameEntry, trashEntry } from '../../../src/main/fileOperations.ts'
import type { TrashItem } from '../../../src/main/fileOperations.ts'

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

  it('refuses a directory the workspace root does not contain, with the exact message', async () => {
    const result = await createEntry(root, outside, 'file', 'notes.txt')
    expect(result).toEqual({ kind: 'failed', message: 'Couldn’t create notes.txt: outside the workspace.' })
    expect(await readdir(outside)).toEqual([])
  })

  // A dangling symlink — its target is gone — is a name that is taken; the pre-check uses `lstat`,
  // which sees the link itself rather than following it to a target that doesn't exist.
  it('refuses a dangling symlink at the destination with the friendly pre-check message, not the raw EEXIST from open', async () => {
    const target = join(root, 'target.txt')
    await symlink(target, join(root, 'link.txt'))

    const result = await createEntry(root, root, 'file', 'link.txt')
    expect(result).toEqual({ kind: 'failed', message: '“link.txt” already exists in this folder.' })
    // The write must never have followed the link and created the (nonexistent) target.
    expect(await readdir(root)).not.toContain('target.txt')
  })
})

describe('renameEntry', () => {
  it('an untouched field (whitespace aside) is a silent no-op, not a rename or a "no change" error', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const result = await renameEntry(root, join(root, 'notes.txt'), '  notes.txt  ')
    expect(result).toEqual({ kind: 'unchanged' })
  })

  // F1: the case above can't tell "unchanged wins" from "validation runs first and happens to
  // agree" — 'notes.txt' is a valid name either way. `path.basename('/')` is `''`, so trimming an
  // empty new name against it is `unchanged` only if the unchanged check runs *before*
  // `nameValidationError`; reordered, `nameValidationError('')` fails first with "Enter a name."
  it('the unchanged check runs before validation, not merely alongside a name that would pass anyway', async () => {
    const result = await renameEntry(root, '/', '')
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

  it('refuses to rename onto a dangling symlink, rather than replacing it', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const target = join(root, 'target.txt')
    await symlink(target, join(root, 'link.txt'))

    const result = await renameEntry(root, join(root, 'notes.txt'), 'link.txt')
    expect(result).toEqual({ kind: 'failed', message: '“link.txt” already exists in this folder.' })
    expect(await readdir(root)).toEqual(expect.arrayContaining(['notes.txt', 'link.txt']))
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

  // F4: every other rename test renames an entry already sitting at `root`, where
  // `dirname(path) === root` — indistinguishable from joining onto `root` directly. A nested
  // source is the only input that tells "the sibling path" apart from "the workspace root".
  it('renames to a sibling of the *source*, not to the workspace root, for a nested entry', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'a.ts'), 'x')
    const result = await renameEntry(root, join(root, 'src', 'a.ts'), 'b.ts')
    expect(result).toEqual({ kind: 'renamed', path: join(root, 'src', 'b.ts') })
    expect(await readdir(join(root, 'src'))).toEqual(['b.ts'])
    expect(await readdir(root)).toEqual(['src'])
  })

  it('refuses a path the workspace root does not contain, with the exact message', async () => {
    await writeFile(join(outside, 'notes.txt'), 'x')
    const result = await renameEntry(root, join(outside, 'notes.txt'), 'ideas.txt')
    expect(result).toEqual({ kind: 'failed', message: 'Couldn’t rename notes.txt: outside the workspace.' })
    expect(await readdir(outside)).toEqual(['notes.txt'])
  })

  // F3: pins the catch-block message's typographic apostrophe with a genuine `fs.rename` failure —
  // not the friendlier pre-check message, which is already a literal above.
  it("surfaces a genuine rename failure with a typographic apostrophe, from a directory rename can't write to", async () => {
    const dir = join(root, 'protected')
    await mkdir(dir)
    await writeFile(join(dir, 'a.txt'), 'x')
    await chmod(dir, 0o500)
    try {
      const result = await renameEntry(root, join(dir, 'a.txt'), 'b.txt')
      expect(result.kind).toBe('failed')
      if (result.kind === 'failed') expect(result.message).toMatch(/^Couldn’t rename a\.txt: /)
    } finally {
      await chmod(dir, 0o700)
    }
  })
})

describe('moveEntry', () => {
  it('moves a file into a sibling folder, gone from its old path', async () => {
    await mkdir(join(root, 'dest'))
    await writeFile(join(root, 'a.txt'), 'x')
    const result = await moveEntry(root, join(root, 'a.txt'), join(root, 'dest'))
    expect(result).toEqual({ kind: 'moved', path: join(root, 'dest', 'a.txt') })
    expect(await readdir(root)).toEqual(['dest'])
    expect(await readdir(join(root, 'dest'))).toEqual(['a.txt'])
  })

  it('moves a folder with its contents intact', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'inner.txt'), 'y')
    await mkdir(join(root, 'dest'))
    const result = await moveEntry(root, join(root, 'src'), join(root, 'dest'))
    expect(result).toEqual({ kind: 'moved', path: join(root, 'dest', 'src') })
    expect(await readdir(join(root, 'dest', 'src'))).toEqual(['inner.txt'])
  })

  it('dropping an entry onto the folder it already lives in is an unchanged no-op that touches nothing', async () => {
    await writeFile(join(root, 'a.txt'), 'x')
    const result = await moveEntry(root, join(root, 'a.txt'), root)
    expect(result).toEqual({ kind: 'unchanged' })
    expect(await readdir(root)).toEqual(['a.txt'])
  })

  it('refuses a folder dropped into its own subtree, with the exact message', async () => {
    await mkdir(join(root, 'parent'))
    await mkdir(join(root, 'parent', 'child'))
    const result = await moveEntry(root, join(root, 'parent'), join(root, 'parent', 'child'))
    expect(result).toEqual({ kind: 'failed', message: 'Can’t move “parent” into itself.' })
  })

  it('refuses a name collision in the destination, with the exact message', async () => {
    await mkdir(join(root, 'dest'))
    await writeFile(join(root, 'a.txt'), 'x')
    await writeFile(join(root, 'dest', 'a.txt'), 'y')
    const result = await moveEntry(root, join(root, 'a.txt'), join(root, 'dest'))
    expect(result).toEqual({ kind: 'failed', message: '“a.txt” already exists in “dest”.' })
  })

  it('refuses to move onto a dangling symlink, rather than replacing it', async () => {
    await mkdir(join(root, 'dest'))
    await writeFile(join(root, 'a.txt'), 'x')
    const target = join(root, 'dest', 'target.txt')
    await symlink(target, join(root, 'dest', 'a.txt'))

    const result = await moveEntry(root, join(root, 'a.txt'), join(root, 'dest'))
    expect(result).toEqual({ kind: 'failed', message: '“a.txt” already exists in “dest”.' })
    expect(await readdir(root)).toContain('a.txt')
  })

  it('refuses a source outside the workspace root, with the exact message', async () => {
    await mkdir(join(root, 'dest'))
    await writeFile(join(outside, 'a.txt'), 'x')
    const result = await moveEntry(root, join(outside, 'a.txt'), join(root, 'dest'))
    expect(result).toEqual({ kind: 'failed', message: 'Couldn’t move a.txt: outside the workspace.' })
    expect(await readdir(outside)).toEqual(['a.txt'])
  })

  it('refuses a directory outside the workspace root, with the exact message', async () => {
    await writeFile(join(root, 'a.txt'), 'x')
    const result = await moveEntry(root, join(root, 'a.txt'), outside)
    expect(result).toEqual({ kind: 'failed', message: 'Couldn’t move a.txt: outside the workspace.' })
    expect(await readdir(root)).toEqual(['a.txt'])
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

  it('refuses a path the workspace root does not contain, with the exact message, without calling trashItem', async () => {
    await writeFile(join(outside, 'notes.txt'), 'x')
    const calls: string[] = []
    const message = await trashEntry(root, join(outside, 'notes.txt'), recordingTrashItem(calls))
    expect(message).toBe('Couldn’t move notes.txt to the Trash: outside the workspace.')
    expect(calls).toEqual([])
  })
})
