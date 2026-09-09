import { app, BrowserWindow, Menu } from 'electron'
import { join } from 'node:path'
import { registerHandlers } from './ipc.ts'
import { menuTemplate } from './menu.ts'

// esbuild bundles this file to CJS (see esbuild.mjs); import.meta.url is unavailable there,
// so __dirname (native to the CJS wrapper) stands in for it.
const here = __dirname
const isDev = !app.isPackaged

app.setName(isDev ? 'StewardX Dev' : 'StewardX')

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    // The e2e suite drives the real app through CDP, which needs no visible window; only the
    // harness sets this, so a normal launch is unchanged.
    show: process.env.STEWARDX_HIDE_WINDOW !== '1',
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

const sessions = registerHandlers()

void app.whenReady().then(() => {
  // The window the item was clicked in, or any window there is. `getFocusedWindow()` alone is
  // null while the window is minimised — its menu bar still fires ⌃⌘] and ⌘2 — so the shortcuts
  // did nothing at all until the window was restored.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate((channel, clickedIn) => {
        const target = clickedIn instanceof BrowserWindow ? clickedIn : BrowserWindow.getAllWindows()[0]
        if (target !== undefined && !target.isDestroyed()) target.webContents.send(channel)
      }),
    ),
  )
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => sessions.disposeAll())

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
