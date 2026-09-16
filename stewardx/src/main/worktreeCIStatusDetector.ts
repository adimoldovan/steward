import { parseViewerLogin, viewerCommand } from '../shared/githubViewer.ts'
import { expandTilde, type Workspace } from '../shared/workspace.ts'
import { workspaceCommandLine, type PullRequestMap } from '../shared/worktreePullRequest.ts'
import {
  applyPoll,
  bareGh,
  buildCIPollItems,
  ciPollMapsEqual,
  ciViewCommand,
  classifyCIPoll,
  dueItems,
  freshEntries,
  loginHostKey,
  loginHosts,
  type CIPollItem,
  type CIPollMap,
  type GhCommandFor,
  type LoginHost,
  type WorktreeCIPoll,
} from '../shared/worktreeCIStatus.ts'
import { runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'
import { WORKTREE_SCAN_FRESHNESS_MS } from './worktreePullRequestDetector.ts'

/** The timer's fixed tick. It picks who to read per tick; it never varies its interval. */
export const CI_POLL_BASE_TICK_MS = 30_000
/** Every tenth tick reads every open PR — a five-minute sweep. The ticks between read only running ones. */
export const CI_SETTLED_SWEEP_EVERY_TICKS = 10

export async function readCIPoll(item: CIPollItem, options: RunCliOptions = {}): Promise<WorktreeCIPoll | null> {
  const line = workspaceCommandLine(ciViewCommand(item.number, item.gh), item.remoteCommand, item.path)
  return classifyCIPoll(await runCli(line, item.path, options))
}

/** `gh api user` as the host's account: through its remote prefix, so a VM answers with its own login. */
export async function readHostLogin(host: LoginHost, options: RunCliOptions = {}): Promise<string | null> {
  const line = workspaceCommandLine(viewerCommand(host.gh), host.remoteCommand, host.path)
  return parseViewerLogin(await runCli(line, host.path, options))
}

export interface PollScheduler {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const timerScheduler: PollScheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export interface CIStatusDetectorOptions {
  readonly read?: (item: CIPollItem) => Promise<WorktreeCIPoll | null>
  readonly readLogin?: (host: LoginHost) => Promise<string | null>
  readonly now?: () => number
  readonly scheduler?: PollScheduler
  readonly ghFor?: GhCommandFor
  readonly freshnessMs?: number
  readonly baseTickMs?: number
  readonly sweepEveryTicks?: number
}

function hostOf(item: CIPollItem): LoginHost {
  return { key: loginHostKey(item.gh, item.remoteCommand), gh: item.gh, remoteCommand: item.remoteCommand, path: item.path }
}

function uniqueHosts(hosts: readonly LoginHost[]): LoginHost[] {
  const byKey = new Map<string, LoginHost>()
  for (const host of hosts) if (!byKey.has(host.key)) byKey.set(host.key, host)
  return [...byKey.values()]
}

function notify<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(value)
    } catch {
      // A listener's failure must not stop the others or reject the read that published.
    }
  }
}

/**
 * The CI poll for every live git worktree whose discovered PR is open (survey-worktree-pr-ci §1.4,
 * §3, §4.3-4.5). Discovery re-scopes it through `refresh`; the app's active state starts and stops
 * its timer; `recheck` is the row's manual re-read.
 *
 * Two guards, not one (P7-R10). Timer and immediate reads apply per worktree, when their token beats
 * the one last applied to that worktree: a running-only tick and a full sweep overlap all the time,
 * and a wholesale gate would let the one-item tick throw away the sweep. `recheck` applies only while
 * its token is still the newest of all, and then stamps the worktree so an older sweep in flight
 * cannot overwrite the manual answer.
 *
 * Reads are never cancelled; a superseded one is dropped when it lands. Every public method and the
 * timer catch their own failures: they are fired with `void` from event handlers.
 */
export class WorktreeCIStatusDetector {
  private pollByID: CIPollMap = {}
  private logins: Readonly<Record<string, string>> = {}
  private readonly loginFlights = new Map<string, Promise<string | null>>()
  private generation = 0
  private appliedGeneration: ReadonlyMap<string, number> = new Map()
  private items: readonly CIPollItem[] = []
  private hosts: readonly LoginHost[] = []
  private active = false
  private disposed = false
  private timer: { readonly handle: unknown } | null = null
  // Survives a timer rebuild, so a burst of rechecks cannot keep deferring the sweep.
  private pollTick = 0
  private readonly lastReadByID = new Map<string, number>()
  private readonly pollListeners = new Set<(map: CIPollMap) => void>()
  private readonly loginListeners = new Set<(map: Readonly<Record<string, string>>) => void>()

  private readonly read: (item: CIPollItem) => Promise<WorktreeCIPoll | null>
  private readonly readLogin: (host: LoginHost) => Promise<string | null>
  private readonly now: () => number
  private readonly scheduler: PollScheduler
  private readonly ghFor: GhCommandFor
  private readonly freshnessMs: number
  private readonly baseTickMs: number
  private readonly sweepEveryTicks: number

  constructor(
    private readonly home: string,
    options: CIStatusDetectorOptions = {},
  ) {
    this.read = options.read ?? ((item) => readCIPoll(item))
    this.readLogin = options.readLogin ?? ((host) => readHostLogin(host))
    this.now = options.now ?? Date.now
    this.scheduler = options.scheduler ?? timerScheduler
    this.ghFor = options.ghFor ?? bareGh
    this.freshnessMs = options.freshnessMs ?? WORKTREE_SCAN_FRESHNESS_MS
    this.baseTickMs = options.baseTickMs ?? CI_POLL_BASE_TICK_MS
    this.sweepEveryTicks = options.sweepEveryTicks ?? CI_SETTLED_SWEEP_EVERY_TICKS
  }

  get polls(): CIPollMap {
    return this.pollByID
  }

  /** Host key (`loginHostKey`) -> login. Read by the row to tell my own PRs apart. */
  get viewerLogins(): Readonly<Record<string, string>> {
    return this.logins
  }

  onPollsChange(listener: (map: CIPollMap) => void): () => void {
    this.pollListeners.add(listener)
    return () => this.pollListeners.delete(listener)
  }

  onViewerLoginsChange(listener: (map: Readonly<Record<string, string>>) => void): () => void {
    this.loginListeners.add(listener)
    return () => this.loginListeners.delete(listener)
  }

  async refresh(workspaces: readonly Workspace[], pullRequests: PullRequestMap): Promise<void> {
    try {
      this.items = buildCIPollItems(workspaces, pullRequests, this.home, this.ghFor)
      this.hosts = loginHosts(workspaces, pullRequests, this.home, this.ghFor)
      const ids = new Set(this.items.map((item) => item.id))
      this.appliedGeneration = new Map([...this.appliedGeneration].filter(([id]) => ids.has(id)))
      for (const id of [...this.lastReadByID.keys()]) {
        if (!ids.has(id)) this.lastReadByID.delete(id)
      }
      this.publishPolls(Object.fromEntries(Object.entries(this.pollByID).filter(([id]) => ids.has(id))))
      // Hosts are wider than the items — a settled PR's row needs the login too — so they resolve
      // here as well as ahead of each read.
      const logins = this.resolveLogins(this.hosts)
      const read = this.readStale()
      this.pollTick = 0
      this.reschedule()
      await Promise.all([logins, read])
    } catch {
      // Never rejects.
    }
  }

  /** Idempotent: a repeated activation must not fire a second immediate read or a second timer. */
  async setActive(active: boolean): Promise<void> {
    try {
      if (active === this.active) return
      this.active = active
      if (!active) {
        this.cancelTimer()
        return
      }
      const read = this.readStale()
      this.pollTick = 0
      this.reschedule()
      await read
    } catch {
      // Never rejects.
    }
  }

  /** The row's manual re-read. A failed read changes nothing and does not re-arm polling. */
  async recheck(worktree: Workspace, number: number): Promise<void> {
    try {
      const item: CIPollItem = {
        id: worktree.id,
        number,
        path: expandTilde(worktree.path, this.home),
        remoteCommand: worktree.remoteCommand,
        gh: this.ghFor(worktree),
      }
      // A login that can be found lands before the result, so a manual re-read on a cold host does not
      // publish a poll the row cannot yet tell is mine. The token is taken after that wait, so a poll started during
      // it does not supersede this recheck.
      await this.resolveLogin(hostOf(item))
      const token = ++this.generation
      this.lastReadByID.set(item.id, this.now())
      const poll = await this.safeRead(item)
      if (token !== this.generation || poll === null) return
      this.appliedGeneration = new Map(this.appliedGeneration).set(item.id, token)
      const open = poll.pullRequest.state === 'OPEN'
      const next = applyPoll({ [item.id]: poll }, this.pollByID, this.items)
      this.items = open && !next.items.some((entry) => entry.id === item.id) ? [...next.items, item] : next.items
      this.publishPolls(next.pollByID)
      if (open) this.reschedule()
    } catch {
      // Never rejects.
    }
  }

  dispose(): void {
    this.disposed = true
    this.cancelTimer()
  }

  private readStale(): Promise<void> {
    const now = this.now()
    // `>=`, so a zero window always reads. The timer is not gated by this; its cadence is its throttle.
    const stale = this.items.filter((item) => now - (this.lastReadByID.get(item.id) ?? -Infinity) >= this.freshnessMs)
    return stale.length === 0 ? Promise.resolve() : this.performRead(stale)
  }

  private async performRead(items: readonly CIPollItem[]): Promise<void> {
    // Taken at call time, before any await, so tokens order by call and not by completion.
    const token = ++this.generation
    // Stamped at dispatch, unlike discovery's stamp: the per-worktree guard already stops a slow read
    // clobbering, and this stamp only stops a duplicate immediate read.
    const at = this.now()
    for (const item of items) this.lastReadByID.set(item.id, at)
    // Not awaited: nothing a read produces needs the login, since approval is reduced at render time,
    // and a host that cannot authenticate must not hold back every tick's read. Only the hosts read
    // here: a failing host with nothing open would otherwise run `gh api user` on every tick.
    void this.resolveLogins(uniqueHosts(items.map(hostOf)))
    const results = await Promise.all(items.map(async (item) => [item.id, await this.safeRead(item)] as const))
    const computed: Record<string, WorktreeCIPoll> = {}
    for (const [id, poll] of results) {
      if (poll !== null) computed[id] = poll
    }
    const { fresh, appliedGeneration } = freshEntries(computed, token, this.appliedGeneration)
    this.appliedGeneration = appliedGeneration
    const next = applyPoll(fresh, this.pollByID, this.items)
    this.items = next.items
    this.publishPolls(next.pollByID)
  }

  private reschedule(): void {
    this.cancelTimer()
    if (this.disposed || !this.active || this.items.length === 0) return
    this.arm()
  }

  private arm(): void {
    this.timer = { handle: this.scheduler.set(() => this.wake(), this.baseTickMs) }
  }

  private cancelTimer(): void {
    if (this.timer === null) return
    this.scheduler.clear(this.timer.handle)
    this.timer = null
  }

  /** A wake that finds nothing to poll ends the loop; only a reschedule starts it again. */
  private wake(): void {
    this.timer = null
    if (this.disposed || !this.active || this.items.length === 0) return
    this.pollTick += 1
    this.arm()
    try {
      const due = dueItems(this.pollTick, this.items, this.pollByID, this.sweepEveryTicks)
      if (due.length > 0) void this.performRead(due).catch(() => undefined)
    } catch {
      // Never throws out of a timer callback.
    }
  }

  /** One at a time: there is essentially always one host. */
  private async resolveLogins(hosts: readonly LoginHost[]): Promise<void> {
    for (const host of hosts) await this.resolveLogin(host)
  }

  /** No TTL, failures not cached, one `gh api user` in flight per host. */
  private resolveLogin(host: LoginHost): Promise<string | null> {
    if (Object.hasOwn(this.logins, host.key)) return Promise.resolve(this.logins[host.key]!)
    const inFlight = this.loginFlights.get(host.key)
    if (inFlight !== undefined) return inFlight
    const flight = this.safeLoginRead(host).then((login) => {
      this.loginFlights.delete(host.key)
      // Only the cold path gets here, one flight per host, so a resolved login is always new.
      if (login !== null) {
        this.logins = { ...this.logins, [host.key]: login }
        notify(this.loginListeners, this.logins)
      }
      return login
    })
    this.loginFlights.set(host.key, flight)
    return flight
  }

  private async safeRead(item: CIPollItem): Promise<WorktreeCIPoll | null> {
    try {
      return await this.read(item)
    } catch {
      return null
    }
  }

  private async safeLoginRead(host: LoginHost): Promise<string | null> {
    try {
      return await this.readLogin(host)
    } catch {
      return null
    }
  }

  private publishPolls(next: CIPollMap): void {
    if (ciPollMapsEqual(this.pollByID, next)) return
    this.pollByID = next
    notify(this.pollListeners, this.pollByID)
  }
}

export interface CIStatusDetectorWiring {
  readonly detector: WorktreeCIStatusDetector
  readonly pullRequestDetector: { readonly pullRequests: PullRequestMap; onChange(listener: (map: PullRequestMap) => void): unknown }
  /** The list as each trigger fires, or `null` when it could not be read. */
  readWorkspaces(): Promise<readonly Workspace[] | null>
  /** The app's active state on each edge. */
  onActiveChange(listener: (active: boolean) => void): unknown
  broadcast(channel: string, ...args: unknown[]): void
  handle(channel: string, handler: () => unknown): void
}

/**
 * The poll's triggers (survey-worktree-pr-ci §1.4). It re-scopes only through the discovery map —
 * never from the branch map, a config change or the `.git` watcher, each of which reaches it, when it
 * matters, by changing that map.
 */
export function wireCIStatusDetector(wiring: CIStatusDetectorWiring): void {
  const { detector, pullRequestDetector } = wiring
  // The discovery map is read after the list read lands, never taken from the event: two list reads
  // can land out of order, and the later-applying refresh must not carry the older map.
  const refresh = async (): Promise<void> => {
    const workspaces = await wiring.readWorkspaces()
    if (workspaces !== null) await detector.refresh(workspaces, pullRequestDetector.pullRequests)
  }
  pullRequestDetector.onChange(() => void refresh().catch(() => undefined))
  wiring.onActiveChange((active) => void detector.setActive(active))
  detector.onPollsChange((map) => wiring.broadcast('ciPolls:changed', map))
  detector.onViewerLoginsChange((map) => wiring.broadcast('viewerLogins:changed', map))
  wiring.handle('workspaces:ciPolls', () => detector.polls)
  wiring.handle('workspaces:viewerLogins', () => detector.viewerLogins)
}
