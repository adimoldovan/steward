import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IDLE_SWEEP_INTERVAL_MS, IdleSweep, sweepIntervalMs, type SweepClock } from '../../../src/main/idleSweep.ts'
import type { PtyLike, SpawnPty } from '../../../src/main/pty.ts'
import { SessionManager } from '../../../src/main/sessions.ts'
import { DISABLED, type IdleEvictionConfig } from '../../../src/shared/idleEviction.ts'
import { sessionKey } from '../../../src/shared/session.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

const MINUTE = 60_000

class FakePty implements PtyLike {
  killed = false
  private data: ((data: string) => void) | null = null

  constructor(readonly pid: number) {}

  onData(cb: (data: string) => void): void {
    this.data = cb
  }
  onExit(): void {}
  write(): void {}
  writeBinary(): void {}
  resize(): void {}
  kill(): void {
    this.killed = true
  }
  emit(data: string): void {
    this.data?.(data)
  }
}

interface Timer {
  readonly run: () => void
  readonly ms: number
  cleared: boolean
}

let temp: string
let previousHome: string | undefined
let previousConfigDir: string | undefined
let previousSweepMs: string | undefined
let now: number
let timers: Timer[]
let ptys: FakePty[]
let sessions: SessionManager
let sweep: IdleSweep

const clock: SweepClock = {
  now: () => now,
  setInterval: (run, ms) => {
    const timer: Timer = { run, ms, cleared: false }
    timers.push(timer)
    return timer
  },
  clearInterval: (handle) => {
    ;(handle as Timer).cleared = true
  },
}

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

function enabled(foregroundIdleMinutes: number, outputQuietMinutes: number): IdleEvictionConfig {
  return { enabled: true, foregroundIdleMinutes, outputQuietMinutes }
}

function open(id: string): void {
  sessions.open(workspace(id), [])
}

function liveTimers(): Timer[] {
  return timers.filter((timer) => !timer.cleared)
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'steward-idle-'))
  previousHome = process.env.HOME
  previousConfigDir = process.env.STEWARD_CONFIG_DIR
  previousSweepMs = process.env.STEWARD_IDLE_SWEEP_MS
  // A developer with the e2e override exported would otherwise read their own shell's cadence here.
  delete process.env.STEWARD_IDLE_SWEEP_MS
  process.env.HOME = join(temp, 'home')
  process.env.STEWARD_CONFIG_DIR = join(temp, 'config')
  mkdirSync(join(temp, 'home'), { recursive: true })
  now = 1_000_000
  timers = []
  ptys = []
  const spawn: SpawnPty = () => {
    const pty = new FakePty(1000 + ptys.length)
    ptys.push(pty)
    return pty
  }
  sessions = new SessionManager(spawn, () => {})
  sweep = new IdleSweep(sessions, clock)
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousConfigDir === undefined) delete process.env.STEWARD_CONFIG_DIR
  else process.env.STEWARD_CONFIG_DIR = previousConfigDir
  if (previousSweepMs === undefined) delete process.env.STEWARD_IDLE_SWEEP_MS
  else process.env.STEWARD_IDLE_SWEEP_MS = previousSweepMs
  rmSync(temp, { recursive: true, force: true })
})

/** Ported from the idle half of `TerminalSessionManagerTests.swift`. */
describe('isIdle', () => {
  it('is never idle while the policy is disabled', () => {
    sweep.setConfig(DISABLED)
    open('a')
    now += 24 * 60 * MINUTE
    expect(sweep.isIdle('a')).toBe(false)
  })

  it('is idle once both thresholds have passed', () => {
    sweep.setConfig(enabled(30, 2))
    open('a')
    now += 31 * MINUTE
    expect(sweep.isIdle('a')).toBe(true)
  })

  it('never counts the foreground workspace', () => {
    sweep.setConfig(enabled(30, 2))
    open('a')
    sweep.setForeground('a')
    now += 60 * MINUTE
    expect(sweep.isIdle('a')).toBe(false)
  })

  it('is not idle when the workspace left the foreground recently, however quiet it is', () => {
    sweep.setConfig(enabled(30, 2))
    open('a')
    sweep.setForeground('a')
    now += 60 * MINUTE
    sweep.setForeground('b')
    now += MINUTE
    expect(sweep.isIdle('a')).toBe(false)
  })

  it('is not idle while a background workspace still prints', () => {
    sweep.setConfig(enabled(30, 2))
    open('a')
    now += 60 * MINUTE
    ptys[1]?.emit('still working')
    now += MINUTE
    expect(sweep.isIdle('a')).toBe(false)
  })

  it('coalesces output inside one second, so a second chunk does not restamp the clock', () => {
    sweep.setConfig(enabled(0, 2))
    open('a')
    now += 60 * MINUTE
    const stamped = now
    ptys[0]?.emit('one')
    now += 500
    ptys[0]?.emit('two')
    now = stamped + 2 * MINUTE
    expect(sweep.isIdle('a')).toBe(true)
  })

  it('restamps the clock for output after the coalescing window', () => {
    sweep.setConfig(enabled(0, 2))
    open('a')
    now += 60 * MINUTE
    const stamped = now
    ptys[0]?.emit('one')
    now += 1_000
    ptys[0]?.emit('two')
    now = stamped + 2 * MINUTE
    expect(sweep.isIdle('a')).toBe(false)
  })

  it('starts the foreground clock when the workspace leaves the foreground', () => {
    sweep.setConfig(enabled(30, 0))
    open('a')
    sweep.setForeground('a')
    now += 60 * MINUTE
    sweep.setForeground('b')
    expect(sweep.isIdle('a')).toBe(false)
    now += 31 * MINUTE
    expect(sweep.isIdle('a')).toBe(true)
  })

  it('is not idle for a workspace that never opened', () => {
    sweep.setConfig(enabled(0, 0))
    expect(sweep.isIdle('nope')).toBe(false)
  })
})

describe('evaluate', () => {
  it('spares a workspace whose Claude waits for an answer, until it stops waiting', () => {
    sweep.setConfig(enabled(0, 0))
    open('a')
    ptys[0]?.emit('\u001b]7501;state=blocked:app=claude-code\u0007')

    sweep.evaluate()
    expect(sessions.state().running).toEqual(['a'])

    ptys[0]?.emit('\u001b]7501;state=idle:app=claude-code\u0007')
    sweep.evaluate()
    expect(sessions.state().running).toEqual([])
  })

  it('stops an idle running workspace and keeps its session and scrollback', () => {
    sweep.setConfig(enabled(0, 0))
    open('a')
    ptys[1]?.emit('scrollback')

    sweep.evaluate()

    expect(ptys.every((pty) => pty.killed)).toBe(true)
    expect(sessions.state().running).toEqual([])
    expect(sessions.isOpen('a')).toBe(true)
    expect(sessions.attach(sessionKey('a', 'shell')).buffered).toBe('scrollback')
  })

  it('stops the last selected workspace once the app goes to the background', () => {
    sweep.setConfig(enabled(0, 0))
    open('a')
    sweep.setForeground('a')

    sweep.evaluate()
    expect(sessions.state().running).toEqual(['a'])

    sweep.setForeground(null)
    sweep.evaluate()
    expect(sessions.state().running).toEqual([])
    expect(sessions.isOpen('a')).toBe(true)
  })

  it('does nothing while the policy is disabled', () => {
    sweep.setConfig(DISABLED)
    open('a')
    now += 24 * 60 * MINUTE
    sweep.evaluate()
    expect(sessions.state().running).toEqual(['a'])
  })

  it('stops only the idle one of two workspaces', () => {
    sweep.setConfig(enabled(0, 0))
    open('a')
    open('b')
    sweep.setForeground('b')
    sweep.evaluate()
    expect(sessions.state().running).toEqual(['b'])
  })
})

describe('eviction', () => {
  it('forgets the clocks of an evicted workspace, as the Swift app does', () => {
    sweep.setConfig(enabled(0, 0))
    open('a')
    expect(sweep.isIdle('a')).toBe(true)
    sessions.evictWorkspace('a')
    expect(sweep.isIdle('a')).toBe(false)
  })
})

describe('load', () => {
  function deferred(): { promise: Promise<IdleEvictionConfig>; resolve: (config: IdleEvictionConfig) => void } {
    let resolve: (config: IdleEvictionConfig) => void = () => {}
    const promise = new Promise<IdleEvictionConfig>((done) => (resolve = done))
    return { promise, resolve }
  }

  it('applies only the newest read when an older one finishes last', async () => {
    const older = deferred()
    const newer = deferred()
    const first = sweep.load(() => older.promise)
    const second = sweep.load(() => newer.promise)

    newer.resolve(enabled(0, 0))
    await second
    older.resolve(DISABLED)
    await first

    open('a')
    expect(sweep.isIdle('a')).toBe(true)
    expect(liveTimers()).toHaveLength(1)
  })

  it('applies a read that finishes in order', async () => {
    await sweep.load(() => Promise.resolve(enabled(0, 0)))
    open('a')
    expect(sweep.isIdle('a')).toBe(true)
  })
})

describe('the timer', () => {
  it('exists only while the policy is enabled, and sweeps every 30 seconds', () => {
    sweep.setConfig(DISABLED)
    expect(liveTimers()).toEqual([])

    sweep.setConfig(enabled(0, 0))
    expect(liveTimers().map((timer) => timer.ms)).toEqual([IDLE_SWEEP_INTERVAL_MS])
    expect(IDLE_SWEEP_INTERVAL_MS).toBe(30_000)

    open('a')
    liveTimers()[0]?.run()
    expect(sessions.state().running).toEqual([])

    sweep.setConfig(DISABLED)
    expect(liveTimers()).toEqual([])
  })

  it('is rebuilt, never doubled, when the config is set again', () => {
    sweep.setConfig(enabled(30, 2))
    sweep.setConfig(enabled(0, 0))
    expect(timers).toHaveLength(2)
    expect(liveTimers()).toHaveLength(1)
  })

  /**
   * A junk value must fall back rather than reach `setInterval`, which takes `NaN`, anything below
   * 1, and anything past a signed 32-bit millisecond count alike as 1 ms — a sweep on every tick of
   * the loop.
   */
  it('takes a positive STEWARD_IDLE_SWEEP_MS and ignores anything else', () => {
    for (const junk of ['', 'soon', '0', '-1', '0.001', '1.5', '3000000000', 'NaN', 'Infinity']) {
      process.env.STEWARD_IDLE_SWEEP_MS = junk
      expect(sweepIntervalMs(), `${JSON.stringify(junk)} was taken as an interval`).toBe(IDLE_SWEEP_INTERVAL_MS)
    }

    process.env.STEWARD_IDLE_SWEEP_MS = '1000'
    expect(sweepIntervalMs()).toBe(1_000)

    sweep.setConfig(enabled(0, 0))
    expect(liveTimers().map((timer) => timer.ms)).toEqual([1_000])

    delete process.env.STEWARD_IDLE_SWEEP_MS
    expect(sweepIntervalMs()).toBe(IDLE_SWEEP_INTERVAL_MS)
  })
})
