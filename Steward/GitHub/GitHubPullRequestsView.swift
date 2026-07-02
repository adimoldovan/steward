import AppKit
import SwiftUI

/// The GitHub pull-requests pane (#76): the right half of the workspace's bottom row, beside the
/// issues pane. Lists the open PRs on the workspace's repo that I'm involved in — created by me,
/// assigned to me, mentioned, or asked to review — fetched via the `gh` CLI
/// (`GitHubPullRequestsReader`). A single click on a row opens that PR on github.com.
///
/// Like the issues pane (#34), PRs live on GitHub, not the local filesystem — so this pane does *not*
/// refresh off the `FileSystemWatcher`. It loads once when it appears and otherwise refreshes only
/// when the user clicks its refresh button (which advances `refreshToken`).
struct GitHubPullRequestsView: View {
    /// Workspace root. Expect an already-`~`-expanded file URL (see `Workspace.expandedPath`). `gh`
    /// runs here and discovers the repo from its git remote.
    let root: URL

    /// Whether the pull-requests pane is turned on for this workspace (#94). When false the pane doesn't
    /// fetch *at all* (the `.task` early-returns) and shows a "turned off" message instead of a list,
    /// with the refresh button hidden. Defaults to on so previews, tests, and existing call sites are
    /// unaffected. Part of the fetch `.task` id, so turning the pane back on triggers a fresh read.
    var enabled: Bool = true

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
        .task(id: RefreshKey(rootPath: root.path, token: refreshToken, enabled: enabled)) {
            // Turned off (#94): fetch nothing at all. The `enabled` flag is part of the id, so flipping
            // the pane back on re-runs this and fetches.
            guard enabled else { return }
            isLoading = true
            // Reset the spinner on every exit, including the cancelled early-return below, so a
            // superseded read never leaves `isLoading` stuck true.
            defer { isLoading = false }
            let read = await GitHubPullRequestsReader.read(workspaceRoot: root)
            guard !Task.isCancelled else { return }
            result = read
            loaded = true
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.branch")
                .foregroundStyle(.secondary)
            Text("Pull Requests")
                .font(.callout.weight(.semibold))
            if enabled, case .pullRequests(let prs) = result, !prs.isEmpty {
                Text("\(prs.count)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            // Nothing to load or refresh while the pane is turned off (#94), so hide the spinner and
            // refresh button entirely.
            if enabled {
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
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
    }

    @ViewBuilder
    private var content: some View {
        if !enabled {
            // Turned off for this workspace (#94): a message explaining the pane is off rather than a
            // list or a spinner. Shown beside an on Issues pane when only PRs are disabled.
            ContentUnavailableView(
                "Pull Requests Off",
                systemImage: "arrow.triangle.branch",
                description: Text("Pull requests are turned off for this workspace. Turn them back on in the workspace settings.")
            )
        } else if !loaded {
            // The single frame(s) before the first read completes.
            Color.clear
        } else {
            switch result {
            case .pullRequests(let prs) where prs.isEmpty:
                ContentUnavailableView(
                    "No Pull Requests",
                    systemImage: "checkmark.circle",
                    description: Text("You're not involved in any open pull requests on this repository.")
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

    /// Equatable key for `.task(id:)` so the read re-runs on a path, refresh-token, *or* enabled change
    /// (#94) — flipping the pane back on refetches.
    private struct RefreshKey: Equatable {
        let rootPath: String
        let token: Int
        let enabled: Bool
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
        .onTapGesture { NSWorkspace.shared.open(pullRequest.url) }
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

/// A small colour-tinted capsule marking a PR's state — "Draft" or "Review". Mirrors the issues
/// pane's `LabelChip`, but with a fixed tint rather than a per-item GitHub colour.
private struct PullRequestBadge: View {
    let text: String
    let tint: Color

    var body: some View {
        Text(text)
            .font(.caption2)
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule().fill(tint.opacity(0.22)))
            .overlay(Capsule().strokeBorder(tint.opacity(0.5)))
    }
}
