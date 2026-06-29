import SwiftUI

/// The workspace file tree (PLAN.md "Architecture": the detail view's left column). A `List` +
/// `OutlineGroup` over a lazily-built `FileNode` tree rooted at the workspace path. A **single
/// click** on a row opens it via `onOpen` (the viewer's reusable preview tab); a **double click**
/// pins it via `onOpenInNewTab`. The active tab's URL drives the row highlight through `activeURL`.
/// Directories expand in place via their disclosure triangles.
///
/// The highlight is a `URL?` rather than a `FileNode` so it stays valid across a tree rebuild
/// (the watcher in #11 replaces nodes wholesale): a URL identifies a file independently of which
/// `FileNode` instance currently represents it. Selecting a directory row is allowed but means
/// nothing to the viewer, which only previews files; double-clicking a directory does nothing.
struct FileBrowserView: View {
    /// Workspace root to list. Expect an already-`~`-expanded file URL (see
    /// `Workspace.expandedPath`).
    let root: URL

    /// The active tab's URL — the single source of truth for the list's selection. It both
    /// highlights the matching row and is what a row click writes to (via `onOpen`), so the
    /// highlight always tracks the open file: clicking a row opens it, and activating/closing a
    /// tab in the viewer moves the highlight here too.
    @Binding var activeURL: URL?

    /// Single click (or keyboard move) onto a row: open it in the viewer's preview tab.
    let onOpen: (URL) -> Void

    /// Double click on a file row: pin it as a new tab. A no-op for directories.
    let onOpenInNewTab: (URL) -> Void

    /// The `FileSystemWatcher`'s change counter (#11). Each advance means files changed beneath
    /// `root`, so the tree is rebuilt from disk. An opaque token rather than the changed paths:
    /// any create/delete/rename can reshape the listing, so the whole tree is refreshed rather
    /// than trying to patch individual nodes — the wholesale rebuild `FileNode`'s lazy, URL-keyed
    /// design was written to accommodate.
    let changeToken: Int

    /// The lazily-loading root node. Built in `.task` rather than `body` so the (disk-touching)
    /// construction and its cached subtree aren't rebuilt on every body evaluation, and so the
    /// node identity `OutlineGroup` relies on stays stable. Rebuilt when `root` changes, or when
    /// the watcher reports a change via `changeToken`.
    @State private var rootNode: FileNode?

    /// The `List`'s selected row, mirrored from `activeURL`. The `List` binds to this `@State`
    /// rather than straight to `activeURL` because SwiftUI invokes a selection binding's setter
    /// *during* its view-update pass: writing `@Published` state (which `activeURL`/`FileTabs` are)
    /// there is the "Publishing changes from within view updates" undefined behavior. Writing
    /// `@State` during an update is fine, so the row highlight updates synchronously here, and the
    /// tab-opening side effect runs from `.onChange` — after the update — where publishing is legal.
    @State private var listSelection: URL?

    var body: some View {
        Group {
            if let rootNode {
                if rootNode.isDirectory {
                    tree(of: rootNode)
                } else {
                    unavailable
                }
            } else {
                // The single frame before `.task` runs on first appearance.
                Color.clear
            }
        }
        .task(id: root) {
            rootNode = FileNode(url: root)
        }
        .onChange(of: changeToken) {
            // A change beneath the root landed: rebuild the tree from disk. New `FileNode`s with
            // the same URL ids let `OutlineGroup` keep expansion state and the highlight (a URL)
            // stay valid across the swap; the rebuilt nodes re-read directory contents lazily, so
            // the listing reflects the new on-disk state.
            rootNode = FileNode(url: root)
        }
    }

    /// React to the user picking a row: open it in the viewer's preview tab. Guarded against
    /// re-firing for a selection that merely mirrors the current `activeURL` (e.g. the
    /// `activeURL → listSelection` sync below, or a tree rebuild), so an in-viewer tab switch
    /// updates the highlight without re-opening. Skips real directories: the viewer previews only
    /// files, so opening a folder would park a junk tab. A symlink — even to a directory — is a
    /// leaf that opens, matching `FileNode` and `FileViewerView.previewState`.
    private func selectionChanged(to newValue: URL?) {
        guard let newValue, newValue != activeURL, Self.isOpenable(newValue) else { return }
        onOpen(newValue)
    }

    /// Whether selecting `url` should open it in the viewer. False only for a *real* directory;
    /// files, and symlinks (even to directories), are openable leaves — the same classification
    /// `FileNode.init` and `FileViewerView.previewState` use. Reads the resource cache that
    /// `FileNode`'s directory listing already populated, so it isn't a fresh `stat` in the common
    /// case (and a row's URL always originates from that listing).
    private static func isOpenable(_ url: URL) -> Bool {
        let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        let isDirectory = values?.isDirectory ?? false
        let isSymbolicLink = values?.isSymbolicLink ?? false
        return !(isDirectory && !isSymbolicLink)
    }

    /// The file list. Top level shows the root's *children* (not a single root row), so the
    /// browser reads as "the contents of the workspace". `OutlineGroup` recurses through
    /// `children`, lazily loading each directory as it's expanded.
    private func tree(of rootNode: FileNode) -> some View {
        List(selection: $listSelection) {
            OutlineGroup(rootNode.children ?? [], children: \.children) { node in
                FileRow(node: node)
                    // Fill the row and give it one uniform hit shape so a click anywhere on it —
                    // crucially *on the name text*, not just the empty area beside it — registers.
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                    .tag(node.url)
                    // Drive selection ourselves rather than leaning on the `List`'s native
                    // row-click: that only fired in the cell's empty region, leaving clicks on the
                    // row's own content (the name) dead — the real bug. A `count: 1` tap fires
                    // immediately, so single-click stays instant (→ `onOpen` via `onChange`); a
                    // `count: 2` tap then pins. Opening the preview tab on the first click and
                    // promoting it on the second is the intended, lossless sequence (see `FileTabs`).
                    // Files only — pinning a directory would just show the viewer's "folder" state.
                    .simultaneousGesture(TapGesture(count: 1).onEnded { listSelection = node.url })
                    .simultaneousGesture(
                        TapGesture(count: 2).onEnded {
                            if !node.isDirectory { onOpenInNewTab(node.url) }
                        }
                    )
            }
        }
        .listStyle(.sidebar)
        // Open the picked file after the update pass (publishing `activeURL` is legal here).
        .onChange(of: listSelection) { _, newValue in selectionChanged(to: newValue) }
        // Keep the highlight tracking the active file when it changes from elsewhere — an in-viewer
        // tab switch or close. The `!=` guard makes this a no-op echo when they already agree.
        .onChange(of: activeURL) { _, newValue in
            if listSelection != newValue { listSelection = newValue }
        }
        .onAppear { listSelection = activeURL }
        .overlay {
            if (rootNode.children ?? []).isEmpty {
                ContentUnavailableView("Empty Folder", systemImage: "folder")
            }
        }
    }

    /// Shown when the workspace path isn't a readable directory (missing, a file, or no
    /// permission) — mirrors how the terminal panes surface a bad path rather than silently
    /// showing nothing (PLAN.md, "Edge cases").
    private var unavailable: some View {
        ContentUnavailableView(
            "Folder Unavailable",
            systemImage: "folder.badge.questionmark",
            description: Text(root.path)
        )
    }
}

/// One row in the file tree: an icon and the entry name. Directories get a folder icon;
/// files get a generic document icon. (Per-type icons / `NSWorkspace` thumbnails are a
/// possible later polish; the name is what matters for navigation.)
private struct FileRow: View {
    let node: FileNode

    var body: some View {
        Label {
            Text(node.name)
                .lineLimit(1)
                .truncationMode(.middle)
        } icon: {
            Image(systemName: node.isDirectory ? "folder" : "doc")
                .foregroundStyle(node.isDirectory ? Color.accentColor : .secondary)
        }
        .accessibilityIdentifier("file-row-\(node.name)")
    }
}
