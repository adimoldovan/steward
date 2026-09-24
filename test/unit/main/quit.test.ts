import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PtyLike, SpawnPty } from '../../../src/main/pty.ts'
import { QuitGuard, registerQuitHandlers } from '../../../src/main/quitGuard.ts'
import { DRAIN_TIMEOUT_MS, SessionManager } from '../../../src/main/sessions.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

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

/** A pty whose exit arrives on a later turn, as node-pty's does, unless it is told to hang. */
class FakePty implements PtyLike {
  killed = false
  hangs = false
  private exit: ((event: { exitCode: number }) => void) | null = null

  constructor(readonly pid: number) {}

  onData(): void {}
  onExit(cb: (event: { exitCode: number }) => void): void {
    this.exit = cb
  }
  write(): void {}
  writeBinary(): void {}
  resize(): void {}
  kill(): void {
    this.killed = true
    if (!this.hangs) setTimeout(() => this.exit?.({ exitCode: 0 }), 5)
  }
  /** A natural exit, delivered now. */
  finish(): void {
    this.exit?.({ exitCode: 0 })
  }
}

let temp: string
let previousHome: string | undefined
let previousConfigDir: string | undefined

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'stewardx-quit-'))
  previousHome = process.env.HOME
  previousConfigDir = process.env.STEWARDX_CONFIG_DIR
  process.env.HOME = join(temp, 'home')
  process.env.STEWARDX_CONFIG_DIR = join(temp, 'config')
  mkdirSync(join(temp, 'home'), { recursive: true })
})

afterEach(() => {
  vi.useRealTimers()
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousConfigDir === undefined) delete process.env.STEWARDX_CONFIG_DIR
  else process.env.STEWARDX_CONFIG_DIR = previousConfigDir
  rmSync(temp, { recursive: true, force: true })
})

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    path: temp,
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    parked: false,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
  }
}

function manager() {
  const ptys: FakePty[] = []
  const spawn: SpawnPty = () => {
    const pty = new FakePty(1000 + ptys.length)
    ptys.push(pty)
    return pty
  }
  return { ptys, sessions: new SessionManager(spawn, () => {}) }
}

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

describe('SessionManager.drain', () => {
  it('kills every pty and resolves only once each exit has arrived', async () => {
    const m = manager()
    m.sessions.open(workspace('a'), [])
    m.sessions.open(workspace('b'), [])
    let drained = false
    const drain = m.sessions.drain().then(() => (drained = true))
    expect(m.ptys.map((pty) => pty.killed)).toEqual([true, true, true, true])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(drained).toBe(false)
    await drain
    expect(m.sessions.state().running).toEqual([])
  })

  it('waits for the exit of a pty killed earlier, whose pane callback the kill suppressed', async () => {
    const m = manager()
    m.sessions.open(workspace('a'), [])
    m.ptys[0]!.hangs = true
    m.sessions.evictWorkspace('a')
    let drained = false
    const drain = m.sessions.drain(1_000).then(() => (drained = true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(drained).toBe(false)
    m.ptys[0]!.finish()
    await drain
    expect(drained).toBe(true)
  })

  it('does not wait past its bound for a pty that never exits', async () => {
    vi.useFakeTimers()
    const m = manager()
    m.sessions.open(workspace('a'), [])
    for (const pty of m.ptys) pty.hangs = true
    let drained = false
    const drain = m.sessions.drain().then(() => (drained = true))
    await vi.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS - 1)
    expect(drained).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await drain
    expect(DRAIN_TIMEOUT_MS).toBe(3_000)
  })

  it('spawns nothing after a drain, so a late restore cannot leave a live pty behind', async () => {
    const m = manager()
    await m.sessions.drain()
    m.sessions.open(workspace('a'), [])
    expect(m.ptys).toEqual([])
    expect(m.sessions.state().running).toEqual([])
  })
})

