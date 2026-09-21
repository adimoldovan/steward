import type { BrowserWindow, Dialog } from 'electron'
import { readWorktreesFolder, writeWorktreesFolder } from './configStore.ts'
import { showMessageBoxIn, showOpenDialogIn } from './dialog.ts'

type Picker = Pick<Dialog, 'showOpenDialog' | 'showMessageBox'>

/**
 * `File ▸ Worktrees Folder…`, whole. Main-process only: the renderer has nothing to show, since the
 * folder is read afresh at every worktree creation.
 */
export async function chooseWorktreesFolder(dialog: Picker, window: BrowserWindow | undefined): Promise<void> {
  const current = await readWorktreesFolder()
  const { response } = await showMessageBoxIn(dialog, window, {
    message: 'Where should new worktrees go?',
    detail:
      (current === null
        ? 'Now: beside each repository, in <repo>-worktrees.'
        : `Now: ${current}/<repo>.`) +
      '\n\nA remote workspace always uses <repo>-worktrees, because only its bridge path resolves in the VM. ' +
      'Existing worktrees stay where they are.',
    buttons: ['Choose Folder…', 'Use Default', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  })
  if (response === 1) return writeWorktreesFolder(null)
  if (response !== 0) return

  const result = await showOpenDialogIn(dialog, window, {
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: 'Use Folder',
    message: 'Each repository gets a subfolder of its own here.',
    ...(current === null ? {} : { defaultPath: current }),
  })
  if (result.canceled || result.filePaths.length !== 1) return
  await writeWorktreesFolder(result.filePaths[0]!)
}
