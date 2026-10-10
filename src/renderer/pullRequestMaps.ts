import type { CIPollMap, ViewerLoginMap } from '../shared/worktreeCIStatus.ts'
import type { PullRequestMap } from '../shared/worktreePullRequest.ts'

/** What a consumer of the PR map reads: a `PushedMapStore`, or a test's stand-in. */
export interface PullRequestMapSource {
  readonly value: PullRequestMap
  subscribe(listener: (map: PullRequestMap) => void): () => void
}

/**
 * A renderer mirror of one map main publishes: one read at construction, then every push. The same
 * shape as `BranchStore`, for the PR detectors' three maps.
 */
export class PushedMapStore<T> {
  private map: T
  private readonly listeners = new Set<(map: T) => void>()
  private disposed = false
  /** Set by the first push, so a slower initial read cannot overwrite a newer pushed map. */
  private pushed = false
  private readonly disposeOnChanged: () => void
  /** Resolves once the first read lands — a failed read still resolves it, keeping the empty map. */
  readonly ready: Promise<void>

  constructor(read: () => Promise<T>, onChanged: (cb: (map: T) => void) => () => void, empty: T) {
    this.map = empty
    this.ready = this.load(read, empty)
    this.disposeOnChanged = onChanged((map) => {
      if (this.disposed) return
      this.pushed = true
      this.map = map
      for (const listener of [...this.listeners]) listener(this.map)
    })
  }

  get value(): T {
    return this.map
  }

  /** Fires for the initial read's answer and for every push, but not for a map already loaded. */
  subscribe(listener: (map: T) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.disposed = true
    this.disposeOnChanged()
    this.listeners.clear()
  }

  private async load(read: () => Promise<T>, empty: T): Promise<void> {
    const map = await read().catch(() => empty)
    if (this.disposed || this.pushed) return
    this.map = map
    for (const listener of [...this.listeners]) listener(this.map)
  }
}

export function pullRequestStore(): PushedMapStore<PullRequestMap> {
  const api = window.stewardx.workspaces
  return new PushedMapStore(() => api.pullRequests(), (cb) => api.onPullRequestsChanged(cb), {})
}

export function ciPollStore(): PushedMapStore<CIPollMap> {
  const api = window.stewardx.workspaces
  return new PushedMapStore(() => api.ciPolls(), (cb) => api.onCIPollsChanged(cb), {})
}

export function viewerLoginStore(): PushedMapStore<ViewerLoginMap> {
  const api = window.stewardx.workspaces
  return new PushedMapStore(() => api.viewerLogins(), (cb) => api.onViewerLoginsChanged(cb), {})
}
