import type { DirtyDocument } from '../shared/unsavedChanges.ts'
import type { Workspace } from '../shared/workspace.ts'
import { idsToRemove } from '../shared/workspaceMutations.ts'
import { askAnyway, confirmSaving, type UnsavedDeps } from './quitGuard.ts'
import { DELETE_CONSEQUENCE } from './unsavedPrompt.ts'

/**
 * The count is the cascade's own (`idsToRemove`), so the sentence can never promise less than the
 * removal takes: archived worktree children are swept with their parent and are counted here.
 */
export function removalMessage(list: readonly Workspace[], id: string): string | null {
  const workspace = list.find((candidate) => candidate.id === id)
  if (workspace === undefined) return null
  const worktrees = idsToRemove(list, id).size - 1
  const subject =
    worktrees === 0 ? '' : worktrees === 1 ? ' and its worktree' : ` and its ${worktrees} worktrees`
  return `Remove workspace “${workspace.name}”${subject} from StewardX?`
}

/**
 * `Remove from StewardX…`'s confirmation (`WorkspaceDeletionGuard.confirm`). It always asks: with no
 * unsaved buffer in the workspace or its worktrees, the plain removal prompt; with some, the Save All
 * / Cancel / Don’t Save prompt, which is itself the confirmation. Nothing is removed from disk — only
 * StewardX's own config entry, which is what the clean prompt's detail says.
 */
export async function confirmRemoveWorkspace(
  deps: UnsavedDeps,
  list: readonly Workspace[],
  id: string,
): Promise<boolean> {
  const message = removalMessage(list, id)
  if (message === null) return false
  const dirty = await deps.dirtyDocuments([...idsToRemove(list, id)])
  if (dirty === null) return askAnyway(deps.ask, 'Remove anyway?', 'Remove')
  if (dirty.length > 0) return confirmSaving(deps, dirty, 'deleting', DELETE_CONSEQUENCE)
  const response = await deps.ask({
    type: 'warning',
    message,
    detail: 'This closes the running sessions and open tabs. The folders, files, and any git worktrees stay on disk.',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
}

export function permanentDeleteMessage(documents: readonly DirtyDocument[]): string {
  if (documents.length === 1) return `“${documents[0]!.name}” has unsaved changes. Delete this worktree anyway?`
  return `This worktree has unsaved changes in ${documents.length} files. Delete it anyway?`
}

/**
 * What the clean prompt promises. Swift's sentence word for word for a git worktree; a plain one
 * shares its parent's folder, so nothing leaves disk and saying `git worktree remove` would scare a
 * reader off a safe action (P9-R12; a ruling of this task — Swift has the same fault).
 */
export function permanentDeleteDetail(gitBacked: boolean): string {
  return gitBacked
    ? 'This removes the worktree from disk with git worktree remove. It can’t be undone.'
    : 'This removes the worktree from StewardX. The folder it shares with its parent stays on disk.'
}

/**
 * The archived worktree's Delete… (`WorkspaceDeletionGuard.confirmPermanentWorktreeDelete`). It
 * always asks, and an unsaved buffer gets no Save: saving would write a file that is about to be
 * removed, and the uncommitted change would make `git worktree remove` refuse. The purge never asks.
 */
export async function confirmPermanentWorktreeDelete(
  deps: UnsavedDeps,
  id: string,
  gitBacked: boolean,
): Promise<boolean> {
  const dirty = await deps.dirtyDocuments([id])
  if (dirty === null) return askAnyway(deps.ask, 'Delete this worktree anyway?', 'Delete')
  const response = await deps.ask(
    dirty.length === 0
      ? {
          type: 'warning',
          message: 'Permanently delete this worktree?',
          detail: permanentDeleteDetail(gitBacked),
          buttons: ['Delete', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
        }
      : {
          type: 'warning',
          message: permanentDeleteMessage(dirty),
          detail:
            'Deleting the worktree removes it from disk and discards these unsaved changes. Cancel and save them first if you want to keep them.',
          buttons: ['Delete Anyway', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
        },
  )
  return response === 0
}
