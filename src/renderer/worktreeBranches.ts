import { EMPTY_BRANCH_MAP, type BranchMap } from '../shared/worktreeBranches.ts'

/**
 * The worktree branch cache's renderer-side mirror: one `workspaces:branches` read at
 * construction, then `branches:changed` pushes for every later change — unlike `GitRepoIDStore`, this
 * never re-pulls on `focus`/`config:changed` itself, because the main-process cache already refreshes
 * on those same points (and on its own `.git` watcher) and pushes the result; a second pull here would
 * only race it.
 */
export class BranchStore {
  private map: BranchMap = EMPTY_BRANCH_MAP
  private readonly listeners = new Set<(map: BranchMap) => void>()
  private disposed = false
  /** Set by the first push. Guards the initial `load()`, which races the push channel: a push that
   *  lands before the constructor's own read resolves is newer and must not be overwritten by it. */
  private pushed = false
  private readonly disposeOnChanged: () => void
  /** Resolves once the first read lands — a failed read still resolves it, keeping the empty map. */
  readonly ready: Promise<void>

  constructor() {
    this.ready = this.load()
    this.disposeOnChanged = window.stewardx.workspaces.onBranchesChanged((map) => {
      if (this.disposed) return
      this.pushed = true
      this.map = map
      for (const listener of [...this.listeners]) listener(this.map)
    })
  }

  get branches(): BranchMap {
    return this.map
  }

  /** Does not fire for the map already loaded — read `branches` for that. Only later changes are pushed. */
  subscribe(listener: (map: BranchMap) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.disposed = true
    this.disposeOnChanged()
    this.listeners.clear()
  }

  private async load(): Promise<void> {
    const map = await window.stewardx.workspaces.branches().catch(() => EMPTY_BRANCH_MAP)
    if (this.disposed || this.pushed) return
    this.map = map
  }
}
