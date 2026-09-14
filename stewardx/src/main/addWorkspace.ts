import type { BrowserWindow, Dialog, MessageBoxOptions, OpenDialogOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { abbreviateTilde, expandTilde, isArchived, type Workspace } from '../shared/workspace.ts'
import type { MutateOutcome } from '../shared/workspaceMutate.ts'
import { add, unarchive } from '../shared/workspaceMutations.ts'
import { mutateWorkspaces, readWorkspaces } from './configStore.ts'

type Picker = Pick<Dialog, 'showOpenDialog' | 'showMessageBox'>

function open(dialog: Picker, window: BrowserWindow | undefined, options: OpenDialogOptions) {
  return window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options)
}

function show(dialog: Picker, window: BrowserWindow | undefined, options: MessageBoxOptions) {
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
}

/**
 * True when the write landed. A failed write means no row, so the selection must not go out: the
 * sidebar would ignore the id and nothing anywhere would say why the folder never appeared.
 */
async function wrote(
  dialog: Picker,
  window: BrowserWindow | undefined,
  outcome: Promise<MutateOutcome>,
): Promise<boolean> {
  const result = await outcome
  if (result.outcome !== 'failed') return true
  await show(dialog, window, { type: 'error', message: 'Could not add the workspace.', detail: result.error })
  return false
}

/** A workspace on an unmounted volume must not take the picker down with it. */
async function resolved(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

/** `Workspace.forFolder(at:)`: the folder's name, its home-relative path, and nothing else set. */
export function forFolder(path: string, home: string): Workspace {
  return {
    id: randomUUID(),
    name: basename(path),
    path: abbreviateTilde(path, home),
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    workStatus: null,
    commands: null,
  }
}

/**
 * `File ▸ Add Workspace…`, whole. Main-process only, like `reimportFromSteward`; `select` is how
 * the chosen row reaches the renderer, which owns the selection.
 *
 * No existence check on the picked path: `openDirectory` makes a missing path and a plain file
 * unpickable, which is why Steward's `addWorkspace()` has none either.
 */
export async function addWorkspace(
  dialog: Picker,
  window: BrowserWindow | undefined,
  select: (id: string) => void,
): Promise<void> {
  const result = await open(dialog, window, {
    properties: ['openDirectory'],
    buttonLabel: 'Add Workspace',
    message: 'Choose a folder to add as a workspace.',
  })
  if (result.canceled || result.filePaths.length !== 1) return

  const picked = result.filePaths[0]!
  const current = await readWorkspaces()
  // A list that would not parse cannot be searched for a duplicate, and any write would be refused
  // anyway. The sidebar's banner is already saying why.
  if (!current.ok) return

  const home = homedir()
  const target = await resolved(picked)
  const paths = await Promise.all(current.workspaces.map((w) => resolved(expandTilde(w.path, home))))
  const matches = current.workspaces.filter((_w, index) => paths[index] === target)

  // P5-R22: a folder that is already a workspace is never an error — the existing row is brought
  // back and selected instead, preferring a visible top-level one.
  const existing =
    matches.find((w) => !isArchived(w) && w.parentID === null) ?? matches.find((w) => !isArchived(w)) ?? matches[0]
  if (existing !== undefined) {
    if (isArchived(existing) && !(await wrote(dialog, window, mutateWorkspaces((list) => unarchive(list, existing.id)))))
      return
    select(existing.id)
    return
  }

  const workspace = forFolder(picked, home)
  if (!(await wrote(dialog, window, mutateWorkspaces((list) => add(list, workspace))))) return
  select(workspace.id)
}
