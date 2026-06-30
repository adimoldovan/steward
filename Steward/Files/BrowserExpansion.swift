import SwiftUI

/// One directory's expanded/collapsed state in the file browser tree — a single observable `Bool`
/// (#44). A directory row binds its `DisclosureGroup` to *this* object's `isExpanded` and observes
/// *only this* object, so toggling one folder re-renders just that folder's row and subtree. The
/// alternative — every row observing a single shared set — invalidated every realized row on any
/// expand/collapse (the O(visible rows) churn #44 set out to remove).
@MainActor
final class FolderExpansion: ObservableObject {
    /// Whether this folder is expanded. A `DisclosureGroup`'s `isExpanded` binds straight to it.
    @Published var isExpanded: Bool

    init(isExpanded: Bool = false) {
        self.isExpanded = isExpanded
    }
}

/// Which directories are expanded in the file browser tree (#38, #44). Holds one `FolderExpansion`
/// per folder URL, created lazily on first request and **retained** so a folder keeps its state as
/// its `FileNode` is replaced by the watcher's wholesale rebuilds (#11) and across the browser being
/// torn down and rebuilt on a workspace switch — the same reason `FileTabs` and the terminal
/// sessions live outside the view tree. `WorkspaceFilesManager` retains one `BrowserExpansion` per
/// workspace for the app's lifetime, so switching away and back restores exactly which folders were
/// open.
///
/// Retaining the per-folder objects (rather than a bare `Set<URL>`) is what lets each row observe
/// *only its own* folder: a row looks up its `FolderExpansion` once and binds to it, so an
/// expand/collapse re-renders that one row's subtree instead of every realized row (#44).
///
/// Deliberately **not** persisted to disk: per #38, expansion is remembered across switches but
/// reset on app restart, so this is purely in-memory state (unlike the open tabs, which the manager
/// does persist). The per-folder dictionary gains an entry for every *non-empty* directory realized
/// as a row — any such visible child of an expanded folder, not just ones the user expands — and
/// entries aren't pruned when the watcher rebuilds the tree, so a deleted folder's `FolderExpansion`
/// lingers. That growth is bounded by the workspace's directory count, the objects are tiny (one
/// `Bool` each), and the whole store lives no longer than the workspace it belongs to, so it's left
/// unpruned.
@MainActor
final class BrowserExpansion {
    /// Per-folder state keyed by directory URL. Entries are created on demand by `folder(for:)` and
    /// kept for the manager's lifetime so a folder's expanded state outlives any one `FileNode`.
    private var folders: [URL: FolderExpansion] = [:]

    /// URLs of the directories currently expanded — derived from the per-folder states. A folder
    /// that's been realized as a row but never expanded has an entry whose `isExpanded` is `false`,
    /// so it's excluded here: membership still means "expanded", matching the old `Set<URL>`.
    var expandedDirectories: Set<URL> {
        Set(folders.filter { $0.value.isExpanded }.keys)
    }

    /// The retained `FolderExpansion` for `url`, created collapsed on first request. Returns the
    /// *same* instance on every later call for the same URL, so a row that captured it keeps
    /// observing the one object whose `isExpanded` the tree's binding writes — the identity that
    /// makes expansion survive `FileNode` replacement and workspace switches.
    ///
    /// Safe to call from a row's `body` (where the tree does) even though it mutates `folders`: the
    /// insert publishes nothing — `BrowserExpansion` isn't `ObservableObject` and `folders` isn't
    /// `@Published` — so it can't trigger the "mutating observed state during view update"
    /// invalidation loop. Keep it that way: making this store observable would reintroduce #44.
    func folder(for url: URL) -> FolderExpansion {
        if let existing = folders[url] { return existing }
        let state = FolderExpansion()
        folders[url] = state
        return state
    }
}
