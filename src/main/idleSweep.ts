import { DISABLED, type IdleEvictionConfig } from '../shared/idleEviction.ts'

export const IDLE_SWEEP_INTERVAL_MS = 30_000
/** A chunk of output inside this window of the last stamp does not restamp it (Steward #56). */
export const ACTIVITY_COALESCE_MS = 1_000

const MINUTE_MS = 60_000

export interface SweepSessions {
  onOpened(listener: (workspaceID: string) => void): void
  onOutput(listener: (workspaceID: string) => void): void
  onEvicted(listener: (workspaceID: string) => void): void
  state(): { running: readonly string[] }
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
 * P9-R10: the idle sweep from Steward's `TerminalSessionManager`. Every 30 s while the policy is
 * enabled, it stops each running workspace that is idle. It stops and does not evict, so the
 * session and its scrollback stay for the next select.
 */
export class IdleSweep {
  private config: IdleEvictionConfig = DISABLED
  private foreground: string | null = null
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
    this.timer = config.enabled ? this.clock.setInterval(() => this.evaluate(), IDLE_SWEEP_INTERVAL_MS) : null
  }

  /** `null` is the app in the background, which starts the last selected workspace's clock too. */
  setForeground(workspaceID: string | null): void {
    if (this.foreground !== null && this.foreground !== workspaceID) {
      this.leftForegroundAt.set(this.foreground, this.clock.now())
    }
    this.foreground = workspaceID
  }

  isIdle(workspaceID: string): boolean {
    if (!this.config.enabled || workspaceID === this.foreground) return false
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
    for (const id of this.sessions.state().running) {
      if (this.isIdle(id)) this.sessions.stop(id)
    }
  }
}
