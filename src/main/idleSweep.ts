import { DISABLED, type IdleEvictionConfig } from '../shared/idleEviction.ts'

export const IDLE_SWEEP_INTERVAL_MS = 30_000

const MAX_TIMER_MS = 2_147_483_647

/**
 * The shipped interval, or the one `STEWARD_IDLE_SWEEP_MS` names. Only the e2e harness sets it, so
 * `idle.spec.ts` need not sit through a real 30 s to watch a sweep land — what that spec proves is
 * `isIdle`'s policy and the stop that follows, neither of which the cadence enters, and the shipped
 * 30 s stays pinned by `idleSweep.test.ts` rather than by the wait. What the guard is for is the set
 * of values `setInterval` turns into a 1 ms cadence — `NaN`, anything below 1, and anything past
 * `MAX_TIMER_MS` — which would sweep on every tick of the loop. A fraction above that floor is
 * passed through by `setInterval` rather than mangled, and is refused here only because a cadence is
 * a whole number of milliseconds.
 */
export function sweepIntervalMs(): number {
  const override = Number(process.env.STEWARD_IDLE_SWEEP_MS)
  return Number.isInteger(override) && override > 0 && override <= MAX_TIMER_MS ? override : IDLE_SWEEP_INTERVAL_MS
}

/** A chunk of output inside this window of the last stamp does not restamp it (Swift app issue #56). */
export const ACTIVITY_COALESCE_MS = 1_000

const MINUTE_MS = 60_000

export interface SweepSessions {
  onOpened(listener: (workspaceID: string) => void): void
  onOutput(listener: (workspaceID: string) => void): void
  onEvicted(listener: (workspaceID: string) => void): void
  state(): { running: readonly string[]; attention: readonly string[] }
  stop(workspaceID: string): void
}

export interface SweepClock {
  now(): number
  setInterval(run: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

const systemClock: SweepClock = {
  now: () => Date.now(),
  setInterval: (run, ms) => setInterval(run, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

/**
 * The idle sweep. Every `sweepIntervalMs()` while the policy is enabled — 30 s unless the e2e
 * harness shortens it — it stops each running workspace that is idle. It stops and does not evict,
 * so the session and its scrollback stay for the next select.
 */
export class IdleSweep {
  private config: IdleEvictionConfig = DISABLED
  private foreground: string | null = null
  private permanent: ReadonlySet<string> = new Set()
  private readonly lastOutputAt = new Map<string, number>()
  private readonly leftForegroundAt = new Map<string, number>()
  private timer: unknown = null
  private loads = 0

  constructor(
    private readonly sessions: SweepSessions,
    private readonly clock: SweepClock = systemClock,
  ) {
    // Both clocks start at creation: a workspace spawned in the background was never foreground.
    sessions.onOpened((id) => {
      const now = this.clock.now()
      this.lastOutputAt.set(id, now)
      this.leftForegroundAt.set(id, now)
    })
    sessions.onOutput((id) => {
      const now = this.clock.now()
      const last = this.lastOutputAt.get(id)
      if (last !== undefined && now - last < ACTIVITY_COALESCE_MS) return
      this.lastOutputAt.set(id, now)
    })
    sessions.onEvicted((id) => {
      this.lastOutputAt.delete(id)
      this.leftForegroundAt.delete(id)
    })
  }

  /** Two reads can finish out of order; only the newest one is applied. */
  async load(read: () => Promise<IdleEvictionConfig>): Promise<void> {
    const load = ++this.loads
    const config = await read()
    if (load === this.loads) this.setConfig(config)
  }

  /** The timer exists only while the policy is enabled. */
  setConfig(config: IdleEvictionConfig): void {
    this.config = config
    if (this.timer !== null) this.clock.clearInterval(this.timer)
    this.timer = config.enabled ? this.clock.setInterval(() => this.evaluate(), sweepIntervalMs()) : null
  }

  /** Permanent workspaces are never idle. */
  setPermanent(ids: ReadonlySet<string>): void {
    this.permanent = ids
  }

  /** `null` is the app in the background, which starts the last selected workspace's clock too. */
  setForeground(workspaceID: string | null): void {
    if (this.foreground !== null && this.foreground !== workspaceID) {
      this.leftForegroundAt.set(this.foreground, this.clock.now())
    }
    this.foreground = workspaceID
  }

  isIdle(workspaceID: string): boolean {
    if (!this.config.enabled || workspaceID === this.foreground || this.permanent.has(workspaceID)) return false
    const leftForeground = this.leftForegroundAt.get(workspaceID)
    const lastOutput = this.lastOutputAt.get(workspaceID)
    if (leftForeground === undefined || lastOutput === undefined) return false
    const now = this.clock.now()
    return (
      now - leftForeground >= this.config.foregroundIdleMinutes * MINUTE_MS &&
      now - lastOutput >= this.config.outputQuietMinutes * MINUTE_MS
    )
  }

  evaluate(): void {
    if (!this.config.enabled) return
    const { running, attention } = this.sessions.state()
    for (const id of running) {
      // A Claude waiting for an answer prints nothing, and stopping it would lose the question.
      if (this.isIdle(id) && !attention.includes(id)) this.sessions.stop(id)
    }
  }
}
