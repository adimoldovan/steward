import AppKit
import SwiftUI

/// The GitHub issues pane (#34): the bottom half of the workspace's file-viewer column, below the
/// file viewer. Lists the open issues on the repo the workspace belongs to (#75), fetched via the
/// `gh` CLI (`GitHubIssuesReader`). A single click on a row opens that issue on github.com.
///
/// Unlike the changed-files pane (#28), issues live on GitHub, not the local filesystem — so this
/// pane does *not* refresh off the `FileSystemWatcher`. It loads once when it appears and otherwise
/// refreshes only when the user clicks its refresh button (which advances `refreshToken`).
struct GitHubIssuesView: View {
    /// Workspace root. Expect an already-`~`-expanded file URL (see `Workspace.expandedPath`). `gh`
    /// runs here and discovers the repo from its git remote.
    let root: URL

    /// Whether the issues pane is turned on for this workspace (#94). When false the pane doesn't fetch
    /// *at all* (the `.task` early-returns) and shows a "turned off" message instead of a list, with the
    /// refresh button hidden. Defaults to on so previews, tests, and existing call sites are unaffected.
    /// Part of the fetch `.task` id, so turning the pane back on triggers a fresh read.
    var enabled: Bool = true

    /// Right-click action to create a git worktree for an issue (#80), or nil to hide that context
    /// menu item — nil when the open workspace has no top-level git repo to branch from, or while the
    /// config is unparseable. Supplied from `WorkspaceListView` (which owns the store and selection);
    /// defaults to nil so previews and the file-browser UI tests don't have to wire it up.
    var onOpenInWorktree: ((GitHubIssue) -> Void)?

    /// The latest read. Starts as "not loaded" (tracked by `loaded`) so the first frame shows a
    /// spinner rather than a wrong empty state.
    @State private var result: GitHubIssuesResult = .unavailable("")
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
            let read = await GitHubIssuesReader.read(workspaceRoot: root)
            guard !Task.isCancelled else { return }
            result = read
            loaded = true
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: "smallcircle.filled.circle")
                .foregroundStyle(.secondary)
            Text("Issues")
                .font(.callout.weight(.semibold))
            if enabled, case .issues(let issues) = result, !issues.isEmpty {
                Text("\(issues.count)")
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
                .help("Refresh issues")
                .accessibilityLabel("Refresh issues")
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
            // list or a spinner. Shown beside an on Pull Requests pane when only issues are disabled.
            ContentUnavailableView(
                "Issues Off",
                systemImage: "smallcircle.filled.circle",
                description: Text("Issues are turned off for this workspace. Turn them back on in the workspace settings.")
            )
        } else if !loaded {
            // The single frame(s) before the first read completes.
            Color.clear
        } else {
            switch result {
            case .issues(let issues) where issues.isEmpty:
                ContentUnavailableView(
                    "No Open Issues",
                    systemImage: "checkmark.circle",
                    description: Text("This repository has no open issues.")
                )
            case .issues(let issues):
                list(issues)
            case .unavailable(let message):
                ContentUnavailableView(
                    "No GitHub Issues",
                    systemImage: "exclamationmark.bubble",
                    description: Text(message)
                )
            }
        }
    }

    private func list(_ issues: [GitHubIssue]) -> some View {
        List(issues) { issue in
            GitHubIssueRow(issue: issue, onOpenInWorktree: onOpenInWorktree)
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

/// One row in the issues pane: a state dot, the issue number and title, and any labels on a dimmed
/// second line. A single click opens the issue on github.com.
private struct GitHubIssueRow: View {
    let issue: GitHubIssue

    /// Right-click "open in a new worktree" action (#80), or nil to omit the context menu item.
    let onOpenInWorktree: ((GitHubIssue) -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            // The pane fetches only open issues (#75), so this is green in practice; the closed
            // rendering (purple checkmark) is a defensive fallback should a closed issue ever reach
            // here. Both use GitHub's own state colours.
            Image(systemName: issue.isOpen ? "smallcircle.filled.circle" : "checkmark.circle")
                .foregroundStyle(issue.isOpen ? Color.green : Color.purple)
                .font(.caption)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text("#\(issue.number) \(issue.title)")
                    .lineLimit(2)
                if !issue.labels.isEmpty {
                    // A single-line row of colour-tinted chips; a narrow pane clips the overflow
                    // rather than wrapping (the full set is in the row's `help` tooltip).
                    HStack(spacing: 4) {
                        ForEach(issue.labels) { label in
                            LabelChip(label: label)
                        }
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture { NSWorkspace.shared.open(issue.url) }
        .contextMenu {
            if let onOpenInWorktree {
                Button {
                    onOpenInWorktree(issue)
                } label: {
                    Label("Open in New Worktree", systemImage: "arrow.triangle.branch")
                }
            }
        }
        .help(helpText)
        .accessibilityIdentifier("github-issue-\(issue.number)")
    }

    /// The tooltip: the issue's number and title, plus its labels when it has any — so the full label
    /// set is reachable even when the chip row is clipped in a narrow pane.
    private var helpText: String {
        let heading = "#\(issue.number): \(issue.title)"
        guard !issue.labels.isEmpty else { return heading }
        return "\(heading)\n\(issue.labels.map(\.name).joined(separator: ", "))"
    }
}

/// A colour-tinted chip for one issue label, tinted by the label's GitHub colour (falling back to a
/// neutral tint when the colour is missing or malformed).
private struct LabelChip: View {
    let label: GitHubIssue.Label

    var body: some View {
        Text(label.name)
            .font(.caption2)
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule().fill(tint.opacity(0.22)))
            .overlay(Capsule().strokeBorder(tint.opacity(0.5)))
    }

    private var tint: Color {
        guard let rgb = label.rgb else { return .secondary }
        return Color(red: rgb.red, green: rgb.green, blue: rgb.blue)
    }
}
