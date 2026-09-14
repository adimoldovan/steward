import type { BrowserWindow, Dialog, MessageBoxOptions, MessageBoxReturnValue, OpenDialogOptions, OpenDialogReturnValue } from 'electron'

/** `Dialog.showMessageBox`/`showOpenDialog` refuse an absent `BrowserWindow` as their first
 * argument, so every caller that might run with no window yet (tests; a menu action fired before
 * the window finishes creating) had its own `window ? dialog.showX(window, o) : dialog.showX(o)`. */
export function showMessageBoxIn(
  dialog: Pick<Dialog, 'showMessageBox'>,
  window: BrowserWindow | undefined,
  options: MessageBoxOptions,
): Promise<MessageBoxReturnValue> {
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)
}

export function showOpenDialogIn(
  dialog: Pick<Dialog, 'showOpenDialog'>,
  window: BrowserWindow | undefined,
  options: OpenDialogOptions,
): Promise<OpenDialogReturnValue> {
  return window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options)
}
