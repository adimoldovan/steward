import { describe, expect, it, vi } from 'vitest'
import { QuitGuard, registerQuitHandlers } from '../../../src/main/quitGuard.ts'

/**
 * node-pty delivers a pty's exit back through an N-API thread-safe function, and one that
 * lands during `node::FreeEnvironment` → `CleanupHandles` makes `ThrowAsJavaScriptException` throw
 * a C++ exception nothing can catch: SIGABRT. A kill in `will-quit` was measured aborting
 * 5/5 and left the ptys to die with the process; the field then collected 20 crash reports with
 * that stack and no quit handler at all, because a pty that exits on its own during teardown aborts
 * just the same. So an approved quit kills every pty in `before-quit` and waits, bounded, for each
 * exit to reach JavaScript — after which no live pty is left to exit during teardown.
 */
describe('the quit path', () => {
  it('registers before-quit and nothing else, and that handler drains before it quits', async () => {
    const registered = new Map<string, (event: { preventDefault(): void }) => void>()
    const log: string[] = []
    const guard = new QuitGuard({
      confirm: async () => true,
      drain: async () => void log.push('drain'),
      quit: () => log.push('quit'),
      relaunch: () => {},
    })

    registerQuitHandlers({ on: (event, listener) => void registered.set(event, listener) }, guard)

    expect([...registered.keys()]).toEqual(['before-quit'])
    registered.get('before-quit')!({ preventDefault: () => log.push('held') })
    await vi.waitFor(() => expect(log).toEqual(['held', 'drain', 'quit']))
  })
})

describe('an approved quit', () => {
  it('quits only after the drain has finished', async () => {
    const log: string[] = []
    let finishDrain: () => void = () => {}
    const guard = new QuitGuard({
      confirm: async () => true,
      drain: () => new Promise<void>((resolve) => (finishDrain = () => (log.push('drained'), resolve()))),
      quit: () => log.push('quit'),
      relaunch: () => {},
    })
    guard.onBeforeQuit({ preventDefault: () => {} })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(log).toEqual([])
    finishDrain()
    await vi.waitFor(() => expect(log).toEqual(['drained', 'quit']))
  })
})
