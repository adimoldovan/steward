import SwiftUI

/// The workspace's issues pane (#34, #95, #96): a single view that lists the open issues from whatever
/// service backs the workspace's issue source. GitHub issues and Fizzy cards both flow through here as
/// `[Issue]`, with the per-source presentation and fetch supplied by an `IssuesView.Source`. Every row
/// offers the same "open in a new worktree" context menu (#80, #96), so an issue behaves identically
/// regardless of source — a new issue manager plugs in as one more `Source` factory.
///
/// Issues live remotely, not on the local filesystem, so this pane does *not* refresh off the
/// `FileSystemWatcher`: it loads once when it appears and otherwise only when the user clicks its refresh
/// button (which advances `refreshToken`).
struct IssuesView: View {
    /// The source: presentation strings/symbols plus how to fetch (#96). Built by `WorkspaceView` from
    /// the workspace's `IssueSource` (`.github(root:)` / `.fizzy(root:boardID:)`).
    let source: Source

    /// Right-click "open in a new worktree" action (#80, #96), or nil to hide that context-menu item —
    /// nil when the workspace has no top-level git repo to branch from, or while the config is
    /// unparseable. Supplied from `WorkspaceListView`; defaults to nil so previews and the file-browser
    /// UI tests don't have to wire it up.
    var onOpenInWorktree: ((Issue) -> Void)?

    /// The latest read. Starts as "not loaded" (tracked by `loaded`) so the first frame shows a spinner
    /// rather than a wrong empty state.
    @State private var result: IssuesResult = .unavailable("")
    @State private var loaded = false

    /// Bumped by the refresh button to re-run the `.task` fetch. Also part of the `.task` id, so each
    /// click supersedes any in-flight read.
    @State private var refreshToken = 0

    /// Whether a fetch is currently running — drives the header's spinner and disables the refresh
    /// button so a double-click can't launch overlapping reads.
    @State private var isLoading = false

    /// The resolved "open in browser" URL for the header link (#63), or nil while it's still resolving
    /// or when the source has none (no git origin remote, Fizzy with no board). Resolved once per source
    /// identity, separate from the issue fetch, so the link appears even when the list is empty.
    @State private var browseURL: URL?

    /// Whether the pane should fetch: configured, i.e. a `fetch` is present — GitHub always, Fizzy only
    /// with a board id set. Both the `.task` gate and the header's spinner/refresh visibility key off this,
    /// so an unconfigured board shows a message with no dead refresh button. (The pane is only built at all
    /// when its workspace toggle is on, #66/#94, so "turned off" never reaches this view.)
    private var canFetch: Bool { source.fetch != nil }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            // Fill the space beneath the header so it stays pinned at the top (the empty
            // `ContentUnavailableView` doesn't stretch on its own).
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: RefreshKey(identity: source.identity, token: refreshToken)) {
            // Not configured (#95, Fizzy with no board): fetch nothing. The identity is part of the id, so
            // entering a board id re-runs this and fetches.
            guard let fetch = source.fetch else { return }
            isLoading = true
            // Reset the spinner on every exit, including the cancelled early-return below, so a
            // superseded read never leaves `isLoading` stuck true.
            defer { isLoading = false }
            let read = await fetch()
            guard !Task.isCancelled else { return }
            result = read
            loaded = true
        }
        // Resolve the header's browse URL separately from the fetch (keyed on identity, not the refresh
        // token), so it's resolved once per source and a refresh click doesn't re-run the CLI for it.
        .task(id: source.identity) {
            let url = await source.browseURL?()
            // The CLI runners resume even after cancellation (see the fetch task above), so guard against
            // a superseded resolve — an in-place source change (e.g. editing the Fizzy board id) — writing
            // the old source's URL over the new one's.
            guard !Task.isCancelled else { return }
            browseURL = url
        }
        // Refetch when the app returns to the foreground (f-184), throttled — an issue opened or closed
        // while away shows up without a manual refresh. Bumping the token supersedes any in-flight read,
        // exactly like the refresh button.
        .refreshOnActivation { refreshToken += 1 }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: source.symbol)
                .foregroundStyle(.secondary)
            Text(source.title)
                .font(.callout.weight(.semibold))
            if canFetch, case .issues(let issues) = result, !issues.isEmpty {
                Text("\(issues.count)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            // Convenience link to the source in a browser (#63): the repo's issues page / the Fizzy
            // board. Shown once resolved, left of the refresh button; absent when there's nothing to link.
            if let browseURL {
                Button {
                    ExternalApps.openWebURL(browseURL)
                } label: {
                    Image(systemName: "arrow.up.forward.app")
                }
                .buttonStyle(.borderless)
                .help(source.browseHelp)
                .accessibilityLabel(source.browseHelp)
            }
            // Nothing to load or refresh while the source is unconfigured (Fizzy with no board), so hide
            // the spinner and refresh button entirely.
            if canFetch {
                if isLoading {
                    ProgressView()
                        .controlSize(.small)
                }
                Button(action: refresh) {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(isLoading)
                .help("Refresh \(source.refreshNoun)")
                .accessibilityLabel("Refresh \(source.refreshNoun)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
    }

    @ViewBuilder
    private var content: some View {
        if let unconfigured = source.unconfiguredState, source.fetch == nil {
            // Configured source but nothing to point at (Fizzy with no board id, #95): prompt to
            // configure one rather than fetching.
            emptyState(unconfigured)
        } else if !loaded {
            // The single frame(s) before the first read completes.
            Color.clear
        } else {
            switch result {
            case .issues(let issues) where issues.isEmpty:
                emptyState(source.emptyState)
            case .issues(let issues):
                list(issues)
            case .unavailable(let message):
                ContentUnavailableView(
                    source.unavailableTitle,
                    systemImage: source.unavailableSymbol,
                    description: Text(message)
                )
            }
        }
    }

    private func emptyState(_ state: Source.EmptyState) -> some View {
        ContentUnavailableView(
            state.title,
            systemImage: state.symbol,
            description: Text(state.message)
        )
    }

    private func list(_ issues: [Issue]) -> some View {
        List(issues) { issue in
            IssueRow(
                issue: issue,
                accessibilityPrefix: source.accessibilityPrefix,
                onOpenInWorktree: onOpenInWorktree
            )
        }
        .listStyle(.sidebar)
    }

    /// Re-run the fetch — the refresh button's action. Advancing the token restarts the `.task`.
    private func refresh() {
        refreshToken += 1
    }

    /// Equatable key for `.task(id:)` so the read re-runs on a source-identity (root path, board id, or
    /// which service — all baked into `Source.identity`) or refresh-token change. Editing the board or
    /// switching source refetches.
    private struct RefreshKey: Equatable {
        let identity: String
        let token: Int
    }
}

/// One row in the issues pane: a state dot, the issue number and title, and any labels on a dimmed
/// second line. A single click opens the issue in the browser; right-click offers "open in a new
/// worktree" (#80, #96) when the action is available.
private struct IssueRow: View {
    let issue: Issue

    /// Accessibility-identifier prefix from the source (`github-issue` / `fizzy-card`), suffixed with the
    /// issue number.
    let accessibilityPrefix: String

    /// Right-click "open in a new worktree" action (#80, #96), or nil to omit the context-menu item.
    let onOpenInWorktree: ((Issue) -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            // The panes fetch only open issues/cards, so this is green in practice; the closed rendering
            // (purple checkmark) is a defensive fallback should a closed item ever reach here.
            Image(systemName: issue.isOpen ? "smallcircle.filled.circle" : "checkmark.circle")
                .foregroundStyle(issue.isOpen ? Color.green : Color.purple)
                .font(.caption)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text("#\(issue.number) \(issue.title)")
                    .lineLimit(2)
                if !issue.labels.isEmpty {
                    // A single-line row of colour-tinted chips; a narrow pane clips the overflow rather
                    // than wrapping (the full set is in the row's `help` tooltip).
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
        .onTapGesture { ExternalApps.openWebURL(issue.url) }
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
        .accessibilityIdentifier("\(accessibilityPrefix)-\(issue.number)")
    }

    /// The tooltip: the issue's number and title, plus its labels when it has any — so the full label set
    /// is reachable even when the chip row is clipped in a narrow pane.
    private var helpText: String {
        let heading = "#\(issue.number): \(issue.title)"
        guard !issue.labels.isEmpty else { return heading }
        return "\(heading)\n\(issue.labels.map(\.name).joined(separator: ", "))"
    }
}

/// A colour-tinted chip for one issue label, tinted by the label's colour (falling back to a neutral
/// tint when the colour is missing or malformed).
private struct LabelChip: View {
    let label: Issue.Label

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
