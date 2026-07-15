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

    var body: some View {
        // The pane shell (header, load/empty/unavailable switch, list, refresh lifecycle) is shared with
        // the pull-requests pane via `RemoteListPane`; the `Source` supplies the per-service presentation
        // and fetch, and `IssueRow` the per-item row. Issues use a plain count badge (no truncation cap).
        RemoteListPane(
            presentation: RemoteListPane<Issue, IssueRow>.Presentation(
                symbol: source.symbol,
                title: source.title,
                identity: source.identity,
                refreshNoun: source.refreshNoun,
                browseHelp: source.browseHelp,
                unavailableTitle: source.unavailableTitle,
                unavailableSymbol: source.unavailableSymbol,
                emptyState: source.emptyState,
                unconfiguredState: source.unconfiguredState,
                countLabel: { "\($0)" }
            ),
            fetch: source.fetch.map { fetch in
                { await Self.mapResult(fetch()) }
            },
            browseURL: source.browseURL,
            row: { issue in
                IssueRow(
                    issue: issue,
                    accessibilityPrefix: source.accessibilityPrefix,
                    reference: source.reference(for: issue),
                    onOpenInWorktree: onOpenInWorktree
                )
            }
        )
    }

    /// Map the source-agnostic `IssuesResult` (what the readers return) into the pane's generic result.
    private static func mapResult(_ result: IssuesResult) -> RemoteListResult<Issue> {
        switch result {
        case .issues(let issues): .items(issues)
        case .unavailable(let message): .unavailable(message)
        }
    }
}

/// One row in the issues pane: a state dot, the issue number and title, and any labels on a dimmed
/// second line. A single click opens the issue in the browser; right-click offers that same open plus
/// copying the issue's URL or id (f-180), and "open in a new worktree" (#80, #96) when it's available.
private struct IssueRow: View {
    let issue: Issue

    /// Accessibility-identifier prefix from the source (`github-issue` / `fizzy-card`), suffixed with the
    /// issue number.
    let accessibilityPrefix: String

    /// The source's reference for this issue (`#34` / `f-113`) — what "Copy ID" copies (f-180).
    let reference: String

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
            // "Open in Browser" duplicates the row's single-click, which is otherwise undiscoverable —
            // nothing on the row names it (f-180).
            Button {
                ExternalApps.openWebURL(issue.url)
            } label: {
                Label("Open in Browser", systemImage: "safari")
            }
            Divider()
            Button {
                Clipboard.write(issue.url.absoluteString)
            } label: {
                Label("Copy URL", systemImage: "link")
            }
            Button {
                Clipboard.write(reference)
            } label: {
                Label("Copy ID", systemImage: "number")
            }
            if let onOpenInWorktree {
                Divider()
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
