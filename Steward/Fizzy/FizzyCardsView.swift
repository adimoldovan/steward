import AppKit
import SwiftUI

/// The issues pane when a workspace's issue source is Fizzy (#95): the Fizzy counterpart to
/// `GitHubIssuesView`, shown in the same bottom-left slot of the middle column. Lists the open cards on
/// the workspace's configured Fizzy board (`Workspace.fizzyBoardID`), fetched via the `fizzy` CLI
/// (`FizzyCardsReader`). A single click on a row opens that card on app.fizzy.do.
///
/// Like the GitHub issues pane, cards live remotely rather than on the local filesystem — so this pane
/// does *not* refresh off the `FileSystemWatcher`. It loads once when it appears and otherwise refreshes
/// only when the user clicks its refresh button (which advances `refreshToken`).
struct FizzyCardsView: View {
    /// Workspace root. `fizzy` doesn't need it (it targets the board by id, carrying account auth of its
    /// own), but running from here honours a per-project `.fizzy.yaml` account context; the explicit
    /// `--board` still wins.
    let root: URL

    /// The configured Fizzy board id (`Workspace.fizzyBoard`, already trimmed/empty-collapsed), or nil
    /// when none is set. Nil shows a "configure a board" prompt and fetches nothing; a value is fetched.
    /// Part of the fetch `.task` id, so editing the board id in settings re-reads the new board.
    var boardID: String?

    /// Whether the issues pane is turned on for this workspace (#94). When false the pane doesn't fetch
    /// *at all* (the `.task` early-returns) and shows a "turned off" message instead of a list, with the
    /// refresh button hidden — matching `GitHubIssuesView`. Part of the fetch `.task` id, so turning the
    /// pane back on triggers a fresh read.
    var enabled: Bool = true

    /// The latest read. Starts as "not loaded" (tracked by `loaded`) so the first frame shows a spinner
    /// rather than a wrong empty state.
    @State private var result: FizzyCardsResult = .unavailable("")
    @State private var loaded = false

    /// Bumped by the refresh button to re-run the `.task` fetch. Also part of the `.task` id, so each
    /// click supersedes any in-flight read.
    @State private var refreshToken = 0

    /// Whether a fetch is currently running — drives the header's spinner and disables the refresh
    /// button so a double-click can't launch overlapping reads.
    @State private var isLoading = false

    /// Whether the pane should fetch: on, with a board configured. Both the `.task` gate and the header's
    /// spinner/refresh visibility key off this, so an off pane or an unconfigured board shows a message
    /// with no controls rather than a dead refresh button.
    private var canFetch: Bool { enabled && boardID != nil }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            // Fill the space beneath the header so it stays pinned at the top (same reason as
            // `GitHubIssuesView`: the empty `ContentUnavailableView` doesn't stretch on its own).
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: RefreshKey(rootPath: root.path, boardID: boardID, token: refreshToken, enabled: enabled)) {
            // Turned off, or no board configured (#95): fetch nothing. Both are part of the id, so
            // flipping the pane on or entering a board id re-runs this and fetches.
            guard enabled, let boardID else { return }
            isLoading = true
            // Reset the spinner on every exit, including the cancelled early-return below, so a
            // superseded read never leaves `isLoading` stuck true.
            defer { isLoading = false }
            let read = await FizzyCardsReader.read(boardID: boardID, workspaceRoot: root)
            guard !Task.isCancelled else { return }
            result = read
            loaded = true
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: "rectangle.stack")
                .foregroundStyle(.secondary)
            Text("Cards")
                .font(.callout.weight(.semibold))
            if canFetch, case .cards(let cards) = result, !cards.isEmpty {
                Text("\(cards.count)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            // Nothing to load or refresh while the pane is off or no board is set (#95), so hide the
            // spinner and refresh button entirely.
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
                .help("Refresh cards")
                .accessibilityLabel("Refresh cards")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
    }

    @ViewBuilder
    private var content: some View {
        if !enabled {
            // Turned off for this workspace (#94/#95): a message explaining the pane is off rather than a
            // list or a spinner. Shown beside an on Pull Requests pane when only issues are disabled.
            ContentUnavailableView(
                "Cards Off",
                systemImage: "rectangle.stack",
                description: Text("The issues pane is turned off for this workspace. Turn it back on in the workspace settings.")
            )
        } else if boardID == nil {
            // Source is Fizzy but no board id is set (#95): prompt to configure one rather than fetching.
            ContentUnavailableView(
                "No Fizzy Board",
                systemImage: "rectangle.stack.badge.plus",
                description: Text("Set a Fizzy board ID in the workspace settings to list its cards here.")
            )
        } else if !loaded {
            // The single frame(s) before the first read completes.
            Color.clear
        } else {
            switch result {
            case .cards(let cards) where cards.isEmpty:
                ContentUnavailableView(
                    "No Open Cards",
                    systemImage: "checkmark.circle",
                    description: Text("This Fizzy board has no open cards.")
                )
            case .cards(let cards):
                list(cards)
            case .unavailable(let message):
                ContentUnavailableView(
                    "No Fizzy Cards",
                    systemImage: "exclamationmark.bubble",
                    description: Text(message)
                )
            }
        }
    }

    private func list(_ cards: [FizzyCard]) -> some View {
        List(cards) { card in
            FizzyCardRow(card: card)
        }
        .listStyle(.sidebar)
    }

    /// Re-run the fetch — the refresh button's action. Advancing the token restarts the `.task`.
    private func refresh() {
        refreshToken += 1
    }

    /// Equatable key for `.task(id:)` so the read re-runs on a root-path, board-id, refresh-token, *or*
    /// enabled change (#95) — editing the board or flipping the pane back on refetches. `rootPath` is
    /// part of the key (mirroring `GitHubIssuesView`) because SwiftUI can reuse this view across a
    /// workspace switch and only update `root`: two workspaces sharing a board id but rooted at different
    /// paths must still refetch, since `root` selects the per-project `.fizzy.yaml` account context.
    private struct RefreshKey: Equatable {
        let rootPath: String
        let boardID: String?
        let token: Int
        let enabled: Bool
    }
}

/// One row in the Fizzy cards pane: a state dot, the card number and title. A single click opens the
/// card on app.fizzy.do. Deliberately simpler than `GitHubIssueRow` — Fizzy tags aren't decoded (#95),
/// and there's no "open in a new worktree" action for cards yet.
private struct FizzyCardRow: View {
    let card: FizzyCard

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            // Green open dot to match the GitHub issues pane's visual language; the reader filters out
            // closed cards, so this is green in practice.
            Image(systemName: "smallcircle.filled.circle")
                .foregroundStyle(Color.green)
                .font(.caption)
                .padding(.top, 2)
            Text("#\(card.number) \(card.title)")
                .lineLimit(2)
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture { NSWorkspace.shared.open(card.url) }
        .help("#\(card.number): \(card.title)")
        .accessibilityIdentifier("fizzy-card-\(card.number)")
    }
}
