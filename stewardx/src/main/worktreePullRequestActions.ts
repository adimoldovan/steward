import type { BranchMap } from '../shared/worktreeBranches.ts'
import { isLiveGitWorktree, type Workspace } from '../shared/workspace.ts'
import type { PullRequestMap } from '../shared/worktreePullRequest.ts'
import {
  pullRequestApproval,
  shownPullRequest,
  viewerLoginFor,
  type CIPollMap,
  type ViewerLoginMap,
} from '../shared/worktreeCIStatus.ts'

/** `url` when it parses as an `https:` URL, else `null` — the one gate for every web link main opens for the renderer. */
export function httpsURL(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    return new URL(url).protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/** The URL `Open Pull Request` may open for a worktree: the poll's PR first, then discovery's, and only over https. */
export function pullRequestURLToOpen(id: string, polls: CIPollMap, pullRequests: PullRequestMap): string | null {
  const url = shownPullRequest(id, polls, pullRequests)?.url
  return url === undefined ? null : httpsURL(url)
}

/** Worktrees I approved whose stored work status is still set. An approval of my own PR clears nothing. */
export function worktreesToClear(workspaces: readonly Workspace[], polls: CIPollMap, logins: ViewerLoginMap): string[] {
  return workspaces
    .filter(
      (workspace) =>
        workspace.workStatus !== null &&
        Object.hasOwn(polls, workspace.id) &&
        pullRequestApproval(polls[workspace.id]!, viewerLoginFor(workspace, logins)) === 'byViewer',
    )
    .map((workspace) => workspace.id)
}

export interface PullRequestActionsWiring {
  readonly pullRequestDetector: {
    readonly pullRequests: PullRequestMap
    recheck(worktree: Workspace, branch: string): Promise<void>
  }
  readonly ciDetector: {
    readonly polls: CIPollMap
    readonly viewerLogins: ViewerLoginMap
    recheck(worktree: Workspace, number: number): Promise<void>
    onPollsChange(listener: () => void): unknown
    onViewerLoginsChange(listener: () => void): unknown
  }
  readonly branchWatcher: { readonly branches: BranchMap }
  /** The list as each action runs, or `null` when it could not be read. */
  readWorkspaces(): Promise<readonly Workspace[] | null>
  /** Sets the stored work status to `null`. Writes only StewardX's own config. */
  clearWorkStatus(id: string): Promise<unknown>
  openExternal(url: string): Promise<void>
  handle(channel: string, handler: (...args: unknown[]) => unknown): void
  on(channel: string, listener: (...args: unknown[]) => void): void
}

/** The worktree row's PR menu items and the approval auto-clear (survey-worktree-pr-ci §6.4, §6.5). */
export function wirePullRequestActions(wiring: PullRequestActionsWiring): void {
  const { pullRequestDetector, ciDetector, branchWatcher } = wiring

  // The renderer sends an id, never a URL: the URL comes from main's own maps.
  wiring.on('external:openPullRequest', (id) => {
    if (typeof id !== 'string') return
    const url = pullRequestURLToOpen(id, ciDetector.polls, pullRequestDetector.pullRequests)
    if (url !== null) wiring.openExternal(url).catch(() => undefined)
  })

  wiring.handle('pullRequests:recheck', async (id) => {
    try {
      if (typeof id !== 'string') return
      const workspaces = await wiring.readWorkspaces()
      const worktree = workspaces?.find((candidate) => candidate.id === id)
      if (worktree === undefined || !isLiveGitWorktree(worktree)) return
      const branches = branchWatcher.branches
      if (!Object.hasOwn(branches, id)) return
      await pullRequestDetector.recheck(worktree, branches[id]!)
      const pullRequests = pullRequestDetector.pullRequests
      if (!Object.hasOwn(pullRequests, id)) return
      await ciDetector.recheck(worktree, pullRequests[id]!.number)
    } catch {
      // Never rejects: the row's spinner ends either way.
    }
  })

  const clearApproved = async (): Promise<void> => {
    const workspaces = await wiring.readWorkspaces()
    if (workspaces === null) return
    for (const id of worktreesToClear(workspaces, ciDetector.polls, ciDetector.viewerLogins)) {
      await wiring.clearWorkStatus(id)
    }
  }
  // Either map can complete an approval: the login can land after the poll it belongs to.
  ciDetector.onPollsChange(() => void clearApproved().catch(() => undefined))
  ciDetector.onViewerLoginsChange(() => void clearApproved().catch(() => undefined))
}
