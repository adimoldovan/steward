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
        /// Prefix for the row's "Copy ID" text (f-180), suffixed with the issue number to form the
        /// reference a person pastes into an agent prompt: `#` → `#34` for GitHub (its own convention,
        /// which `gh` and github.com both resolve), `f-` → `f-113` for Fizzy.
        let idPrefix: String
        /// The "nothing open" state — a successful fetch that returned no items.
        let emptyState: RemoteListMessage
        /// Title for the `.unavailable` state; its message is the reason the failed fetch carries.
        let unavailableTitle: String
        /// Symbol for the `.unavailable` state.
        let unavailableSymbol: String
        /// The "not configured" state (Fizzy with no board id set, #95), or nil for an always-configured
        /// source (GitHub). When non-nil *and* `fetch` is nil, the pane shows this prompt instead of
        /// fetching.
        let unconfiguredState: RemoteListMessage?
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

        /// The "Copy ID" text for `issue` — `idPrefix` + the number (f-180). Pure, so the per-source
        /// reference format is unit-testable without a view.
        func reference(for issue: Issue) -> String { "\(idPrefix)\(issue.number)" }
    }
}

extension IssuesView.Source {
    /// GitHub issues (#34) for the repo `root` belongs to. Always configured — the repo is discovered
    /// from its git remote — so `fetch` is always present and `unconfiguredState` is nil. `gh` is the
    /// workspace's `resolvedGhCommand` (e.g. `ghe` for an enterprise instance) and `remote` its remote
    /// prefix, which runs `gh` inside the VM (f-243); both are part of `identity` so changing either in
    /// settings refetches.
    static func github(root: URL, gh: String, remote: String?) -> Self {
        IssuesView.Source(
            title: "Issues",
            symbol: "smallcircle.filled.circle",
            accessibilityPrefix: "github-issue",
            idPrefix: "#",
            emptyState: RemoteListMessage(
                title: "No Open Issues",
                symbol: "checkmark.circle",
                message: "This repository has no open issues."
            ),
            unavailableTitle: "Issues Unavailable",
            unavailableSymbol: "exclamationmark.bubble",
            unconfiguredState: nil,
            identity: "github:\(root.path):\(gh):\(remote ?? "")",
            fetch: { await GitHubIssuesReader.read(workspaceRoot: root, gh: gh, remote: remote) },
            browseURL: {
                await GitHubRemoteURL.repoURL(workspaceRoot: root)?.appendingPathComponent("issues")
            },
            browseHelp: "Open issues on GitHub"
        )
    }

    /// Fizzy board cards (#95). A nil/blank `boardID` means "not configured": `fetch` is nil and the pane
    /// shows the "configure a board" prompt instead of reading. The board id and `remote` (which runs
    /// `fizzy` inside the workspace's VM, f-243) are part of `identity`, so editing either in settings
    /// refetches.
    static func fizzy(root: URL, boardID: String?, remote: String?) -> Self {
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
            idPrefix: "f-",
            emptyState: RemoteListMessage(
                title: "No Open Cards",
                symbol: "checkmark.circle",
                message: "This Fizzy board has no open cards."
            ),
            unavailableTitle: "Cards Unavailable",
            unavailableSymbol: "exclamationmark.bubble",
            unconfiguredState: RemoteListMessage(
                title: "No Fizzy Board",
                symbol: "rectangle.stack.badge.plus",
                message: "Set a Fizzy board ID in the workspace settings to list its cards here."
            ),
            identity: "fizzy:\(root.path):\(boardID ?? ""):\(remote ?? "")",
            fetch: boardID.map { id in
                { await FizzyCardsReader.read(boardID: id, workspaceRoot: root, remote: remote) }
            },
            // Nil (no link) when unconfigured — same board id that gates `fetch` gates the board link.
            browseURL: boardID.map { id in
                { await FizzyBoardURL.read(boardID: id, workspaceRoot: root, remote: remote) }
            },
            browseHelp: "Open board in Fizzy"
        )
    }
}
