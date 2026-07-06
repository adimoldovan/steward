import Foundation

extension IssuesView {
    /// Describes an issue source for `IssuesView` (#96): the presentation that varies by service (GitHub
    /// issues #34 vs Fizzy cards #95) plus how to fetch. Building one of these is all a new issue manager
    /// needs — the view, model (`Issue`), and worktree action are source-agnostic.
    ///
    /// Construct via the `github` / `fizzy` factories rather than the memberwise initialiser, so the
    /// per-source copy lives in one place.
    struct Source {
        /// Header title (the pane's name) — "Issues" / "Cards". Also lower-cased for the refresh
        /// button's tooltip via `refreshNoun`.
        let title: String
        /// Header icon.
        let symbol: String
        /// Accessibility-identifier prefix for a row (`github-issue` / `fizzy-card`), suffixed with the
        /// issue number — preserved from the pre-unification views so any UI test keying off them still
        /// finds the rows.
        let accessibilityPrefix: String
        /// The "nothing open" state — a successful fetch that returned no items.
        let emptyState: EmptyState
        /// Title for the `.unavailable` state; its message is the reason the failed fetch carries.
        let unavailableTitle: String
        /// Symbol for the `.unavailable` state.
        let unavailableSymbol: String
        /// The "not configured" state (Fizzy with no board id set, #95), or nil for an always-configured
        /// source (GitHub). When non-nil *and* `fetch` is nil, the pane shows this prompt instead of
        /// fetching.
        let unconfiguredState: EmptyState?
        // (No "turned off" state: an off pane is hidden by `issuesAndPRsPane` (#66/#94), so this view
        // never has to render one.)
        /// Contributes to the view's `.task(id:)` so editing the board id, switching source, or a
        /// different workspace root refetches. Encodes the root path and (for Fizzy) the board id.
        let identity: String
        /// Runs the source's CLI and maps the result to `[Issue]`, or nil when the source isn't
        /// configured (Fizzy with no board) — then the view shows `unconfiguredState` and fetches nothing.
        let fetch: (() async -> IssuesResult)?

        /// Resolves the pane's "open in browser" URL for the header's convenience link (#63) — the repo's
        /// issues page for GitHub, the board's page for Fizzy — or nil when there's nothing to link (no
        /// git origin remote, or Fizzy with no board configured). Async because both come from a CLI;
        /// resolved once per source identity, independent of the issue fetch so the link shows even when
        /// the list is empty.
        let browseURL: (() async -> URL?)?

        /// Tooltip / accessibility label for the header's browse link ("Open issues on GitHub" / "Open
        /// board in Fizzy").
        let browseHelp: String

        /// Lower-cased pane name for the refresh button's tooltip ("Refresh issues" / "Refresh cards").
        var refreshNoun: String { title.lowercased() }

        /// A fixed message state for the pane's `ContentUnavailableView` (off / empty / unconfigured).
        struct EmptyState {
            let title: String
            let symbol: String
            let message: String
        }
    }
}

extension IssuesView.Source {
    /// GitHub issues (#34) for the repo `root` belongs to. Always configured — the repo is discovered
    /// from its git remote — so `fetch` is always present and `unconfiguredState` is nil. `gh` is the
    /// workspace's `resolvedGhCommand` (e.g. `ghe` for an enterprise instance); it's part of `identity`
    /// so changing it in settings refetches.
    static func github(root: URL, gh: String) -> Self {
        IssuesView.Source(
            title: "Issues",
            symbol: "smallcircle.filled.circle",
            accessibilityPrefix: "github-issue",
            emptyState: EmptyState(
                title: "No Open Issues",
                symbol: "checkmark.circle",
                message: "This repository has no open issues."
            ),
            unavailableTitle: "No GitHub Issues",
            unavailableSymbol: "exclamationmark.bubble",
            unconfiguredState: nil,
            identity: "github:\(root.path):\(gh)",
            fetch: { await GitHubIssuesReader.read(workspaceRoot: root, gh: gh) },
            browseURL: {
                await GitHubRemoteURL.repoURL(workspaceRoot: root)?.appendingPathComponent("issues")
            },
            browseHelp: "Open issues on GitHub"
        )
    }

    /// Fizzy board cards (#95). A nil/blank `boardID` means "not configured": `fetch` is nil and the pane
    /// shows the "configure a board" prompt instead of reading. The board id is part of `identity`, so
    /// editing it in settings refetches.
    static func fizzy(root: URL, boardID: String?) -> Self {
        // Collapse a blank id to nil so "not configured" is a single case: callers already pass
        // `Workspace.fizzyBoard` (blank-collapsed), but normalising here keeps the "nil/blank means
        // unconfigured" contract true regardless of caller, so a blank id can't fetch against `--board ""`.
        let boardID = boardID.flatMap {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0
        }
        return IssuesView.Source(
            title: "Cards",
            symbol: "rectangle.stack",
            accessibilityPrefix: "fizzy-card",
            emptyState: EmptyState(
                title: "No Open Cards",
                symbol: "checkmark.circle",
                message: "This Fizzy board has no open cards."
            ),
            unavailableTitle: "No Fizzy Cards",
            unavailableSymbol: "exclamationmark.bubble",
            unconfiguredState: EmptyState(
                title: "No Fizzy Board",
                symbol: "rectangle.stack.badge.plus",
                message: "Set a Fizzy board ID in the workspace settings to list its cards here."
            ),
            identity: "fizzy:\(root.path):\(boardID ?? "")",
            fetch: boardID.map { id in
                { await FizzyCardsReader.read(boardID: id, workspaceRoot: root) }
            },
            // Nil (no link) when unconfigured — same board id that gates `fetch` gates the board link.
            browseURL: boardID.map { id in
                { await FizzyBoardURL.read(boardID: id, workspaceRoot: root) }
            },
            browseHelp: "Open board in Fizzy"
        )
    }
}
