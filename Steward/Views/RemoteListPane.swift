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

/// Caches what a `RemoteListPane` learned from a CLI, per source identity, so re-entering a workspace
/// within the freshness window renders from memory instead of re-running `gh`/`git`/`fizzy`. Both of the
/// pane's reads go through it: the item list, and the header's browse-link target.
/// Switching selection rebuilds `WorkspaceView` from scratch (`.id(workspace.id)` in `WorkspaceListView`),
/// which resets the pane's `@State` and re-runs its `.task` — so without this every visit to a workspace
/// re-ran the CLI. Same policy as the sidebar's per-worktree scan guard (f-227), on its own window
/// (`remoteListFreshnessSeconds`): these are repo-wide lists refreshed by hand, so they go stale slower
/// than the sidebar's per-worktree badges.
///
/// A failed read (`.unavailable`) isn't cached and *drops* any entry for that source, so a transient `gh`
/// error retries on the next visit — and a stale success can't paper over the failure the pane is showing.
/// A manual refresh (and the throttled foreground refresh) bypasses the cache by `evict`ing the source's
/// entry before re-running the read, so the pane never has to decide, mid-read, whether it was asked for a
/// fresh one.
///
/// The window is absolute, not sliding: a hit doesn't re-date the entry, so bouncing between two
/// workspaces can't keep a list alive indefinitely — it still ages out and re-reads.
///
/// There's no size eviction (no LRU, no cap). The key space is bounded by the panes that exist — they're
/// hidden on linked worktrees and non-git workspaces (`WorkspaceView.middleColumn`) — so it's a handful of
/// lists per process, each capped by its reader's `--limit`. An archived workspace's list is the only
/// thing that lingers, and only for the process lifetime.
@MainActor
enum RemoteListCache {
    private static var entries: [Key: (at: Date, value: Any)] = [:]

    /// A source identity plus the stored value's type — `[Item]` for a list, `URL` for a browse link. The
    /// panes build their identity strings independently and in different formats (`IssuesViewSource` /
    /// `GitHubPullRequestsView`), so the type is what keeps a future pane that happens to pick a colliding
    /// string out of another's entries, and what lets one identity hold both of its reads. The `as?` cast
    /// alone can't do the first job: an *empty* array casts to any element type, and an empty list ("no
    /// open issues") is exactly what's worth caching.
    private struct Key: Hashable {
        let identity: String
        let valueType: ObjectIdentifier
    }

    private static func key<Value>(_ identity: String, _: Value.Type) -> Key {
        Key(identity: identity, valueType: ObjectIdentifier(Value.self))
    }

    /// The stored value for `identity` when the entry is younger than `threshold`, else nil (read again).
    /// A zero `threshold` disables the cache outright.
    private static func fresh<Value>(
        _ identity: String, _ type: Value.Type, now: Date, threshold: TimeInterval
    ) -> Value? {
        guard threshold > 0,
              let entry = entries[key(identity, type)],
              now.timeIntervalSince(entry.at) < threshold,
              let value = entry.value as? Value else { return nil }
        return value
    }

    /// How long a resolved browse-link target stays fresh. Far longer than the list's window because the
    /// value barely changes: a repo's `origin` remote, or a Fizzy board's account-scoped URL. Neither is
    /// in the identity — the board *id* is, but a rename or an account change isn't, and `origin` isn't at
    /// all — so this window, not the key, is what eventually picks up a `git remote set-url`. An hour of
    /// linking the old repo after a remote edit is worth not spawning a login shell per workspace visit.
    /// Not a settings knob: there's nothing here worth tuning.
    static let browseURLFreshnessSeconds: TimeInterval = 3600

    /// The cached items for `identity`, or nil to fetch.
    static func items<Item>(
        for identity: String,
        now: Date = Date(),
        threshold: TimeInterval = StewardSettings.current.remoteListFreshnessSeconds
    ) -> [Item]? {
        fresh(identity, [Item].self, now: now, threshold: threshold)
    }

    /// Record a completed read: a successful list (empty or not) becomes the entry; a failed one clears it,
    /// so the next visit re-reads rather than resurrecting a list from before the failure.
    static func record<Item>(_ result: RemoteListResult<Item>, for identity: String, now: Date = Date()) {
        switch result {
        case .items(let items): entries[key(identity, [Item].self)] = (now, items)
        case .unavailable: entries[key(identity, [Item].self)] = nil
        }
    }

    /// Drop the cached list for a source, so the next read goes to the CLI. This is how a refresh bypasses
    /// the cache: the pane evicts before advancing its token, rather than the read having to work out
    /// whether it was asked for. A no-op when nothing is cached; leaves the browse URL alone, which a
    /// refresh doesn't re-resolve either.
    static func evict<Item>(_ identity: String, _: Item.Type) {
        entries[key(identity, [Item].self)] = nil
    }

    /// The cached browse-link target for `identity`, or nil to resolve it.
    static func browseURL(
        for identity: String,
        now: Date = Date(),
        threshold: TimeInterval = browseURLFreshnessSeconds
    ) -> URL? {
        fresh(identity, URL.self, now: now, threshold: threshold)
    }

    /// Record a resolved browse-link target. An *unresolved* one (nil: no origin remote, `fizzy` not
    /// authenticated or pointed at a bad board) clears the entry instead of replacing it — the same policy
    /// as a failed list read, so the link comes back on the next visit once the cause is fixed rather than
    /// staying missing for the hour.
    ///
    /// The cost of that choice: a workspace whose link *never* resolves re-runs the resolve on every visit,
    /// which for a misconfigured Fizzy board is a login-shell spawn. Accepted rather than adding a negative
    /// TTL — the alternative hides a fixed board id or a fresh `fizzy` login for an hour, and the case only
    /// arises while a workspace is misconfigured.
    static func recordBrowseURL(_ url: URL?, for identity: String, now: Date = Date()) {
        guard let url else {
            entries[key(identity, URL.self)] = nil
            return
        }
        entries[key(identity, URL.self)] = (now, url)
    }
}

/// The shared shell for the workspace's bottom-row "list of remote things" panes: the issues pane (#34,
/// #95, #96) and the pull-requests pane (#76). Both list items that live on a remote service (GitHub /
/// Fizzy), not the local filesystem, so neither refreshes off the `FileSystemWatcher`: the pane loads once
/// when it appears (or from `RemoteListCache`, when a recent visit already read it), refreshes on the
/// header button (which advances `refreshToken`), and refetches when the app returns to the foreground
/// (f-184).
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
            // A cancelled task's body still runs, so check before writing anything. Task order alone
            // happens to save us today — bodies enqueue in creation order and the cache branch has no
            // suspension point — but that branch returns without a fetch, so a superseded hit landing last
            // would leave the wrong source's list on screen with nothing following to correct it. Cheaper
            // to guard than to depend on the executor.
            guard !Task.isCancelled else { return }
            // A recent visit's list renders straight away rather than re-running the CLI. A refresh doesn't
            // have to be detected here: `refresh()` has already evicted this source's entry, so the read
            // below is the only thing left to do.
            if let cached: [Item] = RemoteListCache.items(for: presentation.identity) {
                result = .items(cached)
                loaded = true
                // An older read for the superseded source may still be in flight (an in-place source
                // change, #99, doesn't cancel-and-wait). Its result is no longer wanted, so drop the
                // header's loading state with it rather than leaving the refresh button disabled until
                // the stale CLI call returns.
                isLoading = false
                return
            }
            isLoading = true
            // Reset the spinner on every exit, including the cancelled early-return below, so a
            // superseded read never leaves `isLoading` stuck true.
            defer { isLoading = false }
            let read = await fetch()
            guard !Task.isCancelled else { return }
            // Past the cancellation guard, so this is the live source: the identity the closure captured
            // and the result just read belong together, and a superseded read never gets here to write the
            // new source's key.
            RemoteListCache.record(read, for: presentation.identity)
            result = read
            loaded = true
        }
        // Resolve the header's browse URL separately from the fetch (keyed on identity, not the refresh
        // token), so it's resolved once per source and a refresh click doesn't re-run the CLI for it.
        .task(id: presentation.identity) {
            // Same cancellation guard as the fetch task, and for the same reason: a cancelled body still
            // runs, and the cached branch returns without a resolve to correct it.
            guard !Task.isCancelled else { return }
            // A source with nothing to link (unconfigured Fizzy) has no link, cached or not — checked
            // before the cache so the two can't disagree if a future source is non-browsable at an
            // identity another source browses.
            guard let browseURL else {
                resolvedBrowseURL = nil
                return
            }
            // A resolve costs a CLI spawn of its own — cheap for GitHub (`git remote get-url`), a full
            // login shell for a Fizzy board — so it's cached like the list, on its own long window.
            if let cached = RemoteListCache.browseURL(for: presentation.identity) {
                resolvedBrowseURL = cached
                return
            }
            let url = await browseURL()
            // The CLI runners resume even after cancellation (see the fetch task above), so guard against a
            // superseded resolve — an in-place source change — writing the old source's URL over the new.
            guard !Task.isCancelled else { return }
            RemoteListCache.recordBrowseURL(url, for: presentation.identity)
            resolvedBrowseURL = url
        }
        // Refetch when the app returns to the foreground (f-184), throttled — the same path as the refresh
        // button, so it likewise reads past the cache.
        .refreshOnActivation(refresh)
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

    /// Re-run the fetch — the refresh button's action, and the foreground return's. Advancing the token
    /// restarts the `.task`; evicting first is what makes that restart go to the CLI instead of serving
    /// the list it's being asked to replace.
    private func refresh() {
        RemoteListCache.evict(presentation.identity, Item.self)
        refreshToken += 1
    }

    /// Equatable key for the fetch `.task(id:)` so the read re-runs on a source-identity or refresh-token
    /// change.
    private struct RefreshKey: Equatable {
        let identity: String
        let token: Int
    }
}
