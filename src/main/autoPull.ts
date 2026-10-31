import type { AutoPullStatus, AutoPullStatusMap } from '../shared/autoPull.ts'
import type { GitNetworkOutcome } from '../shared/gitNetwork.ts'
import { autoPullsOnActivate, expandTilde, isArchived, type Workspace } from '../shared/workspace.ts'

/**
 * Auto-pull on activate (`AutoPullCoordinator.swift`, f-103/f-171): when a workspace becomes active
 * — the app returning to the foreground, or the user selecting a different workspace — its current
 * branch is fast-forward-pulled from origin.
 *
 * This is the policy layer only. The pull, the workspace lookup, the git-repository predicate and
 * the clock all arrive injected, so the eligibility ladder, the throttle and the in-flight guard are
 * exercised without shelling out to git (`worktreeFlows.ts` and `runArchivePurge` take the same
 * shape). `ipc.ts` binds them and puts `statuses` on the bus as one payload.
 *
 * A failure is **never alerted**, on any path: an alert on every window focus would be intolerable,
 * so the sidebar glyph `statuses` drives is the whole surface.
 */

export interface AutoPullDeps {
  readonly home: string
  /** The workspace as stored (`path` tilde-abbreviated), or `null` when the id names none. */
  readonly workspace: (id: string) => Promise<Workspace | null>
  /** `configStore.readGitRepoIDs` — the one main-side git-repository predicate, not a second one. */
  readonly gitRepoIDs: () => Promise<readonly string[]>
  readonly pull: (repo: string) => Promise<GitNetworkOutcome>
  /** Nudge the branch cache after a pull moved HEAD, rather than waiting for the watcher to tick. */
  readonly onDidPull: () => void
}

/** Activation fires on every foreground return and every selection change; this bounds the fetches. */
export const AUTO_PULL_MIN_INTERVAL_MS = 60_000

export class AutoPullCoordinator {
  private statusByID: AutoPullStatusMap = {}
  /** When each workspace was last auto-pulled — the throttle clock. A missing id reads as "never". */
  private readonly lastPullByID = new Map<string, number>()
  private readonly inFlight = new Set<string>()
  /** Main has no other way to know what is selected, so the foreground trigger replays this. */
  private lastActivatedID: string | null = null
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly deps: AutoPullDeps,
    private readonly minIntervalMs: number = AUTO_PULL_MIN_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  get statuses(): AutoPullStatusMap {
    return this.statusByID
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Auto-pull the workspace `id` names, if it is eligible and not throttled. No-op for an unknown
   * id, the setting off, a remote workspace (a Mac-side pull with the Mac's credentials against the
   * VM's repo — "Deliberate limits" in docs/implementation-notes.md), a non-repository, an archived worktree, one
   * already pulling, or one pulled within the interval.
   */
  async activate(id: string): Promise<void> {
    this.lastActivatedID = id
    // A pre-check, not a replacement for the authoritative throttle read below: it needs no
    // config, so it skips the workspace/repo-list read on the common hot-path case (flicking
    // between two workspaces well inside the interval) without reopening the in-flight window.
    if (this.throttled(id)) return
    const workspace = await this.deps.workspace(id)
    if (workspace === null) return
    if (!autoPullsOnActivate(workspace)) return
    if (workspace.remoteCommand !== null) return
    if (isArchived(workspace)) return
    if (!(await this.deps.gitRepoIDs()).includes(id)) return

    // Nothing below this line may `await` before both writes: a second activation resuming between
    // the guard and the stamp would pass both.
    if (this.inFlight.has(id)) return
    const at = this.now()
    const lastPull = this.lastPullByID.get(id)
    if (lastPull !== undefined && at - lastPull < this.minIntervalMs) return
    this.inFlight.add(id)
    // Stamped *before* the pull, not after it finishes: the `inFlight` guard above already blocks a
    // second activation while this one runs, so the early stamp changes nothing there — what it buys
    // is letting the cheap `throttled()` pre-check short-circuit the next activation before either
    // of the two awaits below.
    this.lastPullByID.set(id, at)
    this.setStatus(id, { kind: 'inProgress' })

    const outcome = await this.deps.pull(expandTilde(workspace.path, this.deps.home))
    this.inFlight.delete(id)
    if (outcome.ok) {
      this.setStatus(id, null)
      this.deps.onDidPull()
      return
    }
    // A skip (no upstream / detached HEAD) is not an error: clear, like a success, rather than
    // lighting a warning on every activation of a workspace on an untracked branch.
    this.setStatus(id, outcome.skipped === true ? null : { kind: 'failed', message: outcome.message })
  }

  /** The foreground trigger: re-activate whatever was selected last. */
  async activateLast(): Promise<void> {
    if (this.lastActivatedID === null) return
    await this.activate(this.lastActivatedID)
  }

  /**
   * Drop both maps down to `ids`. The throttle clock only ever grows — an entry per activation,
   * never removed — so without this a deleted workspace's timestamp would linger forever. Called on
   * any workspace-list change, not just at the delete sites.
   */
  prune(ids: ReadonlySet<string>): void {
    for (const id of [...this.lastPullByID.keys()]) {
      if (!ids.has(id)) this.lastPullByID.delete(id)
    }
    const kept = Object.entries(this.statusByID).filter(([id]) => ids.has(id))
    // Assign only on a real change: this runs on every workspace edit, and the map is published —
    // an unconditional write would push on each reorder or rename.
    if (kept.length === Object.keys(this.statusByID).length) return
    this.statusByID = Object.fromEntries(kept)
    this.notify()
  }

  /** The throttle, read without the config: a pre-check that skips the config read on the hot path. */
  private throttled(id: string): boolean {
    const lastPull = this.lastPullByID.get(id)
    return lastPull !== undefined && this.now() - lastPull < this.minIntervalMs
  }

  private setStatus(id: string, status: AutoPullStatus | null): void {
    const next = { ...this.statusByID }
    if (status === null) delete next[id]
    else next[id] = status
    this.statusByID = next
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}
