import Combine
import SwiftUI
import QuickLookUI
import CodeEditSourceEditor
import CodeEditTextView

/// App-wide editor preferences persisted in `UserDefaults`. Centralizes the `@AppStorage` keys so
/// the toolbar toggle (`WorkspaceListView`) and the editors that consume the setting can't drift on
/// a misspelled string.
enum EditorPreferences {
    /// Whether the code editor and diff view soft-wrap long lines (#68). App-wide, off by default.
    static let wrapLinesKey = "editorWrapLines"
    /// The default for `wrapLinesKey` before the user first toggles it. Centralized alongside the key
    /// so the toolbar control and both editors can't disagree on the unset value.
    static let wrapLinesDefault = false

    // Note: the markdown-preview toggle (#42) is deliberately *not* here — unlike soft-wrap it's
    // **per file**, held on each `FileDocument.isMarkdownPreviewEnabled`, so it never leaks across
    // files or workspaces (Fizzy f-69).
}

/// The file editor/preview pane (PLAN.md "Architecture": a column of the detail view). Text
/// files open in an editable, syntax-highlighting `SourceEditor` (CodeEditSourceEditor, the
/// editor component from the CodeEdit app) — edit and Cmd-S to save. Non-text content (images,
/// PDFs, binaries) has no text buffer, so it falls back to QuickLook's `QLPreviewView`, which
/// renders those natively.
///
/// Driven by the browser through a shared `FileTabs`: each open file is a tab in a bar across the
/// top (file name shown there, with a dot when it has unsaved edits), and the pane shows the
/// *active* tab. The browser lets a folder row be selected, but only files open, so a directory
/// active tab shows a "this is a folder" empty state — and an empty tab set shows the no-file state.
struct FileViewerView: View {
    /// The open tabs and which is active, shared with `FileBrowserView`. Single-click opens/replaces
    /// the preview tab, double-click pins a new one (see `FileTabs`); clicking a tab here activates
    /// it, and its close button removes it.
    @ObservedObject var tabs: FileTabs

    /// The per-file editable buffers behind the tabs. Looked up by the active URL to drive the
    /// editor, by each tab to show its dirty dot, and reconciled against disk changes.
    let documents: FileDocumentStore

    /// The `FileSystemWatcher`'s change counter (#11). Passed only to force a body re-evaluation
    /// on every change batch: that re-runs `previewState`, so a deleted active file re-stats to
    /// `.empty` regardless of whether its (now-vanished) path matched a `fileChanges` batch —
    /// deletion handling that doesn't depend on path matching. The *content reload* of an edited
    /// file is driven separately by `fileChanges` below.
    let changeToken: Int

    /// One emission per change batch carrying that batch's resolved paths (#11). Subscribed via
    /// `.onReceive` so **every** batch is seen (a coalesced `@Published` snapshot could skip a
    /// batch that touched the open file); when a batch names the active file, the preview is
    /// reloaded in place — the "editing the open file refreshes the preview" acceptance criterion.
    let fileChanges: PassthroughSubject<Set<String>, Never>

    /// Active-pane focus tracker, forwarded to `EditorPane` so the editor's backing view registers
    /// itself as the `.editor` pane. Only used for registration here; the highlight itself is applied
    /// to this whole column up in `WorkspaceSplit`.
    let focus: PaneFocusModel

    /// Advanced whenever a `fileChanges` batch names the active file, signalling `QuickLookPreview`
    /// to reload. Driven from `.onReceive` (not coalesced), so no qualifying batch is missed even
    /// if several land before SwiftUI renders.
    @State private var reloadToken = 0

    /// The document whose Cmd-S hit an external-edit conflict (Fizzy f-87), driving the save-conflict
    /// alert. `nil` when no conflict is pending. Set when `save()` reports `.conflict` — the file
    /// changed on disk under the unsaved buffer — so the user resolves it (overwrite / reload / cancel)
    /// instead of silently clobbering the external change.
    @State private var saveConflict: FileDocument?

    /// The in-column web browser (card-#131), shown when the Browser tab is active. Injected from the
    /// workspace's retained `WorkspaceFilesSession` rather than owned here, so its `WKWebView` — and the
    /// User Agent preset, responsive viewport, and loaded page on it — survive both a Browser↔file switch
    /// *and* a workspace switch (f-155): this view is rebuilt per workspace (`.id(workspaceRootURL)`), so a
    /// controller owned here would reset on every switch-back. `@ObservedObject` so the nav bar re-renders
    /// as its published state changes.
    @ObservedObject var browser: BrowserController

    /// The workspace's configured browser default URL (f-138). Held so `.onChange` can reconcile the
    /// controller when the setting is edited for the *currently open* workspace: the session seeds the
    /// controller's URL only once (on the session's first creation), so a same-session change would
    /// otherwise be ignored until the workspace is re-opened.
    private let browserURL: String

    init(
        tabs: FileTabs,
        documents: FileDocumentStore,
        changeToken: Int,
        fileChanges: PassthroughSubject<Set<String>, Never>,
        focus: PaneFocusModel,
        browser: BrowserController,
        browserURL: String
    ) {
        _tabs = ObservedObject(wrappedValue: tabs)
        self.documents = documents
        self.changeToken = changeToken
        self.fileChanges = fileChanges
        self.focus = focus
        _browser = ObservedObject(wrappedValue: browser)
        self.browserURL = browserURL
    }

    var body: some View {
        VStack(spacing: 0) {
            // The tab bar is always present now that it carries the always-available Browser tab
            // (card-#131), even with no files open — so the browser is reachable from the empty state.
            FileTabBar(tabs: tabs, documents: documents)
            Divider()
            if tabs.isBrowserActive {
                BrowserPane(controller: browser)
            } else {
                previewContent
            }
        }
        .background {
            // Cmd-S saves the active file, but only while the *editor* pane holds focus (#24). A
            // zero-size button rather than an app-level command so the shortcut lives with the editor
            // that owns the buffer; the focus gate lives in `EditorSaveShortcut` so Cmd-S in a
            // terminal pane reaches its pty instead of always saving the editor file window-wide.
            EditorSaveShortcut(focus: focus, save: saveActiveDocument)
        }
        // Reconcile every open buffer against disk when this viewer (re)appears. The watcher is a
        // `@StateObject` on the `.id`-keyed `WorkspaceView`, so switching workspaces tears it down and
        // a switch back starts a fresh FSEvents stream `SinceNow` — any edit made to an open file while
        // the workspace was deselected fired no `fileChanges` batch, leaving the retained buffer stale
        // (Fizzy f-127, reopened). Re-reading on appear closes that watcher-was-dead gap; dirty buffers
        // and unchanged files are left untouched (see `reconcileAll`).
        .onAppear {
            documents.reconcileAll()
            // Reconcile the browser's opening address with this workspace's *current* setting on every
            // (re)appearance, not only live edits (below). The controller is now retained across
            // workspace switches (f-155), so — unlike the old per-view `@StateObject`, which was
            // re-seeded on each rebuild — a default-URL edit made from the sidebar while this workspace
            // was unmounted would otherwise be missed until app restart. A no-op once the browser has
            // loaded, so it never clobbers a page the user navigated to.
            browser.updateDefaultURLIfUnloaded(browserURL)
        }
        .onReceive(fileChanges) { changedPaths in
            // Refresh every clean cached buffer that changed on disk (the active editor and any
            // background tabs); dirty buffers are left untouched by `reconcile`.
            documents.reconcile(changedPaths: changedPaths)
            // And bump the QuickLook reload token when the *active* (non-text) file changed. Only a
            // file tab shows QuickLook; a diff tab renders its own view, so skip it there.
            guard case .file(let active) = tabs.active,
                  changedPaths.contains(active.resolvingSymlinksInPath().path) else { return }
            reloadToken += 1
        }
        // The file changed on disk under your unsaved edits and you hit Cmd-S (Fizzy f-87). Rather
        // than silently overwrite that external change, ask what to do. "Overwrite" writes your buffer
        // over it; "Reload from Disk" throws your edits away for the on-disk version; "Cancel" leaves
        // both as they are (the dirty dot stays lit).
        .alert(
            saveConflictTitle,
            isPresented: Binding(
                get: { saveConflict != nil },
                set: { if !$0 { saveConflict = nil } }
            ),
            presenting: saveConflict
        ) { document in
            Button("Overwrite") { Task { try? await document.save(force: true) } }
            Button("Reload from Disk", role: .destructive) { document.discardEditsAndReloadFromDisk() }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Its contents changed since you started editing. Overwriting replaces those changes "
                + "with your version; reloading discards your edits and loads the version on disk.")
        }
        // Reflect a default-URL edit made *while this viewer is mounted* immediately (f-138) — the
        // `.onAppear` reconcile above only fires on (re)appearance, so this catches an in-place edit to
        // the currently-open workspace. The controller ignores the change once it has already loaded,
        // keeping any page the user navigated to.
        .onChange(of: browserURL) { _, newValue in
            browser.updateDefaultURLIfUnloaded(newValue)
        }
    }

    /// The save-conflict alert title, naming the file that changed under the buffer.
    private var saveConflictTitle: String {
        let name = saveConflict?.url.lastPathComponent ?? "this file"
        return "“\(name)” changed on disk"
    }

    /// Save the active tab's buffer, if it's an editable file. A diff tab is read-only and has no
    /// buffer, so Cmd-S is a no-op there — guarding on `.file` also avoids lazily creating (and
    /// writing back) a `FileDocument` for a diff's underlying path, which no tab tracks. A write
    /// failure is surfaced via the dirty dot staying lit rather than an alert (a follow-up could add
    /// reporting); a `.conflict` (the file changed on disk, Fizzy f-87) raises the resolution alert
    /// instead of clobbering the external change.
    private func saveActiveDocument() {
        guard case .file(let url) = tabs.active else { return }
        let document = documents.document(for: url)
        // Only a dirty buffer has anything to write; skip a clean one so Cmd-S on an unedited file is a
        // true no-op and can't raise a spurious conflict alert (Fizzy f-87) for a change the user never
        // made — a clean buffer already auto-reloads external edits via the watcher.
        guard document.isDirty else { return }
        Task {
            if (try? await document.save()) == .conflict {
                saveConflict = document
            }
        }
    }

    @ViewBuilder
    private var previewContent: some View {
        // A diff tab (#37) shows the read-only git diff rather than the file's contents. Keyed on
        // the source so switching between two diffs rebuilds with a clean loading state.
        //
        // This `if/else` gives the diff and file branches distinct SwiftUI identity, so crossing the
        // file↔diff boundary rebuilds the editor's `TextViewController`. That's an accepted, bounded
        // cost: the editor-reuse that avoids the file-switch freeze (#21) still holds for the common
        // file↔file path; only the occasional diff boundary pays a single rebuild (the same cost as
        // first opening that file), not one per navigation.
        if case .diff(let source) = tabs.active {
            DiffPane(source: source, changeToken: changeToken)
                .id(source)
        } else {
            fileContent
        }
    }

    @ViewBuilder
    private var fileContent: some View {
        switch Self.previewState(for: tabs.activeURL) {
        case .file(let url):
            FilePreviewPane(
                document: documents.document(for: url),
                focus: focus,
                reloadToken: reloadToken
            )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .folder(let url):
            emptyState(
                "Folder Selected",
                systemImage: "folder",
                description: "\(url.lastPathComponent) is a folder — pick a file to preview."
            )
        case .empty:
            emptyState(
                "No File Selected",
                systemImage: "doc",
                description: "Pick a file from the browser to open it here."
            )
        }
    }

    private func emptyState(_ title: String, systemImage: String, description: String) -> some View {
        ContentUnavailableView(title, systemImage: systemImage, description: Text(description))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(.background)
    }

    /// What the viewer should show for a given browser selection. Pure aside from a single
    /// `stat`, so it's unit-tested directly rather than through the AppKit view.
    enum PreviewState: Equatable {
        /// Nothing selected, or the selection no longer exists on disk.
        case empty
        /// A previewable file — including a symlink to a file (see `previewState(for:)`).
        case file(URL)
        /// A directory (real, or a browsable symlink to one): selectable in the browser, but the
        /// viewer previews only files.
        case folder(URL)
    }

    /// Classify `selection` into a `PreviewState`.
    ///
    /// Mirrors `FileNode`'s classification so the browser and viewer agree: a directory — real, or
    /// a browsable symlink pointing at one — is non-previewable (`.folder`), while a file or a
    /// symlink to a file previews (`.file`). A missing/unreadable path (e.g. the selected file was
    /// deleted) maps to `.empty`.
    static func previewState(for selection: URL?) -> PreviewState {
        guard let selection else { return .empty }
        // `.isDirectoryKey` describes the link itself, not its target, so resolve symlinks and stat
        // the real target: a link to a directory must classify as a folder, a link to a file as a
        // file. The resolved URL is freshly built with no cached resource values, so this is always
        // a live stat — a file listed, selected, then deleted reports `.empty` rather than a stale
        // `.file`. States carry the original `selection`, which is what the rest of the app keys on.
        let resolved = selection.resolvingSymlinksInPath()
        guard let isDirectory = (try? resolved.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory else {
            return .empty
        }
        return isDirectory ? .folder(selection) : .file(selection)
    }
}

/// The editor's hidden Cmd-S, scoped to when the editor pane actually holds keyboard focus (#24).
///
/// A zero-size, transparent button carries the key equivalent — the same pattern the workspace
/// command shortcuts use — but it's `.disabled` unless `focus.active == .editor`. A disabled SwiftUI
/// button doesn't fire its key equivalent, and AppKit's `performKeyEquivalent` returns false for a
/// disabled item, so when a terminal pane is focused Cmd-S falls through the responder chain to its
/// pty instead of saving the editor's active file window-wide (the pre-#24 behavior).
///
/// Extracted from `FileViewerView` so it can `@ObservedObject` the focus model without re-rendering
/// the whole viewer on every focus change — the viewer deliberately holds `focus` as a plain `let`.
///
/// The gate rides on `PaneFocusModel` being current. That model recomputes on left-mouse-down and
/// key-window changes only (see its `start()` boundary note): fine today, since focus moves no other
/// way. But this shortcut now guards a *data-losing* action, so if pane-cycling or a focus-restoring
/// shortcut is ever added, whatever moves focus must call `recompute()` — otherwise a stale `.editor`
/// would let Cmd-S save while a terminal actually holds focus, reintroducing #24.
private struct EditorSaveShortcut: View {
    @ObservedObject var focus: PaneFocusModel
    let save: () -> Void

    var body: some View {
        Button("Save", action: save)
            .keyboardShortcut("s", modifiers: .command)
            .disabled(focus.active != .editor)
            .frame(width: 0, height: 0)
            .opacity(0)
            .accessibilityHidden(true)
    }
}

/// The preview for a file tab. Observes its `FileDocument` so an off-main load (#25) re-renders the
/// pane when `loadState` resolves. A loading **or** text document shows the editor — kept mounted
/// across switches, which is the #21 reuse win — and the loading editor is read-only
/// (`isEditable: document.isText` is false until content lands) so nothing can be typed into a
/// not-yet-loaded buffer and clobbered when the read applies. A non-text document falls back to
/// QuickLook, which renders images/PDFs/binaries natively. A document over the size cap (Fizzy f-86)
/// is never decoded — it shows a "too large" notice rather than the editor or QuickLook.
private struct FilePreviewPane: View {
    @ObservedObject var document: FileDocument
    let focus: PaneFocusModel
    let reloadToken: Int

    var body: some View {
        switch document.loadState {
        case .loading, .text:
            editorOrSplit
                .onDisappear { focus.unregister(.editor) }
        case .nonText:
            QuickLookPreview(url: document.url, reloadToken: reloadToken)
        case .tooLarge(let byteCount):
            FileTooLargeNotice(url: document.url, byteCount: byteCount)
        }
    }

    /// The editor, with the rendered markdown preview beside it when the toggle is on for a markdown
    /// file (#42).
    ///
    /// The editor is *always* the first child of this `HStack`, for every file and regardless of the
    /// preview state; only the trailing preview is added or removed. That keeps the editor's SwiftUI
    /// identity — and so its reused `TextViewController` (#21/#25) — completely stable across both file
    /// switches **and** preview toggles: adding/removing the second child never re-makes the first. So
    /// toggling the preview preserves the caret and scroll position (the controller is never torn down),
    /// and the reuse win holds for the common file↔file path. A single-child `HStack` (preview off, or a
    /// non-markdown file) lays the editor out full-width, identical to showing it bare.
    ///
    /// A plain `HStack` (not `HSplitView`) is deliberate: its child-identity semantics are rock-solid, so
    /// the reuse invariant can't hinge on `HSplitView`'s less-defined handling of a changing child count.
    /// The trade-off is a fixed even split rather than a draggable divider — acceptable for this preview.
    private var editorOrSplit: some View {
        let showsPreview = MarkdownPreview.showsPreview(
            isMarkdown: MarkdownPreview.isMarkdown(document.language),
            previewEnabled: document.isMarkdownPreviewEnabled
        )
        return HStack(spacing: 0) {
            EditorPane(document: document, focus: focus, isEditable: document.isText)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if showsPreview {
                Divider()
                MarkdownPreviewPane(document: document)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

/// Shown in place of the editor when a file is over `FileDocument.maxEditableByteCount` (Fizzy f-86).
/// The file is deliberately never decoded — opening a multi-GB text file in the editor risks an OOM —
/// so this reports the size against the cap and offers Reveal in Finder to hand it off to a tool built
/// for large files, rather than trying to render it here (QuickLook would itself be a heavy preview).
private struct FileTooLargeNotice: View {
    let url: URL
    let byteCount: Int

    private static func formatted(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }

    var body: some View {
        ContentUnavailableView {
            Label("File Too Large", systemImage: "doc.badge.ellipsis")
        } description: {
            Text("\(url.lastPathComponent) is \(Self.formatted(byteCount)), over the "
                 + "\(Self.formatted(FileDocument.maxEditableByteCount)) editor limit, so it isn't "
                 + "opened here to avoid running out of memory.")
        } actions: {
            Button("Reveal in Finder") { ExternalApps.revealInFinder(url) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }
}

/// The row of open-file tabs across the top of the viewer (PLAN.md "Architecture": the viewer
/// surfaces the open file's name). Scrolls horizontally when tabs overflow; each tab shows the
/// file name — italicised while it's the reusable *preview* tab (VS Code convention) — and a
/// close button. Clicking a tab activates it; the active tab is highlighted.
private struct FileTabBar: View {
    @ObservedObject var tabs: FileTabs
    let documents: FileDocumentStore

    /// The close/confirm state machine (#48), extracted from this view so its decisions are
    /// unit-tested headlessly (`FileTabCloserTests`). Owned as `@StateObject` so the pending-alert
    /// state survives `body` re-evaluations; `WorkspaceView` keys the `WorkspaceSplit` subtree by
    /// workspace (`.id(workspaceRootURL)`), so the closer is rebuilt — with that workspace's
    /// `tabs`/`documents` — on a workspace switch rather than holding stale references.
    ///
    /// The `StateObject(wrappedValue:)` autoclosure runs once per identity, so the closer captures
    /// the *first* `tabs`/`documents` it's handed. That's safe because both are workspace-stable
    /// identities — the retained per-workspace `WorkspaceFilesSession` owns them, so within a
    /// workspace they're never re-pointed, and a workspace switch changes identity (above).
    @StateObject private var closer: FileTabCloser

    init(tabs: FileTabs, documents: FileDocumentStore) {
        self._tabs = ObservedObject(wrappedValue: tabs)
        self.documents = documents
        self._closer = StateObject(wrappedValue: FileTabCloser(tabs: tabs, documents: documents))
    }

    var body: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    ForEach(Array(tabs.tabs.enumerated()), id: \.element.id) { index, tab in
                        if index > 0 { Divider() }
                        chip(for: tab)
                    }
                }
            }
            // The markdown-preview toggle (#42), shown only when the active tab is a markdown file — it's
            // meaningless for other files, so it stays out of the way until it applies. It binds to *that
            // file's* `FileDocument.isMarkdownPreviewEnabled` (Fizzy f-69), so the toggle reflects and
            // controls only the active file's preview, never a shared app-wide flag.
            if let url = activeMarkdownURL {
                Divider().frame(height: 16)
                MarkdownPreviewToggle(document: documents.document(for: url))
            }
            // The always-present Browser tab (card-#135), pinned to the trailing edge *outside* the
            // scroll view so it stays visible however many file tabs are open. Switches the column to the
            // web browser; unlike file tabs it can't be closed, so the browser is always reachable. Its
            // leading divider is drawn only when file tabs are open (the markdown toggle to its left, when
            // shown, always implies an open tab) — with no files open it would otherwise float against the
            // empty tab area.
            if !tabs.tabs.isEmpty {
                Divider()
            }
            BrowserTabChip(
                isActive: tabs.isBrowserActive,
                onSelect: { tabs.showBrowser() }
            )
        }
        .frame(height: 30)
        .background(.bar)
        // Closing a dirty tab would discard its buffer, so confirm first with the native
        // macOS save-changes prompt (#23). Clean tabs skip this and close immediately. The decision
        // logic lives in `closer`; this view just presents its `pendingClose` state.
        .alert(
            saveChangesTitle,
            isPresented: Binding(
                get: { closer.pendingClose != nil },
                set: { if !$0 { closer.pendingClose = nil } }
            ),
            presenting: closer.pendingClose
        ) { document in
            Button("Save") { Task { await closer.saveAndClose(document) } }
            Button("Don’t Save", role: .destructive) { closer.close(document.url) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Your changes will be lost if you don’t save them.")
        }
        // A dirty tab's "Save" found the file changed on disk (Fizzy f-87) — resolve the conflict
        // rather than clobber it. "Overwrite" writes the buffer over the external change and closes;
        // "Keep Disk Version" drops the buffer's edits and closes, leaving the on-disk file; "Cancel"
        // keeps the tab open.
        .alert(
            saveConflictTitle,
            isPresented: Binding(
                get: { closer.pendingSaveConflict != nil },
                set: { if !$0 { closer.cancelSaveConflict() } }
            ),
            presenting: closer.pendingSaveConflict
        ) { document in
            Button("Overwrite") { Task { await closer.overwriteAndClose(document) } }
            Button("Keep Disk Version", role: .destructive) { closer.discardChangesAndClose(document) }
            Button("Cancel", role: .cancel) { closer.cancelSaveConflict() }
        } message: { _ in
            Text("Its contents changed since you started editing. Overwriting replaces those changes "
                + "with your version; keeping the disk version discards your edits.")
        }
    }

    /// The save-changes alert title, naming the file whose close is pending.
    private var saveChangesTitle: String {
        let name = closer.pendingClose?.url.lastPathComponent ?? "this file"
        return "Do you want to save the changes you made to \(name)?"
    }

    /// The save-conflict alert title (Fizzy f-87), naming the file that changed under the buffer.
    private var saveConflictTitle: String {
        let name = closer.pendingSaveConflict?.url.lastPathComponent ?? "this file"
        return "“\(name)” changed on disk"
    }

    /// The active tab's URL when it's a markdown file (#42) — gates the trailing preview toggle and
    /// names the `FileDocument` it binds to. A diff tab (or no tab) reads as `nil` from `activeURL`,
    /// so the toggle is hidden there.
    private var activeMarkdownURL: URL? {
        // The toggle acts on the active file; it's meaningless while the browser is showing (card-#131).
        guard !tabs.isBrowserActive,
              let url = tabs.activeURL, MarkdownPreview.isMarkdown(url: url) else { return nil }
        return url
    }

    /// A file tab shows a dirty dot driven by its `FileDocument`; a diff tab (#37) is read-only with
    /// no buffer, so it renders the lighter `DiffTabChip` instead.
    @ViewBuilder
    private func chip(for tab: FileTabs.Tab) -> some View {
        // No file tab is the active one while the browser is showing (card-#131) — the Browser tab is.
        let isActive = !tabs.isBrowserActive && tab.content == tabs.active
        switch tab.content {
        case .file(let url):
            FileTabChip(
                tab: tab,
                document: documents.document(for: url),
                isActive: isActive,
                onSelect: { tabs.activate(tab.content) },
                onPin: { tabs.pin(tab.content) },
                onClose: { closer.requestClose(url) }
            )
        case .diff:
            DiffTabChip(
                tab: tab,
                isActive: isActive,
                onSelect: { tabs.activate(tab.content) },
                onPin: { tabs.pin(tab.content) },
                // A diff tab holds no buffer; closing it must not drop a file tab's buffer for the
                // same path, so nothing is forgotten here.
                onClose: { tabs.close(tab.content) }
            )
        }
    }
}

/// The trailing "Preview Markdown" toggle in `FileTabBar` (#42), bound to one file's preview state.
///
/// `@ObservedObject`s the active markdown file's `FileDocument` so the toggle drives (and reflects)
/// **that file's** `isMarkdownPreviewEnabled` — the per-file state that replaced the old app-wide
/// `@AppStorage` flag (Fizzy f-69). Extracted into its own view precisely so the tab bar doesn't have
/// to observe the document itself: switching the active tab hands this view a different document, and
/// the toggle re-reads the new file's state. `.button`-styled like the toolbar's wrap toggle — a
/// compact button that tints while active.
private struct MarkdownPreviewToggle: View {
    @ObservedObject var document: FileDocument

    var body: some View {
        Toggle(isOn: $document.isMarkdownPreviewEnabled) {
            Label(
                "Preview Markdown",
                systemImage: document.isMarkdownPreviewEnabled ? "eye.fill" : "eye"
            )
        }
        .toggleStyle(.button)
        .labelStyle(.iconOnly)
        .padding(.horizontal, 8)
        .help(document.isMarkdownPreviewEnabled
              ? "Hide the rendered markdown preview"
              : "Show the rendered markdown preview")
        .accessibilityIdentifier("markdown-preview-toggle")
    }
}

/// One file tab in `FileTabBar`: the file name, an unsaved-edits dot, and a close button. The close
/// button shows on hover or when active; while not hovering, an unsaved file shows a dot in its
/// place (VS Code convention). Observes its `FileDocument` so the dot tracks dirty state live.
private struct FileTabChip: View {
    let tab: FileTabs.Tab
    @ObservedObject var document: FileDocument
    let isActive: Bool
    let onSelect: () -> Void
    let onPin: () -> Void
    let onClose: () -> Void

    @State private var hovering = false

    var body: some View {
        HStack(spacing: 6) {
            Text(tab.content.title)
                .font(.callout)
                .italic(tab.isPreview)
                .lineLimit(1)
                .foregroundStyle(isActive ? .primary : .secondary)

            // The close button, or — when there are unsaved edits and the pointer is away — a dot.
            ZStack {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.caption2)
                }
                .buttonStyle(.borderless)
                .opacity(hovering || (isActive && !document.isDirty) ? 1 : 0)
                .help("Close \(tab.content.title)")
                .accessibilityLabel("Close \(tab.content.title)")

                Image(systemName: "circle.fill")
                    .font(.system(size: 7))
                    .foregroundStyle(.secondary)
                    .opacity(document.isDirty && !hovering ? 1 : 0)
                    .accessibilityLabel("Unsaved changes")
            }
            .frame(width: 14)
        }
        .padding(.horizontal, 10)
        .frame(maxHeight: .infinity)
        .background(isActive ? Color.accentColor.opacity(0.18) : Color.clear)
        .contentShape(Rectangle())
        // Single click activates the tab; a double click pins it (#71) — the same count-1/count-2
        // split the browser row uses. Simultaneous gestures so the single tap isn't swallowed while
        // the double tap is recognized.
        .simultaneousGesture(TapGesture(count: 1).onEnded { onSelect() })
        .simultaneousGesture(TapGesture(count: 2).onEnded { onPin() })
        .onHover { hovering = $0 }
        .accessibilityIdentifier("file-tab-\(tab.url.lastPathComponent)")
    }
}

/// One diff tab in `FileTabBar` (#37): a leading diff glyph, the labelled title (e.g.
/// `Cart.swift (Staged)`), and a close button. A diff is read-only with no editable buffer, so —
/// unlike `FileTabChip` — there's no `FileDocument` to observe and no unsaved-edits dot.
private struct DiffTabChip: View {
    let tab: FileTabs.Tab
    let isActive: Bool
    let onSelect: () -> Void
    let onPin: () -> Void
    let onClose: () -> Void

    @State private var hovering = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "plusminus")
                .font(.caption2)
                .foregroundStyle(.secondary)

            Text(tab.content.title)
                .font(.callout)
                .italic(tab.isPreview)
                .lineLimit(1)
                .foregroundStyle(isActive ? .primary : .secondary)

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.caption2)
            }
            .buttonStyle(.borderless)
            .opacity(hovering || isActive ? 1 : 0)
            .frame(width: 14)
            .help("Close \(tab.content.title)")
            .accessibilityLabel("Close \(tab.content.title)")
        }
        .padding(.horizontal, 10)
        .frame(maxHeight: .infinity)
        .background(isActive ? Color.accentColor.opacity(0.18) : Color.clear)
        .contentShape(Rectangle())
        // Single click activates, double click pins (#71) — matching `FileTabChip` and the browser row.
        .simultaneousGesture(TapGesture(count: 1).onEnded { onSelect() })
        .simultaneousGesture(TapGesture(count: 2).onEnded { onPin() })
        .onHover { hovering = $0 }
        .accessibilityIdentifier("diff-tab-\(tab.content.title)")
    }
}

/// The always-present "Browser" tab in `FileTabBar` (card-#131): a globe glyph and the label, pinned
/// to the trailing edge (card-#135). Switches the file-viewer column to the web browser. Unlike the
/// file and diff chips it has no close button — the browser is a persistent mode, not a document you
/// open and close — and no preview/pin distinction, so it's the simplest of the three chips.
private struct BrowserTabChip: View {
    let isActive: Bool
    let onSelect: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "globe")
                .font(.caption2)
                .foregroundStyle(isActive ? .primary : .secondary)

            Text("Browser")
                .font(.callout)
                .lineLimit(1)
                .foregroundStyle(isActive ? .primary : .secondary)
        }
        .padding(.horizontal, 10)
        .frame(maxHeight: .infinity)
        .background(isActive ? Color.accentColor.opacity(0.18) : Color.clear)
        .contentShape(Rectangle())
        .onTapGesture { onSelect() }
        .help("Web browser")
        .accessibilityIdentifier("browser-tab")
    }
}

/// The editable code editor for a text file. Wraps `CodeEditSourceEditor`'s `TextViewController`
/// directly (rather than the stock `SourceEditor` SwiftUI view) so a single controller — its whole
/// AppKit hierarchy and async `TreeSitterClient` — is **reused** across file switches: changing the
/// active file calls `setText` on the existing controller instead of rebuilding it. The stock view
/// can't do this (it treats its text binding as one-way and only reloads on a SwiftUI identity
/// change), which is why the old `.id(url)`-per-file approach rebuilt everything and froze the UI
/// on each switch (#21).
///
/// This couples us to the controller's internals — `init`, `setText`, `cursorPositions`,
/// `scrollView` — but those are all `public`. The work the stock view did for us is re-wired here:
/// the fixed `darkPlus` theme via `configuration`, per-file cursor/scroll restore via
/// `SourceEditorState`, the detected `language`, and the dirty-text write-back via a `TextViewCoordinator`.
///
/// Because the vended controller is a single shared instance it must be presented in one place at a
/// time — fine with the viewer's one-editor model.
private struct EditorPane: NSViewControllerRepresentable {
    @ObservedObject var document: FileDocument

    /// Active-pane focus tracker. Used only to register the editor's root view as the `.editor`
    /// pane so a click into the text view marks the editor active.
    let focus: PaneFocusModel

    /// Whether the editor accepts input. `false` while the document is still `.loading` (#25): the
    /// pane is mounted to preserve the reused controller (#21), but a not-yet-loaded buffer must be
    /// read-only so a keystroke can't be silently overwritten when the off-main read lands.
    let isEditable: Bool

    /// App-wide soft-wrap setting (#68), read straight from the shared `@AppStorage` key rather than
    /// drilled down from the toolbar. Flipping the toggle changes this UserDefaults value, SwiftUI
    /// re-evaluates this representable, and `updateNSViewController` reconciles the live controller's
    /// configuration — CodeEditSourceEditor applies a `wrapLines` change in place (no rebuild).
    @AppStorage(EditorPreferences.wrapLinesKey) private var wrapLines = EditorPreferences.wrapLinesDefault

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSViewController(context: Context) -> TextViewController {
        let controller = context.coordinator.makeController(
            for: document, isEditable: isEditable, wrapLines: wrapLines
        )
        // Register the controller's root view: the text view that actually becomes first responder
        // is a descendant, so `PaneFocusModel.recompute` walks up to this and resolves `.editor`.
        // Touching `controller.view` here also forces `loadView()`, so `scrollView` below is realized.
        focus.register(controller.view, as: .editor)
        // Clip the scroll view to its bounds. CodeEditSourceEditor mounts the line-number gutter as a
        // *floating* subview of the scroll view, sized to the full document height and pinned at a
        // slightly-negative top (`origin.y = textView.origin.y - contentInsets.top`). Since macOS 14
        // `NSView.clipsToBounds` defaults to **false**, so nothing clips that gutter frame against the
        // scroll view, and its line numbers paint upward past the top edge — over the file-tab bar
        // stacked directly above the editor (#88). The gutter clips *itself*, but that doesn't bound
        // its position within the scroll view; clipping the scroll view does. Set after `loadView()`,
        // since `scrollView` is an implicitly-unwrapped optional the controller only builds there.
        controller.scrollView.clipsToBounds = true
        return controller
    }

    func updateNSViewController(_ controller: TextViewController, context: Context) {
        context.coordinator.sync(
            controller: controller, document: document,
            isEditable: isEditable, wrapLines: wrapLines
        )
    }

    /// Keeps the reused `TextViewController` in sync with whichever `FileDocument` is active, and
    /// carries the editor's per-file state across switches. A `TextViewCoordinator` so it can write
    /// text changes back into the document (the dirty-dot signal) without re-mounting the editor.
    /// The controller holds coordinators weakly, so SwiftUI's retention of this instance keeps it
    /// alive for the editor's lifetime.
    // `@preconcurrency`: `TextViewCoordinator`'s callbacks are declared `nonisolated`, but the
    // controller only ever invokes them on the main thread (text editing is main-thread work), so
    // the main-actor methods below satisfy them with a runtime isolation check rather than a static
    // one.
    @MainActor
    final class Coordinator: @preconcurrency TextViewCoordinator {
        /// The currently displayed document. Weak: the `FileDocumentStore` owns it for as long as
        /// the tab is open, and this coordinator must not outlive that.
        private weak var document: FileDocument?
        /// The bound document's URL, used to detect a file switch (`document` alone can't be
        /// compared once it's been repointed).
        private var boundURL: URL?

        /// The last-built editor configuration and the inputs it was built for. The `darkPlus`
        /// theme and layout are fixed (appearance-independent), so the only things that vary are
        /// `behavior.isEditable` — `false` while a document is `.loading` (#25), `true` once it's
        /// text — and `appearance.wrapLines`, the app-wide soft-wrap toggle (#68). Cached so `sync`
        /// (which runs on every keystroke) doesn't rebuild it unless one of those flips; the cache
        /// key tracks both, or a wrap toggle would be masked by a stale entry.
        private var cachedConfiguration: SourceEditorConfiguration?
        private var cachedIsEditable: Bool?
        private var cachedWrapLines: Bool?

        /// True while we're pushing text *into* the controller from `sync` (a file switch or disk
        /// reload). Guards the text-change write-back (`textViewTextDidChange`) from echoing that
        /// value back into the document during a SwiftUI view update, where mutating `@Published var
        /// text` trips "Publishing changes from within view updates". Belt-and-suspenders: `setText`
        /// posts only a selection-changed notification, not `textDidChangeNotification`, so the
        /// observer shouldn't fire on this path anyway — and the value being applied already equals
        /// the document's, so skipping is correct even if it did.
        private var isApplyingTextToController = false

        /// The reused controller's text view, held weakly so the ⌘V paste monitor can read its
        /// selection and rewrite it (Fizzy f-123). The controller owns it; set once in `makeController`.
        private weak var textView: TextView?

        /// Local key-down monitor backing "paste a URL over a selection to make a markdown link"
        /// (Fizzy f-123). App-global by necessity (`addLocalMonitorForEvents` has no per-view scope),
        /// but gated to only act when this editor's text view is first responder, so ⌘V elsewhere —
        /// a terminal pane, another window — is untouched. Removed in `deinit`.
        ///
        /// `nonisolated(unsafe)` because Swift 6's nonisolated `deinit` can't otherwise touch this
        /// non-`Sendable` opaque token: it's only ever assigned on the main thread (`makeController`)
        /// and read once at teardown, so there's no concurrent access for the checker to guard.
        private nonisolated(unsafe) var pasteMonitor: Any?

        /// Point the coordinator at `document` so text write-back targets it.
        func bind(to document: FileDocument) {
            self.document = document
            self.boundURL = document.url
        }

        /// Build the single `TextViewController` for `document`, installing this coordinator. The
        /// guard suppresses any text-change echo the controller's construction might emit, since
        /// `makeNSViewController` runs inside a SwiftUI view update where publishing is illegal.
        func makeController(
            for document: FileDocument, isEditable: Bool, wrapLines: Bool
        ) -> TextViewController {
            bind(to: document)
            isApplyingTextToController = true
            defer { isApplyingTextToController = false }
            let controller = TextViewController(
                string: document.text,
                language: document.language,
                configuration: configuration(isEditable: isEditable, wrapLines: wrapLines),
                cursorPositions: document.editorState.cursorPositions ?? [],
                // A **single** highlight provider, deliberately. CodeEditSourceEditor 0.15.2 traps with a
                // second provider (during `setText` a re-entrant query hits a per-provider `RangeStore`
                // that hasn't been resized yet — see `MarkdownCompositeHighlightProvider` for the full
                // trace). So markdown structure coloring (#52) is folded into that one composite provider
                // rather than added as a second: it wraps a `TreeSitterClient` (code, incl. fenced blocks
                // inside markdown) and merges in `MarkdownHighlightProvider`'s spans for markdown files,
                // leaving exactly one `RangeStore` (#70).
                highlightProviders: [MarkdownCompositeHighlightProvider()],
                // No `foldProvider:` — the controller defaults to the package's indentation-based
                // provider, enabling code folding (f-113). The `LineFoldCalculator` race that made this
                // crash (a `setText` landing mid-calculation, frequent with #25's load-then-populate and
                // #38's tab restore) is fixed in the vendored CodeEditSourceEditor: `LineFoldModel` now
                // rejects fold storage whose stamped document length doesn't match the live document.
                coordinators: [self]
            )
            // Write text edits back into the document via the text view's change *notification*, not
            // only the `TextViewCoordinator.textViewDidChangeText` delegate callback. That callback
            // fires from `TextView.replaceCharacters`' `didReplaceContentsIn` delegate hop, which is
            // **skipped whenever a TextFormation filter handles the mutation itself and returns
            // `.discard`** (e.g. `NewlineProcessingFilter` on every Return) — so a newline that isn't
            // followed by more typing never reached `document.text` and was lost on save. The
            // `textDidChangeNotification` is posted unconditionally after *any* edit, filter-handled
            // or not, so observing it captures every change. This mirrors how the stock `SourceEditor`
            // wires its own coordinator.
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(textViewTextDidChange(_:)),
                name: TextView.textDidChangeNotification,
                object: controller.textView
            )
            installPasteMonitor(for: controller.textView)
            return controller
        }

        deinit {
            NotificationCenter.default.removeObserver(self)
            if let pasteMonitor {
                NSEvent.removeMonitor(pasteMonitor)
            }
        }

        // MARK: Link-on-paste (Fizzy f-123)

        /// Install the ⌘V monitor that turns "paste a URL over a selection" into a markdown link.
        ///
        /// Mirrors the pattern CodeEditSourceEditor's own controller uses for its key bindings: a
        /// `[weak self]` local monitor that returns the event to let normal handling proceed, or `nil`
        /// to swallow it once we've handled the paste ourselves. `handlePasteShortcut` re-checks that
        /// this editor's text view holds focus, so the app-global monitor is inert everywhere else.
        private func installPasteMonitor(for textView: TextView) {
            self.textView = textView
            pasteMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self, self.handlePasteShortcut(event) else { return event }
                return nil
            }
        }

        /// Handle a key-down event as a link-making paste; returns `true` when it did (so the caller
        /// swallows the event) and `false` to let the editor's normal ⌘V paste run.
        ///
        /// Everything must line up — plain ⌘V, this editor's text view focused in the *key* window, a
        /// markdown file, one non-empty selection, and a URL on the pasteboard — or the pure
        /// `MarkdownLinkPaste` gate declines and the default paste proceeds. When it fires,
        /// `replaceCharacters` swaps the selection for `[selection](url)`, which flows through the same
        /// edit path as typing: the change-notification write-back updates the document (dirty dot) and
        /// it lands as one undo step.
        ///
        /// The app-global monitor fires in *every* open editor's coordinator, so the gate must be the
        /// key window — a window keeps its `firstResponder` when it resigns key, so a bare
        /// `firstResponder === textView` check would also match (and silently rewrite the selection in)
        /// a focused-but-background editor. Anchoring on `isKeyWindow` mirrors the terminal pane's monitor.
        private func handlePasteShortcut(_ event: NSEvent) -> Bool {
            // Only ⌘V — reject ⌘⇧V (paste-and-match-style) et al. Mask to the four real modifiers so
            // Caps Lock or Fn being on (both live in `.deviceIndependentFlagsMask`) doesn't disable it.
            let modifiers: NSEvent.ModifierFlags = [.command, .shift, .control, .option]
            guard event.modifierFlags.intersection(modifiers) == .command,
                  // Lowercased because Caps Lock uppercases `charactersIgnoringModifiers` for letters on
                  // some systems — matching the masking above, which also keeps Caps Lock from disabling ⌘V.
                  event.charactersIgnoringModifiers?.lowercased() == "v",
                  let textView, let window = textView.window, window.isKeyWindow,
                  window.firstResponder === textView,
                  let document else { return false }
            let selections = textView.selectionManager.textSelections
            guard selections.count == 1, let range = selections.first?.range, range.length > 0,
                  let pasteboard = NSPasteboard.general.string(forType: .string) else { return false }
            let selectedText = (textView.string as NSString).substring(with: range)
            guard let replacement = MarkdownLinkPaste.linkReplacement(
                pasteboard: pasteboard,
                selectedText: selectedText,
                isMarkdown: MarkdownPreview.isMarkdown(document.language)
            ) else { return false }
            textView.replaceCharacters(in: range, with: replacement)
            return true
        }

        /// The editor configuration for `isEditable`/`wrapLines`, rebuilt only when one of those
        /// flips. The `darkPlus` theme is an appearance-independent palette, so nothing recomputes
        /// on a light/dark switch; the `.loading → .text` flip changes `behavior.isEditable` and the
        /// toolbar toggle changes `appearance.wrapLines` (#68), both of which `sync`'s diff then
        /// applies.
        func configuration(isEditable: Bool, wrapLines: Bool) -> SourceEditorConfiguration {
            if let cachedConfiguration, cachedIsEditable == isEditable, cachedWrapLines == wrapLines {
                return cachedConfiguration
            }
            let configuration = SourceEditorConfiguration(
                appearance: .init(
                    theme: .darkPlus,
                    font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                    wrapLines: wrapLines
                ),
                behavior: .init(isEditable: isEditable),
                // Breathing room around the code so the first line isn't jammed against the tab-bar
                // divider and the text isn't flush to the gutter / right edge.
                layout: .init(additionalTextInsets: NSEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)),
                // Minimap disabled entirely (Fizzy f-68). In CodeEditSourceEditor 0.15.2 it
                // intermittently rendered blank while still reserving its trailing width, so the file
                // text hid underneath it — a notification-timing gap in the package's minimap layout,
                // aggravated by this pane reusing a single controller across file switches. Turning it
                // off removes the failure mode outright. The folding ribbon stays on (f-113): the
                // `LineFoldCalculator` race that forced it off is fixed in the vendored editor.
                peripherals: .init(showMinimap: false, showFoldingRibbon: true)
            )
            cachedConfiguration = configuration
            cachedIsEditable = isEditable
            cachedWrapLines = wrapLines
            return configuration
        }

        /// Reconcile the live controller with the document SwiftUI now wants shown.
        func sync(
            controller: TextViewController, document newDocument: FileDocument,
            isEditable: Bool, wrapLines: Bool
        ) {
            if boundURL != newDocument.url {
                // Switching files. Stash the outgoing file's cursor/scroll so returning to it
                // restores where you were, then load the incoming file into the same controller.
                if let outgoing = document {
                    outgoing.editorState.cursorPositions = controller.cursorPositions
                    outgoing.editorState.scrollPosition = controller.scrollView.contentView.bounds.origin
                }
                // Repoint *before* `setText` so the coordinator's `document` targets the new file:
                // subsequent real edits write back through the change-notification observer, and it
                // must land in the new document, not the old one.
                bind(to: newDocument)
                controller.language = newDocument.language
                applyText(newDocument.text, to: controller)
                restore(newDocument.editorState, into: controller)
                refreshHighlighting(on: controller)
            } else if controller.text != newDocument.text {
                // Same file, but its buffer changed underneath us — a clean buffer reloaded from
                // disk by `reconcile` (#11). A dirty buffer stays equal to the controller's text
                // (write-back keeps them in sync), so an in-progress edit is never clobbered.
                // Preserve the caret/scroll across the in-place reload so an external edit to the
                // open file doesn't bounce the user to the top.
                let preserved = SourceEditorState(
                    cursorPositions: controller.cursorPositions,
                    scrollPosition: controller.scrollView.contentView.bounds.origin
                )
                applyText(newDocument.text, to: controller)
                restore(preserved, into: controller)
                refreshHighlighting(on: controller)
            }

            // Editability and wrap changes arrive as a new configuration; the diff avoids restyle
            // churn and flips read-only→editable when the load lands (#25) or soft-wrap when toggled
            // (#68) — each applied in place by CodeEditSourceEditor, no rebuild.
            let configuration = configuration(isEditable: isEditable, wrapLines: wrapLines)
            if controller.configuration != configuration {
                controller.configuration = configuration
            }
        }

        /// Restore a file's saved cursor selection and scroll offset (mirrors what the stock
        /// `SourceEditor` does from its state binding). `setText` resets both, so this runs after.
        private func restore(_ state: SourceEditorState, into controller: TextViewController) {
            if let positions = state.cursorPositions, !positions.isEmpty {
                controller.setCursorPositions(positions, scrollToVisible: false)
            }
            guard let scrollPosition = state.scrollPosition else { return }
            // Defer the scroll: right after `setText` the text view's lines are laid out lazily, so
            // the document isn't yet tall enough and `scroll(_:to:)` would clamp a deep offset to a
            // shorter height — landing the user above where they left off. Re-check `boundURL` on the
            // next runloop so a rapid re-switch before this fires doesn't scroll the wrong file.
            let targetURL = boundURL
            Task { @MainActor [weak self, weak controller] in
                guard let self, let controller, self.boundURL == targetURL else { return }
                controller.scrollView.scroll(controller.scrollView.contentView, to: scrollPosition)
                controller.scrollView.reflectScrolledClipView(controller.scrollView.contentView)
            }
        }

        /// Push `text` into the controller, marking it as a representable-driven change so the
        /// write-back observer doesn't echo it back into the (published) document.
        private func applyText(_ text: String, to controller: TextViewController) {
            isApplyingTextToController = true
            controller.setText(text)
            isApplyingTextToController = false
        }

        /// Kick the freshly built syntax highlighter into coloring the currently-visible lines (#31).
        ///
        /// `setText` (and the controller's own `loadView`) rebuild the highlighter and, with it, the
        /// `VisibleRangeProvider` that decides which lines to highlight. That provider only learns the
        /// visible range from the text view's scroll/frame-change notifications — but the frame update
        /// caused by setting the text fires *before* the new provider has registered its observers, so
        /// the highlighter never hears about the initial visible range and leaves the file unhighlighted
        /// until the first manual scroll posts a fresh notification. (Same gap on first open: the
        /// highlighter is built while the view is still off-screen with an empty visible range.)
        ///
        /// We replay that missing signal by posting the clip view's bounds-changed notification — the
        /// very one a small scroll sends — without actually moving. This intentionally re-fires the
        /// *whole* scroll signal (the gutter also observes it), not just a highlighter poke; with a
        /// zero-delta origin that's a harmless no-op for it, and the highlighter is the only
        /// observer that matters here. (Like the rest of `EditorPane`, this couples us to the
        /// controller's internals — there's no public "re-highlight the visible range" API to call.)
        /// The provider then recomputes the visible range and queries it; because that query waits
        /// behind the tree-sitter parse in the editor's executor, it lands real highlights rather than
        /// the empty result a too-early query would cache.
        ///
        /// Deferred to the next runloop so AppKit has laid the view out on-screen first, where the text
        /// view reports a real visible range instead of `nil`. If layout still isn't ready (`nil`
        /// range), posting would be a silent no-op that leaves the file unhighlighted with nothing to
        /// recover it — so re-schedule a few times before giving up, rather than reintroducing #31 on a
        /// slow first layout.
        private func refreshHighlighting(on controller: TextViewController, retriesRemaining: Int = 3) {
            Task { @MainActor [weak self, weak controller] in
                guard let controller else { return }
                guard controller.textView.visibleTextRange != nil else {
                    if retriesRemaining > 0 {
                        self?.refreshHighlighting(on: controller, retriesRemaining: retriesRemaining - 1)
                    }
                    return
                }
                let contentView = controller.scrollView.contentView
                NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: contentView)
            }
        }

        // MARK: TextViewCoordinator

        func prepareCoordinator(controller: TextViewController) {}

        /// The editor became visible. The controller built its highlighter back in `loadView`, while
        /// the view was off-screen with an empty visible range, so trigger a highlight pass now that
        /// it's on screen with a real one — this is the first-open half of #31 (file switches are
        /// handled from `sync`, where the already-appeared controller won't fire this again).
        func controllerDidAppear(controller: TextViewController) {
            refreshHighlighting(on: controller)
        }

        /// The text view's contents changed (from `TextView.textDidChangeNotification`, registered in
        /// `makeController`): push them into the document so `isDirty` flips and the tab's unsaved dot
        /// lights up. The notification — rather than the `textViewDidChangeText` delegate callback —
        /// is the source of truth because the delegate hop is skipped for filter-handled edits (see
        /// the note in `makeController`). Skipped while we're applying text *to* the controller (a
        /// file switch or disk reload from `sync`): that value already equals the document's, and
        /// writing the `@Published` text during `sync`'s view-update phase is undefined behavior.
        @objc private func textViewTextDidChange(_ notification: Notification) {
            guard !isApplyingTextToController, let textView = notification.object as? TextView else { return }
            document?.text = textView.string
        }
    }
}

private extension EditorTheme {
    /// Build a solid sRGB `NSColor` from a `0xRRGGBB` literal. `SourceEditor` reads raw color
    /// components (e.g. `brightnessComponent`), which **trap** on unresolved catalog colors — an
    /// sRGB color built here is concrete, so it's always safe to read.
    static func hex(_ value: UInt32) -> NSColor {
        NSColor(
            srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
            green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255,
            alpha: 1
        )
    }

    /// The editor theme: VS Code's built-in **Dark+** palette, applied verbatim. Unlike the old
    /// system-color theme this is a *fixed dark* palette, so the editor stays Dark+ in both light and
    /// dark mode — matching how VS Code shows the same theme regardless of OS appearance. Styles
    /// follow VS Code too: comments aren't italic and keywords aren't bold. (Source: VS Code's
    /// `theme-defaults/dark_plus.json` plus the `dark_vs.json` it includes.)
    ///
    /// VS Code splits some scopes that Steward's single slots can't: control-flow keywords (`#C586C0`
    /// purple) collapse into the one blue `keywords` slot, and the light-blue `#9CDCFE` parameter
    /// color is kept for `attributes` only — blanket-coloring every tree-sitter `@variable` light blue
    /// would over-tint code that VS Code leaves as default foreground, so `variables` stays `#D4D4D4`.
    static var darkPlus: EditorTheme {
        EditorTheme(
            text: Attribute(color: hex(0xD4D4D4)),
            insertionPoint: hex(0xD4D4D4),
            invisibles: Attribute(color: hex(0x404040)),
            background: hex(0x1E1E1E),
            lineHighlight: hex(0x2A2A2A),
            selection: hex(0x264F78),
            keywords: Attribute(color: hex(0x569CD6)),   // keyword / storage / this
            commands: Attribute(color: hex(0xDCDCAA)),   // function names
            types: Attribute(color: hex(0x4EC9B0)),      // types / classes
            attributes: Attribute(color: hex(0x9CDCFE)), // attributes / parameters
            variables: Attribute(color: hex(0xD4D4D4)),
            values: Attribute(color: hex(0x569CD6)),     // language constants (true/false/nil)
            numbers: Attribute(color: hex(0xB5CEA8)),
            strings: Attribute(color: hex(0xCE9178)),
            characters: Attribute(color: hex(0xCE9178)),
            comments: Attribute(color: hex(0x6A9955))
        )
    }

    /// A diff-specific theme (#39): `DiffHighlightProvider` repurposes the editor's capture slots as
    /// unified-diff line colors — additions green, deletions red, hunk headers teal, and the
    /// `diff`/`index`/`+++`/`---` file-header lines a muted gray. Context lines carry no capture, so
    /// they fall back to the plain `text` color. Chrome (background/selection) matches `darkPlus` so
    /// the diff sits in the same editor frame; the red/green line colors borrow VS Code's
    /// `gitDecoration` added/deleted hues rather than a textmate scope (VS Code tints diff lines by
    /// background, which has no foreground-color equivalent to copy here).
    static var darkPlusDiff: EditorTheme {
        EditorTheme(
            text: Attribute(color: hex(0xD4D4D4)),
            insertionPoint: hex(0xD4D4D4),
            invisibles: Attribute(color: hex(0x404040)),
            background: hex(0x1E1E1E),
            lineHighlight: hex(0x2A2A2A),
            selection: hex(0x264F78),
            keywords: Attribute(color: hex(0x4EC9B0)),   // hunk headers (`@@`)
            commands: Attribute(color: hex(0x569CD6)),   // unused by diff captures
            types: Attribute(color: hex(0x858585)),      // file-header / metadata lines
            attributes: Attribute(color: hex(0x9CDCFE)),
            variables: Attribute(color: hex(0xD4D4D4)),
            values: Attribute(color: hex(0x569CD6)),
            numbers: Attribute(color: hex(0xB5CEA8)),
            strings: Attribute(color: hex(0xC74E39)),    // deletions (`-`)
            characters: Attribute(color: hex(0xC74E39)),
            comments: Attribute(color: hex(0x81B88B))    // additions (`+`)
        )
    }
}

/// `QLPreviewView` (QuickLookUI) bridged into SwiftUI. Read-only by nature — `QLPreviewView`
/// is a preview surface, not an editor.
///
/// Unlike `TerminalPaneView`, the AppKit view here is owned by the representable (constructed
/// in `makeNSView`), not cached in a controller: a preview holds no live process or session
/// worth surviving a view rebuild, so letting SwiftUI recreate it is fine. When the watcher
/// (#11) reports the open file changed on disk, the *existing* view is reloaded in place via
/// `refreshPreviewItem()` rather than reassigning the same item.
private struct QuickLookPreview: NSViewRepresentable {
    /// The file to preview. Already vetted as an existing, non-directory path by
    /// `FileViewerView.previewState(for:)`.
    let url: URL

    /// A counter `FileViewerView` advances each time a change batch named this file. The
    /// coordinator compares it against the last value it acted on, so the preview reloads exactly
    /// once per advance — and never on an unrelated change, since the token only moves for batches
    /// that touched this file.
    let reloadToken: Int

    /// Tracks the last `reloadToken` this view reacted to, so each advance triggers at most one
    /// `refreshPreviewItem()`.
    func makeCoordinator() -> Coordinator { Coordinator(lastReloadToken: reloadToken) }

    final class Coordinator {
        var lastReloadToken: Int
        init(lastReloadToken: Int) { self.lastReloadToken = lastReloadToken }
    }

    func makeNSView(context: Context) -> QLPreviewView {
        // `init(frame:style:)` is failable but effectively never fails; fall back to the
        // plain initializer so a non-optional view is always returned.
        let preview = QLPreviewView(frame: .zero, style: .normal) ?? QLPreviewView()
        preview.previewItem = url as NSURL
        return preview
    }

    func updateNSView(_ nsView: QLPreviewView, context: Context) {
        if nsView.previewItem?.previewItemURL != url {
            // The selection changed: point the view at the new file. Assigning the item reloads
            // it, so a concurrent content refresh would be redundant — just sync the token.
            nsView.previewItem = url as NSURL
            context.coordinator.lastReloadToken = reloadToken
        } else if reloadToken != context.coordinator.lastReloadToken {
            // This file changed on disk (the token only advances for batches that named it):
            // reload the existing preview in place.
            context.coordinator.lastReloadToken = reloadToken
            nsView.refreshPreviewItem()
        }
    }

    // Release the preview item and its resources when SwiftUI tears the view down. Required
    // for sandboxed apps and harmless otherwise (PLAN.md ships with the sandbox disabled, but
    // closing keeps QuickLook's file handles from lingering).
    static func dismantleNSView(_ nsView: QLPreviewView, coordinator: Coordinator) {
        nsView.close()
    }
}

/// The read-only git-diff view for an active diff tab (#37). Loads the unified diff via
/// `GitDiffReader` and re-reads it whenever the workspace watcher reports a change (`changeToken`),
/// so staging the file, editing it, or committing updates the diff in place. The parent keys this
/// on the `DiffSource` (via `.id`), so switching to a *different* diff rebuilds with a fresh loading
/// state rather than briefly showing the previous file's diff.
private struct DiffPane: View {
    let source: DiffSource
    let changeToken: Int

    @State private var state: LoadState = .loading

    enum LoadState: Equatable {
        case loading
        case loaded(String)
        case empty
        case failed(String)
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // Read on first appearance and on every watcher change. Deliberately *not* reset to
            // `.loading` on a refresh: the prior diff stays on screen until the new read returns, so
            // the frequent change-token bumps (git rewrites `.git/` constantly) don't flash the view
            // blank. A new `DiffSource` instead resets the state, via the parent's `.id(source)`.
            .task(id: changeToken) {
                let result = await GitDiffReader.read(source)
                // A newer change token cancels this task and starts a fresh read; bail before
                // assigning so a slower, now-superseded read can't overwrite newer diff state with a
                // stale result. The superseded read's git process is signalled to terminate (#35, see
                // `GitProcess`); whatever partial result it returns is discarded by this guard.
                guard !Task.isCancelled else { return }
                switch result {
                case .diff(let text): state = .loaded(text)
                case .empty: state = .empty
                case .failed(let message): state = .failed(message)
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch state {
        case .loading:
            // A slow first read otherwise sits on a blank frame (f-184); the spinner is delayed so a
            // quick read (the common case) never flashes it — the state flips before it appears.
            DelayedProgressView()
        case .loaded(let diff):
            DiffTextView(text: diff)
        case .empty:
            ContentUnavailableView(
                "No Changes",
                systemImage: "checkmark.circle",
                description: Text("\(source.fileName) has no \(source.staged ? "staged" : "unstaged") changes.")
            )
        case .failed(let message):
            // Show git's own message (f-184) — a permissions error, a moved repo, a bad path — rather
            // than a generic "couldn't read", so the failure is diagnosable.
            ContentUnavailableView {
                Label("Diff Unavailable", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            }
        }
    }
}

/// A `ProgressView` that stays invisible for a short delay before appearing (f-184). Used where a read
/// usually completes fast enough that a spinner would only flicker, but a slow one should still show
/// progress instead of a blank frame. If the host swaps this view out before the delay elapses (the
/// read finished), the spinner never shows.
private struct DelayedProgressView: View {
    var delay: Duration = .milliseconds(400)

    @State private var visible = false

    var body: some View {
        ZStack {
            Color.clear
            if visible {
                ProgressView()
                    .controlSize(.small)
            }
        }
        .task {
            try? await Task.sleep(for: delay)
            visible = true
        }
    }
}

/// A read-only, selectable text view rendering a unified diff (#37). Wraps `CodeEditSourceEditor`'s
/// `TextViewController` with `behavior.isEditable = false`. CodeEditLanguages ships no tree-sitter
/// `diff` grammar, so in place of the default tree-sitter highlighter it installs a
/// `DiffHighlightProvider` that colors each line by its `+`/`-`/`@@`/header marker (#39), paired
/// with the `darkPlusDiff` theme. Unlike `EditorPane`, it needs no write-back coordinator or
/// shared-controller reuse: a diff is transient and read-only, so letting SwiftUI recreate the view
/// on a switch is fine.
private struct DiffTextView: NSViewControllerRepresentable {
    let text: String

    /// App-wide soft-wrap setting (#68), shared with `EditorPane` via the same `@AppStorage` key so
    /// the toolbar toggle wraps the diff view too. A change re-evaluates this representable; the live
    /// reconcile in `updateNSViewController` then applies it in place.
    @AppStorage(EditorPreferences.wrapLinesKey) private var wrapLines = EditorPreferences.wrapLinesDefault

    func makeNSViewController(context: Context) -> TextViewController {
        let controller = TextViewController(
            string: text,
            language: .default,
            configuration: configuration,
            cursorPositions: [],
            highlightProviders: [DiffHighlightProvider()]
        )
        // Clip the scroll view so the floating line-number gutter can't paint over the tab bar above
        // the editor — same macOS-14 `clipsToBounds` default as `EditorPane` (#88). `loadViewIfNeeded`
        // realizes `scrollView`, which the controller only builds in `loadView()`.
        controller.loadViewIfNeeded()
        controller.scrollView.clipsToBounds = true
        return controller
    }

    func updateNSViewController(_ controller: TextViewController, context: Context) {
        // The diff text changes when the watcher triggers a re-read; push it into the existing view.
        if controller.text != text {
            controller.setText(text)
        }
        // The `darkPlusDiff` theme is appearance-independent, but `wrapLines` tracks the app-wide
        // toggle (#68), so reconcile the configuration when it flips. Gate on the cheap `wrapLines`
        // comparison so the common (unchanged) update doesn't rebuild the theme just to discard it —
        // this view has no config cache and updates run on every `changeToken` bump.
        if controller.configuration.appearance.wrapLines != wrapLines {
            controller.configuration = configuration
        }
    }

    private var configuration: SourceEditorConfiguration {
        SourceEditorConfiguration(
            appearance: .init(
                theme: .darkPlusDiff,
                font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                wrapLines: wrapLines
            ),
            // Read-only but still selectable, so the diff can be copied.
            behavior: .init(isEditable: false),
            layout: .init(additionalTextInsets: NSEdgeInsets(top: 8, left: 8, bottom: 8, right: 8))
        )
    }
}
