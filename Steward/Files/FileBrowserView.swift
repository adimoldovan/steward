import AppKit
import SwiftUI

/// The workspace file tree (PLAN.md "Architecture": the detail view's left column). A `List` over a
/// recursive `DisclosureGroup` tree built from a lazily-loaded `FileNode` tree rooted at the
/// workspace path. A **single click** on a row opens it via `onOpen` (the viewer's reusable preview
/// tab); a **double click** pins it via `onOpenInNewTab`. The active tab's URL drives the row
/// highlight through `activeURL`. Directories expand in place via their disclosure triangles.
///
/// Expansion is driven by the injected `BrowserExpansion` rather than `OutlineGroup`'s internal
/// state: `OutlineGroup` gives no external hook, so its expansion is lost when the browser is rebuilt
/// on a workspace switch. Sourcing it from a retained, per-folder store keyed by URL makes expanded
/// folders persist across switches (#38) and stay valid across the watcher's wholesale tree rebuilds.
/// Each directory row observes only *its own* folder's state, so an expand/collapse re-renders just
/// that folder's subtree rather than the whole tree (#44) — see `DirectoryRow`.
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

    /// Which folders are expanded, retained outside the view so expansion survives a workspace
    /// switch (#38). Drives the recursive `DisclosureGroup` tree below — `OutlineGroup` keeps its
    /// expansion in transient view state with no external hook, so it can't persist across the
    /// browser being rebuilt on a switch.
    ///
    /// Held as a plain reference, **not** `@ObservedObject`: this view must *not* re-render on every
    /// expand/collapse. Instead each `DirectoryRow` observes only its own folder's `FolderExpansion`,
    /// so a toggle re-renders just that folder's subtree rather than the whole visible tree (#44).
    let expansion: BrowserExpansion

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
    /// browser reads as "the contents of the workspace". The `ForEach` sits *directly* in the `List`
    /// so `List` flattens it into rows (a custom wrapper view would collapse into a single row);
    /// each `FileNodeRow` then recurses through `children`, lazily loading each directory as it's
    /// expanded and driving expansion off `expansion`.
    private func tree(of rootNode: FileNode) -> some View {
        List(selection: $listSelection) {
            ForEach(rootNode.children ?? []) { node in
                FileNodeRow(
                    node: node,
                    root: root,
                    expansion: expansion,
                    onSelect: { listSelection = $0 },
                    onOpenInNewTab: onOpenInNewTab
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

/// One node of the file tree, recursively. Dispatches on kind: a directory with children becomes a
/// `DirectoryRow` (a `DisclosureGroup` that observes *its own* folder's expansion); files and empty
/// directories are plain leaf rows. Routing the directory case through its own view is what scopes
/// expansion observation to a single folder — only a `DirectoryRow` observes a `FolderExpansion`, so
/// a toggle invalidates just that row's subtree, not every realized row the way each row observing a
/// shared `BrowserExpansion` did (#44). Children load lazily: a directory's `children` is read to
/// decide whether it gets a disclosure triangle (mirroring what `OutlineGroup` did), but a collapsed
/// folder's subtree isn't walked until it's expanded.
private struct FileNodeRow: View {
    let node: FileNode
    let root: URL

    /// The retained per-folder expansion store. Held as a plain reference, **not** observed: this
    /// row only passes it down, and — for a directory — hands the row's own `FolderExpansion` to the
    /// observing `DirectoryRow`. Observing it here would reintroduce the whole-tree churn (#44).
    let expansion: BrowserExpansion

    /// Select a row (drives the `List` highlight and, via the browser, opens the preview tab).
    let onSelect: (URL) -> Void

    /// Double click on a file row: pin it as a new tab. The row no-ops this for directories.
    let onOpenInNewTab: (URL) -> Void

    var body: some View {
        // A directory with at least one child becomes a `DirectoryRow` (a `DisclosureGroup`); files
        // and empty directories are plain rows (no triangle), matching how `OutlineGroup` rendered a
        // leaf vs an empty listing. Reading `children` here is the same one-level-ahead load the old
        // `OutlineGroup(children:)` performed on every visible directory row.
        if node.isDirectory, !(node.children ?? []).isEmpty {
            DirectoryRow(
                node: node,
                root: root,
                expansion: expansion,
                folder: expansion.folder(for: node.url),
                onSelect: onSelect,
                onOpenInNewTab: onOpenInNewTab
            )
        } else {
            taggedRow(node: node, root: root, onSelect: onSelect, onOpenInNewTab: onOpenInNewTab)
        }
    }
}

/// The directory case of a tree row: a `DisclosureGroup` bound to — and observing — *only this*
/// folder's `FolderExpansion`. Because it observes a single per-folder object rather than a shared
/// set, expanding or collapsing this folder re-renders just this row and the subtree its `ForEach`
/// produces; sibling and ancestor rows observe different `FolderExpansion`s and stay put (#44). The
/// List-aware shapes — `DisclosureGroup` and the `ForEach` inside it — let `List` flatten the
/// subtree into real, selectable rows; the nested `ForEach` recurses back into `FileNodeRow`, so
/// each child directory in turn observes its own folder.
private struct DirectoryRow: View {
    let node: FileNode
    let root: URL

    /// Passed straight through to child rows so the recursion can vend each child its own folder.
    let expansion: BrowserExpansion

    /// This folder's expansion state — observed, so a toggle re-renders this row's subtree only.
    @ObservedObject var folder: FolderExpansion

    let onSelect: (URL) -> Void
    let onOpenInNewTab: (URL) -> Void

    var body: some View {
        DisclosureGroup(isExpanded: $folder.isExpanded) {
            ForEach(node.children ?? []) { child in
                FileNodeRow(
                    node: child,
                    root: root,
                    expansion: expansion,
                    onSelect: onSelect,
                    onOpenInNewTab: onOpenInNewTab
                )
            }
        } label: {
            taggedRow(node: node, root: root, onSelect: onSelect, onOpenInNewTab: onOpenInNewTab)
        }
    }
}

/// One tagged `FileRow`, shared by the leaf and directory-label cases. The select/pin gestures live
/// *inside* `FileRow`, scoped to the name region only, so they don't fire when the trailing copy
/// button is clicked (#32); the `.tag` drives the `List`'s selection highlight for the whole row.
@MainActor
private func taggedRow(
    node: FileNode,
    root: URL,
    onSelect: @escaping (URL) -> Void,
    onOpenInNewTab: @escaping (URL) -> Void
) -> some View {
    FileRow(
        node: node,
        root: root,
        onSelect: { onSelect(node.url) },
        onOpenInNewTab: { onOpenInNewTab(node.url) }
    )
    .tag(node.url)
}

/// One row in the file tree: an icon, the entry name, and a copy-path button revealed on hover
/// (#32). Directories get the accent-colored folder icon; files get a per-type SF Symbol from
/// `FileIcon` (#40), so a `.swift`, an image, and a JSON file read differently at a glance.
///
/// The row owns its select/pin gestures (rather than the caller wrapping them around the whole
/// row) so they can be scoped to the **name region only** — clicking the trailing copy button
/// then copies without also selecting/opening the row.
private struct FileRow: View {
    let node: FileNode

    /// Workspace root, used to render the copied path relative to it.
    let root: URL

    /// Single click (or keyboard move) onto the name: select the row (→ opens in the preview tab).
    let onSelect: () -> Void

    /// Double click on the name: pin a file as a new tab. The caller no-ops this for directories.
    let onOpenInNewTab: () -> Void

    @State private var hovering = false

    var body: some View {
        HStack(spacing: 4) {
            name
                // The name takes all the row width left of the copy button and carries the
                // select/pin gestures. Filling it (`maxWidth: .infinity`) and giving it one uniform
                // hit shape makes a click anywhere across it — crucially *on the text*, not just the
                // empty area beside it — register. The trailing copy button sits outside this region
                // with its own hit area, so clicking it copies without also selecting/opening the
                // row; the only spot the name's gestures don't cover is the button itself (where a
                // copy, not a pin, is the intended action).
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                // Drive selection ourselves rather than leaning on the `List`'s native row-click:
                // that only fired in the cell's empty region, leaving clicks on the row's own
                // content (the name) dead — the real bug. A `count: 1` tap fires immediately, so
                // single-click stays instant (→ `onOpen` via `onChange`); a `count: 2` tap then
                // pins. Opening the preview tab on the first click and promoting it on the second is
                // the intended, lossless sequence (see `FileTabs`). Files only — pinning a directory
                // would just show the viewer's "folder" state.
                .simultaneousGesture(TapGesture(count: 1).onEnded { onSelect() })
                .simultaneousGesture(
                    TapGesture(count: 2).onEnded {
                        if !node.isDirectory { onOpenInNewTab() }
                    }
                )

            copyButton
        }
        .onHover { hovering = $0 }
    }

    private var name: some View {
        Label {
            Text(node.name)
                // Match the workspace sidebar rows' `.body` size: a `.sidebar` `List` otherwise
                // renders rows in a larger default source-list font, making the file tree read
                // bigger than the workspace list beside it.
                .font(.body)
                .lineLimit(1)
                .truncationMode(.middle)
        } icon: {
            if node.isDirectory {
                Image(systemName: "folder")
                    .foregroundStyle(Color.accentColor)
            } else {
                let icon = FileIcon.category(for: node.url)
                Image(systemName: icon.symbol)
                    .foregroundStyle(icon.color)
            }
        }
        // Kept on the name leaf (not the HStack) so the row still surfaces as a `StaticText` with
        // this identifier — what `FileSelectionUITests` queries. On the multi-child HStack it would
        // become a container group and the id wouldn't reach the name text.
        .accessibilityIdentifier("file-row-\(node.name)")
    }

    /// Copy-path button, shown only on hover. Plain click copies the workspace-relative path;
    /// Shift-click copies the absolute path. Hidden via opacity (so the row layout doesn't jump on
    /// hover) and made non-interactive while hidden so its slot can't catch stray clicks.
    private var copyButton: some View {
        Button(action: copyPath) {
            Image(systemName: "doc.on.doc")
                .font(.caption)
        }
        .buttonStyle(.borderless)
        .opacity(hovering ? 1 : 0)
        .allowsHitTesting(hovering)
        .help("Copy path (⇧ for absolute)")
        .accessibilityLabel("Copy path of \(node.name)")
        .accessibilityIdentifier("file-row-copy-\(node.name)")
    }

    private func copyPath() {
        // SwiftUI `Button` actions don't deliver the triggering event's modifiers, so read the
        // keyboard state directly: Shift → absolute path, otherwise workspace-relative. This is the
        // *live* state at action time, not the event's flags — fine here since the action runs
        // synchronously on the main actor right after the click.
        let absolute = NSEvent.modifierFlags.contains(.shift)
        let text = FilePathFormatter.copyText(for: node.url, relativeTo: root, absolute: absolute)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }
}
