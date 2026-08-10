import SwiftUI

/// The GitHub pull-requests pane (#76): the right half of the workspace's bottom row, beside the
/// issues pane. Lists the workspace repo's open PRs — either all of them or only the ones I'm involved
/// in (created by me, assigned, mentioned, or asked to review), per the workspace's `filter` (#99) —
/// fetched via the `gh` CLI (`GitHubPullRequestsReader`). A single click on a row opens that PR on
/// github.com.
///
/// Like the issues pane (#34), PRs live on GitHub, not the local filesystem — so this pane does *not*
/// refresh off the `FileSystemWatcher`. It loads once when it appears and otherwise refreshes only
/// when the user clicks its refresh button (which advances `refreshToken`).
struct GitHubPullRequestsView: View {
    /// Workspace root. Expect an already-`~`-expanded file URL (see `Workspace.expandedPath`). `gh`
    /// runs here and discovers the repo from its git remote.
    let root: URL

    /// Which PRs to list (#99): `.all` (every open PR on the repo) or `.mine` (only ones I'm involved
    /// in). Passed to the reader to pick the query and to the empty state to word it correctly. Never
    /// `.noPullRequests` — this view isn't built when the filter is none.
    let filter: PullRequestFilter

    /// The CLI run in place of `gh` for this workspace — the `resolvedGhCommand` (e.g. `ghe` for an
    /// enterprise instance). Part of the fetch's `RefreshKey`, so editing it in settings refetches.
    let gh: String

    /// The workspace's remote prefix, or nil when it's local. Non-nil runs `gh` inside the VM, against
    /// that machine's GitHub account (f-243). Part of the fetch's `RefreshKey` like `gh`.
    let remote: String?

    /// Right-click action to create a git worktree that checks out a PR (#82), or nil to hide that
    /// context menu item — nil when the open workspace has no top-level git repo to branch from, or
    /// while the config is unparseable. Supplied from `WorkspaceListView` (which owns the store and
    /// selection); defaults to nil so previews and the file-browser UI tests don't have to wire it up.
    var onOpenInWorktree: ((GitHubPullRequest) -> Void)?

    var body: some View {
        // The pane shell (header, load/empty/unavailable switch, list, refresh lifecycle) is shared with
        // the issues pane via `RemoteListPane`. PRs are always configured (fetch is never nil) and, unlike
        // issues, cap the count badge at the reader's `--limit` via `countLabel`. The identity carries the
        // filter so the settings sheet flipping All↔Mine in place (#99) refetches without rebuilding this
        // view; without it the pane would keep the previous filter's PRs until a manual refresh.
        RemoteListPane(
            presentation: RemoteListPane<GitHubPullRequest, GitHubPullRequestRow>.Presentation(
                symbol: "arrow.triangle.branch",
                title: "Pull Requests",
                identity: "\(root.path)|\(gh)|\(remote ?? "")|\(filter)",
                refreshNoun: "pull requests",
                browseHelp: "Open pull requests on GitHub",
                // A distinct title from the genuine-empty case, so an auth/loading failure reads as a
                // problem to fix rather than "this repo has no PRs" (mirrors the issues pane).
                unavailableTitle: "Pull Requests Unavailable",
                unavailableSymbol: "exclamationmark.bubble",
                emptyState: RemoteListMessage(
                    title: "No Pull Requests",
                    symbol: "checkmark.circle",
                    message: emptyDescription
                ),
                unconfiguredState: nil,
                countLabel: Self.countLabel
            ),
            fetch: {
                await Self.mapResult(
                    GitHubPullRequestsReader.read(
                        workspaceRoot: root, filter: filter, gh: gh, remote: remote))
            },
            browseURL: {
                await GitHubRemoteURL.repoURL(workspaceRoot: root)?.appendingPathComponent("pulls")
            },
            row: { pr in
                GitHubPullRequestRow(pullRequest: pr, onOpenInWorktree: onOpenInWorktree)
            }
        )
    }

    /// The header badge count, collapsed to "\(limit)+" once it reaches the reader's per-query `--limit`
    /// ceiling (f-184): at that point the list is truncated, so an exact figure would read as precise
    /// when it isn't.
    static func countLabel(_ count: Int) -> String {
        count >= GitHubPullRequestsReader.listLimit
            ? "\(GitHubPullRequestsReader.listLimit)+"
            : "\(count)"
    }

    /// The genuine-empty state's copy, worded for the active filter (#99): "involved in" reads wrong when
    /// the pane is listing *all* PRs, so `.all` gets a repo-wide phrasing instead.
    private var emptyDescription: String {
        switch filter {
        case .all:
            return "This repository has no open pull requests."
        case .mine, .noPullRequests:
            return "You're not involved in any open pull requests on this repository."
        }
    }

    /// Map the reader's `GitHubPullRequestsResult` into the pane's generic result.
    private static func mapResult(_ result: GitHubPullRequestsResult) -> RemoteListResult<GitHubPullRequest> {
        switch result {
        case .pullRequests(let prs): .items(prs)
        case .unavailable(let message): .unavailable(message)
        }
    }
}

/// One row in the pull-requests pane: a state icon, the PR number and title, and a dimmed second line
/// with the author and any badges (draft, review-requested). A single click opens the PR on github.com;
/// right-click offers that same open plus copying the PR's URL or id (f-180), and "open in a new
/// worktree" (#82) when it's available.
private struct GitHubPullRequestRow: View {
    let pullRequest: GitHubPullRequest

    /// Right-click "open in a new worktree" action (#82), or nil to omit the context menu item.
    let onOpenInWorktree: ((GitHubPullRequest) -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            // Green for a live PR, dimmed for a draft — matching how GitHub distinguishes them.
            Image(systemName: "arrow.triangle.branch")
                .foregroundStyle(pullRequest.isDraft ? Color.secondary : Color.green)
                .font(.caption)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text("#\(pullRequest.number) \(pullRequest.title)")
                    .lineLimit(2)
                HStack(spacing: 4) {
                    if let login = pullRequest.author?.login {
                        Text(login)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if pullRequest.isDraft {
                        PullRequestBadge(text: "Draft", tint: .secondary)
                    }
                    if pullRequest.reviewRequested {
                        PullRequestBadge(text: "Review", tint: .orange)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture { ExternalApps.openWebURL(pullRequest.url) }
        .contextMenu {
            // "Open in Browser" duplicates the row's single-click, which is otherwise undiscoverable —
            // nothing on the row names it (f-180).
            Button {
                ExternalApps.openWebURL(pullRequest.url)
            } label: {
                Label("Open in Browser", systemImage: "safari")
            }
            Divider()
            Button {
                Clipboard.write(pullRequest.url.absoluteString)
            } label: {
                Label("Copy URL", systemImage: "link")
            }
            Button {
                Clipboard.write(pullRequest.reference)
            } label: {
                Label("Copy ID", systemImage: "number")
            }
            if let onOpenInWorktree {
                Divider()
                Button {
                    onOpenInWorktree(pullRequest)
                } label: {
                    Label("Open in New Worktree", systemImage: "arrow.triangle.branch")
                }
            }
        }
        .help(helpText)
        .accessibilityIdentifier("github-pr-\(pullRequest.number)")
    }

    /// The tooltip: the PR's number and title, plus its author and any "review requested" note — so
    /// the context is reachable even when the second line is clipped in a narrow pane.
    private var helpText: String {
        var text = "#\(pullRequest.number): \(pullRequest.title)"
        if let login = pullRequest.author?.login {
            text += "\nby \(login)"
        }
        if pullRequest.reviewRequested {
            text += "\nReview requested"
        }
        return text
    }
}
