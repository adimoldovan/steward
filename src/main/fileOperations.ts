import { lstat, mkdir, open, rename as renameFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { nameValidationError } from '../shared/fileOperations.ts'
import type { CreateOutcome, MoveOutcome, RenameOutcome } from '../shared/fileOperations.ts'
import { isWithin } from '../shared/filePath.ts'
import { isContained } from './fileSystem.ts'

export type CreateKind = 'file' | 'folder'

/** Electron's `shell.trashItem`, injected so a test can prove it is the call made without touching a real Trash. */
export type TrashItem = (path: string) => Promise<void>

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `lstat`, not `stat`: a dangling symlink at `path` is a name that is taken, even though its target is gone. */
async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null
}

/**
 * `FileOperations.swift:80-99`. Refuses a `directory` the workspace `root` doesn't contain
 * (ruling P5-R66), then an explicit existence pre-check for a friendlier message, then the write
 * itself — which also refuses to clobber. A folder is created **non-recursively** (survey §8.6): a
 * `directory` that doesn't exist yet fails rather than having its missing parents silently created.
 */
export async function createEntry(root: string, directory: string, kind: CreateKind, name: string): Promise<CreateOutcome> {
  const trimmed = name.trim()
  const error = nameValidationError(trimmed)
  if (error !== null) return { kind: 'failed', message: error }
  if (!(await isContained(root, directory))) {
    return { kind: 'failed', message: `Couldn’t create ${trimmed}: outside the workspace.` }
  }
  const destination = join(directory, trimmed)
  if (await exists(destination)) {
    return { kind: 'failed', message: `“${trimmed}” already exists in this folder.` }
  }
  try {
    if (kind === 'file') {
      const handle = await open(destination, 'wx')
      await handle.close()
    } else {
      await mkdir(destination, { recursive: false })
    }
    return { kind: 'created', path: destination }
  } catch (error) {
    return { kind: 'failed', message: `Couldn’t create ${trimmed}: ${messageOf(error)}` }
  }
}

/**
 * `FileOperations.swift:103-122`. An unchanged trimmed name wins over validation, so an untouched
 * field is a silent no-op rather than "Enter a name." The collision check is skipped when the
 * destination and the source differ only in case — the case-only-rename exception — letting the
 * underlying `rename` handle it.
 */
export async function renameEntry(root: string, path: string, newName: string): Promise<RenameOutcome> {
  const trimmed = newName.trim()
  const currentName = basename(path)
  if (trimmed === currentName) return { kind: 'unchanged' }

  const error = nameValidationError(trimmed)
  if (error !== null) return { kind: 'failed', message: error }
  if (!(await isContained(root, path))) {
    return { kind: 'failed', message: `Couldn’t rename ${currentName}: outside the workspace.` }
  }

  const destination = join(dirname(path), trimmed)
  const caseOnlyRename = destination.toLowerCase() === path.toLowerCase()
  if (!caseOnlyRename && (await exists(destination))) {
    return { kind: 'failed', message: `“${trimmed}” already exists in this folder.` }
  }

  try {
    await renameFile(path, destination)
    return { kind: 'renamed', path: destination }
  } catch (error) {
    return { kind: 'failed', message: `Couldn’t rename ${currentName}: ${messageOf(error)}` }
  }
}

/**
 * `FileOperations.swift:143-164`. A move only ever changes the parent, so there is no name to
 * validate — the guards here are about *where* it lands. Checked in Swift's order: a drop back onto
 * the entry's own current folder is `unchanged` before anything else is checked (so it never reads
 * as a self-drop error); then containment (P5-R66), then the self-or-descendant guard
 * (`isWithin(directory, source)` — is the destination inside the thing being moved), then a name
 * collision at the destination.
 */
export async function moveEntry(root: string, source: string, directory: string): Promise<MoveOutcome> {
  const name = basename(source)
  if (dirname(source) === directory || source === directory) return { kind: 'unchanged' }
  if (!(await isContained(root, source)) || !(await isContained(root, directory))) {
    return { kind: 'failed', message: `Couldn’t move ${name}: outside the workspace.` }
  }
  if (isWithin(directory, source)) {
    return { kind: 'failed', message: `Can’t move “${name}” into itself.` }
  }

  const destination = join(directory, name)
  if (await exists(destination)) {
    return { kind: 'failed', message: `“${name}” already exists in “${basename(directory)}”.` }
  }
  try {
    await renameFile(source, destination)
    return { kind: 'moved', path: destination }
  } catch (error) {
    return { kind: 'failed', message: `Couldn’t move ${name}: ${messageOf(error)}` }
  }
}

/**
 * `FileOperations.swift:172-179`. Uses `trashItem`, never `fs.rm`/`unlink` — "so a mis-click can be
 * undone from the Trash." No hard-delete path exists here or anywhere else in this module.
 */
export async function trashEntry(root: string, path: string, trashItem: TrashItem): Promise<string | null> {
  const name = basename(path)
  if (!(await isContained(root, path))) return `Couldn’t move ${name} to the Trash: outside the workspace.`
  try {
    await trashItem(path)
    return null
  } catch (error) {
    return `Couldn’t move ${name} to the Trash: ${messageOf(error)}`
  }
}
