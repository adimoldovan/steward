import AppKit
import SwiftUI
import CodeEditSourceEditor
import CodeEditTextView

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
struct EditorPane: NSViewControllerRepresentable {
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
