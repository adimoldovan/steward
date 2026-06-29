import SwiftUI

/// The workspace file tree (PLAN.md "Architecture": top of the detail view's left column).
/// A `List` + `OutlineGroup` over a lazily-built `FileNode` tree rooted at the workspace
/// path; selecting a row publishes its URL through `selection`, which the file viewer
/// (#10) will observe. Directories expand in place via their disclosure triangles.
///
/// `selection` is a `URL?` rather than a `FileNode` so it stays valid across a tree rebuild
/// (the watcher in #11 will replace nodes wholesale): a URL identifies a file independently
/// of which `FileNode` instance currently represents it. Selecting a directory row is
/// allowed but means nothing to the viewer, which only previews files.
struct FileBrowserView: View {
    /// Workspace root to list. Expect an already-`~`-expanded file URL (see
    /// `Workspace.expandedPath`).
    let root: URL

    /// The currently selected entry's URL, surfaced to the parent so the viewer can track it.
    @Binding var selection: URL?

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
            // the same URL ids let `OutlineGroup` keep expansion state and `selection` (a URL)
            // stay valid across the swap; the rebuilt nodes re-read directory contents lazily, so
            // the listing reflects the new on-disk state.
            rootNode = FileNode(url: root)
        }
    }

    /// The file list. Top level shows the root's *children* (not a single root row), so the
    /// browser reads as "the contents of the workspace". `OutlineGroup` recurses through
    /// `children`, lazily loading each directory as it's expanded.
    private func tree(of rootNode: FileNode) -> some View {
        List(selection: $selection) {
            OutlineGroup(rootNode.children ?? [], children: \.children) { node in
                FileRow(node: node)
                    .tag(node.url)
            }
        }
        .listStyle(.sidebar)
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
    }
}
