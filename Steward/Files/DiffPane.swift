import AppKit
import SwiftUI
import QuickLookUI
import CodeEditSourceEditor

/// `QLPreviewView` (QuickLookUI) bridged into SwiftUI. Read-only by nature — `QLPreviewView`
/// is a preview surface, not an editor.
///
/// Unlike `TerminalPaneView`, the AppKit view here is owned by the representable (constructed
/// in `makeNSView`), not cached in a controller: a preview holds no live process or session
/// worth surviving a view rebuild, so letting SwiftUI recreate it is fine. When the watcher
/// (#11) reports the open file changed on disk, the *existing* view is reloaded in place via
/// `refreshPreviewItem()` rather than reassigning the same item.
struct QuickLookPreview: NSViewRepresentable {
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
struct DiffPane: View {
    let source: DiffSource

    /// Workspace root, passed to the reader purely as the Activity pane's attribution: the diff itself
    /// runs in `source.repositoryRoot`, a *different* directory when the workspace is a subdirectory of
    /// a larger repo (see `ProcessRunner.Configuration.attributionDirectory`).
    let root: URL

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
                let result = await GitDiffReader.read(source, attributedTo: root)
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

/// A read-only, selectable text view rendering a unified diff (#37). Wraps `CodeEditSourceEditor`'s
/// `TextViewController` with `behavior.isEditable = false`. CodeEditLanguages ships no tree-sitter
/// `diff` grammar, so in place of the default tree-sitter highlighter it installs a
/// `DiffHighlightProvider` that colors each line by its `+`/`-`/`@@`/header marker (#39), paired
/// with the `darkPlusDiff` theme. Unlike `EditorPane`, it needs no write-back coordinator or
/// shared-controller reuse: a diff is transient and read-only, so letting SwiftUI recreate the view
/// on a switch is fine.
///
/// The editor's own gutter is off, replaced by a `DiffGutterView` showing the old and new *file* line
/// numbers from the hunk headers (f-241) — the built-in one numbers the diff document itself, which
/// for a diff is a count of nothing.
private struct DiffTextView: NSViewControllerRepresentable {
    let text: String

    private var lineNumbers: [Int: DiffLineNumbers.Row] { DiffLineNumbers.rows(in: text) }

    /// The editor font, shared with the gutter so its numbers sit on the text's line metrics.
    private static let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)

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
            highlightProviders: [DiffHighlightProvider()],
            // Folding off here (unlike `EditorPane`, which re-enabled it via the load-ordering fix).
            // A diff view replaces its whole text in place on every `changeToken` bump (git rewrites
            // `.git/` constantly), so a growth can land while a fold walk is in flight — the exact
            // mid-walk trap. There's no load-ordering fix to lean on because the growth is an ongoing
            // refresh, not a one-time load, and folding a read-only diff is pointless anyway. So it
            // keeps the never-folds provider (see `NoLineFoldProvider`).
            foldProvider: NoLineFoldProvider()
        )
        // Clip the scroll view so the floating line-number gutter can't paint over the tab bar above
        // the editor — same macOS-14 `clipsToBounds` default as `EditorPane` (#88). `loadViewIfNeeded`
        // realizes `scrollView`, which the controller only builds in `loadView()`.
        controller.loadViewIfNeeded()
        controller.scrollView.clipsToBounds = true
        // Named so `DiffPaneUITests` can screenshot exactly this pane: whether the diff *renders* is
        // a pixel question, and the accessibility tree answers it wrong — it reports the text even
        // when nothing is drawn (f-241). The *scroll* view, not the text view: the latter is sized to
        // the whole document, so a screenshot of it spills past the pane onto whatever is below.
        controller.scrollView.setAccessibilityIdentifier("diff-pane")

        let gutter = DiffGutterView(
            scrollView: controller.scrollView,
            textView: controller.textView,
            theme: .darkPlusDiff,
            font: Self.font
        )
        gutter.rows = lineNumbers
        // Floating, so it stays put while the text scrolls under it and draws above the document.
        controller.scrollView.addFloatingSubview(gutter, for: .horizontal)
        context.coordinator.gutter = gutter

        return controller
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    /// Holds the gutter for `updateNSViewController`. It can't be found again from the scroll view:
    /// `addFloatingSubview` reparents it into a private container, not into `subviews`.
    final class Coordinator {
        var gutter: DiffGutterView?
    }

    func updateNSViewController(_ controller: TextViewController, context: Context) {
        // The diff text changes when the watcher triggers a re-read; push it into the existing view by
        // mutating the backing storage **in place** rather than calling `setText` (f-190), which is a
        // bulk reset the editor model avoids everywhere. Note in-place replacement does NOT make the
        // fold calculator safe — a growth landing mid-walk still inverts a range and traps (the
        // 2026-07-14 crash loop) — which is why this controller gets `NoLineFoldProvider` above; a
        // diff re-reads on every `changeToken` bump (git rewrites `.git/` constantly, and
        // staging/committing is exactly when this view is shown), making it a prime trigger.
        // `TextView.replaceCharacters` would be a no-op (the view is read-only), so mutate the storage
        // directly — the layout manager still re-lays out and the diff highlighter re-colors.
        if controller.text != text, let storage = controller.textView.textStorage {
            storage.replaceCharacters(in: NSRange(location: 0, length: storage.length), with: text)
            context.coordinator.gutter?.rows = lineNumbers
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
                font: Self.font,
                wrapLines: wrapLines,
                // Bracket-pair emphasis off, matching `EditorPane` (f-190): its matcher underflows an
                // `NSRange` for a caret outside the visible range, and un-vendoring dropped the guard.
                bracketPairEmphasis: nil
            ),
            // Read-only but still selectable, so the diff can be copied.
            behavior: .init(isEditable: false),
            // The editor reads only the vertical halves of `additionalTextInsets`; the leading gap is
            // part of `DiffGutterView`'s own width.
            layout: .init(additionalTextInsets: NSEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)),
            // The built-in gutter is off because it numbers the diff document rather than the file
            // (f-241); `DiffGutterView` takes its place. The folding ribbon lives in that gutter and
            // had nothing to fold anyway (see `NoLineFoldProvider` above); minimap left at its
            // default, as before.
            peripherals: .init(showGutter: false, showFoldingRibbon: false)
        )
    }
}
