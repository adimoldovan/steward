import type { BaseWindow, MenuItemConstructorOptions } from 'electron'
import type { MenuChannel } from '../shared/menu.ts'

/** How `main.ts` finds View ▸ Show Sidebar again to tick it. */
export const SIDEBAR_MENU_ITEM_ID = 'view-show-sidebar'
export const FILE_TREE_MENU_ITEM_ID = 'view-show-file-tree'

/**
 * What the View-menu checkboxes start out showing. They are the persisted settings, read before
 * the menu is built: a checkbox that always started ticked would lie for the whole first session
 * after the column was hidden.
 */
export interface MenuChecks {
  readonly sidebarVisible: boolean
  readonly fileTreeVisible: boolean
  readonly wordWrap: boolean
}

/**
 * ⌘ rather than ⌃ throughout: xterm's textarea takes every keystroke, and a terminal program never
 * receives a ⌘ key. ⌘1 stays unregistered until there is
 * an editor to focus.
 *
 * `send` is injected rather than resolved here so the template stays a pure value — an Electron
 * runtime import would make it unloadable under Vitest. It is handed the window Electron says the
 * item was clicked in, which is `undefined` whenever no window is focused — a minimised one, say,
 * and the checkbox item's state *after* Electron has toggled it, which is `false` for every item
 * that is not a checkbox.
 */
export function menuTemplate(
  send: (channel: MenuChannel, clickedIn: BaseWindow | undefined, checked: boolean) => void,
  checks: MenuChecks = { sidebarVisible: true, fileTreeVisible: true, wordWrap: false },
): MenuItemConstructorOptions[] {
  const sends =
    (channel: MenuChannel) =>
    (item: { checked?: boolean } | undefined, clickedIn: BaseWindow | undefined): void =>
      send(channel, clickedIn, item?.checked === true)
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
        // Handled entirely in the main process, through the quit guard — see `main.ts`.
        { label: 'Restart StewardX', click: sends('menu:restart') },
        { role: 'quit' },
      ],
    },
    // Spelled out rather than `role: 'fileMenu'`, which is Close Window alone: Save has to live
    // here. macOS puts Close Window (Cmd-W) in the File menu, not in `windowMenu`.
    {
      label: 'File',
      submenu: [
        // Handled entirely in the main process — see `main.ts`.
        { label: 'Add Workspace…', accelerator: 'Cmd+N', click: sends('menu:addWorkspace') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'Cmd+S', click: sends('menu:save') },
        { type: 'separator' },
        // ⌘W closes the active file tab and, with nothing left to close, closes the window. A
        // menu accelerator is unconditional, so the renderer makes that decision. Close Window
        // keeps the item and takes ⇧⌘W, because two items
        // sharing ⌘W would show the key twice and let the menu, not the tab set, pick the winner.
        { label: 'Close Tab', accelerator: 'Cmd+W', click: sends('menu:closeTab') },
        { role: 'close', accelerator: 'Shift+Cmd+W' },
        { type: 'separator' },
        // No accelerator, like the settings prompt it opens: reachable from the
        // sidebar's right-click, so not worth a key equivalent captured app-wide.
        { label: 'Workspace Settings…', click: sends('menu:openSettings') },
        // Handled entirely in the main process — see `main.ts`.
        { label: 'Worktrees Folder…', click: sends('menu:worktreesFolder') },
        // The app-wide claude command, which a workspace's own settings override. A one-field
        // prompt, so the renderer opens it — `dialog` has no text input.
        { label: 'Default Claude Command…', click: sends('menu:defaultClaudeCommand') },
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
        // Checkboxes rather than a pair of items, because Electron toggles `checked` itself before
        // the click handler runs — so the item's own state is the new value, and nothing has to be
        // pushed back into the menu when the renderer applies it.
        // `id` so the title bar's own toggle can tick this box back: the button and the menu item
        // drive the same setting, and a checkbox that disagrees with the window is worse than none.
        {
          id: SIDEBAR_MENU_ITEM_ID,
          label: 'Show Sidebar',
          type: 'checkbox',
          accelerator: 'Cmd+B',
          checked: checks.sidebarVisible,
          click: sends('menu:toggleSidebar'),
        },
        {
          id: FILE_TREE_MENU_ITEM_ID,
          label: 'Show File Tree',
          type: 'checkbox',
          checked: checks.fileTreeVisible,
          click: sends('menu:toggleFileTree'),
        },
        { label: 'Word Wrap', type: 'checkbox', checked: checks.wordWrap, click: sends('menu:toggleWordWrap') },
        { type: 'separator' },
        // A renderer command, unlike the File-menu items above: the modal is drawn by the renderer.
        { label: 'Show Archived Worktrees', click: sends('menu:showArchived') },
        { type: 'separator' },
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
