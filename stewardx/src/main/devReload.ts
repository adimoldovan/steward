import { watch } from 'node:fs'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'

/** Long enough that esbuild has finished writing both `main.js` and `main.css`. */
const SETTLE_MS = 200

export interface DevReloadTargets {
  windows(): readonly BrowserWindow[]
  /** For a main-process rebuild, which no reload can pick up. Goes through the quit guard. */
  restart(): void
}

/**
 * Dev only, and only under `watch.sh`: reloads the window when esbuild rewrites the renderer
 * bundle, and restarts the app when it rewrites the main one. A reload throws both xterm views
 * away with their scrollback, which is why the app never does this on its own (`menu.ts` leaves
 * ⌘R out for the same reason).
 *
 * `esbuild.mjs` runs its contexts in parallel, so a file both bundles import rebuilds them
 * concurrently in no fixed order. The debounce therefore remembers that a restart is *pending*
 * rather than which write landed last: a reload would leave the new renderer talking to the old
 * main process.
 */
export function watchBundles(outDir: string, targets: DevReloadTargets): void {
  let timer: NodeJS.Timeout | undefined
  let restartPending = false

  const settle = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      // Never cleared: `quitGuard.restart()` is a no-op while the gate is busy, and drops the
      // relaunch if the unsaved-changes dialog is declined. Clearing the flag on a refused restart
      // would let the next renderer-only rebuild reload — the new renderer against the old main
      // process, the exact state this flag exists to prevent. A later rebuild retries instead, and
      // a restart that did take costs nothing extra: the process is already going.
      if (restartPending) {
        targets.restart()
        return
      }
      for (const window of targets.windows()) {
        if (!window.isDestroyed()) window.webContents.reloadIgnoringCache()
      }
    }, SETTLE_MS)
  }

  // An `'error'` event on an `FSWatcher` with no listener throws and takes the main process with
  // it — an `EMFILE` from a Mac already watching a dozen workspaces is enough. Both real watchers
  // (`fileSystem.ts`, `worktreeBranchWatcher.ts`) swallow it the same way.
  const renderer = watch(join(outDir, 'renderer'), (_event, file) => {
    if (file !== 'main.js' && file !== 'main.css' && file !== 'index.html') return
    settle()
  })
  renderer.on('error', () => {})

  // If this second watch throws, the first is closed rather than left open: a half-armed watcher
  // reloads on renderer rebuilds and never restarts for a main-process one, which is the
  // new-renderer-on-old-main state `restartPending` exists to prevent — and `main.ts` catches the
  // throw behind a single `console.warn`, so nothing else would notice.
  try {
    const main = watch(join(outDir, 'main'), (_event, file) => {
      if (file !== 'main.cjs') return
      restartPending = true
      settle()
    })
    main.on('error', () => {})
  } catch (error) {
    // The close gets its own catch so a failure in it cannot replace the `watch()` error, which is
    // the one worth printing.
    try {
      renderer.close()
    } catch {}
    throw error
  }
}
