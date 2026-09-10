import type { BaseWindow, MenuItemConstructorOptions } from 'electron'

export type MenuChannel =
  | 'menu:selectPrevious'
  | 'menu:selectNext'
  | 'menu:focusClaude'
  | 'menu:focusShell'
  | 'menu:save'
  | 'menu:closeTab'

/**
 * ⌘ rather than ⌃ throughout: xterm's textarea takes every keystroke, and a terminal program never
 * receives a ⌘ key (survey §5). ⌘1 is Steward's Focus Editor and stays unregistered until there is
 * an editor to focus.
 *
 * `send` is injected rather than resolved here so the template stays a pure value — an Electron
 * runtime import would make it unloadable under Vitest. It is handed the window Electron says the
 * item was clicked in, which is `undefined` whenever no window is focused — a minimised one, say.
 */
export function menuTemplate(
  send: (channel: MenuChannel, clickedIn: BaseWindow | undefined) => void,
): MenuItemConstructorOptions[] {
  const sends =
    (channel: MenuChannel) =>
    (_item: unknown, clickedIn: BaseWindow | undefined): void =>
      send(channel, clickedIn)
  return [
    {
      // Spelled out rather than left to `role: 'appMenu'`/`'editMenu'`: replacing the default menu
      // is what takes ⌘Q, ⌘C and ⌘V away from the whole app, and a terminal you cannot copy out of
      // is not usable.
      label: 'StewardX',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    // Spelled out rather than `role: 'fileMenu'`, which is Close Window alone: Save has to live
    // here. macOS puts Close Window (Cmd-W) in the File menu, not in `windowMenu`.
    {
      label: 'File',
      submenu: [
        { label: 'Save', accelerator: 'Cmd+S', click: sends('menu:save') },
        { type: 'separator' },
        // ⌘W closes the active file tab and, with nothing left to close, closes the window — the
        // fall-through Steward gets from disabling its own ⌘W button so File ▸ Close catches the
        // key (survey-viewer §8). A menu accelerator here is unconditional, so the renderer makes
        // that decision instead. Close Window keeps the item and takes ⇧⌘W, because two items
        // sharing ⌘W would show the key twice and let the menu, not the tab set, pick the winner.
        { label: 'Close Tab', accelerator: 'Cmd+W', click: sends('menu:closeTab') },
        { role: 'close', accelerator: 'Shift+Cmd+W' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Focus Claude', accelerator: 'Cmd+2', click: sends('menu:focusClaude') },
        { label: 'Focus Shell', accelerator: 'Cmd+3', click: sends('menu:focusShell') },
        { type: 'separator' },
        { label: 'Previous Workspace', accelerator: 'Ctrl+Cmd+[', click: sends('menu:selectPrevious') },
        { label: 'Next Workspace', accelerator: 'Ctrl+Cmd+]', click: sends('menu:selectNext') },
        { type: 'separator' },
        // No `reload`: in a terminal app Cmd-R would throw both xterm views away.
        { role: 'toggleDevTools' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
    { role: 'windowMenu' },
  ]
}
