import AppKit
import Combine
import SwiftUI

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

    /// The editor's share of the width when the markdown preview is split beside it (Fizzy f-195).
    /// App-wide, unlike the *toggle* above: which files show a preview is per-file state that would be
    /// a bug to carry across files, but how wide you like the preview is a preference, like soft-wrap —
    /// so it's shared and it survives a relaunch.
    static let markdownPreviewSplitKey = "markdownPreviewSplitFraction"
    /// The default for `markdownPreviewSplitKey`: an even split — the fixed layout the preview had before
    /// it became draggable, and what double-clicking the divider restores. Derived from the geometry's own
    /// `evenSplit` (not restated) so the default, the reset, and the clamp's fallbacks can't disagree.
    /// `Double` because that's what `@AppStorage` can hold; the geometry works in `CGFloat`, so the read
    /// and the drag's write convert at the boundary.
    static let markdownPreviewSplitDefault = Double(MarkdownPreview.evenSplit)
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
    /// The workspace root. Forwarded to the markdown preview (f-206), as the bound on what a rendered
    /// document can reach — no image outside it is served, no link out of it opens — and to `DiffPane`,
    /// which needs it to attribute its git reads to this workspace rather than the repository they run
    /// in (f-250).
    let root: URL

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

    /// Opens a file the markdown preview links to (f-206), as the browser's single-click would. Supplied
    /// by `WorkspaceView` rather than called on `tabs` here, so the preview-slot and dirty-pin semantics
    /// stay in the one place that already owns them.
    let onOpenFile: (URL) -> Void

    /// Advanced whenever a `fileChanges` batch names the active file, signalling `QuickLookPreview`
    /// to reload. Driven from `.onReceive` (not coalesced), so no qualifying batch is missed even
    /// if several land before SwiftUI renders.
    @State private var reloadToken = 0

    /// The Cmd-S flow's outcomes: the document whose save hit an external-edit conflict (Fizzy f-87)
    /// and the write that threw (Fizzy f-165), each driving its alert below. Owned as a `@StateObject`
    /// so the decision logic is testable headlessly (`ActiveFileSaverTests`) while this view keeps only
    /// the presentation. Per-view state, like the `@State` it replaced: `WorkspaceView` keys this
    /// subtree by workspace, so a switch starts a fresh saver rather than carrying a stale alert over.
    @StateObject private var saver = ActiveFileSaver()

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

    /// The second browser backing the pull-request tab (f-197), retained in the workspace's files
    /// session for the same survive-a-switch reason as `browser`. Only forwarded to `BrowserPane` (which
    /// observes it itself) and seeded below, so it needs no `@ObservedObject` here.
    private let pullRequestBrowser: BrowserController

    /// The worktree's pull-request URL (f-197), or `nil` when it has no detected PR. Drives both the PR
    /// tab chip's visibility and the address the PR browser is seeded with; a `nil` hides the chip and
    /// keeps the PR pane from ever showing.
    private let pullRequestURL: URL?

    init(
        tabs: FileTabs,
        documents: FileDocumentStore,
        changeToken: Int,
        fileChanges: PassthroughSubject<Set<String>, Never>,
        focus: PaneFocusModel,
        root: URL,
        onOpenFile: @escaping (URL) -> Void,
        browser: BrowserController,
        browserURL: String,
        pullRequestBrowser: BrowserController,
        pullRequestURL: URL?
    ) {
        self.root = root
        _tabs = ObservedObject(wrappedValue: tabs)
        self.documents = documents
        self.changeToken = changeToken
        self.fileChanges = fileChanges
        self.focus = focus
        self.onOpenFile = onOpenFile
        _browser = ObservedObject(wrappedValue: browser)
        self.browserURL = browserURL
        self.pullRequestBrowser = pullRequestBrowser
        self.pullRequestURL = pullRequestURL
    }

    var body: some View {
        VStack(spacing: 0) {
            // The tab bar is always present now that it carries the always-available Browser tab
            // (card-#131), even with no files open — so the browser is reachable from the empty state.
            FileTabBar(
                tabs: tabs,
                documents: documents,
                showsPullRequestTab: pullRequestURL != nil,
                // Only so the bar can gate its ⌘W (f-161) on the focused pane; the bar itself is
                // never a focusable pane.
                focus: focus,
                // The tab bar's own save-on-close failures report here (f-165) rather than into a second
                // published property of its own — see `saveFailureAlert`, mounted once below.
                // `[saver]` so the closure holds the saver itself, not this whole view value: the bar
                // captures it once (`@StateObject`), and capturing the object makes it self-evident that
                // the reports keep landing on the same one.
                reportSaveFailure: { [saver] in saver.failure = $0 }
            )
            Divider()
            if tabs.isBrowserActive {
                BrowserPane(controller: browser, focus: focus)
            } else if tabs.isPullRequestActive, pullRequestURL != nil {
                // The worktree's PR page (f-197), in its own retained browser. Guarded on the URL so a PR
                // that vanished (merged/closed detection dropping it) falls back to the file view rather
                // than showing a stale page; its chip is gone too, so nothing can re-select it.
                BrowserPane(controller: pullRequestBrowser, focus: focus)
            } else {
                previewContent
            }
        }
        .background {
            // Cmd-S saves the active file, but only while the *editor* pane holds focus (#24). A
            // zero-size button rather than an app-level command so the shortcut lives with the editor
            // that owns the buffer; the focus gate lives in `FileColumnShortcut` so Cmd-S in a
            // terminal pane reaches its pty instead of always saving the editor file window-wide.
            FileColumnShortcut(
                focus: focus, key: "s", title: "Save", gate: .editorOnly, action: saveActiveDocument)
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
            // Seed the PR browser with the worktree's PR URL (f-197) — the address isn't known when the
            // files session (and its controller) is created, so it's reconciled here once detection has
            // supplied it, the same seed-once-until-loaded model as the browser above.
            seedPullRequestBrowser()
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
                get: { saver.conflict != nil },
                set: { if !$0 { saver.conflict = nil } }
            ),
            presenting: saver.conflict
        ) { document in
            Button("Overwrite") { Task { await saver.overwrite(document) } }
            Button("Reload from Disk", role: .destructive) { document.discardEditsAndReloadFromDisk() }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Its contents changed since you started editing. Overwriting replaces those changes "
                + "with your version; reloading discards your edits and loads the version on disk.")
        }
        // The write itself failed (Fizzy f-165) — read-only file, vanished directory, full disk. Report
        // it rather than leaving the dirty dot as the only sign the save didn't happen.
        .saveFailureAlert($saver.failure)
        // Reflect a default-URL edit made *while this viewer is mounted* immediately (f-138) — the
        // `.onAppear` reconcile above only fires on (re)appearance, so this catches an in-place edit to
        // the currently-open workspace. The controller ignores the change once it has already loaded,
        // keeping any page the user navigated to.
        .onChange(of: browserURL) { _, newValue in
            browser.updateDefaultURLIfUnloaded(newValue)
        }
        // The PR URL usually changes *after* first appearance — detection runs off-main and republishes.
        // Unlike `.onAppear` (which only seeds, so a workspace switch-back never reloads the page), a
        // change here is a real detection update within this view's life, so reflect it fully.
        .onChange(of: pullRequestURL) { _, newValue in
            syncPullRequestBrowser(to: newValue)
        }
    }

    /// Seed the PR browser's opening address (f-197) without ever reloading it — used from `.onAppear`,
    /// which fires on every workspace switch-back, so it must not clobber a page the user navigated to.
    /// A no-op when there's no PR or the browser has already loaded, matching the browser's seed-once model.
    private func seedPullRequestBrowser() {
        guard let pullRequestURL else { return }
        pullRequestBrowser.updateDefaultURLIfUnloaded(pullRequestURL.absoluteString)
    }

    /// Reflect a *change* in the worktree's detected PR URL (f-197) onto the PR browser and tab. The URL
    /// is detection-derived (not a user setting like the browser's), so — unlike `seedPullRequestBrowser`
    /// — a genuine change is honoured even after the browser has loaded:
    /// - `nil` (PR merged/closed, or its branch no longer maps to one): its chip is now hidden, so leave
    ///   the PR view rather than stranding the column on it with no tab highlighted.
    /// - a new URL before the PR browser has loaded: just seed it (loaded on first show).
    /// - a new URL after it has loaded: it resolves to a *different* PR, so navigate there instead of
    ///   keeping the old PR's page.
    private func syncPullRequestBrowser(to url: URL?) {
        guard let url else {
            tabs.leavePullRequestIfActive()
            return
        }
        if pullRequestBrowser.hasLoadedInitial {
            pullRequestBrowser.load(url.absoluteString)
        } else {
            pullRequestBrowser.updateDefaultURLIfUnloaded(url.absoluteString)
        }
    }

    /// The save-conflict alert title, naming the file that changed under the buffer.
    private var saveConflictTitle: String {
        let name = saver.conflict?.url.lastPathComponent ?? "this file"
        return "“\(name)” changed on disk"
    }

    /// Save the active tab's buffer, if it's an editable file. A diff tab is read-only and has no
    /// buffer, so Cmd-S is a no-op there — guarding on `.file` also avoids lazily creating (and
    /// writing back) a `FileDocument` for a diff's underlying path, which no tab tracks. Resolving the
    /// active tab to a document is all this does; what the save then lands on — nothing, the conflict
    /// alert (Fizzy f-87), or the failure alert (Fizzy f-165) — is `ActiveFileSaver`'s call.
    private func saveActiveDocument() {
        guard case .file(let url) = tabs.active else { return }
        let document = documents.document(for: url)
        Task { await saver.save(document) }
    }

    @ViewBuilder
    private var previewContent: some View {
        // A diff tab (#37) shows the read-only git diff rather than the file's contents. Keyed on
        // the source so switching between two diffs rebuilds with a clean loading state. The diff and
        // file branches get distinct SwiftUI identity from this `if/else`, and the editor is keyed
        // per-file (`.id(document.url)` in `editorOrSplit`, f-190), so every file switch — and the
        // diff↔file boundary — rebuilds the `TextViewController`. That rebuild is bounded: the
        // document and its `NSTextStorage` stay alive in `FileDocumentStore`, so a switch re-attaches
        // an in-memory buffer (no re-read, no re-decode) and only re-parses tree-sitter (#21).
        if case .diff(let source) = tabs.active {
            DiffPane(source: source, root: root, changeToken: changeToken)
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
                reloadToken: reloadToken,
                root: root,
                onOpenFile: onOpenFile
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

/// The "couldn't save" alert (Fizzy f-165). Mounted **once**, on the viewer, and fed by both places a
/// save can fail — Cmd-S / Overwrite here, and save-on-close in `FileTabBar`'s `FileTabCloser`, which
/// reports through the same `ActiveFileSaver`. One alert over one property, so two failures landing
/// together can't become two alerts racing to present in one window with only one able to win.
///
/// Informational, with a single OK: nothing was written and the buffer is untouched, so there's no
/// choice to offer — the retry is just saving again once the cause is fixed.
///
/// Each site raises this *while another alert of its own is dismissing* (the conflict alert's Overwrite,
/// the save-changes alert's Save). That's the hazard `FileTabCloser.scheduleAdvanceBulk` defers around —
/// but only for the **synchronous** button actions, whose state write lands before SwiftUI's own
/// `isPresented = false`. These paths all write after `await document.save(…)`, which suspends off the
/// main actor, so the dismissal has already been written by the time the failure is set — the same
/// ordering the existing `pendingSaveConflict` hand-off (f-87) relies on. Keep any future failure site
/// on that side of an `await`, or defer it a turn.
private extension View {
    func saveFailureAlert(_ failure: Binding<FileDocument.SaveFailure?>) -> some View {
        alert(
            failure.wrappedValue?.title ?? "Couldn’t save this file",
            isPresented: Binding(
                get: { failure.wrappedValue != nil },
                set: { if !$0 { failure.wrappedValue = nil } }
            ),
            presenting: failure.wrappedValue
        ) { _ in
            Button("OK", role: .cancel) {}
        } message: { failure in
            Text(failure.message)
        }
    }
}

/// Which focus states one of the file column's hidden ⌘-shortcuts is live in. A value (not a
/// condition buried in a `body`) so the rule — and the reason the two shortcuts don't share one — is
/// unit-tested directly (`FileColumnShortcutTests`).
enum ShortcutFocusGate {
    /// Live only while the editor pane holds focus — Cmd-S (#24). A save must land on the buffer the
    /// user is typing in, and nothing else in the app claims ⌘S, so falling through when focus is
    /// merely neutral (the file browser, the sidebar) costs nothing.
    case editorOnly

    /// Live unless a *terminal* holds focus — Cmd-W (f-161). Deliberately wider than `editorOnly`,
    /// because the two shortcuts' fallthroughs aren't symmetric: an unclaimed ⌘S does nothing, while
    /// ⌘W falls through to File ▸ Close and takes the whole workspace window with it. Focus lands on
    /// neutral routinely — clicking a file browser row, and *every tab close*, since the closed tab's
    /// text view leaves the window and its replacement registers without taking focus — so an
    /// `editorOnly` ⌘W would close the window on the second consecutive press. The terminals still
    /// keep ⌘W for their programs, which is the case the gate exists for.
    case notATerminal

    func allows(_ pane: FocusablePane?) -> Bool {
        switch self {
        case .editorOnly: return pane == .editor
        case .notATerminal: return !(pane?.isTerminal ?? false)
        }
    }
}

/// A hidden ⌘-key equivalent for the file column, live only while `gate` admits the focused pane:
/// Cmd-S saves the active file (#24), Cmd-W closes its tab (f-161).
///
/// A zero-size, transparent button carries the key equivalent — the same pattern the workspace
/// command shortcuts use — but it's `.disabled` when the gate refuses. A disabled SwiftUI button
/// doesn't fire its key equivalent, and AppKit's `performKeyEquivalent` returns false for a disabled
/// item, so a gated-out Cmd-S falls through the responder chain to the focused terminal's pty instead
/// of saving the editor's active file window-wide (the pre-#24 behavior).
///
/// `hasTarget` is an *extra* gate on top of focus, for a shortcut that also needs something to act on
/// (Cmd-W's closable tab). It only ever narrows the enabled state, so the focus rule still holds.
///
/// Extracted from `FileViewerView` so it can `@ObservedObject` the focus model without re-rendering
/// the whole viewer on every focus change — the viewer deliberately holds `focus` as a plain `let`.
///
/// The gate rides on `PaneFocusModel` being current. Its monitors recompute on left-mouse-down and
/// key-window changes only (see its `start()` boundary note), so anything that moves focus
/// *programmatically* must call `recompute()` itself — `PaneFocusModel.focus(_:)` (the ⌘1/⌘2/⌘3 pane
/// shortcuts, f-159) and `WorkspaceView`'s workspace-switch focus both do. Without that, a stale
/// `.editor` would let Cmd-S save while a terminal actually holds focus, reintroducing #24.
private struct FileColumnShortcut: View {
    @ObservedObject var focus: PaneFocusModel

    /// The key, combined with ⌘. Non-user-facing along with `title` — the buttons are zero-size and
    /// accessibility-hidden — but a non-empty title is what reliably materializes the backing AppKit
    /// control that registers the key equivalent.
    let key: KeyEquivalent
    let title: String
    let gate: ShortcutFocusGate
    var hasTarget = true
    let action: () -> Void

    var body: some View {
        Button(title, action: action)
            .keyboardShortcut(key, modifiers: .command)
            .disabled(!gate.allows(focus.active) || !hasTarget)
            .frame(width: 0, height: 0)
            .opacity(0)
            .accessibilityHidden(true)
    }
}

/// Which pane a file's load state resolves to. A pure mapping, at file scope (not nested in the
/// `private` `FilePreviewPane`) so the "editor is **not** mounted until `.text`" invariant — the whole
/// point of the load-ordering fix in `FilePreviewPane` — is unit-testable without driving the SwiftUI
/// view (`FileViewerViewTests`). Mounting the editor during `.loading` would bind an empty buffer that
/// the async load balloons mid-fold-walk, reintroducing the launch crash; this pins that it doesn't.
///
/// `.tooLarge` carries the measured byte count so the notice can report it without the pane
/// re-reading `loadState` — the mapping stays the single source of truth for pane routing.
enum FilePreviewPresentation: Equatable {
    case loadingPlaceholder, editor, quickLook, tooLarge(byteCount: Int)

    init(loadState: FileDocument.LoadState) {
        switch loadState {
        case .loading: self = .loadingPlaceholder
        case .text: self = .editor
        case .nonText: self = .quickLook
        case .tooLarge(let byteCount): self = .tooLarge(byteCount: byteCount)
        }
    }
}

/// The preview for a file tab. Observes its `FileDocument` so an off-main load (#25) re-renders the
/// pane when `loadState` resolves. While the document is still `.loading` it shows a spinner, **not**
/// the editor: mounting the editor binds its shared `NSTextStorage`, and the async load then balloons
/// that buffer from empty to full — and if a fold walk is in flight when that growth lands, the stock
/// fold calculator builds an inverted range and traps (the launch crash loop, `Steward-2026-07-14`).
/// Deferring the mount until `.text` means the editor binds an **already-full** buffer, so its first
/// fold walk sees a complete document — the same precondition a synchronous-load editor (CodeEdit) has,
/// which is why the identical stock fold code is safe there. A non-text document falls back to QuickLook
/// (images/PDFs/binaries); a document over the size cap (Fizzy f-86) shows a "too large" notice.
private struct FilePreviewPane: View {
    @ObservedObject var document: FileDocument
    let focus: PaneFocusModel
    let reloadToken: Int
    /// The workspace root, the bound on what the markdown preview can reach (f-206).
    let root: URL
    /// Opens a file the markdown preview links to (f-206), forwarded to `FileTabs` by the viewer so the
    /// tab semantics stay in one place.
    let onOpenFile: (URL) -> Void

    /// The editor's share of the split when the markdown preview shows (f-195), app-wide and persisted.
    ///
    /// Written only by a drag (already clamped) or the divider's double-click reset (the even split, which
    /// every resizable width can honour), and clamped *again* on read, because a write and a read can be
    /// clamped against different widths. A read never writes back, so a window too narrow to honour the
    /// stored share displays the clamped one without overwriting it — widen the window and the share the
    /// user actually chose comes back.
    @AppStorage(EditorPreferences.markdownPreviewSplitKey)
    private var previewSplitFraction = EditorPreferences.markdownPreviewSplitDefault

    var body: some View {
        switch FilePreviewPresentation(loadState: document.loadState) {
        case .loadingPlaceholder:
            DelayedProgressView()
        case .editor:
            editorOrSplit
                .onDisappear { focus.unregister(.editor) }
        case .quickLook:
            QuickLookPreview(url: document.url, reloadToken: reloadToken)
        case .tooLarge(let byteCount):
            FileTooLargeNotice(url: document.url, byteCount: byteCount)
        }
    }

    /// The editor, with the rendered markdown preview beside it when the toggle is on for a markdown
    /// file (#42).
    ///
    /// The editor is *always* the first child of this `HStack`, for every file and regardless of the
    /// preview state; only the trailing preview is added or removed. The editor is keyed per-file
    /// (`.id(document.url)`, f-190), so a *file switch* deliberately rebuilds it — but a *preview
    /// toggle* leaves the URL unchanged, so the editor keeps its SwiftUI identity across the toggle:
    /// adding/removing the second child never re-makes the first, so toggling the preview preserves the
    /// caret and scroll position (the controller isn't torn down). A single-child `HStack` (preview off,
    /// or a non-markdown file) lays the editor out full-width, identical to showing it bare.
    ///
    /// A plain `HStack` (not `HSplitView` or the app's own `SplitView`) is deliberate: its child-identity
    /// semantics are rock-solid, so the toggle-stability invariant above can't hinge on `HSplitView`'s
    /// less-defined handling of a changing child count — and `SplitView` is unavailable outright, since it
    /// requires a fixed pane count (SplitView.swift) that the preview toggle would violate by construction.
    /// Being draggable (f-195) costs the `HStack` nothing: the divider only writes a fraction, and the
    /// layout stays two plain children of a plain stack.
    ///
    /// The `GeometryReader` is unconditional — present for every file, preview or not — so it's part of the
    /// stable structure the editor's identity hangs from rather than something a toggle inserts around it.
    private var editorOrSplit: some View {
        let showsPreview = MarkdownPreview.showsPreview(
            isMarkdown: MarkdownPreview.isMarkdown(document.language),
            previewEnabled: document.isMarkdownPreviewEnabled
        )
        return GeometryReader { geometry in
            let available = MarkdownPreview.availableWidth(rowWidth: geometry.size.width)
            let fraction = MarkdownPreview.clampedFraction(CGFloat(previewSplitFraction), available: available)
            HStack(spacing: 0) {
                EditorPane(document: document, focus: focus, isEditable: document.isText)
                    // Per-file identity (f-190): each open file gets its **own** editor bound to its own
                    // shared `NSTextStorage`, so switching files builds a fresh controller for the new
                    // file rather than calling `setText` on a reused one. The document (and its storage)
                    // stays alive in `FileDocumentStore`, so a switch back re-attaches an in-memory buffer
                    // — no re-read, no re-decode. Keyed on the URL, not the whole document, so a preview
                    // toggle (same file) keeps the editor's identity and its caret/scroll.
                    .id(document.url)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    // Only the editor is measured; the preview takes whatever is left (`maxWidth: .infinity`
                    // below), so rounding can't leave the row over- or under-filled. A nil width is an
                    // unconstrained passthrough, which is how the preview-off case stays exactly as wide as
                    // showing the editor bare.
                    .frame(width: showsPreview ? available * fraction : nil)
                if showsPreview {
                    MarkdownSplitDivider(
                        fraction: fraction,
                        available: available,
                        onFractionChanged: { previewSplitFraction = Double($0) },
                        onReset: { previewSplitFraction = EditorPreferences.markdownPreviewSplitDefault }
                    )
                    // Load-bearing (f-202): the divider's grab strip is wider than the rule and overhangs
                    // both panes, but a stack hit-tests later siblings first, and the preview takes hits
                    // across its whole frame. Without this the overhang on the preview side is swallowed
                    // and only the editor-side half of the strip can be grabbed — the editor side already
                    // works precisely because the divider is the *later* sibling there. `zIndex` rather
                    // than reordering the children or hoisting the strip into an overlay on the row: it
                    // reorders hit-testing only, leaving the layout and the child identities the comment
                    // above depends on exactly as they are.
                    //
                    // That sibling is a `WKWebView` behind an `NSViewRepresentable` since f-206, hit-tested
                    // by AppKit; a `zIndex` still outranks it, because a representable's platform view takes
                    // its place in the SwiftUI order — a fact about hosting rather than anything the layout
                    // says, so `MarkdownSplitDividerHitTestTests` checks it against a real web view. That
                    // test pins the behaviour, not this line: deleting the `zIndex` leaves it green and
                    // costs the strip its preview-side half in silence.
                    .zIndex(1)
                    MarkdownPreviewPane(document: document, root: root, onOpenFile: onOpenFile)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
    }
}

/// The draggable rule between the markdown editor and its rendered preview (f-195).
///
/// Reports the share a drag lands on rather than owning it, so `MarkdownPreview` stays the only place the
/// geometry is decided and this view stays the rule plus the strip that carries the gesture. When the row
/// is too narrow to leave a share worth choosing there is no drag to offer, so the strip — and with it the
/// resize cursor — is dropped outright: a divider that offered them would both promise a resize it can't
/// perform and, on the first nudge, overwrite the user's stored share with the even-split fallback.
///
/// Internal rather than private only so `MarkdownSplitDividerHitTestTests` can mount the real divider
/// beside the real preview and check the strip still catches the preview-side overhang (f-202).
struct MarkdownSplitDivider: View {
    /// The editor's current share — where a starting drag is anchored.
    let fraction: CGFloat
    /// The row's width minus this divider; what a drag's translation is measured against.
    let available: CGFloat
    /// Called with the editor's new share as the drag moves.
    let onFractionChanged: (CGFloat) -> Void
    /// Called on a double-click — the conventional "put it back" for a split divider.
    let onReset: () -> Void

    var body: some View {
        Divider()
            .frame(width: MarkdownPreview.dividerWidth)
            .overlay {
                if MarkdownPreview.isResizable(available: available) {
                    MarkdownSplitGrabStrip(
                        fraction: fraction,
                        available: available,
                        onFractionChanged: onFractionChanged,
                        onReset: onReset
                    )
                }
            }
    }
}

/// The divider's interactive surface: a transparent strip over the rule, wide enough to grab.
///
/// Its own view because it owns two pieces of state that must not outlive it — the drag's anchor and the
/// cursor push — and it is mounted conditionally, so it dies while the divider around it lives on. Being
/// the view the gesture and the hover are attached to, its lifetime *is* theirs: an interrupted drag can't
/// strand an anchor for the next one to jump from, and a strip that vanishes under the pointer can't
/// strand the resize cursor over the whole app.
private struct MarkdownSplitGrabStrip: View {
    let fraction: CGFloat
    let available: CGFloat
    let onFractionChanged: (CGFloat) -> Void
    let onReset: () -> Void

    /// The share the in-flight drag is measured from, or nil when no drag is active.
    @State private var dragAnchor: CGFloat?

    /// Whether the pointer is over the strip, tracked (rather than reacting to `onHover` blind) so the
    /// `NSCursor` stack stays balanced: pushes and pops must pair exactly, and `onDisappear` needs to know
    /// whether this view still owns a push. The guard also absorbs an `onHover(false)` arriving *after*
    /// `onDisappear` has already popped.
    @State private var isHovering = false

    var body: some View {
        Color.clear
            .frame(width: MarkdownPreview.grabWidth)
            // What makes a clear color hit-testable at all.
            .contentShape(Rectangle())
            .onHover { hovering in
                guard hovering != isHovering else { return }
                isHovering = hovering
                if hovering {
                    // `columnResize`, not the deprecated `resizeLeftRight`: AppKit's own deprecation note
                    // sends dividers being re-positioned here, which is exactly this.
                    NSCursor.columnResize.push()
                } else {
                    NSCursor.pop()
                }
            }
            // `minimumDistance: 1` keeps the divider under the pointer: translation is measured from
            // mouse-down, so a larger threshold would jump the divider by that much the instant the drag
            // took. That's finer than the system's double-click slop, so an unsteady double-click can
            // register as a drag too — hence `exclusively`, which guarantees exactly *one* of the two
            // writes the share. The drag is the one that wins there (it recognizes on the first click,
            // before a second can arrive), so a jittery double-click costs a retry of the reset;
            // `simultaneousGesture` instead let both run, and a late `onChanged` silently undid the reset.
            //
            // `.global` because the strip itself moves as the drag resizes the panes: reading translation
            // in the strip's own (moving) space would make the measurement depend on undocumented details
            // of when SwiftUI resolves it. Only `translation.width` is read, so the space is free to change.
            .gesture(
                TapGesture(count: 2)
                    .onEnded { onReset() }
                    .exclusively(
                        before: DragGesture(minimumDistance: 1, coordinateSpace: .global)
                            .onChanged { value in
                                let anchor = dragAnchor ?? fraction
                                dragAnchor = anchor
                                onFractionChanged(
                                    MarkdownPreview.draggedFraction(
                                        anchor: anchor,
                                        translation: value.translation.width,
                                        available: available
                                    )
                                )
                            }
                            .onEnded { _ in dragAnchor = nil }
                    )
            )
            .onDisappear {
                if isHovering {
                    NSCursor.pop()
                    isHovering = false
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

    /// Whether to show the pinned pull-request tab (f-197) — true only on a worktree whose branch has a
    /// detected PR, so the chip appears exactly when there's a PR to open and is absent otherwise.
    let showsPullRequestTab: Bool

    /// Active-pane focus tracker, used only to gate ⌘W (f-161) — under `ShortcutFocusGate.notATerminal`,
    /// which is deliberately *wider* than the rule Cmd-S follows; see that case's own note for why the
    /// two can't be collapsed into one gate.
    let focus: PaneFocusModel

    /// The close/confirm state machine (#48), extracted from this view so its decisions are
    /// unit-tested headlessly (`FileTabCloserTests`). Owned as `@StateObject` so the pending-alert
    /// state survives `body` re-evaluations; `WorkspaceView` keys the `WorkspaceSplit` subtree by
    /// workspace (`.id(workspaceRootURL)`), so the closer is rebuilt — with that workspace's
    /// `tabs`/`documents` — on a workspace switch rather than holding stale references.
    ///
    /// The `StateObject(wrappedValue:)` autoclosure runs once per identity, so the closer captures
    /// the *first* `tabs`/`documents` it's handed. That's safe because both are workspace-stable
    /// identities — the retained per-workspace `WorkspaceFilesSession` owns them, so within a
    /// workspace they're never re-pointed, and a workspace switch changes identity (above). The same
    /// holds for `reportSaveFailure` (f-165): it writes into `FileViewerView`'s own `ActiveFileSaver`,
    /// a `@StateObject` of the very view that builds this bar, so the two are born and die together.
    @StateObject private var closer: FileTabCloser

    init(
        tabs: FileTabs,
        documents: FileDocumentStore,
        showsPullRequestTab: Bool,
        focus: PaneFocusModel,
        reportSaveFailure: @escaping @MainActor (FileDocument.SaveFailure) -> Void
    ) {
        self._tabs = ObservedObject(wrappedValue: tabs)
        self.documents = documents
        self.showsPullRequestTab = showsPullRequestTab
        self.focus = focus
        self._closer = StateObject(wrappedValue: FileTabCloser(
            tabs: tabs, documents: documents, reportSaveFailure: reportSaveFailure))
    }

    var body: some View {
        HStack(spacing: 0) {
            // The tab strip scrolls horizontally once the tabs overflow, but a tab can be activated
            // without a click on its chip — from the file browser, the command palette, or session
            // restore (f-177). Without this, the newly active tab can sit off-screen with no hint the
            // strip even overflows. `ScrollViewReader` + `scrollTo(active)` brings it into view; the
            // chips are already keyed by `tab.id` (== `tab.content`), which is exactly what `active`
            // holds. `initial: true` fires the scroll on first appearance too, so a restored session
            // opens with its active tab visible. A special tab (Browser/PR) leaves `active` unchanged
            // and lives outside the scroll view, so it needs no scroll.
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 0) {
                        ForEach(Array(tabs.tabs.enumerated()), id: \.element.id) { index, tab in
                            if index > 0 { Divider() }
                            chip(for: tab)
                        }
                    }
                }
                .onChange(of: tabs.active, initial: true) {
                    guard let active = tabs.active else { return }
                    proxy.scrollTo(active)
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
            // The pinned trailing tabs (card-#135), *outside* the scroll view so they stay visible
            // however many file tabs are open: the pull-request tab (f-197) when this worktree has a PR,
            // then the always-present Browser tab (card-#131). Neither can be closed. The leading divider
            // is drawn only when file tabs are open (the markdown toggle to its left, when shown, always
            // implies an open tab) — with no files open the first pinned tab would otherwise float against
            // the empty tab area; the PR/Browser pair is always separated by its own divider.
            if !tabs.tabs.isEmpty {
                Divider()
            }
            if showsPullRequestTab {
                PullRequestTabChip(
                    isActive: tabs.isPullRequestActive,
                    onSelect: { tabs.showPullRequest() }
                )
                Divider()
            }
            BrowserTabChip(
                isActive: tabs.isBrowserActive,
                onSelect: { tabs.showBrowser() }
            )
        }
        .frame(height: 30)
        .background(.bar)
        .background {
            // ⌘W closes the active tab (f-161) — until now the hover close button was the only way. It
            // lives here rather than on the viewer because this is where the closer (and so the
            // dirty-tab confirmation) is. `hasTarget` keeps ⌘W falling through to its standard "close
            // the window" when there's nothing to close — the browser/PR page, or no tabs at all —
            // rather than swallowing the shortcut into a no-op.
            FileColumnShortcut(
                focus: focus,
                key: "w",
                title: "Close Tab",
                gate: .notATerminal,
                hasTarget: tabs.closableActiveContent != nil,
                action: closeActiveTab
            )
        }
        // Advertise the editor pane's focus shortcut (f-159) on the bar itself — the editor has no
        // header of its own to carry it the way the terminal panes do. The chips' own `.help`s (file
        // paths, close buttons) are more specific and win over this, so it surfaces on the bar's empty
        // space. Shown only while an editor is actually mounted, so the hint never advertises a ⌘1
        // that would no-op.
        .help(showsEditorFocusHint ? PaneFocusShortcut.hint(for: .editor) : "")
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
            Button("Don’t Save", role: .destructive) { closer.dontSaveAndClose(document.url) }
            Button("Cancel", role: .cancel) { closer.cancelClose() }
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
                // Bulk-safe, like the save-changes setter above: just clear the flag. Overwrite / Keep
                // Disk Version resolve a *conflicting* file mid-bulk and then continue the queue, and
                // SwiftUI fires this setter as it dismisses — routing it through `cancelSaveConflict`
                // (which aborts the bulk) would strand the remaining dirty files. Genuine cancels go
                // through the Cancel button (and Escape maps to it), which does abort.
                set: { if !$0 { closer.pendingSaveConflict = nil } }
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

    /// Whether to advertise ⌘1 on the bar (f-159): only while a *file* tab is active, since the editor
    /// — the sole registrant of the `.editor` pane — is mounted for nothing else. A diff tab, the
    /// browser or PR tab, and the no-tabs empty state all leave ⌘1 inert, so the hint stays hidden
    /// there rather than promising a shortcut that does nothing.
    ///
    /// Deliberately doesn't consult the document's load state: reading it means creating/observing the
    /// `FileDocument` from `body`, and the two states it would exclude are a fraction of a second of
    /// loading and a QuickLook (image/PDF) tab — not worth that coupling for a tooltip.
    private var showsEditorFocusHint: Bool {
        tabs.specialTab == nil && tabs.activeURL != nil
    }

    /// The active tab's URL when it's a markdown file (#42) — gates the trailing preview toggle and
    /// names the `FileDocument` it binds to. A diff tab (or no tab) reads as `nil` from `activeURL`,
    /// so the toggle is hidden there.
    private var activeMarkdownURL: URL? {
        // The toggle acts on the active file; it's meaningless while a special tab — the browser
        // (card-#131) or the PR page (f-197) — is showing.
        guard tabs.specialTab == nil,
              let url = tabs.activeURL, MarkdownPreview.isMarkdown(url: url) else { return nil }
        return url
    }

    /// A file tab shows a dirty dot driven by its `FileDocument`; a diff tab (#37) is read-only with
    /// no buffer, so it renders the lighter `DiffTabChip` instead.
    @ViewBuilder
    private func chip(for tab: FileTabs.Tab) -> some View {
        // No file tab is the active one while a special tab is showing — the Browser (card-#131) or the
        // PR page (f-197) is.
        let isActive = tabs.specialTab == nil && tab.content == tabs.active
        switch tab.content {
        case .file(let url):
            FileTabChip(
                tab: tab,
                displayTitle: tabs.displayTitle(for: tab.content),
                document: documents.document(for: url),
                isActive: isActive,
                onSelect: { tabs.activate(tab.content) },
                onPin: { tabs.pin(tab.content) },
                onClose: { closer.requestClose(url) },
                onCloseOthers: { closeOthers(keeping: tab.content) },
                onCloseAll: closeAll
            )
        case .diff:
            DiffTabChip(
                tab: tab,
                displayTitle: tabs.displayTitle(for: tab.content),
                isActive: isActive,
                onSelect: { tabs.activate(tab.content) },
                onPin: { tabs.pin(tab.content) },
                // A diff tab holds no buffer; closing it must not drop a file tab's buffer for the
                // same path, so nothing is forgotten here.
                onClose: { tabs.close(tab.content) },
                onCloseOthers: { closeOthers(keeping: tab.content) },
                onCloseAll: closeAll
            )
        }
    }

    /// ⌘W's target (f-161): close the active tab exactly as its chip's × does — a file through the
    /// closer, so a dirty buffer raises the save-changes prompt rather than being dropped, and a diff
    /// directly, since it holds no buffer to lose. A no-op when there's no closable tab, which the
    /// shortcut is disabled for anyway.
    private func closeActiveTab() {
        guard let content = tabs.closableActiveContent else { return }
        switch content {
        case .file(let url): closer.requestClose(url)
        case .diff: tabs.close(content)
        }
    }

    /// Close every tab but `content` — the tab context menu's "Close Others" (f-179). Keeps `content`
    /// active first so the surviving tab is the selected one throughout, then closes the rest.
    private func closeOthers(keeping content: FileTabs.Content) {
        tabs.activate(content)
        closeContents(tabs.tabs.map(\.content).filter { $0 != content })
    }

    /// Close every open tab — the tab context menu's "Close All" (f-179).
    private func closeAll() {
        closeContents(tabs.tabs.map(\.content))
    }

    /// Close a set of tabs (f-179): diff tabs carry no buffer, so they close directly; file tabs route
    /// through the closer, which closes the clean ones at once and confirms the dirty ones one prompt at
    /// a time, so no unsaved edit is dropped silently.
    private func closeContents(_ contents: [FileTabs.Content]) {
        var files: [URL] = []
        for content in contents {
            switch content {
            case .file(let url): files.append(url)
            case .diff: tabs.close(content)
            }
        }
        closer.requestCloseMany(files: files)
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

/// The right-click menu shared by both tab chips (f-179): close this tab / the others / all, then copy
/// its path or name, or reveal it in Finder. The copies and reveal are self-contained (`Clipboard` /
/// `ExternalApps`), so they act on `url` here; the three closes bubble up to `FileTabBar`, which owns
/// the tab set and the dirty-close confirmation.
@ViewBuilder
private func tabContextMenu(
    url: URL,
    onClose: @escaping () -> Void,
    onCloseOthers: @escaping () -> Void,
    onCloseAll: @escaping () -> Void
) -> some View {
    Button("Close", action: onClose)
    Button("Close Others", action: onCloseOthers)
    Button("Close All", action: onCloseAll)
    Divider()
    Button("Copy Path") { Clipboard.write(url.path) }
    Button("Copy Name") { Clipboard.write(url.lastPathComponent) }
    Button("Reveal in Finder") { ExternalApps.revealInFinder(url) }
}

/// One file tab in `FileTabBar`: the file name, an unsaved-edits dot, and a close button. The close
/// button shows on hover or when active; while not hovering, an unsaved file shows a dot in its
/// place (VS Code convention). Observes its `FileDocument` so the dot tracks dirty state live.
private struct FileTabChip: View {
    let tab: FileTabs.Tab

    /// The bar title, disambiguated by parent directory when another open tab shares the file name
    /// (f-179). Usually just the file name; falls back to that when unique.
    let displayTitle: String

    @ObservedObject var document: FileDocument
    let isActive: Bool
    let onSelect: () -> Void
    let onPin: () -> Void
    let onClose: () -> Void
    let onCloseOthers: () -> Void
    let onCloseAll: () -> Void

    @State private var hovering = false

    var body: some View {
        HStack(spacing: 6) {
            Text(displayTitle)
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
        // Full path on hover (f-179): the bar shows only the file name, so two same-named tabs are
        // otherwise indistinguishable — the tooltip (and the parent-dir title suffix) tell them apart.
        .help(tab.url.path)
        .contextMenu {
            tabContextMenu(
                url: tab.url, onClose: onClose, onCloseOthers: onCloseOthers, onCloseAll: onCloseAll)
        }
        .accessibilityIdentifier("file-tab-\(tab.url.lastPathComponent)")
    }
}

/// One diff tab in `FileTabBar` (#37): a leading diff glyph, the labelled title (e.g.
/// `Cart.swift (Staged)`), and a close button. A diff is read-only with no editable buffer, so —
/// unlike `FileTabChip` — there's no `FileDocument` to observe and no unsaved-edits dot.
private struct DiffTabChip: View {
    let tab: FileTabs.Tab

    /// The bar title, disambiguated by parent directory when another open tab shares it (f-179).
    /// Diff titles already carry a side label (`Cart.swift (Staged)`), so this rarely differs from
    /// the base title — but it's threaded through for consistency with `FileTabChip`.
    let displayTitle: String

    let isActive: Bool
    let onSelect: () -> Void
    let onPin: () -> Void
    let onClose: () -> Void
    let onCloseOthers: () -> Void
    let onCloseAll: () -> Void

    @State private var hovering = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "plusminus")
                .font(.caption2)
                .foregroundStyle(.secondary)

            Text(displayTitle)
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
        // Full path on hover (f-179), matching `FileTabChip`.
        .help(tab.url.path)
        .contextMenu {
            tabContextMenu(
                url: tab.url, onClose: onClose, onCloseOthers: onCloseOthers, onCloseAll: onCloseAll)
        }
        .accessibilityIdentifier("diff-tab-\(tab.content.title)")
    }
}

/// The pinned "Pull Request" tab in `FileTabBar` (f-197): a pull-request glyph and the label, shown
/// only on a worktree with a detected PR. Switches the file-viewer column to a browser pointed at the
/// PR page. Like `BrowserTabChip` it's a persistent mode with no close button and no preview/pin
/// distinction — the two share a shape, differing only in glyph, label, and accessibility id.
private struct PullRequestTabChip: View {
    let isActive: Bool
    let onSelect: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.pull")
                .font(.caption2)
                .foregroundStyle(isActive ? .primary : .secondary)

            Text("Pull Request")
                .font(.callout)
                .lineLimit(1)
                .foregroundStyle(isActive ? .primary : .secondary)
        }
        .padding(.horizontal, 10)
        .frame(maxHeight: .infinity)
        .background(isActive ? Color.accentColor.opacity(0.18) : Color.clear)
        .contentShape(Rectangle())
        .onTapGesture { onSelect() }
        .help("Pull request")
        .accessibilityIdentifier("pull-request-tab")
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
