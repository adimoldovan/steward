import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session, shell, webContents } from 'electron'
import type { Dialog } from 'electron'
import { join } from 'node:path'
import {
  drainConfigWrites,
  readFileTreeVisible,
  readSidebarVisible,
  readWordWrap,
  writeFileTreeVisible,
  writeSidebarVisible,
  writeWordWrap,
} from './configStore.ts'
import { registerHandlers, setCliSource, workspaceRoot } from './ipc.ts'
import { menuTemplate } from './menu.ts'
import { addWorkspace } from './addWorkspace.ts'
import { chooseWorktreesFolder } from './worktreesFolder.ts'
import { guardBrowserSession, guardEmbedder, routeOwnGuest } from './browserGuard.ts'
import { openWebURL } from './externalApps.ts'
import { BROWSER_PARTITION } from '../shared/browserAddress.ts'
import { MARKDOWN_SCHEME } from '../shared/markdownResourceURL.ts'
import { allowsRequest, markdownResourceHandler } from './markdownResources.ts'
import { showMessageBoxIn } from './dialog.ts'
import { confirmUnsaved, QuitGuard, registerQuitHandlers, RendererRequests, unsavedIn } from './quitGuard.ts'
import { watchBundles } from './devReload.ts'
import { migrateUserData } from './migrateUserData.ts'
import { pruneActivityLogs } from './activityLog.ts'
import { setBusyTimeout } from './tasksStore.ts'

// This file is bundled to CJS, where __dirname is native. esbuild.mjs defines only
// `import.meta.url`, so the ESM spellings of this are not available to substitute.
const here = __dirname
const isDev = !app.isPackaged

/**
 * Every startup-time async action fired from the menu (the three persisted toggles, add
 * workspace) floats otherwise — an unhandled rejection in the main process with nothing to
 * show for it. One `.catch` handler shared by all of them, rather than one repeated at each site.
 */
function reportStartupFailure(dialog: Pick<Dialog, 'showErrorBox'>, label: string): (error: unknown) => void {
  return (error: unknown) => {
    dialog.showErrorBox(label, error instanceof Error ? error.message : String(error))
  }
}

app.setName(isDev ? 'Steward Dev' : 'Steward')
migrateUserData(app.getPath('userData'))

/**
 * The e2e harness launches and quits the app dozens of times in a row. A *regular* app's AppKit
 * startup makes a synchronous XPC call to the ViewBridge auxiliary service — `+[NSTextInputContext
 * initialize]` → `+[NSRemoteView initializeOnAppKitThread]` → `_ensureAuxServiceAwareOfHostApp` —
 * and that rapid cycle wedges the service: every launch after the first blocks ~9s in `mach_msg`
 * waiting for a reply, which a `sample` of a stalled launch shows as 3696 of 3737 samples. An
 * accessory app never registers as a foreground app, so it never makes the call, and a launch costs
 * ~130ms instead of ~9.3s. Only the harness sets `STEWARD_HIDE_WINDOW`, so a normal launch keeps
 * its Dock icon and its menu bar. The menu is still built and still clickable: `clickMenuItem`
 * calls `MenuItem.click` in main rather than going through the menu bar.
 */
if (process.env.STEWARD_HIDE_WINDOW === '1') app.setActivationPolicy?.('accessory')

function createWindow(): BrowserWindow {
  // The e2e suite drives the app through CDP, which needs the window to exist and lay out, not to
  // be seen. Off screen as well as hidden, because sidebar.spec minimises and restores the window,
  // and macOS cannot put one in the Dock and take it back out without ordering it in. Only the
  // harness sets this, so a normal launch is unchanged.
  const offScreen = process.env.STEWARD_HIDE_WINDOW === '1'

  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    // The sidebar is a fixed px track (`SIDEBAR_MIN_PX` 180) and the panes are `minmax(0, 1fr)`, so
    // a narrower window shrinks the panes to nothing while the sidebar keeps its width. 180 + 6 +
    // `MIN_TERMINALS_PX` 360 + 6 + `MIN_VIEWER_PX` 240 is the narrowest that still shows a column,
    // with the sidebar at its minimum and the file tree hidden. Wider sidebar or tree open, the
    // splitter falls back to an even split — `clampRatio`'s documented behaviour, not a collapse.
    minWidth: 800,
    minHeight: 480,
    show: !offScreen,
    x: offScreen ? -20_000 : undefined,
    y: offScreen ? -20_000 : undefined,
    titleBarStyle: 'hiddenInset',
    // Centred in the renderer's own 38px `.titlebar`, which replaces the native one.
    trafficLightPosition: { x: 19, y: 12 },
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

ipcMain.on('browser:routePullRequestLinks', (event, id: unknown) => {
  if (typeof id !== 'number') return
  routeOwnGuest(event.sender.id, webContents.fromId(id), (url) => openWebURL(url, (target) => shell.openExternal(target)))
})

const rendererRequests = new RendererRequests(ipcMain)
// The app's main process serves every window and terminal, so it waits only briefly for the tasks database.
setBusyTimeout(250)
setCliSource(join(here, '..', 'cli', 'steward.cjs'))
const sessions = registerHandlers(undefined, undefined, undefined, rendererRequests)

const quitGuard = new QuitGuard({
  confirm: (purpose, window) =>
    confirmUnsaved(
      unsavedIn(
        rendererRequests,
        window instanceof BrowserWindow ? window : BrowserWindow.getAllWindows()[0],
        async (parent, options) => (await showMessageBoxIn(dialog, parent, options)).response,
      ),
      purpose,
    ),
  drain: async () => {
    await drainConfigWrites()
    await sessions.drain()
  },
  quit: () => app.quit(),
  relaunch: () => app.relaunch(),
})
registerQuitHandlers(app, quitGuard)

// Privileges can only be granted before ready. Not `bypassCSP`: the preview's policy stays the gate.
protocol.registerSchemesAsPrivileged([{ scheme: MARKDOWN_SCHEME, privileges: { standard: true, secure: true } }])

void app.whenReady().then(async () => {
  void pruneActivityLogs()
  // A packaged app takes its icon from the bundle; an unpackaged one shows Electron's own, so the
  // Dock is told about `assets/icon.png` (`out/main` → `steward`).
  if (isDev) app.dock?.setIcon(join(here, '..', '..', 'assets', 'icon.png'))
  guardBrowserSession(session.fromPartition(BROWSER_PARTITION) as unknown as Parameters<typeof guardBrowserSession>[0])
  // The default session only: the browser partition must never reach a workspace file.
  session.defaultSession.protocol.handle(MARKDOWN_SCHEME, markdownResourceHandler(workspaceRoot))
  // One listener per session is kept, so this is the default session's only one. The browser partition is untouched.
  // Session-wide on purpose, not per window: `<webview>` guests run on the browser partition, so they are not affected.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !allowsRequest(details.resourceType, details.url) })
  })
  const [sidebarVisible, fileTreeVisible, wordWrap] = await Promise.all([
    readSidebarVisible(),
    readFileTreeVisible(),
    readWordWrap(),
  ])
  const runAddWorkspace = (target: BrowserWindow | undefined): void => {
    void addWorkspace(dialog, target, (id) => {
      if (target !== undefined && !target.isDestroyed()) target.webContents.send('workspaces:select', id)
    }).catch(reportStartupFailure(dialog, 'Add Workspace failed'))
  }
  // Home's Add Workspace button: the same flow as File ▸ Add Workspace…, which main owns because it opens a dialog.
  ipcMain.on('workspaces:add', (event) => runAddWorkspace(BrowserWindow.fromWebContents(event.sender) ?? undefined))
  // The window the item was clicked in, or any window there is. `getFocusedWindow()` alone is
  // null while the window is minimised — its menu bar still fires ⌃⌘] and ⌘2 — so the shortcuts
  // did nothing at all until the window was restored.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        (channel, clickedIn, checked) => {
          // The toggles are persisted here rather than in the renderer: the menu item is the
          // one that already knows the new value, and a renderer round trip could only lose it.
          if (channel === 'menu:toggleSidebar') {
            void writeSidebarVisible(checked).catch(reportStartupFailure(dialog, 'Update failed'))
          }
          if (channel === 'menu:toggleFileTree') {
            void writeFileTreeVisible(checked).catch(reportStartupFailure(dialog, 'Update failed'))
          }
          if (channel === 'menu:toggleWordWrap') {
            void writeWordWrap(checked).catch(reportStartupFailure(dialog, 'Update failed'))
          }
          const target = clickedIn instanceof BrowserWindow ? clickedIn : BrowserWindow.getAllWindows()[0]
          // Handled entirely here: unlike the toggles above, the renderer has nothing to apply.
          if (channel === 'menu:restart') {
            quitGuard.restart()
            return
          }
          if (channel === 'menu:worktreesFolder') {
            void chooseWorktreesFolder(dialog, target).catch(reportStartupFailure(dialog, 'Worktrees Folder failed'))
            return
          }
          if (channel === 'menu:addWorkspace') {
            runAddWorkspace(target)
            return
          }
          if (target !== undefined && !target.isDestroyed()) target.webContents.send(channel, checked)
        },
        { sidebarVisible, fileTreeVisible, wordWrap },
      ),
    ),
  )
  ipcMain.on('lifecycle:restart', () => quitGuard.restart())
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  // `watch.sh` only: never in a normal `run.sh` launch, and never packaged. Last, and guarded:
  // `fs.watch` throws `ENOENT` on a half-cleaned `out/`, and the env var is settable by hand, so
  // an unguarded call here would cost the window and the dock icon with nothing printed.
  if (isDev && process.env.STEWARD_WATCH === '1') {
    try {
      watchBundles(join(here, '..'), { windows: () => BrowserWindow.getAllWindows(), restart: () => quitGuard.restart() })
    } catch (error) {
      console.warn('STEWARD_WATCH: bundle watch not started', error)
    }
  }

  // The Activity pane's foreground-return refresh now fires from `ipc.ts`'s `RefreshOnActivation`
  // (`foregroundRefresh`), merged with the worktree branch cache's identical instance — the two
  // used to subscribe separately here and in `ipc.ts` to the same `browser-window-focus`/`-blur`
  // pair, on the same 60s throttle.
})

// The app outlives its window, as a Mac app does. The listener stops Electron's default quit.
app.on('window-all-closed', () => {})
