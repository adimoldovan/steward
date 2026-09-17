import type { BranchMap } from '../shared/worktreeBranches.ts'
import { expandTilde, isLiveGitWorktree, resolvedGhCommand, type Workspace } from '../shared/workspace.ts'
import {
  classifyWorktreePullRequests,
  liveWorktreeIDs,
  mergePullRequestReads,
  pullRequestMapsEqual,
  shouldRescan,
  workspaceCommandLine,
  worktreePullRequestListCommand,
  type PullRequestMap,
  type PullRequestRead,
  type ScanStamp,
} from '../shared/worktreePullRequest.ts'
import { runCli } from './cli.ts'
import type { RunCliOptions } from './cli.ts'

/** How long a definitive answer for a branch stays fresh. Steward reads this from its settings file; StewardX has none. */
export const WORKTREE_SCAN_FRESHNESS_MS = 60_000

export interface PullRequestQuery {
  readonly id: string
  readonly branch: string
  /** Expanded — the `cwd` `gh` discovers the repo from. */
  readonly path: string
  readonly remoteCommand: string | null
  /** The workspace's resolved tool word (`resolvedGhCommand`). */
  readonly gh: string
}

export type ReadWorktreePullRequest = (query: PullRequestQuery) => Promise<PullRequestRead>

export async function readWorktreePullRequest(query: PullRequestQuery, options: RunCliOptions = {}): Promise<PullRequestRead> {
  const line = workspaceCommandLine(worktreePullRequestListCommand(query.branch, query.gh), query.remoteCommand, query.path)
  return classifyWorktreePullRequests(await runCli(line, query.path, options))
}

/**
 * Which PR each live git worktree's branch has (survey-worktree-pr-ci §1.3). No timer: the caller
 * refreshes at lifecycle points, and a definitive answer stays fresh for the freshness window.
 *
 * One wholesale generation guard (P7-R10): `refresh`, `recheck` and a `prune` that drops an entry
 * each take the next generation, and a result applies only if its generation is still the current
 * one — all or nothing. Reads are never cancelled; a superseded one is dropped when it lands. This
 * is deliberately not the CI poll's per-worktree guard: discovery rebuilds from a snapshot of scope,
 * so a partially applied older batch would resurrect what a newer scope removed.
 */
export class WorktreePullRequestDetector {
  private current: PullRequestMap = {}
  private readonly stamps = new Map<string, ScanStamp>()
  private generation = 0
  private readonly listeners = new Set<(map: PullRequestMap) => void>()

  constructor(
    private readonly home: string,
    private readonly read: ReadWorktreePullRequest = (query) => readWorktreePullRequest(query),
    private readonly now: () => number = Date.now,
    private readonly freshnessMs = WORKTREE_SCAN_FRESHNESS_MS,
  ) {}

  get pullRequests(): PullRequestMap {
    return this.current
  }

  onChange(listener: (map: PullRequestMap) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Never rejects: it is fired with `void` from event handlers. */
  async refresh(workspaces: readonly Workspace[], branches: BranchMap): Promise<void> {
    const queries: PullRequestQuery[] = []
    for (const workspace of workspaces) {
      if (!isLiveGitWorktree(workspace) || !Object.hasOwn(branches, workspace.id)) continue
      queries.push({
        id: workspace.id,
        branch: branches[workspace.id]!,
        path: expandTilde(workspace.path, this.home),
        remoteCommand: workspace.remoteCommand,
        gh: resolvedGhCommand(workspace),
      })
    }
    const currentIDs = liveWorktreeIDs(workspaces)
    const now = this.now()
    const stale = queries.filter((query) => shouldRescan(this.stamps.get(query.id), query.branch, now, this.freshnessMs))
    const token = ++this.generation

    const reads = await Promise.all(stale.map(async (query) => [query, await this.safeRead(query)] as const))
    if (token !== this.generation) return

    const results = new Map(reads.map(([query, read]) => [query.id, read]))
    const { next, scanned } = mergePullRequestReads(this.current, currentIDs, results)
    // Stamped here, on the winning apply, never at dispatch: a stamp written before its result
    // lands would mark a worktree fresh that a superseded or failed read never answered.
    for (const [query] of reads) {
      if (scanned.has(query.id)) this.stamps.set(query.id, { branch: query.branch, at: now })
    }
    for (const id of [...this.stamps.keys()]) {
      if (!currentIDs.has(id)) this.stamps.delete(id)
    }
    this.publish(next)
  }

  /** A manual re-read of one worktree. A `failed` read changes nothing and stamps nothing. */
  async recheck(worktree: Workspace, branch: string): Promise<void> {
    const token = ++this.generation
    const read = await this.safeRead({
      id: worktree.id,
      branch,
      path: expandTilde(worktree.path, this.home),
      remoteCommand: worktree.remoteCommand,
      gh: resolvedGhCommand(worktree),
    })
    if (token !== this.generation || read.type === 'failed') return
    const next: Record<string, PullRequestMap[string]> = { ...this.current }
    if (read.type === 'found') next[worktree.id] = read.pullRequest
    else delete next[worktree.id]
    this.stamps.set(worktree.id, { branch, at: this.now() })
    this.publish(next)
  }

  /**
   * Drops every id not in `keeping`. Takes a new generation only when the map actually loses an
   * entry: a real removal must supersede an in-flight refresh that captured the old scope (its apply
   * would put the pruned PR straight back), but a reorder or rename must not cost that batch.
   */
  prune(keeping: ReadonlySet<string>): void {
    for (const id of [...this.stamps.keys()]) {
      if (!keeping.has(id)) this.stamps.delete(id)
    }
    const next: Record<string, PullRequestMap[string]> = {}
    for (const [id, pr] of Object.entries(this.current)) {
      if (keeping.has(id)) next[id] = pr
    }
    if (Object.keys(next).length === Object.keys(this.current).length) return
    this.generation += 1
    this.publish(next)
  }

  private async safeRead(query: PullRequestQuery): Promise<PullRequestRead> {
    try {
      return await this.read(query)
    } catch {
      return { type: 'failed' }
    }
  }

  private publish(next: PullRequestMap): void {
    if (pullRequestMapsEqual(this.current, next)) return
    this.current = next
    for (const listener of [...this.listeners]) listener(this.current)
  }
}

export interface PullRequestDetectorWiring {
  readonly detector: WorktreePullRequestDetector
  readonly branchWatcher: { readonly branches: BranchMap; onChange(listener: (map: BranchMap) => void): unknown }
  /** The list as each trigger fires, or `null` when it could not be read. */
  readWorkspaces(): Promise<readonly Workspace[] | null>
  onConfigChanged(listener: () => void): void
  broadcast(channel: string, ...args: unknown[]): void
  handle(channel: string, handler: () => unknown): void
}

/**
 * The detector's triggers (survey-worktree-pr-ci §1.3). The branch map changing is the main driver,
 * and a `.git` change reaches it only through that map — a `gh` call per `.git` event is far too
 * heavy. A list change only prunes: the branch map change it causes brings the one refresh.
 *
 * Returns the two triggers the caller owns: the shared foreground refresh, and a workspace's
 * resolved settings changing, which drops those worktrees' answers before re-reading so an in-flight
 * read under the old remote command — the old GitHub account — cannot land and be stamped fresh.
 */
export function wirePullRequestDetector(wiring: PullRequestDetectorWiring): {
  refresh(): Promise<void>
  settingsChanged(changedIDs: readonly string[]): Promise<void>
} {
  const { detector, branchWatcher } = wiring
  // The branch map is read after the list read lands, not taken from the event: two list reads can
  // land out of order, and the later-applying refresh must not carry the older map.
  const refresh = async (): Promise<void> => {
    const workspaces = await wiring.readWorkspaces()
    if (workspaces !== null) await detector.refresh(workspaces, branchWatcher.branches)
  }
  branchWatcher.onChange(() => void refresh().catch(() => undefined))
  wiring.onConfigChanged(() => {
    void wiring.readWorkspaces().then((workspaces) => {
      if (workspaces !== null) detector.prune(liveWorktreeIDs(workspaces))
    })
  })
  detector.onChange((map) => wiring.broadcast('pullRequests:changed', map))
  wiring.handle('workspaces:pullRequests', () => detector.pullRequests)
  return {
    refresh,
    settingsChanged: async (changedIDs) => {
      if (changedIDs.length === 0) return
      const workspaces = await wiring.readWorkspaces()
      if (workspaces === null) return
      const changed = new Set(changedIDs)
      detector.prune(new Set([...liveWorktreeIDs(workspaces)].filter((id) => !changed.has(id))))
      await detector.refresh(workspaces, branchWatcher.branches)
    },
  }
}
