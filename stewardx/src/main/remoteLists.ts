import type { FizzyReadResult } from '../shared/fizzyCard.ts'
import type { GithubReadResult } from '../shared/githubCliResult.ts'
import type { GitHubIssue } from '../shared/githubIssue.ts'
import type { GitHubPullRequest, PullRequestFilter } from '../shared/githubPullRequest.ts'
import {
  issuesFromFizzyRead,
  issuesFromGitHubRead,
  pullRequestsFromGitHubRead,
  type RemoteIssue,
  type RemoteListRead,
} from '../shared/remoteList.ts'
import {
  expandTilde,
  resolvedGhCommand,
  resolvedIssueSource,
  resolvedPullRequestsFilter,
  type Workspace,
} from '../shared/workspace.ts'
import { previewLinkURL } from './markdownResources.ts'
import { httpsURL } from './worktreePullRequestActions.ts'

const WORKSPACE_UNREADABLE = "Couldn't read this workspace's settings."
const NO_FIZZY_BOARD = 'Set a Fizzy board ID in the workspace settings to list its cards here.'

export interface RemoteListsWiring {
  /** The list as each read runs, or `null` when it could not be read. */
  readWorkspaces(): Promise<readonly Workspace[] | null>
  readonly home: string
  /** `gh` is the workspace's resolved tool word (`resolvedGhCommand`), never the bare default. */
  readGitHubIssues(cwd: string, gh: string, remoteCommand: string | null): Promise<GithubReadResult<readonly GitHubIssue[]>>
  readGitHubPullRequests(
    cwd: string,
    filter: PullRequestFilter,
    gh: string,
    remoteCommand: string | null,
  ): Promise<GithubReadResult<readonly GitHubPullRequest[]>>
  /** The New Worktree sheet's search; `query` is the user's text, untrimmed by main. */
  searchGitHubPullRequests(
    cwd: string,
    query: string,
    gh: string,
    remoteCommand: string | null,
  ): Promise<GithubReadResult<readonly GitHubPullRequest[]>>
  readFizzyCards(boardID: string, cwd: string, remoteCommand: string | null): Promise<FizzyReadResult>
  readFizzyBoardURL(boardID: string, cwd: string, remoteCommand: string | null): Promise<string | null>
  /** The repo's web URL from its origin remote — a Mac-side `git` read, never prefixed. */
  repoURL(cwd: string): Promise<string | null>
  openExternal(url: string): Promise<void>
  handle(channel: string, handler: (...args: unknown[]) => unknown): void
  on(channel: string, listener: (...args: unknown[]) => void): void
}

/**
 * The Issues and Pull Requests panes' main-process half. The renderer sends a workspace id and nothing
 * else: the source, the board, the pull requests filter, the path, the `gh` command and the remote prefix all come from the config read here, so a
 * renderer can never name a directory or a command line to run.
 */
export function wireRemoteLists(wiring: RemoteListsWiring): void {
  const find = async (id: unknown): Promise<Workspace | null> => {
    if (typeof id !== 'string') return null
    const workspaces = await wiring.readWorkspaces()
    return workspaces?.find((candidate) => candidate.id === id) ?? null
  }

  wiring.handle('remoteLists:issues', async (id): Promise<RemoteListRead<RemoteIssue>> => {
    try {
      const workspace = await find(id)
      if (workspace === null) return { status: 'unavailable', message: WORKSPACE_UNREADABLE }
      const cwd = expandTilde(workspace.path, wiring.home)
      if (resolvedIssueSource(workspace) === 'github') {
        return issuesFromGitHubRead(await wiring.readGitHubIssues(cwd, resolvedGhCommand(workspace), workspace.remoteCommand))
      }
      if (workspace.fizzyBoardID === null) return { status: 'unavailable', message: NO_FIZZY_BOARD }
      return issuesFromFizzyRead(await wiring.readFizzyCards(workspace.fizzyBoardID, cwd, workspace.remoteCommand))
    } catch {
      return { status: 'unavailable', message: WORKSPACE_UNREADABLE }
    }
  })

  wiring.handle('remoteLists:issuesBrowseURL', async (id): Promise<string | null> => {
    try {
      const workspace = await find(id)
      if (workspace === null) return null
      const cwd = expandTilde(workspace.path, wiring.home)
      if (resolvedIssueSource(workspace) === 'github') {
        const repo = await wiring.repoURL(cwd)
        return repo === null ? null : `${repo}/issues`
      }
      if (workspace.fizzyBoardID === null) return null
      return await wiring.readFizzyBoardURL(workspace.fizzyBoardID, cwd, workspace.remoteCommand)
    } catch {
      return null
    }
  })

  wiring.handle('remoteLists:pullRequests', async (id): Promise<RemoteListRead<GitHubPullRequest>> => {
    try {
      const workspace = await find(id)
      if (workspace === null) return { status: 'unavailable', message: WORKSPACE_UNREADABLE }
      const cwd = expandTilde(workspace.path, wiring.home)
      return pullRequestsFromGitHubRead(
        await wiring.readGitHubPullRequests(
          cwd,
          resolvedPullRequestsFilter(workspace),
          resolvedGhCommand(workspace),
          workspace.remoteCommand,
        ),
      )
    } catch {
      return { status: 'unavailable', message: WORKSPACE_UNREADABLE }
    }
  })

  // The sheet's own fetch, never the pane's cache (P7-R19). The query is the only free text a renderer sends.
  wiring.handle(
    'remoteLists:searchPullRequests',
    async (id, query): Promise<RemoteListRead<GitHubPullRequest>> => {
      try {
        const workspace = await find(id)
        if (workspace === null) return { status: 'unavailable', message: WORKSPACE_UNREADABLE }
        if (typeof query !== 'string' || query.trim() === '') return { status: 'ok', items: [] }
        const cwd = expandTilde(workspace.path, wiring.home)
        return pullRequestsFromGitHubRead(await wiring.searchGitHubPullRequests(cwd, query, resolvedGhCommand(workspace), workspace.remoteCommand))
      } catch {
        return { status: 'unavailable', message: WORKSPACE_UNREADABLE }
      }
    },
  )

  wiring.handle('remoteLists:pullRequestsBrowseURL', async (id): Promise<string | null> => {
    try {
      const workspace = await find(id)
      if (workspace === null) return null
      const repo = await wiring.repoURL(expandTilde(workspace.path, wiring.home))
      return repo === null ? null : `${repo}/pulls`
    } catch {
      return null
    }
  })

  wiring.on('external:openURL', (url) => {
    const target = httpsURL(url)
    if (target !== null) wiring.openExternal(target).catch(() => undefined)
  })

  wiring.on('external:openPreviewLink', (url) => {
    const target = previewLinkURL(url)
    if (target !== null) wiring.openExternal(target).catch(() => undefined)
  })
}
