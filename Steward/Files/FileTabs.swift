import Foundation

/// The tabs open in the file viewer, with VS Code-style *preview* semantics that give the browser's
/// single- vs double-click their meaning. A tab shows either a **file** (the browser's editable
/// content) or a **diff** (the changed-files pane's read-only git diff, #37):
///
/// - A **single click** opens its content in the one reusable *preview* tab, replacing whatever it
///   last showed — never touching a pinned tab ("on click it will replace the open file").
/// - A **double click** *pins* the file as its own permanent tab ("on double click it will open
///   as a new tab").
///
/// At most one preview tab exists at a time; pinned tabs persist until closed. Because single click
/// only ever rewrites the preview slot, the browser can safely fire `open` *then* `openInNewTab` on
/// a double click (a double click is a single click plus a second): the first parks the file in the
/// preview slot, the second promotes that same file to pinned — no pinned tab is ever lost. A
/// reference type (`@StateObject` in the view) so browser, changed-files pane, and viewer share one
/// tab set; the transitions are pure and unit-tested directly.
@MainActor
final class FileTabs: ObservableObject {
    /// What a tab shows: a file's editable contents, or a read-only git diff (#37). A `file` and a
    /// `diff` of the same path are distinct tabs, as are a path's staged and unstaged diffs — the
    /// `DiffSource` carries the side.
    enum Content: Hashable {
        case file(URL)
        case diff(DiffSource)

        /// The file this tab refers to — the path on disk for a file tab, the changed file for a
        /// diff tab. Drives the browser's row highlight and the displaced-buffer cleanup.
        var url: URL {
            switch self {
            case .file(let url): return url
            case .diff(let source): return source.fileURL
            }
        }

        /// The tab's title in the tab bar: the file name, or the diff's labelled name.
        var title: String {
            switch self {
            case .file(let url): return url.lastPathComponent
            case .diff(let source): return source.title
            }
        }

        var isDiff: Bool {
            if case .diff = self { return true }
            return false
        }
    }

    /// A persisted open *file* tab: its path and whether it was the reusable preview slot (#38).
    /// Diff tabs are transient git views and aren't persisted, so this only ever describes files.
    struct OpenFile: Equatable {
        let url: URL
        let isPreview: Bool
    }

    /// One open tab. `isPreview` marks the single reusable slot a single click rewrites, as opposed
    /// to a pinned tab. `content`-identified so the same file (or diff) never opens twice.
    struct Tab: Identifiable, Equatable {
        let content: Content
        var isPreview: Bool
        var id: Content { content }
        /// The file this tab refers to (a file tab's path, or a diff tab's changed file).
        var url: URL { content.url }
    }

    /// The open tabs, left-to-right.
    @Published private(set) var tabs: [Tab] = []

    /// The active tab's content — what the viewer shows. `nil` when no tabs are open.
    @Published private(set) var active: Content?

    /// A non-file view the file-viewer column can show instead of the active file/diff tab: the web
    /// browser (card-#131) or the pull-request page (f-197). Both are "pinned tabs" in the bar that are
    /// neither a file nor a diff, so — like the original Browser flag — they're a transient view-mode
    /// enum rather than `Content` cases: folding them into `Content` would wrongly ripple through
    /// `url`, persistence, and the browser row highlight.
    enum SpecialTab: Equatable {
        case browser
        case pullRequest
    }

    /// Which special (non-file) view the column is showing, or `nil` to show the active file/diff.
    /// Opening or activating any file leaves it (the mutators below reset it to `nil`), while closing a
    /// background tab does not — so a close can't yank you out of the browser or PR page. Not
    /// persisted: a workspace always starts on the files, never a special tab.
    @Published var specialTab: SpecialTab?

    /// Whether the web browser (card-#131) is the shown special view. A computed accessor so the
    /// browser call sites read unchanged now that the flag is the `specialTab` enum (f-197).
    var isBrowserActive: Bool { specialTab == .browser }

    /// Whether the pull-request page (f-197) is the shown special view.
    var isPullRequestActive: Bool { specialTab == .pullRequest }

    /// The active tab's file URL — what the browser highlights. Computed over `active` so the file
    /// browser can keep binding to a `URL?` even though a tab may now hold a diff.
    ///
    /// Reading yields the active tab's file **only when it's a file tab**; a diff tab reads as `nil`.
    /// That's deliberate: a diff isn't the editable file, so it shouldn't highlight (and thereby
    /// "lock") that file's browser row — if it did, single-clicking the highlighted row would be a
    /// no-op (the browser only opens on a *selection change*), and the user couldn't open the
    /// editable file while its diff is on screen. Clearing the highlight keeps that click working.
    ///
    /// Writing selects that file's open tab; the browser never opens a new tab this way — it opens
    /// via `onOpen` — so a URL with no matching tab leaves the selection as is rather than parking a
    /// junk tab.
    var activeURL: URL? {
        get {
            if case .file(let url) = active { return url }
            return nil
        }
        set {
            guard let newValue else { active = nil; return }
            // Prefer the file tab for this URL; fall back to a diff tab on the same path.
            if let tab = tabs.first(where: { $0.content == .file(newValue) }) ?? tabs.first(where: { $0.url == newValue }) {
                active = tab.content
            }
        }
    }

    /// The tab ⌘W acts on (f-161): the active file or diff tab, or `nil` while a special view is
    /// showing. The browser and PR pages aren't documents you close and have no × of their own, so ⌘W
    /// there keeps its standard "close the window" meaning rather than closing the tab hidden behind
    /// them. Distinct from `activeURL`, which also drops diff tabs — a diff has no browser row to
    /// highlight, but it does have a chip with a close button.
    var closableActiveContent: Content? {
        guard specialTab == nil else { return nil }
        return active
    }

    /// Single click on a file: show it in the reusable preview tab, replacing its prior content. If
    /// it's already open (preview or pinned), just activate that tab rather than duplicating it.
    ///
    /// `keepingDisplaced` is asked whether the content about to be pushed out of the preview slot
    /// should be kept; when it says yes that tab is *pinned* in place instead of discarded (#23) —
    /// see `replacePreview`.
    @discardableResult
    func open(_ url: URL, keepingDisplaced shouldKeep: (Content) -> Bool = { _ in false }) -> Content? {
        replacePreview(with: .file(url), keepingDisplaced: shouldKeep)
    }

    /// Single click on a changed-files row: show that file's diff in the reusable preview tab (#37),
    /// replacing its prior content. Same preview semantics as `open` — one shared preview slot holds
    /// whichever was opened last, a file or a diff — including the dirty-displaced pin (#23).
    @discardableResult
    func openDiff(_ source: DiffSource, keepingDisplaced shouldKeep: (Content) -> Bool = { _ in false }) -> Content? {
        replacePreview(with: .diff(source), keepingDisplaced: shouldKeep)
    }

    /// Show `content` in the preview slot, replacing whatever it held. If `content` is already open
    /// (preview or pinned), just activate it. Returns the content *displaced* from the preview slot,
    /// if any — the caller drops that file's cached buffer, since replacing the preview slot is the
    /// common single-click path and the displaced content is no longer open anywhere. Returns `nil`
    /// when nothing was displaced (it was already open, a fresh preview tab was appended, or the
    /// displaced content was kept by being pinned).
    ///
    /// When `keepingDisplaced` returns true for the content being pushed out — a *dirty* preview tab,
    /// whose unsaved edits would otherwise vanish with no visible tab — that tab is pinned in place
    /// (VS Code's behavior, #23) and the new content is appended as a fresh preview tab, so nothing
    /// is displaced and the edits stay reachable.
    private func replacePreview(with content: Content, keepingDisplaced shouldKeep: (Content) -> Bool) -> Content? {
        // Opening a file/diff always shows it — leave the browser (card-#131).
        specialTab = nil
        if tabs.contains(where: { $0.content == content }) {
            active = content
            return nil
        }
        let tab = Tab(content: content, isPreview: true)
        defer { active = content }
        guard let previewIndex = tabs.firstIndex(where: { $0.isPreview }) else {
            tabs.append(tab)
            return nil
        }
        let displaced = tabs[previewIndex].content
        if shouldKeep(displaced) {
            tabs[previewIndex].isPreview = false
            tabs.append(tab)
            return nil
        }
        tabs[previewIndex] = tab
        return displaced
    }

    /// Make `content`'s tab the active one — the tab bar's click-to-switch. A no-op if no such tab
    /// is open.
    func activate(_ content: Content) {
        guard tabs.contains(where: { $0.content == content }) else { return }
        specialTab = nil
        active = content
    }

    /// Show the web browser (card-#131) in the file-viewer column, keeping the active file tab so
    /// switching back returns to it. The tab bar's counterpart to clicking a file tab.
    func showBrowser() {
        specialTab = .browser
    }

    /// Show the pull-request page (f-197) in the file-viewer column, keeping the active file tab so
    /// switching back returns to it. Like `showBrowser`, but for the worktree's PR — its chip only
    /// appears when the workspace has a detected PR, so this is only reachable then.
    func showPullRequest() {
        specialTab = .pullRequest
    }

    /// Leave the pull-request page if it's the shown special view (f-197) — called when the worktree's
    /// PR disappears (merged/closed, or its branch no longer maps to one) so its now-hidden chip doesn't
    /// strand the column on a special view with no tab highlighted. Falls back to the active file/diff.
    /// A no-op when the PR page isn't showing, so it can't pull the user out of the browser or a file.
    func leavePullRequestIfActive() {
        guard isPullRequestActive else { return }
        specialTab = nil
    }

    /// Double click on a tab: pin `content`'s tab as permanent (#71). Promotes the reusable preview
    /// tab to a pinned one in place and activates it — the tab-bar counterpart to double-clicking a
    /// browser row. A no-op if no such tab is open; already-pinned tabs just get activated.
    func pin(_ content: Content) {
        guard let index = tabs.firstIndex(where: { $0.content == content }) else { return }
        specialTab = nil
        tabs[index].isPreview = false
        active = content
    }

    /// Double click: pin `url` as a permanent tab. If it's already open as the preview tab, promote
    /// it in place; if already pinned, just activate it; otherwise append a new pinned tab.
    func openInNewTab(_ url: URL) {
        specialTab = nil
        let content = Content.file(url)
        if let index = tabs.firstIndex(where: { $0.content == content }) {
            tabs[index].isPreview = false
        } else {
            tabs.append(Tab(content: content, isPreview: false))
        }
        active = content
    }

    /// Close the file tab for `url`. A convenience over `close(_:)` for the browser/tests, which
    /// speak in URLs; the viewer's tab bar closes by `Content` so it can target a diff tab too.
    func close(_ url: URL) {
        close(.file(url))
    }

    /// Close `content`'s tab. If it was the active one, activate the tab that slides into its slot
    /// (or the new last tab), or clear the selection when none remain.
    func close(_ content: Content) {
        guard let index = tabs.firstIndex(where: { $0.content == content }) else { return }
        let wasActive = active == content
        tabs.remove(at: index)
        guard wasActive else { return }
        active = tabs.isEmpty ? nil : tabs[min(index, tabs.count - 1)].content
    }

    // MARK: - Display titles (f-179)

    /// The title `content`'s tab shows in the bar: its base name, plus a parent-directory suffix when
    /// another open tab shares that base name (VS Code convention) — so two same-named files from
    /// different folders (`docs/README.md`, `pkg/README.md`) read as different tabs at a glance, not
    /// only on hover. One parent level is appended; a deeper collision (same filename *and* parent
    /// folder name) is rare and still disambiguated by the tab's full-path tooltip.
    func displayTitle(for content: Content) -> String {
        Self.displayTitle(for: content, among: tabs)
    }

    /// Pure form of `displayTitle(for:)` over an explicit tab list, so the disambiguation is
    /// unit-tested without a live tab set.
    static func displayTitle(for content: Content, among tabs: [Tab]) -> String {
        let base = content.title
        let collides = tabs.contains { $0.content != content && $0.content.title == base }
        guard collides else { return base }
        let parent = content.url.deletingLastPathComponent().lastPathComponent
        guard !parent.isEmpty, parent != "/" else { return base }
        return "\(base) — \(parent)"
    }

    // MARK: - Persistence (#38)

    /// The open *file* tabs, left-to-right, for persisting across an app restart. Diff tabs are
    /// transient git views and are dropped — only files are remembered.
    var openFiles: [OpenFile] {
        tabs.compactMap { tab in
            guard case .file(let url) = tab.content else { return nil }
            return OpenFile(url: url, isPreview: tab.isPreview)
        }
    }

    /// Repopulate an *empty* tab set from a persisted snapshot (#38). Replays `open`/`openInNewTab`
    /// in order so the preview/pinned invariants hold exactly as if the user had opened them — at
    /// most one preview tab, pinned tabs preserved. A no-op if any tabs are already open, so a
    /// restore can't clobber live state. `activeURL` then selects the previously-active file (the
    /// setter ignores a file with no matching tab, e.g. one dropped because it no longer exists).
    func restore(openFiles: [OpenFile], activeURL: URL?) {
        guard tabs.isEmpty else { return }
        for file in openFiles {
            if file.isPreview {
                open(file.url)
            } else {
                openInNewTab(file.url)
            }
        }
        if let activeURL {
            self.activeURL = activeURL
        }
    }
}
