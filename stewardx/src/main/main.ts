import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session } from 'electron'
import type { Dialog } from 'electron'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ActiveSetRecorder, readActiveSet, restoreAtLaunch, saveActiveSet } from './activeWorkspaces.ts'
import {
  ensureStewardXConfig,
  readFileTreeVisible,
  readWordWrap,
  readWorkspaces,
  writeFileTreeVisible,
  writeWordWrap,
} from './configStore.ts'
import { configDir } from './paths.ts'
import { registerHandlers, workspaceRoot } from './ipc.ts'
import { menuTemplate } from './menu.ts'
import { addWorkspace } from './addWorkspace.ts'
import { reimportFromSteward } from './reimportFromSteward.ts'
import { guardBrowserSession, guardEmbedder } from './browserGuard.ts'
import { BROWSER_PARTITION } from '../shared/browserAddress.ts'
import { MARKDOWN_SCHEME } from '../shared/markdownResourceURL.ts'
import { allowsRequest, markdownResourceHandler } from './markdownResources.ts'
import { showMessageBoxIn } from './dialog.ts'
import {
  asDirtyDocuments,
  asSaveResult,
  confirmUnsaved,
  QuitGuard,
  RENDERER_ANSWER_MS,
  RendererRequests,
  type UnsavedDeps,
} from './quitGuard.ts'

// This file is bundled to CJS, where __dirname is native. esbuild.mjs defines only
// `import.meta.url`, so the ESM spellings of this are not available to substitute.
const here = __dirname
const isDev = !app.isPackaged

/**
 * Every startup-time async action fired from the menu (the two persisted toggles, re-import,
 * add workspace) floats otherwise — an unhandled rejection in the main process with nothing to
 * show for it. One `.catch` handler shared by all of them, rather than one repeated at each site.
 */
function reportStartupFailure(dialog: Pick<Dialog, 'showErrorBox'>, label: string): (error: unknown) => void {
  return (error: unknown) => {
    dialog.showErrorBox(label, error instanceof Error ? error.message : String(error))
  }
}

app.setName(isDev ? 'StewardX Dev' : 'StewardX')

function createWindow(): BrowserWindow {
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
      // The Browser and Pull Request views. Every guest is locked down by `guardEmbedder`.
      webviewTag: true,
    },
  })
  window.on('close', (event) => quitGuard.onWindowClose(event, window))
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  guardEmbedder(window.webContents as unknown as Parameters<typeof guardEmbedder>[0])

  void window.loadFile(join(here, '..', 'renderer', 'index.html'))
  return window
}

const sessions = registerHandlers()
const activeSet = new ActiveSetRecorder((ids) => saveActiveSet(configDir(), ids))
sessions.onRunningChanged((running) => activeSet.onRunningChanged(new Set(running)))

const rendererRequests = new RendererRequests(ipcMain)

/** The window's renderer holds every buffer. With no window there is nothing unsaved to ask about. */
function unsavedIn(window: BrowserWindow | undefined): UnsavedDeps {
  const contents = window === undefined || window.isDestroyed() ? null : window.webContents
  return {
    dirtyDocuments: async () =>
      contents === null
        ? []
        : asDirtyDocuments(await rendererRequests.request(contents, 'lifecycle:dirtyDocuments', null, RENDERER_ANSWER_MS)),
    saveDocuments: async (documents) =>
      contents === null ? null : asSaveResult(await rendererRequests.request(contents, 'lifecycle:saveDocuments', documents, null)),
    ask: async (options) => (await showMessageBoxIn(dialog, window, options)).response,
  }
}

const quitGuard = new QuitGuard({
  confirm: (purpose, window) =>
    confirmUnsaved(unsavedIn(window instanceof BrowserWindow ? window : BrowserWindow.getAllWindows()[0]), purpose),
  suspendSaving: () => activeSet.suspendSaving(),
  drain: () => sessions.drain(),
  quit: () => app.quit(),
  relaunch: () => app.relaunch(),
})
app.on('before-quit', (event) => quitGuard.onBeforeQuit(event))

function restoreActiveWorkspaces(): void {
  restoreAtLaunch({
    recorder: activeSet,
    readSaved: () => readActiveSet(configDir()),
    readWorkspaces: async () => {
      const result = await readWorkspaces().catch(() => null)
      return result?.ok === true ? result.workspaces : null
    },
    open: (workspace, all) => sessions.open(workspace, all),
    running: () => sessions.state().running,
    sleep: (ms) => sleep(ms),
    cancelled: () => false,
  }).catch((error: unknown) => {
    console.warn('Could not restore the active workspaces', error)
  })
}

// Privileges can only be granted before ready. Not `bypassCSP`: the preview's policy stays the gate.
protocol.registerSchemesAsPrivileged([{ scheme: MARKDOWN_SCHEME, privileges: { standard: true, secure: true } }])

void app.whenReady().then(async () => {
  await ensureStewardXConfig()
  guardBrowserSession(session.fromPartition(BROWSER_PARTITION) as unknown as Parameters<typeof guardBrowserSession>[0])
  // The default session only: the browser partition must never reach a workspace file.
  session.defaultSession.protocol.handle(MARKDOWN_SCHEME, markdownResourceHandler(workspaceRoot))
  // One listener per session is kept, so this is the default session's only one. The browser partition is untouched.
  // Session-wide on purpose, not per window: `<webview>` guests run on the browser partition, so they are not affected.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !allowsRequest(details.resourceType, details.url) })
  })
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
          if (channel === 'menu:restart') {
            quitGuard.restart()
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
  // Once the first window has loaded, so the sidebar is there to show the restored rows light up.
  createWindow().webContents.once('did-finish-load', restoreActiveWorkspaces)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  // The Activity pane's foreground-return refresh now fires from `ipc.ts`'s `RefreshOnActivation`
  // (`foregroundRefresh`), merged with the worktree branch cache's identical instance — the two
  // used to subscribe separately here and in `ipc.ts` to the same `browser-window-focus`/`-blur`
  // pair, on the same 60s throttle.
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
