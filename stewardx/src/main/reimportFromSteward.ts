import type { BrowserWindow, Dialog, MessageBoxOptions } from 'electron'
import { ensureStewardXConfig } from './configStore.ts'

function show(dialog: Pick<Dialog, 'showMessageBox'>, window: BrowserWindow | undefined, options: MessageBoxOptions) {
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
}

/**
 * The whole `File ▸ Re-import from Steward…` flow: confirm, copy, report. Main-process only —
 * `main.ts` wires it to the menu channel and forwards nothing to the renderer. A successful
 * re-import shows no dialog of its own: the write's `config:changed` broadcast reloads the
 * sidebar, which is the visible confirmation.
 */
export async function reimportFromSteward(
  dialog: Pick<Dialog, 'showMessageBox'>,
  window: BrowserWindow | undefined,
): Promise<void> {
  const confirmation = await show(dialog, window, {
    type: 'warning',
    message: 'Re-import workspaces from Steward?',
    detail:
      "StewardX's own workspace list will be replaced by Steward's. Anything you changed in StewardX since the first launch will be lost. Steward's file is not modified.",
    buttons: ['Re-import', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  if (confirmation.response !== 0) return

  const result = await ensureStewardXConfig({ overwrite: true })
  if (result === 'no-source') {
    await show(dialog, window, {
      type: 'info',
      message: 'Nothing to re-import.',
      detail: 'Steward has no workspaces.json at ~/.config/steward/.',
    })
  } else if (typeof result === 'object') {
    await show(dialog, window, { type: 'error', message: 'Re-import failed.', detail: result.error })
  }
  // 'copied', and 'kept' (unreachable with overwrite: true — same no-dialog path), need nothing here.
}
