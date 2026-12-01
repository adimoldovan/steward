import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import type { PullRequestMapSource } from './pullRequestMaps.ts'
import { RemoteListPaneView, remoteListRow, type RemoteListCache, type RemoteListSource } from './remoteListPane.ts'
import { PR_LIST_LIMIT, type GitHubPullRequest, type PullRequestFilter } from '../shared/githubPullRequest.ts'
import { resolvedGhCommand, resolvedPullRequestsFilter, type Workspace } from '../shared/workspace.ts'
import type { WorktreePullRequest } from '../shared/worktreeFlows.ts'
import type { PullRequestMap } from '../shared/worktreePullRequest.ts'

export interface PullRequestRowActions {
  openURL(url: string): void
  copy(text: string): void
  /** `background` leaves the selection alone. */
  openInWorktree(pullRequest: WorktreePullRequest, background: boolean): void
  /** Creates it in the background and sends its Claude the pull request start command. */
  reviewInWorktree(pullRequest: WorktreePullRequest): void
}

interface PullRequestsSourceArgs {
  readonly workspaceID: string
  /** The expanded workspace path — part of the identity only; main resolves its own. */
  readonly root: string
  readonly remote: string | null
  readonly filter: PullRequestFilter
  /** Part of the identity only, like `root`: a settings change resets the pane. */
  readonly gh?: string
  readonly actions: PullRequestRowActions
  /** The URLs of the pull requests a live worktree already has: those rows grey out and sink to the end. */
  readonly worktreeURLs?: ReadonlySet<string>
}

/** `GitHubPullRequestsView.countLabel`: `100+` once the list holds the fetch limit. */
export function pullRequestCountLabel(count: number): string {
  return count >= PR_LIST_LIMIT ? `${PR_LIST_LIMIT}+` : String(count)
}

/** `pr-<n>`: fixed, so opening the same pull request twice names the same worktree. */
export function pullRequestWorktreeName(pullRequest: Pick<GitHubPullRequest, 'number'>): string {
  return `pr-${pullRequest.number}`
}

/**
 * By URL rather than number, since the map spans every repository's worktrees and a URL names the
 * repository too.
 */
export function worktreePullRequestURLs(map: PullRequestMap): ReadonlySet<string> {
  return new Set(Object.values(map).map((pullRequest) => pullRequest.url))
}

/** The row's tooltip. Draft is shown only as a badge, never here. */
export function pullRequestTooltip(pullRequest: GitHubPullRequest): string {
  let text = `#${pullRequest.number}: ${pullRequest.title}`
  if (pullRequest.author !== null) text += `\nby ${pullRequest.author.login}`
  if (pullRequest.reviewRequested) text += '\nReview requested'
  return text
}

/**
 * The pane's source. The filter is part of the identity, so All and Mine are two lists: an edit
 * between them resets the pane rather than refetching into the other's rows.
 */
export function githubPullRequestsSource(args: PullRequestsSourceArgs): RemoteListSource<GitHubPullRequest> {
  const gh = args.gh ?? 'gh'
  const api = window.steward.remoteLists
  const worktreeURLs = args.worktreeURLs ?? new Set<string>()
  const hasWorktree = (pullRequest: GitHubPullRequest): boolean => worktreeURLs.has(pullRequest.url)
  return {
    presentation: {
      icon: 'git-pull-request',
      title: 'Pull Requests',
      identity: `github-pulls:${args.root}:${gh}:${args.remote ?? ''}:${args.filter}`,
      refreshNoun: 'pull requests',
      browseHelp: 'Open pull requests on GitHub',
      unavailableTitle: 'Pull Requests Unavailable',
      unavailableIcon: 'report',
      emptyState: {
        icon: 'pass',
        title: 'No Pull Requests',
        message:
          args.filter === 'all'
            ? 'This repository has no open pull requests.'
            : "You're not involved in any open pull requests on this repository.",
      },
      unconfiguredState: null,
      countLabel: pullRequestCountLabel,
    },
    fetch: () => api.pullRequests(args.workspaceID),
    browseURL: () => api.pullRequestsBrowseURL(args.workspaceID),
    row: (pullRequest) => pullRequestRow(pullRequest, args.actions, hasWorktree(pullRequest)),
    order: (pullRequests) => [
      ...pullRequests.filter((pullRequest) => !hasWorktree(pullRequest)),
      ...pullRequests.filter(hasWorktree),
    ],
  }
}

function badge(text: string, modifier: string): HTMLElement {
  return h('span', { class: `remote-list-chip remote-list-chip--${modifier}` }, text)
}

function pullRequestRow(pullRequest: GitHubPullRequest, actions: PullRequestRowActions, hasWorktree: boolean): HTMLElement {
  const pieces = [
    pullRequest.author === null ? null : h('span', { class: 'remote-list-row__author' }, pullRequest.author.login),
    pullRequest.isDraft ? badge('Draft', 'neutral') : null,
    pullRequest.reviewRequested ? badge('Review', 'review') : null,
    hasWorktree ? badge('Worktree', 'neutral') : null,
  ].filter((piece) => piece !== null)
  return remoteListRow({
    testID: `github-pr-${pullRequest.number}`,
    tooltip: pullRequestTooltip(pullRequest),
    url: pullRequest.url,
    reference: `#${pullRequest.number}`,
    // The icon keeps its shape; only a draft dims it.
    stateClass: `codicon-git-pull-request remote-list-row__state--${pullRequest.isDraft ? 'draft' : 'open'}`,
    stateLabel: pullRequest.isDraft ? 'Draft' : 'Open',
    title: `#${pullRequest.number} ${pullRequest.title}`,
    secondLine: pieces.length === 0 ? null : h('div', { class: 'remote-list-row__labels', role: 'group' }, ...pieces),
    muted: hasWorktree,
    openURL: actions.openURL,
    copy: actions.copy,
    openInWorktree: (background) =>
      actions.openInWorktree({ number: pullRequest.number, worktreeName: pullRequestWorktreeName(pullRequest) }, background),
    start: {
      label: 'Review in New Worktree',
      button: 'Review',
      run: () => actions.reviewInWorktree({ number: pullRequest.number, worktreeName: pullRequestWorktreeName(pullRequest) }),
    },
  })
}

/** The Pull Requests pane. The row decides whether it shows; this only builds the source for a workspace. */
export class PullRequestsPaneView implements View {
  private readonly shell: RemoteListPaneView<GitHubPullRequest>
  private workspace: Workspace | null = null
  private readonly disposeOnPullRequests: () => void

  constructor(
    private readonly onWorktreeRefusal: (message: string) => void = () => undefined,
    cache?: RemoteListCache,
    private readonly pullRequests?: PullRequestMapSource,
  ) {
    this.shell = new RemoteListPaneView<GitHubPullRequest>(cache)
    // The same identity, so the shell only re-renders: no refetch.
    this.disposeOnPullRequests = pullRequests?.subscribe(() => this.show(this.workspace)) ?? (() => undefined)
  }

  get el(): HTMLElement {
    return this.shell.el
  }

  show(workspace: Workspace | null): void {
    this.workspace = workspace
    if (workspace === null) {
      this.shell.show(null)
      return
    }
    const parentID = workspace.id
    const create = (pullRequest: WorktreePullRequest, background: boolean, start: boolean): void => {
      void window.steward.worktrees
        .create(parentID, { kind: 'pullRequest', pullRequest }, '', background, start)
        .then((refusal) => {
          if (refusal !== null) this.onWorktreeRefusal(refusal)
        })
    }
    this.shell.show(
      githubPullRequestsSource({
        workspaceID: workspace.id,
        root: workspace.path,
        remote: workspace.remoteCommand,
        filter: resolvedPullRequestsFilter(workspace),
        gh: resolvedGhCommand(workspace),
        worktreeURLs: worktreePullRequestURLs(this.pullRequests?.value ?? {}),
        actions: {
          openURL: (url) => window.steward.external.openURL(url),
          copy: copyToClipboard,
          openInWorktree: (pullRequest, background) => create(pullRequest, background, false),
          reviewInWorktree: (pullRequest) => create(pullRequest, true, true),
        },
      }),
    )
  }

  dispose(): void {
    this.disposeOnPullRequests()
    this.shell.dispose()
  }
}
