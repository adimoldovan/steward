import SwiftUI

/// The outcome of a `RemoteListPane` fetch: the items the source returned (possibly empty), or a
/// human-readable reason it has none to show. Generic over the item type so both the issues pane
/// (`Issue`) and the pull-requests pane (`GitHubPullRequest`) share one shell.
enum RemoteListResult<Item> {
    case items([Item])
    case unavailable(String)
}

/// A fixed message state for a `RemoteListPane`'s `ContentUnavailableView` (nothing open, or the source
/// isn't configured): a title, an SF Symbol, and body copy.
struct RemoteListMessage: Equatable {
    let title: String
    let symbol: String
    let message: String
}

/// The shared shell for the workspace's bottom-row "list of remote things" panes: the issues pane (#34,
/// #95, #96) and the pull-requests pane (#76). Both list items that live on a remote service (GitHub /
/// Fizzy), not the local filesystem, so neither refreshes off the `FileSystemWatcher`: the pane loads once
/// when it appears, refreshes on the header button (which advances `refreshToken`), and refetches when the
/// app returns to the foreground (f-184).
///
/// Everything that used to be copy-pasted between the two views lives here once — the header (icon, title,
/// count badge, browse link, spinner, refresh button), the load/empty/unavailable content switch, the
/// sidebar list, and the two `.task`s (fetch keyed on `presentation.identity` + `refreshToken`; browse URL
/// keyed on identity). What differs stays injected: the `presentation` strings/symbols, the `fetch` and
/// `browseURL` closures, and the `row` builder for the item type.
struct RemoteListPane<Item: Identifiable, Row: View>: View {
    /// The per-source presentation the shell can't infer: header icon/title, the `.task(id:)` identity,
    /// the empty/unconfigured/unavailable states, and how to word the count badge.
    struct Presentation {
        /// Header icon.
        let symbol: String
        /// Header title (the pane's name) — "Issues" / "Cards" / "Pull Requests".
        let title: String
        /// Contributes to the fetch and browse `.task(id:)`s so a root/source/filter/board change (and the
        /// refresh token, for fetch) re-runs them. Encodes whatever identifies the source.
        let identity: String
        /// Lower-cased pane noun for the refresh button's tooltip ("issues" / "cards" / "pull requests").
        let refreshNoun: String
        /// Tooltip / accessibility label for the header's browse link.
        let browseHelp: String
        /// Title for the `.unavailable` state; its message is the reason the failed fetch carries.
        let unavailableTitle: String
        /// Symbol for the `.unavailable` state.
        let unavailableSymbol: String
        /// The "nothing open" state — a successful fetch that returned no items.
        let emptyState: RemoteListMessage
        /// The "not configured" state (Fizzy with no board id, #95), or nil for an always-configured
        /// source. Shown, instead of fetching, when non-nil *and* `fetch` is nil.
        let unconfiguredState: RemoteListMessage?
        /// Formats the header count badge — plain `"\(n)"` for issues, capped `"n+"` for a truncated PR
        /// list (f-184).
        let countLabel: (Int) -> String
    }

    let presentation: Presentation

    /// Runs the source's CLI and maps the result, or nil when the source isn't configured (Fizzy with no
    /// board) — then the pane shows `unconfiguredState` and fetches nothing.
    let fetch: (() async -> RemoteListResult<Item>)?

    /// Resolves the header's "open in browser" URL (#63), or nil when there's nothing to link. Resolved
    /// separately from the item fetch so the link appears even when the list is empty.
    let browseURL: (() async -> URL?)?

    /// Builds one row for an item — the only genuinely per-source view (issue vs. PR presentation).
    @ViewBuilder let row: (Item) -> Row

    /// The latest read. Starts as "not loaded" (tracked by `loaded`) so the first frame shows a spinner
    /// rather than a wrong empty state.
    @State private var result: RemoteListResult<Item> = .unavailable("")
    @State private var loaded = false

    /// Bumped by the refresh button (and foreground return) to re-run the `.task` fetch. Part of the
    /// `.task` id, so each advance supersedes any in-flight read.
    @State private var refreshToken = 0

    /// Whether a fetch is running — drives the header spinner and disables the refresh button so a
    /// double-click can't launch overlapping reads.
    @State private var isLoading = false

    /// The resolved "open in browser" URL for the header link, or nil while resolving or when the source
    /// has none.
    @State private var resolvedBrowseURL: URL?

    /// Whether the pane should fetch: a `fetch` is present. Both the `.task` gate and the header's
    /// count/spinner/refresh visibility key off this, so an unconfigured source shows a message with no
    /// dead refresh button.
    private var canFetch: Bool { fetch != nil }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            // Fill the space beneath the header so it stays pinned at the top (the empty
            // `ContentUnavailableView` doesn't stretch on its own).
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: RefreshKey(identity: presentation.identity, token: refreshToken)) {
            // Not configured (#95, Fizzy with no board): fetch nothing. The identity is part of the id, so
            // entering a board id re-runs this and fetches.
            guard let fetch else { return }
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
        .task(id: presentation.identity) {
            let url = await browseURL?()
            // The CLI runners resume even after cancellation (see the fetch task above), so guard against a
            // superseded resolve — an in-place source change — writing the old source's URL over the new.
            guard !Task.isCancelled else { return }
            resolvedBrowseURL = url
        }
        // Refetch when the app returns to the foreground (f-184), throttled. Bumping the token supersedes
        // any in-flight read, exactly like the refresh button.
        .refreshOnActivation { refreshToken += 1 }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: presentation.symbol)
                .foregroundStyle(.secondary)
            Text(presentation.title)
                .font(.callout.weight(.semibold))
            if canFetch, case .items(let items) = result, !items.isEmpty {
                Text(presentation.countLabel(items.count))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            // Convenience link to the source in a browser (#63). Shown once resolved, left of the refresh
            // button; absent when there's nothing to link.
            if let resolvedBrowseURL {
                Button {
                    ExternalApps.openWebURL(resolvedBrowseURL)
                } label: {
                    Image(systemName: "arrow.up.forward.app")
                }
                .buttonStyle(.borderless)
                .help(presentation.browseHelp)
                .accessibilityLabel(presentation.browseHelp)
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
                .help("Refresh \(presentation.refreshNoun)")
                .accessibilityLabel("Refresh \(presentation.refreshNoun)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
    }

    @ViewBuilder
    private var content: some View {
        if let unconfigured = presentation.unconfiguredState, fetch == nil {
            // Configured source but nothing to point at (Fizzy with no board id, #95): prompt to
            // configure one rather than fetching.
            message(unconfigured)
        } else if !loaded {
            // The single frame(s) before the first read completes.
            Color.clear
        } else {
            switch result {
            case .items(let items) where items.isEmpty:
                message(presentation.emptyState)
            case .items(let items):
                list(items)
            case .unavailable(let text):
                ContentUnavailableView(
                    presentation.unavailableTitle,
                    systemImage: presentation.unavailableSymbol,
                    description: Text(text)
                )
            }
        }
    }

    private func message(_ state: RemoteListMessage) -> some View {
        ContentUnavailableView(
            state.title,
            systemImage: state.symbol,
            description: Text(state.message)
        )
    }

    private func list(_ items: [Item]) -> some View {
        List(items) { item in
            row(item)
        }
        .listStyle(.sidebar)
    }

    /// Re-run the fetch — the refresh button's action. Advancing the token restarts the `.task`.
    private func refresh() {
        refreshToken += 1
    }

    /// Equatable key for the fetch `.task(id:)` so the read re-runs on a source-identity or refresh-token
    /// change.
    private struct RefreshKey: Equatable {
        let identity: String
        let token: Int
    }
}
