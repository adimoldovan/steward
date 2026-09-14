import type { BrowserWindow, Dialog } from 'electron'
import type { Workspace } from '../shared/workspace.ts'
import { idsToRemove } from '../shared/workspaceMutations.ts'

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
 * `Remove from StewardX…`'s confirmation, in the main process for the same reason the re-import's
 * is (Task 5a): the renderer has no modal machinery until Task 5c. Nothing is removed from disk —
 * only StewardX's own config entry, which is what the detail says.
 */
export async function confirmRemoveWorkspace(
  dialog: Pick<Dialog, 'showMessageBox'>,
  window: BrowserWindow | undefined,
  list: readonly Workspace[],
  id: string,
): Promise<boolean> {
  const message = removalMessage(list, id)
  if (message === null) return false
  const options = {
    type: 'warning' as const,
    message,
    detail: 'This closes the running sessions and open tabs. The folders, files, and any git worktrees stay on disk.',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  }
  const confirmation = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options)
  return confirmation.response === 0
}
