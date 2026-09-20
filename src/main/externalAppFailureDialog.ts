import type { BrowserWindow, Dialog } from 'electron'
import { showMessageBoxIn } from './dialog.ts'

/**
 * An external-app launch failure (VS Code, iTerm2, "Open on GitHub") is shown from
 * main with `dialog.showMessageBox`, not routed back to the renderer — the same reason
 * `confirmRemoveWorkspace` lives here: the renderer has no modal machinery for it.
 * `dialog` is injectable so tests never open a real window.
 */
export async function showExternalAppFailure(
  dialog: Pick<Dialog, 'showMessageBox'>,
  window: BrowserWindow | undefined,
  message: string,
): Promise<void> {
  await showMessageBoxIn(dialog, window, { type: 'warning', message })
}
