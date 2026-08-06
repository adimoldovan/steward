import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The drag payload for a file-tree entry (f-125): the entry's file URL, carried under the standard
/// `public.file-url` type (own-process visibility, so nothing is promised to other apps).
///
/// Built on AppKit's `NSItemProvider` + `.onDrag`/`.onDrop` rather than SwiftUI's
/// `Transferable`/`.draggable`/`.dropDestination`, which didn't work inside this gesture-laden
/// `.sidebar` `List`: `.draggable` began a drag only from the thin strips above/below the row's name
/// (the name's `.contentShape` + tap gestures own its hit area), and no `.dropDestination` ever engaged.
/// The AppKit drag source starts anywhere on the row and coexists with the row's tap gestures.
///
/// A *standard* type (not a custom `UTType(exportedAs:)`) because a dynamically-registered exported
/// identifier that isn't declared in `Info.plist` didn't match on the drop side — `.onDrop` never fired.
/// `public.file-url` always resolves, so the match is reliable. The trade-off is that an *external*
/// file drag (from Finder, say) offers this type too, so the drop side no longer distinguishes the
/// tree's own drags by type; `FileBrowserView.performMove` instead ignores any source that isn't under
/// the workspace root, which screens out foreign drags (a Finder file dropped on a row). That guard
/// compares unresolved paths, so an entry surfaced through a symlinked directory counts as in-workspace
/// and moves *through* the link, the same relocation Finder would perform.
enum DraggedFileEntry {
    private static var typeIdentifier: String { UTType.fileURL.identifier }

    /// An `NSItemProvider` carrying `url` under `public.file-url`, visible only within this process.
    static func itemProvider(for url: URL) -> NSItemProvider {
        let provider = NSItemProvider()
        let payload = url.dataRepresentation
        provider.registerDataRepresentation(forTypeIdentifier: typeIdentifier, visibility: .ownProcess) { completion in
            completion(payload, nil)
            return nil
        }
        return provider
    }

    /// Decode the dragged entry's URL from a drop's `providers` and hand it to `perform` on the main
    /// actor. Returns whether a matching provider was found — the value `.onDrop`'s closure returns.
    /// `perform` is `@MainActor` (so it's `Sendable`): `loadDataRepresentation`'s completion runs off
    /// the main thread, and the move it triggers touches main-actor UI state.
    static func load(from providers: [NSItemProvider], perform: @escaping @MainActor (URL) -> Void) -> Bool {
        // A tree drag carries exactly one entry, so only the first matching provider is used.
        guard let provider = providers.first(where: { $0.hasItemConformingToTypeIdentifier(typeIdentifier) }) else {
            return false
        }
        provider.loadDataRepresentation(forTypeIdentifier: typeIdentifier) { data, _ in
            guard let data, let url = URL(dataRepresentation: data, relativeTo: nil) else { return }
            Task { @MainActor in perform(url) }
        }
        return true
    }
}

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

    /// Whether an open editor tab under this path has unsaved edits (#73). Consulted before a rename:
    /// renaming moves the file on disk while the edits live only in memory, so the browser refuses and
    /// asks the user to save first rather than silently dropping them.
    let hasUnsavedEdits: (URL) -> Bool

    /// A row's context menu (#73) moved this path to the Trash. The browser has already performed the
    /// deletion; this lets the owner close any open tab pointing at it (or, for a folder, at anything
    /// beneath it). The watcher rebuilds the tree separately, so this is only about tab cleanup.
    let onDeleted: (URL) -> Void

    /// A row's context menu (#73) renamed the entry at the first URL to the second. Same contract as
    /// `onDeleted`: the move is done; the owner reconciles open tabs for the old path (the renamed
    /// file now lives at the new one, un-opened).
    let onRenamed: (URL, URL) -> Void

    /// A drag-and-drop (f-125) moved the entry at the first URL to the second (same name, new parent).
    /// Same contract as `onRenamed`: the move is done on disk; the owner reconciles open tabs for the
    /// old path. Kept distinct from `onRenamed` so the two intents read clearly at the call site even
    /// though both reconcile tabs the same way.
    let onMoved: (URL, URL) -> Void

    /// The `FileSystemWatcher`'s tree-scoped change counter (#11, `treeChangeCount`). Each advance
    /// means a *listed* file changed beneath `root` — batches confined to ignored dirs like `.git/`
    /// or `node_modules/` are filtered out upstream (Fizzy f-85), so the tree isn't rebuilt for
    /// changes it never shows. On an advance the tree is rebuilt from disk. An opaque token rather
    /// than the changed paths: any create/delete/rename can reshape the listing, so the whole tree
    /// is refreshed rather than trying to patch individual nodes — the wholesale rebuild `FileNode`'s
    /// lazy, URL-keyed design was written to accommodate.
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

    /// The entry a "Rename…" context-menu action is currently targeting, or `nil` when the rename
    /// alert is dismissed. Owned once here rather than per-row so a single alert serves the whole tree.
    @State private var pendingRename: URL?

    /// The editable text bound to the rename alert's field, seeded with the entry's current name.
    @State private var renameText = ""

    /// The pending "New File…"/"New Folder…" action (f-124): the kind to create and the directory to
    /// create it in, or `nil` when the create alert is dismissed. Owned once here (like `pendingRename`)
    /// so a single name-prompt alert serves the whole tree.
    @State private var pendingCreate: PendingCreate?

    /// The editable text bound to the create alert's field. Starts empty — a new entry has no existing
    /// name to seed.
    @State private var createText = ""

    /// The entry a "Move to Trash" context-menu action is confirming, or `nil` when the confirm alert
    /// is dismissed. Deletion is destructive (even to the Trash), so it's confirmed before running.
    @State private var pendingDelete: URL?

    /// A message from a failed rename or trash operation, shown in an alert. `nil` when none is
    /// pending. Presented separately from the two action alerts so a failure is always surfaced.
    @State private var operationError: String?

    /// Whether a drag is currently over the List's root drop zone (f-125), driving the accent border
    /// that signals "drop here to move to the workspace root". Scoped to the empty area below the rows —
    /// row drop targets are innermost and handle their own hover — so it lights up only when a top-level
    /// drop would land at the root.
    @State private var rootDropTargeted = false

    /// The top-level *file* row a drag is hovering (f-184), whose drop lands at the root. Kept separate
    /// from `rootDropTargeted` — which SwiftUI owns as the List drop zone's `isTargeted` binding — so the
    /// two aren't the same `@State` with nondeterministic last-writer-wins ordering across a
    /// gap↔row crossing; the overlay ORs both. URL-guarded so a sibling swap can't clear it early.
    @State private var targetedTopLevelFile: URL?

    /// Whether the launch-restore reveal has already run for this mount (#91). Set on the first
    /// `onAppear` so a later reappearance doesn't re-reveal the active file; reset only when the view
    /// is rebuilt (a workspace switch), which is exactly when a fresh reveal is wanted.
    @State private var didInitialReveal = false

    /// A pending create action's target: what to make and the directory to make it in. Seeds the
    /// create alert's title (file vs folder) and drives `commitCreate`.
    private struct PendingCreate {
        let kind: FileOperations.CreateKind
        let directory: URL
    }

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
    /// updates the highlight without re-opening. Skips directories: the viewer previews only
    /// files, so opening a folder would park a junk tab. A symlink to a directory is a browsable
    /// folder too (skipped); only a symlink to a *file* opens — matching `FileNode` and
    /// `FileViewerView.previewState`.
    private func selectionChanged(to newValue: URL?) {
        guard let newValue, newValue != activeURL, Self.isOpenable(newValue) else { return }
        onOpen(newValue)
    }

    /// Expand the active file's ancestor folders and scroll its row into view (#91), so focusing a
    /// pinned file view — a tab-bar click, a command-palette open, or the launch-restore of the
    /// active tab (#38) — reveals it in the tree rather than leaving the highlight on a collapsed,
    /// off-screen row. A no-op when no file is active (nothing selected, or a diff tab, whose
    /// `activeURL` reads nil) or before the tree has loaded.
    private func revealActiveFile(using proxy: ScrollViewProxy) {
        guard let rootNode, let target = activeURL else { return }
        for directory in rootNode.directoriesToReveal(target) {
            expansion.folder(for: directory).isExpanded = true
        }
        scrollIntoView(target, using: proxy, retriesRemaining: 3)
    }

    /// Scroll the tree so `target`'s row is visible. Deferred to a later runloop turn because the
    /// ancestor expansion in `revealActiveFile` realizes that row on the *next* update — scrolling
    /// synchronously would target a row not yet in the list. Retried a few times so a deep ancestor
    /// chain whose rows realize across more than one pass still lands: `scrollTo` to an absent id is
    /// a harmless no-op, to a visible one it does nothing (no recentering with the default anchor),
    /// so the extra attempts neither jump an already-shown row nor fight the user. `self` is a value
    /// type, so the `Task` closes over a cheap copy (no lifetime to extend); if a workspace switch
    /// discards this view mid-defer, the captured `proxy` just points at a gone list and `scrollTo`
    /// no-ops.
    private func scrollIntoView(_ target: URL, using proxy: ScrollViewProxy, retriesRemaining: Int) {
        Task { @MainActor in
            proxy.scrollTo(target)
            guard retriesRemaining > 0 else { return }
            scrollIntoView(target, using: proxy, retriesRemaining: retriesRemaining - 1)
        }
    }

    /// Whether selecting `url` should open it in the viewer. False for any directory — real or a
    /// browsable symlink to one — since the viewer previews only files; a symlink to a *file* is
    /// openable. Matches `FileNode`'s "symlinked dir is a directory" classification and
    /// `FileViewerView.previewState`. `.isDirectoryKey` describes the link itself, not its target,
    /// so a symlink is resolved and its target stat'd; a plain entry uses the cache that
    /// `FileNode`'s directory listing already populated (no fresh `stat`).
    private static func isOpenable(_ url: URL) -> Bool {
        let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        if values?.isSymbolicLink ?? false {
            let resolved = url.resolvingSymlinksInPath()
            let targetIsDirectory = (try? resolved.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory ?? false
            return !targetIsDirectory
        }
        return !(values?.isDirectory ?? false)
    }

    // MARK: - Context-menu actions (#73)

    /// Open the create alert for a new file or folder in `directory` (f-124). Clears the field first so
    /// a prior create's text doesn't linger. The row context menu resolves `directory` — the entry
    /// itself for a folder row, its parent for a file row — so creation always targets a real directory.
    private func beginCreate(_ kind: FileOperations.CreateKind, in directory: URL) {
        createText = ""
        pendingCreate = PendingCreate(kind: kind, directory: directory)
    }

    /// "New File…"/"New Folder…" aimed at the workspace root (f-178), shared by the two places that
    /// offer creation at the top level: the empty-tree overlay and the List background's context menu.
    /// Row menus resolve their own target directory, so they build their own buttons.
    @ViewBuilder
    private var createAtRootButtons: some View {
        Button("New File…") { beginCreate(.file, in: root) }
        Button("New Folder…") { beginCreate(.folder, in: root) }
    }

    /// Apply the create alert's text. On success, expand the target directory so the new entry is
    /// visible even if the folder was collapsed, and open a new *file* in the preview tab (which also
    /// reveals it via the `activeURL` reveal) — a new folder can't be previewed, so it's just revealed
    /// in place. A failure (invalid name, collision, or filesystem error) is surfaced. The watcher
    /// rebuilds the tree so the new entry appears as a row.
    private func commitCreate(_ pending: PendingCreate) {
        switch FileOperations.create(pending.kind, named: createText, in: pending.directory) {
        case .created(let url):
            expansion.folder(for: pending.directory).isExpanded = true
            if pending.kind == .file { onOpen(url) }
        case .failed(let message):
            presentError(message)
        }
    }

    /// Open the rename alert for `url`, seeding the field with its current name so the user edits
    /// rather than retypes.
    private func beginRename(_ url: URL) {
        renameText = url.lastPathComponent
        pendingRename = url
    }

    /// Apply the rename alert's text to `url`. Refused (with a prompt to save first) when an open tab
    /// under `url` has unsaved edits, since the rename would move the file out from under the in-memory
    /// buffer. An unchanged name does nothing; a failure (invalid name, collision, or a filesystem
    /// error) is surfaced; success notifies the owner so it can reconcile open tabs.
    private func commitRename(_ url: URL) {
        if hasUnsavedEdits(url) {
            presentError("Save your changes to “\(url.lastPathComponent)” before renaming it.")
            return
        }
        switch FileOperations.rename(url, to: renameText) {
        case .renamed(let newURL): onRenamed(url, newURL)
        case .unchanged: break
        case .failed(let message): presentError(message)
        }
    }

    /// Move `url` to the Trash (from the delete confirm alert). A failure is surfaced; success
    /// notifies the owner so it can close any open tab for the path or its subtree.
    private func commitDelete(_ url: URL) {
        if let message = FileOperations.moveToTrash(url) {
            presentError(message)
        } else {
            onDeleted(url)
        }
    }

    /// Move `source` into `directory` — a drag-and-drop drop (f-125). Guarded like a rename: refused
    /// (with a prompt to save first) when an open tab under `source` has unsaved edits, since the move
    /// relocates the file out from under its in-memory buffer. On success, expand the destination folder
    /// so the moved entry is visible even if it was collapsed, and notify the owner to reconcile open
    /// tabs for the old path. Dropping an entry onto its own folder is a silent no-op; any failure
    /// (dropping a folder into itself, a name collision, or a filesystem error) is surfaced.
    private func performMove(_ source: URL, into directory: URL) {
        // Ignore a drop whose source isn't part of this workspace's tree. The drag carries a plain
        // `public.file-url`, so a foreign drag (a file from Finder) reaches here too; moving that would
        // pull an outside file into the workspace, so anything not under `root` is dropped silently. The
        // comparison is on unresolved paths, so an entry surfaced through a symlinked directory counts as
        // in-workspace and moves through the link (as Finder would) — this screens foreign drags, not
        // symlink traversal (f-125).
        guard FileOperations.isSelfOrDescendant(source, of: root) else { return }
        if hasUnsavedEdits(source) {
            presentError("Save your changes to “\(source.lastPathComponent)” before moving it.")
            return
        }
        switch FileOperations.move(source, into: directory) {
        case .moved(let newURL):
            expansion.folder(for: directory).isExpanded = true
            onMoved(source, newURL)
        case .unchanged:
            break
        case .failed(let message):
            presentError(message)
        }
    }

    /// Surface `message` in the error alert, deferred to the next runloop tick. The rename/delete
    /// commits run from an alert button, which dismisses that alert this cycle; presenting a second
    /// alert in the same cycle is swallowed by SwiftUI, so let the first finish dismissing first.
    private func presentError(_ message: String) {
        Task { @MainActor in operationError = message }
    }

    /// The delete confirmation's body, noting a *real* folder deletes its whole subtree. Even
    /// though a symlinked directory is now browsable, trashing one removes only the link (not the
    /// target's contents), so it keeps the plain, no-subtree wording — hence the real-directory
    /// check stays.
    private func deleteMessage(for url: URL) -> String {
        let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        let isRealDirectory = (values?.isDirectory ?? false) && !(values?.isSymbolicLink ?? false)
        let scope = isRealDirectory ? " and everything inside it" : ""
        return "“\(url.lastPathComponent)”\(scope) will be moved to the Trash. You can restore it from there."
    }

    /// The file list. Top level shows the root's *children* (not a single root row), so the
    /// browser reads as "the contents of the workspace". The `ForEach` sits *directly* in the `List`
    /// so `List` flattens it into rows (a custom wrapper view would collapse into a single row);
    /// each `FileNodeRow` then recurses through `children`, lazily loading each directory as it's
    /// expanded and driving expansion off `expansion`.
    private func tree(of rootNode: FileNode) -> some View {
        // Wrapped in a `ScrollViewReader` so focusing a file view can scroll its row into view (#91);
        // the proxy reaches every modifier below, including the `activeURL`/appear reveal triggers.
        ScrollViewReader { proxy in
            List(selection: $listSelection) {
                ForEach(rootNode.children ?? []) { node in
                    FileNodeRow(
                        node: node,
                        root: root,
                        expansion: expansion,
                        onSelect: { listSelection = $0 },
                        onOpenInNewTab: onOpenInNewTab,
                        onCreate: beginCreate,
                        onRename: beginRename,
                        onDelete: { pendingDelete = $0 },
                        onMove: performMove,
                        // A hovered top-level *file* highlights the root drop zone (f-184), its parent.
                        // Guard the clear on the row's URL so a sibling swap's stray leave can't drop it.
                        onDropTargetedNotifyParent: { targeted in
                            if targeted {
                                targetedTopLevelFile = node.url
                            } else if targetedTopLevelFile == node.url {
                                targetedTopLevelFile = nil
                            }
                        }
                    )
                }
            }
            .listStyle(.sidebar)
            // Compact, CodeEdit-style row density: a `.sidebar` `List` reserves a tall default row
            // height; lowering the floor lets the 11pt rows pack tightly.
            .environment(\.defaultMinListRowHeight, 22)
            // Root drop zone (f-125): the empty area below the rows moves the dragged entry to the
            // workspace root. Row drop targets sit inside the List and are innermost, so a drop *over* a
            // row is handled there; only a drop in the uncovered gap falls through to here — the one way
            // to move an entry back up to the top level when no top-level file row is under the cursor.
            .onDrop(of: [.fileURL], isTargeted: $rootDropTargeted) { providers in
                DraggedFileEntry.load(from: providers) { performMove($0, into: root) }
            }
            .overlay {
                // Lit by the List's own drop zone (a drop in the gap below the rows) or by a hovered
                // top-level file whose drop also lands at the root (f-184) — separate sources so neither
                // clobbers the other.
                if rootDropTargeted || targetedTopLevelFile != nil {
                    RoundedRectangle(cornerRadius: 6)
                        .strokeBorder(Color.accentColor, lineWidth: 2)
                        .allowsHitTesting(false)
                }
            }
            // Create at the root (f-178). Sits on the List for the same reason the root drop zone above
            // does: a row's own context menu is innermost — and covers the row's full width, including
            // the disclosure triangle and indent — so only the uncovered gap below the rows lands here.
            // That means this reaches the root only while a gap exists; a folders-only top level long
            // enough to fill the pane still has no root affordance (a header "+" would, f-178 weighed it).
            .contextMenu { createAtRootButtons }
            // Create (f-124): a single text-field alert for the whole tree, targeting `pendingCreate`.
            // The title reflects the kind so the same alert reads as "New File"/"New Folder".
            .alert(
                pendingCreate?.kind == .folder ? "New Folder" : "New File",
                isPresented: $pendingCreate.isPresent(),
                presenting: pendingCreate
            ) { pending in
                TextField("Name", text: $createText)
                // Block an empty or malformed name (e.g. containing "/") at the button rather than
                // letting it commit and surface a deferred "Operation Failed" alert (f-182). Collision
                // with an existing entry still runs in `commitCreate`, which knows the target directory.
                Button("Create") { commitCreate(pending) }
                    .disabled(FileOperations.nameValidationError(newName: createText) != nil)
                Button("Cancel", role: .cancel) {}
            } message: { pending in
                Text("Enter a name for the new \(pending.kind == .folder ? "folder" : "file") in “\(pending.directory.lastPathComponent)”.")
            }
            // Rename (#73): a single text-field alert for the whole tree, targeting `pendingRename`.
            .alert(
                "Rename “\(pendingRename?.lastPathComponent ?? "")”",
                isPresented: $pendingRename.isPresent(),
                presenting: pendingRename
            ) { url in
                TextField("Name", text: $renameText)
                // Same as create (f-182): reject an empty/malformed name at the button. A name equal to
                // the current one stays enabled — `commitRename` treats it as a silent no-op.
                Button("Rename") { commitRename(url) }
                    .disabled(FileOperations.nameValidationError(newName: renameText) != nil)
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("Enter a new name.")
            }
            // Delete (#73): move-to-Trash is recoverable but still confirmed, so a mis-click can't drop
            // a file (or a whole folder's subtree) unseen.
            .alert(
                "Move “\(pendingDelete?.lastPathComponent ?? "")” to the Trash?",
                isPresented: $pendingDelete.isPresent(),
                presenting: pendingDelete
            ) { url in
                Button("Move to Trash", role: .destructive) { commitDelete(url) }
                Button("Cancel", role: .cancel) {}
            } message: { url in
                Text(deleteMessage(for: url))
            }
            // Any rename/trash failure surfaces here rather than failing silently.
            .alert(
                "Operation Failed",
                isPresented: $operationError.isPresent(),
                presenting: operationError
            ) { _ in
                Button("OK", role: .cancel) {}
            } message: { message in
                Text(message)
            }
            // Open the picked file after the update pass (publishing `activeURL` is legal here).
            .onChange(of: listSelection) { _, newValue in selectionChanged(to: newValue) }
            // Keep the highlight tracking the active file when it changes from elsewhere — an in-viewer
            // tab switch, a command-palette open, or a close. The `!=` guard makes this a no-op echo
            // when they already agree, so the browser's *own* row click (which set `listSelection`
            // first) doesn't re-reveal and recenter a row the user just clicked; only an outside change
            // does.
            .onChange(of: activeURL) { _, newValue in
                guard listSelection != newValue else { return }
                listSelection = newValue
                revealActiveFile(using: proxy)
            }
            .onAppear {
                listSelection = activeURL
                // Reveal the restored active file *once* per mount (#91): `onChange(of: activeURL)`
                // won't fire for a value already set when the browser first mounts (launch restore,
                // #38). Gated so a later reappearance — a split hiding/showing this column, say —
                // doesn't re-expand a folder the user has since collapsed or re-yank the scroll. A
                // workspace switch rebuilds this view (`.id(workspaceRootURL)` upstream), resetting the
                // flag, so the new workspace's active file is revealed too.
                if !didInitialReveal {
                    didInitialReveal = true
                    revealActiveFile(using: proxy)
                }
            }
            // Create actions on the empty-tree state (f-178): with no rows, the List's gap menu above is
            // the only other way to reach the root, so the overlay carries the buttons itself.
            .overlay {
                if (rootNode.children ?? []).isEmpty {
                    ContentUnavailableView {
                        Label("Empty Folder", systemImage: "folder")
                    } actions: {
                        createAtRootButtons
                    }
                }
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

    /// Context-menu "New File…"/"New Folder…" for this row (f-124). The `URL` is the directory to
    /// create in — the row resolves it (the folder itself, or a file's parent) before calling.
    let onCreate: (FileOperations.CreateKind, URL) -> Void

    /// Context-menu "Rename…" for this row's entry (#73).
    let onRename: (URL) -> Void

    /// Context-menu "Move to Trash" for this row's entry (#73).
    let onDelete: (URL) -> Void

    /// A drag-and-drop dropped the entry at the first URL onto this row's target directory — the second
    /// URL (f-125). The row resolves the target (itself for a folder, its parent for a file) before
    /// calling, so this always carries a real destination directory.
    let onMove: (URL, URL) -> Void

    /// Notifies the enclosing folder that a drag is hovering *this* row when this row is a file (f-184),
    /// so the folder highlights as the real drop target rather than the file. Ignored for directory
    /// rows, whose drop target is themselves. Set by the container: the browser (→ root highlight) at
    /// the top level, or the parent `DirectoryRow` for a nested row.
    let onDropTargetedNotifyParent: (Bool) -> Void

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
                onOpenInNewTab: onOpenInNewTab,
                onCreate: onCreate,
                onRename: onRename,
                onDelete: onDelete,
                onMove: onMove
            )
        } else {
            // A leaf: an empty directory highlights itself (its drop target is itself); a file reports
            // its hover up so its parent folder highlights instead of the file (f-184).
            taggedRow(
                node: node, root: root,
                onSelect: onSelect, onOpenInNewTab: onOpenInNewTab,
                onCreate: onCreate, onRename: onRename, onDelete: onDelete, onMove: onMove,
                showsLocalDropHighlight: node.isDirectory,
                onDropTargetedChanged: node.isDirectory ? { _ in } : onDropTargetedNotifyParent
            )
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
    let onCreate: (FileOperations.CreateKind, URL) -> Void
    let onRename: (URL) -> Void
    let onDelete: (URL) -> Void
    let onMove: (URL, URL) -> Void

    /// A drag is hovering this folder's own label (f-184) — its drop target is itself. Drives the
    /// highlight and the spring-load timer.
    @State private var selfDropTargeted = false

    /// The direct *file* child a drag is currently hovering (f-184), whose drop lands in this folder —
    /// so the folder highlights as their real target. Tracked as the child's URL, not a shared bool, so
    /// dragging straight from one file child to a sibling is race-free: the leaving child only clears the
    /// highlight if it's still the recorded one, so a late leave can't cancel a fresh sibling's enter.
    @State private var targetedChildFile: URL?

    /// Supersedes a pending spring-load auto-expand when the hover moves on before the delay elapses.
    @State private var springToken = 0

    var body: some View {
        DisclosureGroup(isExpanded: $folder.isExpanded) {
            ForEach(node.children ?? []) { child in
                FileNodeRow(
                    node: child,
                    root: root,
                    expansion: expansion,
                    onSelect: onSelect,
                    onOpenInNewTab: onOpenInNewTab,
                    onCreate: onCreate,
                    onRename: onRename,
                    onDelete: onDelete,
                    onMove: onMove,
                    // A hovered child *file* highlights this folder, its drop target (f-184). Guard the
                    // clear on the child's own URL so a sibling swap's stray leave can't drop the highlight.
                    onDropTargetedNotifyParent: { targeted in
                        if targeted {
                            targetedChildFile = child.url
                        } else if targetedChildFile == child.url {
                            targetedChildFile = nil
                        }
                    }
                )
            }
        } label: {
            taggedRow(
                node: node, root: root,
                onSelect: onSelect, onOpenInNewTab: onOpenInNewTab,
                onCreate: onCreate, onRename: onRename, onDelete: onDelete, onMove: onMove,
                externalDropHighlight: selfDropTargeted || targetedChildFile != nil,
                onDropTargetedChanged: dropTargetedChanged
            )
        }
    }

    /// Handle the label's drag-hover transitions (f-184): track it for the highlight, and — for a
    /// collapsed folder — spring-expand after a short dwell so a drag can descend into it without
    /// clicking the triangle first. The delayed expand is guarded by `springToken` and a live
    /// re-check of `selfDropTargeted`, so a hover that leaves before the delay never opens the folder.
    private func dropTargetedChanged(_ targeted: Bool) {
        selfDropTargeted = targeted
        guard targeted, !folder.isExpanded else { return }
        springToken += 1
        let token = springToken
        Task {
            try? await Task.sleep(for: .seconds(0.6))
            if springToken == token, selfDropTargeted, !folder.isExpanded {
                folder.isExpanded = true
            }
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
    onOpenInNewTab: @escaping (URL) -> Void,
    onCreate: @escaping (FileOperations.CreateKind, URL) -> Void,
    onRename: @escaping (URL) -> Void,
    onDelete: @escaping (URL) -> Void,
    onMove: @escaping (URL, URL) -> Void,
    showsLocalDropHighlight: Bool = false,
    externalDropHighlight: Bool = false,
    onDropTargetedChanged: @escaping (Bool) -> Void = { _ in }
) -> some View {
    // The directory this row targets, both for a "New File…"/"New Folder…" create and for a
    // drag-and-drop drop (f-125): inside a directory row, or alongside a file row (its parent). A
    // symlinked directory counts as a directory (matching `FileNode`), so both resolve through the link
    // into its target.
    let targetDirectory = node.isDirectory ? node.url : node.url.deletingLastPathComponent()
    return FileRow(
        node: node,
        root: root,
        onSelect: { onSelect(node.url) },
        onOpenInNewTab: { onOpenInNewTab(node.url) },
        onCreate: { onCreate($0, targetDirectory) },
        onRename: { onRename(node.url) },
        onDelete: { onDelete(node.url) },
        onMove: { onMove($0, targetDirectory) },
        showsLocalDropHighlight: showsLocalDropHighlight,
        externalDropHighlight: externalDropHighlight,
        onDropTargetedChanged: onDropTargetedChanged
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

    /// Context-menu "New File…"/"New Folder…" (f-124): asks the browser to open its create alert for
    /// the given kind. The caller has already bound the target directory (this row's folder, or a
    /// file row's parent), so this only carries the kind.
    let onCreate: (FileOperations.CreateKind) -> Void

    /// Context-menu "Rename…" (#73): asks the browser to open its rename alert for this entry.
    let onRename: () -> Void

    /// Context-menu "Move to Trash" (#73): asks the browser to confirm and trash this entry.
    let onDelete: () -> Void

    /// A drag-and-drop dropped the entry at this URL onto this row (f-125), moving it into the row's
    /// target directory (bound by the caller: this row's folder, or a file row's parent).
    let onMove: (URL) -> Void

    /// Whether this row draws its *own* drop highlight from `isDropTargeted` (f-184). True for a row
    /// whose drop target is the row itself — a folder. False for a file row, whose drop lands in its
    /// parent directory: it reports its targeting up via `onDropTargetedChanged` so the parent folder's
    /// row highlights instead, rather than the file lighting up under the cursor.
    var showsLocalDropHighlight = false

    /// An externally-decided highlight (f-184) for a directory row whose highlight is owned by the
    /// enclosing `DirectoryRow` — lit when the folder itself, or one of its child file rows, is the
    /// drop target. OR-ed with the local highlight so both drivers show.
    var externalDropHighlight = false

    /// Reports this row's drag-hover transitions (f-184): a file row routes it to its parent folder's
    /// highlight, a directory label routes it to its `DirectoryRow` (which also spring-expands on it).
    var onDropTargetedChanged: (Bool) -> Void = { _ in }

    @State private var hovering = false

    /// Whether a drag is currently hovering this row (f-125), bound to `.onDrop`. Drives the local
    /// highlight only when `showsLocalDropHighlight`; otherwise it's reported up via `onDropTargetedChanged`.
    @State private var isDropTargeted = false

    /// Briefly true right after the copy button is used (f-184) so it flips to a checkmark — otherwise
    /// a click gives no sign the path landed on the pasteboard. A token guards the reset so a rapid
    /// second copy isn't cleared early by the first's timer.
    @State private var didCopy = false
    @State private var copyToken = 0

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
        // Drop highlight (f-125, f-184): tint the row while a drag targets the folder it represents —
        // its own folder for a directory row, or (for a file's parent) the folder row above, driven by
        // `externalDropHighlight`. A file row itself never lights up; it reports to its parent instead.
        .background {
            if showsLocalDropHighlight && isDropTargeted || externalDropHighlight {
                RoundedRectangle(cornerRadius: 4).fill(Color.accentColor.opacity(0.15))
            }
        }
        // Report hover transitions so a file row can highlight its parent folder and a folder row can
        // spring-expand (f-184). Kept off the highlight path so the two concerns stay separable.
        .onChange(of: isDropTargeted) { _, targeted in onDropTargetedChanged(targeted) }
        .onHover { hovering = $0 }
        // Right-click actions on the row (#73). Reveal-in-Finder is self-contained (no tab
        // reconciliation), so it runs here directly; rename/delete bubble up to the browser, which
        // owns their alerts and notifies the viewer to reconcile open tabs.
        .contextMenu {
            // Create actions (f-124) sit at the top: inside a folder row, or beside a file row (the
            // browser resolves the target directory). New entries are the most common thing to reach
            // for on a right-click, so they lead.
            Button("New File…") { onCreate(.file) }
            Button("New Folder…") { onCreate(.folder) }
            Divider()
            Button("Rename…", action: onRename)
            Button("Reveal in Finder") { ExternalApps.revealInFinder(node.url) }
            Divider()
            // Copy-path from the right-click menu (f-179), where users look for it — the hover-only
            // copy button (which the ⇧ modifier splits into relative/absolute) is easy to miss. Same
            // `FilePathFormatter` the button uses, so the two stay consistent.
            Button("Copy Path") {
                Clipboard.write(FilePathFormatter.copyText(for: node.url, relativeTo: root, absolute: true))
            }
            Button("Copy Relative Path") {
                Clipboard.write(FilePathFormatter.copyText(for: node.url, relativeTo: root, absolute: false))
            }
            Button("Copy Name") { Clipboard.write(node.name) }
            Divider()
            Button("Move to Trash", role: .destructive, action: onDelete)
        }
        // Drag source (f-125): this entry, carried as a `public.file-url` via an AppKit `NSItemProvider`
        // (see `DraggedFileEntry`). The drag starts anywhere on the row (unlike SwiftUI's `.draggable`,
        // which the name's tap gestures starved). Files and folders are both draggable;
        // `FileOperations.move` guards a folder dropped into its own subtree.
        .onDrag { DraggedFileEntry.itemProvider(for: node.url) }
        // Drop target (f-125): dropping a dragged entry here moves it into the row's target directory —
        // this folder, or (for a file row) its parent, matching how VS Code's explorer drops onto a
        // file. The bound `onMove` already carries that directory, so this just forwards the source.
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
            DraggedFileEntry.load(from: providers) { onMove($0) }
        }
    }

    private var name: some View {
        Label {
            Text(node.name)
                .lineLimit(1)
                .truncationMode(.middle)
                // A middle-truncated long name loses its ends; the tooltip shows it in full (f-184).
                .help(node.name)
        } icon: {
            if node.isDirectory {
                Image(systemName: "folder.fill")
                    .foregroundStyle(Color.blue)
            } else {
                let icon = FileIcon.category(for: node.url)
                Image(systemName: icon.symbol)
                    .foregroundStyle(icon.color)
            }
        }
        // 11pt matches CodeEdit's project navigator: a `.sidebar` `List` otherwise renders rows in a
        // larger default source-list font. Set on the whole `Label` so the icon scales with the text.
        .font(.system(size: 11))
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
            Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                .font(.caption)
                .foregroundStyle(didCopy ? Color.green : Color.primary)
        }
        .buttonStyle(.borderless)
        // Stay visible while the checkmark is up (f-184) even if the pointer drifts off the row, so the
        // confirmation isn't cut short.
        .opacity(hovering || didCopy ? 1 : 0)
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
        Clipboard.write(text)

        copyToken += 1
        let token = copyToken
        didCopy = true
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            if copyToken == token { didCopy = false }
        }
    }
}
