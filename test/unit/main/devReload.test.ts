import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type WatchListener = (event: string, file: string) => void

interface FakeWatcher {
  on: (event: string, listener: (error: Error) => void) => FakeWatcher
  close: () => void
  errorListeners: ((error: Error) => void)[]
  closed: boolean
}

const watchers = new Map<string, { fire: WatchListener; watcher: FakeWatcher }>()
/** Set by a test to make `watch()` on that directory throw, as a missing `out/main` would. */
let failOn: string | null = null

vi.mock('node:fs', () => ({
  watch: (dir: string, listener: WatchListener) => {
    if (dir === failOn) throw Object.assign(new Error(`ENOENT: no such file or directory, watch '${dir}'`), { code: 'ENOENT' })
    const watcher: FakeWatcher = {
      errorListeners: [],
      closed: false,
      on(event, handler) {
        if (event === 'error') watcher.errorListeners.push(handler)
        return watcher
      },
      close() {
        watcher.closed = true
      },
    }
    watchers.set(dir, { fire: listener, watcher })
    return watcher
  },
}))

const { watchBundles } = await import('../../../src/main/devReload.ts')

// File-level, not inside a `describe`: a failed assertion must not leave `failOn` set, or the next
// block's `watchBundles` would throw ENOENT out of its own `beforeEach` and report the wrong cause.
afterEach(() => {
  failOn = null
})

function bundle(kind: 'renderer' | 'main'): { fire: WatchListener; watcher: FakeWatcher } {
  const found = watchers.get(`/out/${kind}`)
  expect(found, `expected a watcher on the ${kind} bundle`).toBeDefined()
  return found!
}

describe('watchBundles', () => {
  let reloaded: number
  let restarted: number

  beforeEach(() => {
    vi.useFakeTimers()
    watchers.clear()
    reloaded = 0
    restarted = 0
    const window = { isDestroyed: () => false, webContents: { reloadIgnoringCache: () => void reloaded++ } }
    watchBundles('/out', {
      windows: () => [window as never],
      restart: () => void restarted++,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // `index.html` alongside the bundle: `esbuild.mjs` builds the page with a copy loader precisely
  // so `--watch` rewrites it, and a reload that ignored it would make an edit to the page do
  // nothing at all under `watch.sh`.
  it.each(['main.js', 'main.css', 'index.html'])('reloads the window when the renderer’s %s is rewritten', (file) => {
    bundle('renderer').fire('change', file)
    vi.advanceTimersByTime(200)

    expect([reloaded, restarted]).toEqual([1, 0])
  })

  it('restarts the app when the main bundle is rewritten, which no reload can pick up', () => {
    bundle('main').fire('change', 'main.cjs')
    vi.advanceTimersByTime(200)

    expect([reloaded, restarted]).toEqual([0, 1])
  })

  it('ignores a file neither bundle is built from', () => {
    bundle('renderer').fire('change', 'main.js.map')
    bundle('main').fire('change', 'preload.cjs')
    vi.advanceTimersByTime(200)

    expect([reloaded, restarted]).toEqual([0, 0])
  })

  // `esbuild.mjs` runs its contexts in parallel, so editing a file both bundles import rebuilds
  // them concurrently in no fixed order. A debounce that kept only the *last* write would reload
  // instead of restarting whenever the renderer landed second, leaving the new renderer talking to
  // the old main process — a phantom to debug. Both orders are asserted.
  it.each([
    ['the renderer bundle lands last', ['main' as const, 'renderer' as const]],
    ['the main bundle lands last', ['renderer' as const, 'main' as const]],
  ])('restarts rather than reloads when both bundles rebuild and %s', (_name, order) => {
    for (const kind of order) {
      bundle(kind).fire('change', kind === 'main' ? 'main.cjs' : 'main.js')
    }
    vi.advanceTimersByTime(200)

    expect([reloaded, restarted]).toEqual([0, 1])
  })

  // `quitGuard.restart()` is a no-op while the gate is busy and drops the relaunch if the
  // unsaved-changes dialog is declined, so asking once proves nothing. A refused restart must be
  // retried on the next rebuild rather than degrading into a reload of the new renderer against
  // the old main process.
  it('retries the restart on a later rebuild rather than reloading, since a restart can be refused', () => {
    bundle('main').fire('change', 'main.cjs')
    vi.advanceTimersByTime(200)
    bundle('renderer').fire('change', 'main.js')
    vi.advanceTimersByTime(200)

    expect([reloaded, restarted]).toEqual([0, 2])
  })

  // An `'error'` event on an `FSWatcher` with no listener throws and takes the main process with
  // it; an `EMFILE` from a Mac already watching a dozen workspaces is enough to raise one.
  it.each(['renderer' as const, 'main' as const])('swallows an error from the %s watcher', (kind) => {
    const { watcher } = bundle(kind)
    expect(watcher.errorListeners).toHaveLength(1)
    expect(() => {
      for (const listener of watcher.errorListeners) listener(new Error('EMFILE: too many open files, watch'))
    }).not.toThrow()
  })
})

/**
 * `fs.watch` throws synchronously on a missing directory, which a half-cleaned `out/` gives. A
 * renderer watcher left open after that would reload on renderer rebuilds and never restart for a
 * main-process one — the new-renderer-on-old-main state the restart exists to prevent — and
 * `main.ts` catches the throw behind a single `console.warn`, so nothing else would notice.
 */
describe('watchBundles when the main-bundle watch fails', () => {
  it('closes the renderer watcher and lets the error out, rather than arming half of itself', () => {
    watchers.clear()
    failOn = '/out/main'

    expect(() => watchBundles('/out', { windows: () => [], restart: () => {} })).toThrow(/ENOENT/)

    const renderer = watchers.get('/out/renderer')
    expect(renderer, 'the renderer watcher was created before the failure').toBeDefined()
    expect(renderer!.watcher.closed).toBe(true)
  })
})
