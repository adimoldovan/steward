import Foundation

/// The files open as tabs in the file viewer, with VS Code-style *preview* semantics that give
/// the browser's single- vs double-click their meaning:
///
/// - A **single click** opens the file in the one reusable *preview* tab, replacing whatever it
///   last showed — never touching a pinned tab ("on click it will replace the open file").
/// - A **double click** *pins* the file as its own permanent tab ("on double click it will open
///   as a new tab").
///
/// At most one preview tab exists at a time; pinned tabs persist until closed. Because single
/// click only ever rewrites the preview slot, the browser can safely fire `open` *then*
/// `openInNewTab` on a double click (a double click is a single click plus a second): the first
/// parks the file in the preview slot, the second promotes that same file to pinned — no pinned
/// tab is ever lost. A reference type (`@StateObject` in the view) so both browser and viewer
/// share one tab set; the transitions are pure and unit-tested directly.
@MainActor
final class FileTabs: ObservableObject {
    /// One open file. `isPreview` marks the single reusable slot a single click rewrites, as
    /// opposed to a pinned tab. `url`-identified so the same file never opens twice.
    struct Tab: Identifiable, Equatable {
        let url: URL
        var isPreview: Bool
        var id: URL { url }
    }

    /// The open tabs, left-to-right.
    @Published private(set) var tabs: [Tab] = []

    /// The active tab's file — what the viewer previews and the browser highlights. `nil` when no
    /// tabs are open.
    @Published var activeURL: URL?

    /// Single click: show `url` in the reusable preview tab, replacing its prior content. If `url`
    /// is already open (preview or pinned), just activate that tab rather than duplicating it.
    ///
    /// Returns the URL of the file that was *displaced* from the preview slot, if any — the caller
    /// can drop that file's cached buffer, since replacing the preview tab is the common
    /// single-click/arrow-key path and the displaced file is no longer open anywhere. Returns `nil`
    /// when nothing was displaced (the file was already open, or a fresh preview tab was appended).
    @discardableResult
    func open(_ url: URL) -> URL? {
        if tabs.contains(where: { $0.url == url }) {
            activeURL = url
            return nil
        }
        let tab = Tab(url: url, isPreview: true)
        defer { activeURL = url }
        guard let previewIndex = tabs.firstIndex(where: { $0.isPreview }) else {
            tabs.append(tab)
            return nil
        }
        let displaced = tabs[previewIndex].url
        tabs[previewIndex] = tab
        return displaced
    }

    /// Double click: pin `url` as a permanent tab. If it's already open as the preview tab, promote
    /// it in place; if already pinned, just activate it; otherwise append a new pinned tab.
    func openInNewTab(_ url: URL) {
        if let index = tabs.firstIndex(where: { $0.url == url }) {
            tabs[index].isPreview = false
        } else {
            tabs.append(Tab(url: url, isPreview: false))
        }
        activeURL = url
    }

    /// Close `url`'s tab. If it was the active one, activate the tab that slides into its slot (or
    /// the new last tab), or clear the selection when none remain.
    func close(_ url: URL) {
        guard let index = tabs.firstIndex(where: { $0.url == url }) else { return }
        let wasActive = activeURL == url
        tabs.remove(at: index)
        guard wasActive else { return }
        activeURL = tabs.isEmpty ? nil : tabs[min(index, tabs.count - 1)].url
    }
}
