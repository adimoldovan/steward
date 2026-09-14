import { app, BrowserWindow, dialog, Menu } from 'electron'
import type { Dialog } from 'electron'
import { join } from 'node:path'
import {
  ensureStewardXConfig,
  readFileTreeVisible,
  readWordWrap,
  writeFileTreeVisible,
  writeWordWrap,
} from './configStore.ts'
import { registerHandlers } from './ipc.ts'
import { menuTemplate } from './menu.ts'
import { addWorkspace } from './addWorkspace.ts'
import { reimportFromSteward } from './reimportFromSteward.ts'
import { RefreshOnActivation } from './refreshOnActivation.ts'

// This file is bundled to CJS, where __dirname is native. esbuild.mjs defines only
// `import.meta.url`, so the ESM spellings of this are not available to substitute.
const here = __dirname
const isDev = !app.isPackaged

/**
 * F9: every startup-time async action fired from the menu (the two persisted toggles, re-import,
 * add workspace) floats otherwise — an unhandled rejection in the main process with nothing to
 * show for it. One `.catch` handler shared by all of them, rather than one repeated at each site.
 */
function reportStartupFailure(dialog: Pick<Dialog, 'showErrorBox'>, label: string): (error: unknown) => void {
  return (error: unknown) => {
    dialog.showErrorBox(label, error instanceof Error ? error.message : String(error))
  }
}

app.setName(isDev ? 'StewardX Dev' : 'StewardX')

function createWindow(): void {
  // The e2e suite drives the app through CDP, which needs the window to exist and lay out, not to
  // be seen. Off screen as well as hidden, because sidebar.spec minimises and restores the window,
  // and macOS cannot put one in the Dock and take it back out without ordering it in. Only the
  // harness sets this, so a normal launch is unchanged.
  const offScreen = process.env.STEWARDX_HIDE_WINDOW === '1'

  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    show: !offScreen,
    x: offScreen ? -20_000 : undefined,
    y: offScreen ? -20_000 : undefined,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#1f1f1f',
    webPreferences: {
      preload: join(here, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())

  void window.loadFile(join(here, '..', 'renderer', 'index.html'))
}

registerHandlers()

void app.whenReady().then(async () => {
  await ensureStewardXConfig()
  const [fileTreeVisible, wordWrap] = await Promise.all([readFileTreeVisible(), readWordWrap()])
  // The window the item was clicked in, or any window there is. `getFocusedWindow()` alone is
  // null while the window is minimised — its menu bar still fires ⌃⌘] and ⌘2 — so the shortcuts
  // did nothing at all until the window was restored.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        (channel, clickedIn, checked) => {
          // The two toggles are persisted here rather than in the renderer: the menu item is the
          // one that already knows the new value, and a renderer round trip could only lose it.
          if (channel === 'menu:toggleFileTree') {
            void writeFileTreeVisible(checked).catch(reportStartupFailure(dialog, 'Update failed'))
          }
          if (channel === 'menu:toggleWordWrap') {
            void writeWordWrap(checked).catch(reportStartupFailure(dialog, 'Update failed'))
          }
          const target = clickedIn instanceof BrowserWindow ? clickedIn : BrowserWindow.getAllWindows()[0]
          // Handled entirely here: unlike the toggles above, the renderer has nothing to apply.
          // `reimportFromSteward` reports every failure it recognizes with its own dialog; the
          // catch here is only for `showMessageBox` itself rejecting, or an unexpected throw —
          // otherwise the failure would be a silent unhandled rejection in the main process.
          if (channel === 'menu:reimportFromSteward') {
            void reimportFromSteward(dialog, target).catch(reportStartupFailure(dialog, 'Re-import failed'))
            return
          }
          if (channel === 'menu:addWorkspace') {
            void addWorkspace(dialog, target, (id) => {
              if (target !== undefined && !target.isDestroyed()) target.webContents.send('workspaces:select', id)
            }).catch(reportStartupFailure(dialog, 'Add Workspace failed'))
            return
          }
          if (target !== undefined && !target.isDestroyed()) target.webContents.send(channel, checked)
        },
        { fileTreeVisible, wordWrap },
      ),
    ),
  )
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  // The Activity pane's one refresh (survey §3): `browser-window-focus`/`-blur` are the only
  // app-wide signal Electron gives for a foreground return — `activate` above is the dock-click/
  // no-windows case, not this. `minIntervalMs: 60_000` matches Steward's `RefreshOnActivation`
  // default.
  const activityRefresh = new RefreshOnActivation(60_000, () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('activity:refresh')
    }
  })
  app.on('browser-window-focus', () => activityRefresh.windowFocused())
  app.on('browser-window-blur', () => activityRefresh.windowBlurred())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
