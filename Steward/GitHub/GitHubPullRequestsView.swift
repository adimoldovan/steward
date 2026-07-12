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

    /// Right-click action to create a git worktree that checks out a PR (#82), or nil to hide that
    /// context menu item — nil when the open workspace has no top-level git repo to branch from, or
    /// while the config is unparseable. Supplied from `WorkspaceListView` (which owns the store and
    /// selection); defaults to nil so previews and the file-browser UI tests don't have to wire it up.
    var onOpenInWorktree: ((GitHubPullRequest) -> Void)?

    /// The latest read. Starts as "not loaded" (tracked by `loaded`) so the first frame shows a
    /// spinner rather than a wrong empty state.
    @State private var result: GitHubPullRequestsResult = .unavailable("")
    @State private var loaded = false

    /// Bumped by the refresh button to re-run the `.task` fetch. Also part of the `.task` id, so each
    /// click supersedes any in-flight read.
    @State private var refreshToken = 0

    /// Whether a fetch is currently running — drives the header's spinner and disables the refresh
    /// button so a double-click can't launch overlapping reads.
    @State private var isLoading = false

    /// The resolved repo pull-requests URL for the header's "open in browser" link (#63), or nil while
    /// it's still resolving or when there's no git origin remote to derive it from. Resolved separately
    /// from the PR fetch, so the link appears even when the pane lists no PRs.
    @State private var browseURL: URL?

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            // Force the body region to fill the space beneath the header so the header stays pinned at
            // the top. The pane host (`SplitView`, `sizingOptions = []`) gives the root its full bounds,
            // but the empty `ContentUnavailableView` doesn't stretch on its own, so without this the
            // whole stack shrinks to fit and the header floats off the top.
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: RefreshKey(rootPath: root.path, filter: filter, gh: gh, token: refreshToken)) {
            isLoading = true
            // Reset the spinner on every exit, including the cancelled early-return below, so a
            // superseded read never leaves `isLoading` stuck true.
            defer { isLoading = false }
            let read = await GitHubPullRequestsReader.read(workspaceRoot: root, filter: filter, gh: gh)
            guard !Task.isCancelled else { return }
            result = read
            loaded = true
        }
        // Resolve the header's browse URL separately from the fetch (keyed on the path, not the refresh
        // token), so a refresh click doesn't re-run the git call for it.
        .task(id: root.path) {
            let url = await GitHubRemoteURL.repoURL(workspaceRoot: root)?.appendingPathComponent("pulls")
            // Guard a superseded resolve, mirroring the fetch task — the git runner resumes even after
            // cancellation, so a stale write could otherwise clobber the current URL.
            guard !Task.isCancelled else { return }
            browseURL = url
        }
        // Refetch when the app returns to the foreground (f-184), throttled — a PR opened, merged, or
        // reviewed while away shows up without a manual refresh. Bumping the token supersedes any
        // in-flight read, exactly like the refresh button.
        .refreshOnActivation { refreshToken += 1 }
    }

    /// The header badge count, collapsed to "\(limit)+" once it reaches the reader's per-query `--limit`
    /// ceiling (f-184): at that point the list is truncated, so an exact figure would read as precise
    /// when it isn't.
    static func countLabel(_ count: Int) -> String {
        count >= GitHubPullRequestsReader.listLimit
            ? "\(GitHubPullRequestsReader.listLimit)+"
            : "\(count)"
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.branch")
                .foregroundStyle(.secondary)
            Text("Pull Requests")
                .font(.callout.weight(.semibold))
            if case .pullRequests(let prs) = result, !prs.isEmpty {
                Text(Self.countLabel(prs.count))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            // Convenience link to the repo's pull-requests page in a browser (#63), left of the refresh
            // button. Shown once resolved; absent when there's no origin remote to derive it from.
            if let browseURL {
                Button {
                    ExternalApps.openWebURL(browseURL)
                } label: {
                    Image(systemName: "arrow.up.forward.app")
                }
                .buttonStyle(.borderless)
                .help("Open pull requests on GitHub")
                .accessibilityLabel("Open pull requests on GitHub")
            }
            if isLoading {
                ProgressView()
                    .controlSize(.small)
            }
            Button(action: refresh) {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.borderless)
            .disabled(isLoading)
            .help("Refresh pull requests")
            .accessibilityLabel("Refresh pull requests")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
    }

    @ViewBuilder
    private var content: some View {
        if !loaded {
            // The single frame(s) before the first read completes.
            Color.clear
        } else {
            switch result {
            case .pullRequests(let prs) where prs.isEmpty:
                ContentUnavailableView(
                    "No Pull Requests",
                    systemImage: "checkmark.circle",
                    description: Text(emptyDescription)
                )
            case .pullRequests(let prs):
                list(prs)
            case .unavailable(let message):
                // A distinct title from the genuine-empty case above, so an auth/loading failure reads
                // as a problem to fix rather than "this repo has no PRs" (mirrors the issues pane).
                ContentUnavailableView(
                    "Pull Requests Unavailable",
                    systemImage: "exclamationmark.bubble",
                    description: Text(message)
                )
            }
        }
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

    private func list(_ prs: [GitHubPullRequest]) -> some View {
        List(prs) { pr in
            GitHubPullRequestRow(pullRequest: pr, onOpenInWorktree: onOpenInWorktree)
        }
        .listStyle(.sidebar)
    }

    /// Re-run the fetch — the refresh button's action. Advancing the token restarts the `.task`.
    private func refresh() {
        refreshToken += 1
    }

    /// Equatable key for `.task(id:)` so the read re-runs on a path, filter, or refresh-token change. The
    /// filter is part of it because the settings sheet can flip All↔Mine in place (#99) without rebuilding
    /// this view — without it the pane would keep showing the previous filter's PRs until a manual refresh.
    private struct RefreshKey: Equatable {
        let rootPath: String
        let filter: PullRequestFilter
        let gh: String
        let token: Int
    }
}

/// One row in the pull-requests pane: a state icon, the PR number and title, and a dimmed second line
/// with the author and any badges (draft, review-requested). A single click opens the PR on github.com.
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
            if let onOpenInWorktree {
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
