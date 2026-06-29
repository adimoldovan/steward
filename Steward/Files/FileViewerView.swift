import Combine
import SwiftUI
import QuickLookUI

/// The read-only file preview pane (PLAN.md "Architecture": bottom of the detail view's
/// left column). Wraps QuickLook's `QLPreviewView`, which renders markdown/code/PDF/images
/// natively with no custom rendering (PLAN.md, "Core building blocks": *`QLPreviewView`
/// (QuickLookUI) … renders markdown/code/PDF/images natively*). Editing happens via the
/// external-app bridges in M4, not here (PLAN.md, "Open defaults": *in-app viewer is
/// read-only QuickLook*).
///
/// Driven by the browser's selection: `FileBrowserView` publishes the selected entry's URL
/// and this view previews it. The browser lets a folder row be selected, but the viewer only
/// previews files, so a directory selection shows a distinct "this is a folder" empty state
/// rather than a folder preview — and a `nil` or vanished selection shows the no-file state.
struct FileViewerView: View {
    /// The file to preview, as surfaced by `FileBrowserView`'s selection. `nil` when nothing
    /// is selected.
    let file: URL?

    /// The `FileSystemWatcher`'s change counter (#11). Passed only to force a body re-evaluation
    /// on every change batch: that re-runs `previewState`, so a deleted open file re-stats to
    /// `.empty` regardless of whether its (now-vanished) path matched a `fileChanges` batch —
    /// deletion handling that doesn't depend on path matching. The *content reload* of an edited
    /// file is driven separately by `fileChanges` below.
    let changeToken: Int

    /// One emission per change batch carrying that batch's resolved paths (#11). Subscribed via
    /// `.onReceive` so **every** batch is seen (a coalesced `@Published` snapshot could skip a
    /// batch that touched the open file); when a batch names the open file, the preview is
    /// reloaded in place — the "editing the open file refreshes the preview" acceptance criterion.
    let fileChanges: PassthroughSubject<Set<String>, Never>

    /// Advanced whenever a `fileChanges` batch names the open file, signalling `QuickLookPreview`
    /// to reload. Driven from `.onReceive` (not coalesced), so no qualifying batch is missed even
    /// if several land before SwiftUI renders.
    @State private var reloadToken = 0

    var body: some View {
        previewContent
            .onReceive(fileChanges) { changedPaths in
                guard let file, changedPaths.contains(file.resolvingSymlinksInPath().path) else { return }
                reloadToken += 1
            }
    }

    @ViewBuilder
    private var previewContent: some View {
        switch Self.previewState(for: file) {
        case .file(let url):
            QuickLookPreview(url: url, reloadToken: reloadToken)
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
                description: "Pick a file from the browser above."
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
        /// A previewable file (including a symlink — see `previewState(for:)`).
        case file(URL)
        /// A real directory: selectable in the browser, but the viewer previews only files.
        case folder(URL)
    }

    /// Classify `selection` into a `PreviewState`.
    ///
    /// Mirrors `FileNode`'s classification so the browser and viewer agree: a symlink is a
    /// **leaf** (previewable) even when it points at a directory — the browser renders it with
    /// a file icon and lets it be selected, so the viewer must not then refuse it. Only a
    /// *real* directory is non-previewable. A missing/unreadable path (e.g. the selected file
    /// was deleted) maps to `.empty`.
    static func previewState(for selection: URL?) -> PreviewState {
        guard var selection else { return .empty }
        // Selection URLs originate from `FileNode`'s directory listing, which *caches* these
        // two keys on each URL (it passes them as `includingPropertiesForKeys`). `resourceValues`
        // prefers the cache, so a file that was listed, selected, then deleted on disk would
        // otherwise report a stale `.file`. Drop the cache to force a fresh stat — that's what
        // makes the "deleted ⇒ `.empty`" contract hold in the running app, not just for fresh URLs.
        selection.removeAllCachedResourceValues()
        guard
            let values = try? selection.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
            let isDirectory = values.isDirectory,
            let isSymbolicLink = values.isSymbolicLink
        else {
            return .empty
        }
        // A symlink to a directory still counts as a leaf here, matching `FileNode.init`'s
        // `isDirectory && !isSymlink` rule.
        return (isDirectory && !isSymbolicLink) ? .folder(selection) : .file(selection)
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
