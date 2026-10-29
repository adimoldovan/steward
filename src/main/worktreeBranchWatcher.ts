import { watch } from 'node:fs'
import { join } from 'node:path'
import {
  branchMapsEqual,
  EMPTY_BRANCH_MAP,
  inScope,
  isBranchRelevantGitPath,
  mergeBranchReads,
  scanTargets,
  unionScopes,
  type BranchMap,
  type BranchRead,
  type RefreshScope,
} from '../shared/worktreeBranches.ts'
import { expandTilde, type Workspace } from '../shared/workspace.ts'
import type { StartWatch, WatchHandle } from './fileSystem.ts'
import { readBranch } from './gitWorktree.ts'

/** Matches `FileWatchers`' debounce (`fileSystem.ts`) — FSEvents' own coalescing window. */
const DEBOUNCE_MS = 200

interface RepoWatch {
  readonly watcher: WatchHandle
  /** The watched `.git` directory, carried alongside the watcher so `syncRepoWatchers` can tell a
   *  moved repo (same parent id, different `.git`) from an unchanged one and rebuild instead of
   *  watching a stale inode. */
  readonly gitDir: string
  timer: NodeJS.Timeout | null
  /** Whether the burst the timer is waiting out held a branch change, not only a remote ref's. */
  branchRelevant: boolean
}

export interface WorktreeBranchWatcherDeps {
  readBranch(worktreePath: string): Promise<BranchRead>
  startWatch: StartWatch
}

const defaultDeps: WorktreeBranchWatcherDeps = {
  readBranch,
  startWatch: (root) => watch(root, { recursive: true }),
}

/** The workspace list as a run starts, or `null` when it could not be read. */
export type ReadWorkspaceList = () => Promise<readonly Workspace[] | null>

interface PendingRun {
  scope: RefreshScope
  readonly done: Promise<void>
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

/**
 * The worktree branch cache the sidebar's rows read: a plain `id ->
 * branch` map, refreshed only at explicit points — never inline per render, which would fork `git
 * symbolic-ref` on every re-render of a row that changes on any session update.
 *
 * The caller's refresh points — the workspace list loading or changing, the app returning to the
 * foreground, a rename, a pull — call `refresh()` for every repo. One more is internal: a `.git`
 * directory change refreshes only the repo whose `.git` it was, because a branch rename made in a
 * bare terminal touches refs, not the working tree, so no watcher scoped to a workspace's own subtree
 * can see it — and a linked worktree's own HEAD lives under its **parent's** `.git` anyway, outside
 * that subtree entirely.
 *
 * Runs are serialized and coalesced: at most one runs, and every request that arrives while
 * it does joins a single pending run. The PR and CI pollers hang off this refresh, so an overlapping
 * run would be a duplicate network call, not ~10ms of local git.
 */
export class WorktreeBranchWatcher {
  private current: BranchMap = EMPTY_BRANCH_MAP
  private readonly repoWatches = new Map<string, RepoWatch>()
  private readonly listeners = new Set<(map: BranchMap) => void>()
  private readonly repoListeners = new Set<(parentID: string) => void>()
  private running = false
  private pending: PendingRun | null = null
  private disposed = false

  constructor(
    private readonly readWorkspaces: ReadWorkspaceList,
    private readonly home: string,
    private readonly deps: WorktreeBranchWatcherDeps = defaultDeps,
  ) {}

  get branches(): BranchMap {
    return this.current
  }

  /** Does not fire for the map already current — read `branches` for that. Only later changes are pushed. */
  onChange(listener: (map: BranchMap) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Fires with the parent workspace's id whenever that repo's `.git` sees a branch-relevant change,
   * whether or not any branch name moved. A commit in a linked worktree writes only under the
   * parent's `.git`, outside every watched workspace root, so this is the only signal it gives.
   */
  onRepoChange(listener: (parentID: string) => void): () => void {
    this.repoListeners.add(listener)
    return () => this.repoListeners.delete(listener)
  }

  /**
   * Resolves once a run covering `scope` has finished. A request made while a run is in flight
   * joins the pending run and waits for *that* one — the run in flight started before the request,
   * so it may have read the list, or a branch, too early to reflect it. A caller that awaits this can
   * rely on the map reflecting every change made before its call.
   */
  refresh(scope: RefreshScope = 'all'): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (!this.running) return this.start(scope)
    if (this.pending !== null) {
      this.pending.scope = unionScopes(this.pending.scope, scope)
      return this.pending.done
    }
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const done = new Promise<void>((settle, fail) => {
      resolve = settle
      reject = fail
    })
    this.pending = { scope, done, resolve, reject }
    return done
  }

  private async start(scope: RefreshScope): Promise<void> {
    this.running = true
    try {
      await this.run(scope)
    } finally {
      this.running = false
      const next = this.pending
      this.pending = null
      if (next !== null) this.start(next.scope).then(next.resolve, next.reject)
    }
  }

  /**
   * Scan the live git worktrees in scope, sync the per-repo `.git` watchers against the whole list,
   * and publish a merged map — skipped when nothing changed. `home` expands the tilde-abbreviated
   * stored paths, same as every other reader of `Workspace.path`.
   */
  private async run(scope: RefreshScope): Promise<void> {
    const workspaces = await this.readWorkspaces()
    if (workspaces === null || this.disposed) return
    const live = scanTargets(workspaces)
    this.syncRepoWatchers(live, workspaces, this.home)

    const reads = new Map<string, BranchRead>()
    await Promise.all(
      live
        .filter((target) => inScope(target, scope))
        .map(async (target) => {
          reads.set(target.id, await this.deps.readBranch(expandTilde(target.path, this.home)))
        }),
    )
    if (this.disposed) return

    const next = mergeBranchReads(this.current, reads, new Set(live.map((target) => target.id)))
    if (branchMapsEqual(this.current, next)) return
    this.current = next
    for (const listener of [...this.listeners]) listener(this.current)
  }

  /**
   * Idempotent: drop the watcher for a repo no longer present or whose `.git` moved,
   * start one for each new repo. Keyed by the **parent** workspace id, not the `.git` path itself —
   * several live worktrees of one repo share a single watcher over it.
   */
  private syncRepoWatchers(targets: readonly Workspace[], workspaces: readonly Workspace[], home: string): void {
    const repos = new Map<string, string>()
    for (const target of targets) {
      const parentID = target.parentID
      if (parentID === null || repos.has(parentID)) continue
      const parent = workspaces.find((candidate) => candidate.id === parentID)
      if (parent === undefined) continue
      repos.set(parentID, join(expandTilde(parent.path, home), '.git'))
    }

    for (const [id, existing] of this.repoWatches) {
      if (repos.get(id) !== existing.gitDir) this.stopRepoWatch(id)
    }
    for (const [id, gitDir] of repos) {
      if (!this.repoWatches.has(id)) this.startRepoWatch(id, gitDir)
    }
  }

  /**
   * A `.git` directory that can't be watched (a repo on a dead mount) leaves that repo's branches
   * silently unwatched, as `FileWatchers.start` does for an unwatchable workspace root.
   *
   * Unlike that workspace-root watcher, this one carries no `HIGH_CHURN_GIT_SUBDIRS` exclusion for
   * `objects`/`subtree-cache` — deliberately: `isBranchRelevantGitPath` already discards everything
   * under them event-by-event, so the exclusion would only save a `fs.watch` callback the filter
   * turns into one string split.
   */
  private startRepoWatch(id: string, gitDir: string): void {
    let watcher: WatchHandle
    try {
      watcher = this.deps.startWatch(gitDir)
    } catch {
      return
    }
    const entry: RepoWatch = { watcher, gitDir, timer: null, branchRelevant: false }
    this.repoWatches.set(id, entry)
    watcher.on('change', (_type, filename) => {
      // A `null` filename (node's docs allow one) can't be filtered, so it's treated as relevant
      // rather than dropped — the no-op-publish skip in `run` makes an unnecessary rescan free,
      // where ignoring a real branch change would leave the cache stale until the next unrelated tick.
      const branchRelevant = filename === null || isBranchRelevantGitPath(filename)
      // A fetch or push moves only `refs/remotes/`, a new tag only `refs/tags/`, and a new upstream
      // only `config`: no branch of ours, but the commit history shows all three.
      if (!branchRelevant && !filename.includes('refs/remotes/') && !filename.includes('refs/tags/') && filename !== 'config') return
      if (branchRelevant) entry.branchRelevant = true
      if (entry.timer !== null) return
      entry.timer = setTimeout(() => {
        entry.timer = null
        if (entry.branchRelevant) void this.refresh(new Set([id]))
        entry.branchRelevant = false
        for (const listener of [...this.repoListeners]) listener(id)
      }, DEBOUNCE_MS)
    })
    watcher.on('error', () => this.stopRepoWatch(id))
  }

  private stopRepoWatch(id: string): void {
    const entry = this.repoWatches.get(id)
    if (entry === undefined) return
    this.repoWatches.delete(id)
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.watcher.close()
  }

  dispose(): void {
    this.disposed = true
    for (const id of [...this.repoWatches.keys()]) this.stopRepoWatch(id)
    this.listeners.clear()
    this.repoListeners.clear()
  }
}
