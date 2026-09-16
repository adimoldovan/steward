import { watch } from 'node:fs'
import { join } from 'node:path'
import {
  branchMapsEqual,
  EMPTY_BRANCH_MAP,
  isBranchRelevantGitPath,
  mergeBranchReads,
  scanTargets,
  type BranchMap,
  type BranchRead,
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
}

export interface WorktreeBranchWatcherDeps {
  readBranch(worktreePath: string): Promise<BranchRead>
  startWatch: StartWatch
}

const defaultDeps: WorktreeBranchWatcherDeps = {
  readBranch,
  startWatch: (root) => watch(root, { recursive: true }),
}

/**
 * The worktree branch cache the sidebar's rows read (survey-detectors-autopull.md §1-4): a plain `id ->
 * branch` map, refreshed only at explicit points — never inline per render, which would fork `git
 * symbolic-ref` on every re-render of a row that changes on any session update.
 *
 * Three refresh points feed `refresh`, all wired by the caller since this class holds no timer and no
 * config reader of its own: the workspace list loading or changing, the app returning to the
 * foreground, and a rename (`worktreeFlows.ts`'s `onBranchRenamed`). The fourth is internal: a `.git`
 * directory change calls back through the constructor's `onGitChanged`, because a branch rename made
 * in a bare terminal touches refs, not the working tree, so no watcher scoped to a workspace's own
 * subtree can see it — and a linked worktree's own HEAD lives under its **parent's** `.git` anyway,
 * outside that subtree entirely. `onGitChanged` carries no payload: which repo changed does not
 * matter, any of them can rename a branch a row shows, so the caller just re-runs `refresh`.
 */
export class WorktreeBranchWatcher {
  private current: BranchMap = EMPTY_BRANCH_MAP
  private readonly repoWatches = new Map<string, RepoWatch>()
  private readonly listeners = new Set<(map: BranchMap) => void>()
  /** Guards a refresh whose reads are still in flight against a newer one landing first — newest
   *  snapshot wins, the same shape `SessionManager`'s per-pane `generation` uses. */
  private generation = 0
  private disposed = false

  constructor(
    private readonly onGitChanged: () => void,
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
   * Scan every live git worktree in `workspaces`, sync the per-repo `.git` watchers to match, and
   * publish a merged map — skipped when nothing changed. `home` expands the tilde-abbreviated stored
   * paths, same as every other reader of `Workspace.path`.
   */
  async refresh(workspaces: readonly Workspace[], home: string): Promise<void> {
    if (this.disposed) return
    const generation = ++this.generation
    const targets = scanTargets(workspaces)
    this.syncRepoWatchers(targets, workspaces, home)

    const reads = new Map<string, BranchRead>()
    await Promise.all(
      targets.map(async (target) => {
        reads.set(target.id, await this.deps.readBranch(expandTilde(target.path, home)))
      }),
    )
    // A newer refresh started (and may already have published) while these reads were in flight.
    if (this.disposed || generation !== this.generation) return

    const next = mergeBranchReads(this.current, reads)
    if (branchMapsEqual(this.current, next)) return
    this.current = next
    for (const listener of [...this.listeners]) listener(this.current)
  }

  /**
   * Idempotent (survey §4): drop the watcher for a repo no longer present or whose `.git` moved,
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
    const entry: RepoWatch = { watcher, gitDir, timer: null }
    this.repoWatches.set(id, entry)
    watcher.on('change', (_type, filename) => {
      // A `null` filename (node's docs allow one) can't be filtered, so it's treated as relevant
      // rather than dropped — the no-op-publish skip in `refresh` makes an unnecessary rescan free,
      // where ignoring a real branch change would leave the cache stale until the next unrelated tick.
      if (filename !== null && !isBranchRelevantGitPath(filename)) return
      if (entry.timer !== null) return
      entry.timer = setTimeout(() => {
        entry.timer = null
        this.onGitChanged()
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
  }
}
