import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { RemoteListPaneView, remoteListRow, type RemoteListCache, type RemoteListSource } from './remoteListPane.ts'
import { PR_LIST_LIMIT, type GitHubPullRequest, type PullRequestFilter } from '../shared/githubPullRequest.ts'
import { resolvedGhCommand, resolvedPullRequestsFilter, type Workspace } from '../shared/workspace.ts'
import type { WorktreePullRequest } from '../shared/worktreeFlows.ts'

export interface PullRequestRowActions {
  openURL(url: string): void
  copy(text: string): void
  /** `background` leaves the selection alone. */
  openInWorktree(pullRequest: WorktreePullRequest, background: boolean): void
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
}

/** `GitHubPullRequestsView.countLabel`: `100+` once the list holds the fetch limit. */
export function pullRequestCountLabel(count: number): string {
  return count >= PR_LIST_LIMIT ? `${PR_LIST_LIMIT}+` : String(count)
}

/** `pr-<n>`: fixed, so opening the same pull request twice names the same worktree. */
export function pullRequestWorktreeName(pullRequest: GitHubPullRequest): string {
  return `pr-${pullRequest.number}`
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
  const api = window.stewardx.remoteLists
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
    row: (pullRequest) => pullRequestRow(pullRequest, args.actions),
  }
}

function badge(text: string, modifier: string): HTMLElement {
  return h('span', { class: `remote-list-chip remote-list-chip--${modifier}` }, text)
}

function pullRequestRow(pullRequest: GitHubPullRequest, actions: PullRequestRowActions): HTMLElement {
  const pieces = [
    pullRequest.author === null ? null : h('span', { class: 'remote-list-row__author' }, pullRequest.author.login),
    pullRequest.isDraft ? badge('Draft', 'neutral') : null,
    pullRequest.reviewRequested ? badge('Review', 'review') : null,
  ].filter((piece) => piece !== null)
  return remoteListRow({
    testID: `github-pr-${pullRequest.number}`,
    tooltip: pullRequestTooltip(pullRequest),
    url: pullRequest.url,
    reference: `#${pullRequest.number}`,
    // The icon keeps its shape; only a draft dims it.
    stateClass: `codicon-git-pull-request remote-list-row__state--${pullRequest.isDraft ? 'draft' : 'open'}`,
    title: `#${pullRequest.number} ${pullRequest.title}`,
    secondLine: pieces.length === 0 ? null : h('div', { class: 'remote-list-row__labels' }, ...pieces),
    openURL: actions.openURL,
    copy: actions.copy,
    openInWorktree: (background) =>
      actions.openInWorktree({ number: pullRequest.number, worktreeName: pullRequestWorktreeName(pullRequest) }, background),
  })
}

/** The Pull Requests pane. The row decides whether it shows; this only builds the source for a workspace. */
export class PullRequestsPaneView implements View {
  private readonly shell: RemoteListPaneView<GitHubPullRequest>

  constructor(
    private readonly onWorktreeRefusal: (message: string) => void = () => undefined,
    cache?: RemoteListCache,
  ) {
    this.shell = new RemoteListPaneView<GitHubPullRequest>(cache)
  }

  get el(): HTMLElement {
    return this.shell.el
  }

  show(workspace: Workspace | null): void {
    if (workspace === null) {
      this.shell.show(null)
      return
    }
    const parentID = workspace.id
    this.shell.show(
      githubPullRequestsSource({
        workspaceID: workspace.id,
        root: workspace.path,
        remote: workspace.remoteCommand,
        filter: resolvedPullRequestsFilter(workspace),
        gh: resolvedGhCommand(workspace),
        actions: {
          openURL: (url) => window.stewardx.external.openURL(url),
          copy: copyToClipboard,
          openInWorktree: (pullRequest, background) => {
            void window.stewardx.worktrees
              .create(parentID, { kind: 'pullRequest', pullRequest }, '', background)
              .then((refusal) => {
                if (refusal !== null) this.onWorktreeRefusal(refusal)
              })
          },
        },
      }),
    )
  }

  dispose(): void {
    this.shell.dispose()
  }
}
