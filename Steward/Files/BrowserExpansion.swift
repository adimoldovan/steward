import SwiftUI

/// Which directories are expanded in the file browser tree (#38). The set of expanded folder URLs
/// is held *outside* the SwiftUI view so it survives the browser being torn down and rebuilt on a
/// workspace switch — the same reason `FileTabs` and the terminal sessions live outside the view
/// tree. `WorkspaceFilesManager` retains one per workspace for the app's lifetime, so switching
/// away and back restores exactly which folders were open.
///
/// Deliberately **not** persisted to disk: per the issue, expansion is remembered across switches
/// but reset on app restart, so this is purely in-memory state (unlike the open tabs, which the
/// manager does persist).
///
/// `FileBrowserView` drives a recursive `DisclosureGroup` tree off this rather than `OutlineGroup`,
/// whose expansion lives in transient view state with no external hook. Because the set is keyed by
/// URL, it stays valid across the watcher's wholesale tree rebuilds — a folder keeps its expanded
/// state even as its `FileNode` is replaced.
@MainActor
final class BrowserExpansion: ObservableObject {
    /// URLs of the directories currently expanded. A folder absent from the set is collapsed.
    @Published private(set) var expandedDirectories: Set<URL> = []

    /// A two-way `Bool` binding over membership for `url`, for a `DisclosureGroup`'s `isExpanded`.
    /// Expanding inserts the URL; collapsing removes it. `[weak self]` so a binding captured by a
    /// row can't keep the (manager-owned) expansion alive past the workspace it belongs to.
    func binding(for url: URL) -> Binding<Bool> {
        Binding(
            get: { [weak self] in self?.expandedDirectories.contains(url) ?? false },
            set: { [weak self] isExpanded in
                guard let self else { return }
                if isExpanded {
                    self.expandedDirectories.insert(url)
                } else {
                    self.expandedDirectories.remove(url)
                }
            }
        )
    }
}
