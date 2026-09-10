/**
 * The one `workspaces:gitRepos()` read the app makes (ruling P4-R7), shared by the sidebar's git
 * badge (`SidebarView`) and the changed-files pane's mount decision (`WorkspaceColumnsView`) — one
 * cached answer, not two independent reads that can disagree. Matches Steward's own
 * `GitRepositoryDetector`: one detector, refreshed at explicit points rather than polled.
 *
 * Refreshed once at construction and again on every window `focus` — Steward's own second trigger,
 * "a folder may have been `git init`-ed … while the user was away" (survey-status.md §2A). The
 * workspace-list-change trigger Steward also has is not wired here: nothing in this store reads
 * `workspaces.json`, and no consumer has asked for it.
 *
 * Off the critical path by construction: nothing here is awaited by the constructor, so a workspace
 * path on a dead mount (`readGitRepoIDs` stats every one) never blocks the first paint — only
 * `ready` and `subscribe` observe when an answer lands, and both are optional to use.
 */
export class GitRepoIDStore {
  private idsSet: ReadonlySet<string> = new Set()
  private readonly listeners = new Set<(ids: ReadonlySet<string>) => void>()
  private disposed = false
  /** Resolves once the first read lands — a failed read still resolves it, keeping the prior answer. */
  readonly ready: Promise<void>

  constructor() {
    this.ready = this.refresh()
    window.addEventListener('focus', this.onFocus)
  }

  get ids(): ReadonlySet<string> {
    return this.idsSet
  }

  /** Does not fire for the answer already loaded — read `ids` for that. Only later changes are pushed. */
  subscribe(listener: (ids: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.disposed = true
    window.removeEventListener('focus', this.onFocus)
    this.listeners.clear()
  }

  private readonly onFocus = (): void => {
    void this.refresh()
  }

  private refresh(): Promise<void> {
    return window.stewardx.workspaces
      .gitRepos()
      .catch((): string[] => [...this.idsSet])
      .then((ids) => {
        if (this.disposed) return
        this.idsSet = new Set(ids)
        for (const listener of [...this.listeners]) listener(this.idsSet)
      })
  }
}
