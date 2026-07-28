import AppKit
import SwiftUI
import CodeEditSourceEditor
import CodeEditTextView

/// The editable code editor for a text file. Wraps `CodeEditSourceEditor`'s `TextViewController` and
/// binds it to the document's **shared `NSTextStorage`** via `setTextStorage` (f-190): a keystroke
/// mutates that storage directly (no `String` write-back), and the pane is given **per-file identity**
/// by `FileViewerView` (`.id(document.url)`), so switching files builds a *new* controller for the
/// new file instead of calling `setText` on a reused one.
///
/// That shared-storage-per-file model — CodeEdit's own — is what let Steward drop the vendored,
/// patched CodeEditSourceEditor. Two stock crashers remain, handled here rather than by patching the
/// package: (1) the fold calculator traps if the buffer grows *while a fold walk is in flight*.
/// Mounting only after load (`FilePreviewPane` waits for `.loading` to finish) fixed the empty→full
/// launch race (the 2026-07-14 crash loop), but not *later* growth — an external reload
/// (`FileDocument.reloadFromDisk`, i.e. an agent rewriting the file you have open) or rapid typing can
/// still grow the bound buffer mid-walk and trap (`Steward-2026-07-28-204703`). Folding over a live,
/// externally-mutated buffer is fundamentally exposed, so folding is turned **off** via
/// `NoLineFoldProvider` (the same never-folds provider `DiffPane` uses). (2) The bracket matcher's
/// pre-layout `NSRange` underflow is an independent bug (a deep caret
/// set outside the visible range underflows it), and its synchronous pre-scroll timing defeats any
/// caret-restore reordering, so bracket-pair emphasis is turned **off** in `configuration` (see there).
///
/// The stock `SourceEditor` SwiftUI view builds the same controller the same way (`init(string: "")`
/// then `setTextStorage`); this stays a hand-built `NSViewControllerRepresentable` only so the one
/// syntax-highlight provider and the feature coordinator are created **once** per file (embedding the
/// stock view in a per-file SwiftUI `View` would rebuild them on every keystroke re-render). The work
/// the stock view does — fixed `darkPlus` theme via `configuration`, per-file cursor/scroll restore,
/// the detected `language` — is re-wired here through the coordinator.
struct EditorPane: NSViewControllerRepresentable {
    @ObservedObject var document: FileDocument

    /// Active-pane focus tracker. Used only to register the editor as the `.editor` pane: its root
    /// view so a click anywhere in the pane marks the editor active, and the text view inside it as
    /// the target ⌘1 focuses (f-159).
    let focus: PaneFocusModel

    /// Whether the editor accepts input. `false` while the document is still `.loading` (#25): the
    /// pane is mounted so its shared storage is bound early, but a not-yet-loaded buffer must be
    /// read-only so a keystroke can't be silently overwritten when the off-main read lands.
    let isEditable: Bool

    /// App-wide soft-wrap setting (#68), read straight from the shared `@AppStorage` key rather than
    /// drilled down from the toolbar. Flipping the toggle changes this UserDefaults value, SwiftUI
    /// re-evaluates this representable, and `updateNSViewController` reconciles the live controller's
    /// configuration — CodeEditSourceEditor applies a `wrapLines` change in place (no rebuild).
    @AppStorage(EditorPreferences.wrapLinesKey) private var wrapLines = EditorPreferences.wrapLinesDefault

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSViewController(context: Context) -> TextViewController {
        // Build the controller with an empty string and no cursor positions, then swap in the
        // document's shared storage. The caret/scroll are restored in `controllerDidAppear`, after
        // layout, so a deep scroll offset isn't clamped against a not-yet-tall document (see
        // `Coordinator.restore`); bracket emphasis is off (in `configuration`), so setting the caret
        // pre- or post-layout is equally safe.
        let controller = TextViewController(
            string: "",
            language: document.language,
            configuration: context.coordinator.configuration(isEditable: isEditable, wrapLines: wrapLines),
            cursorPositions: [],
            // A **single** highlight provider, deliberately. CodeEditSourceEditor 0.15.2 traps with a
            // second provider (a re-entrant query hits a per-provider `RangeStore` mid-resize — see
            // `MarkdownCompositeHighlightProvider` for the full trace). So markdown structure coloring
            // (#52) is folded into that one composite provider — it wraps a `TreeSitterClient` (code,
            // incl. fenced blocks in markdown) and merges in `MarkdownHighlightProvider`'s spans for
            // markdown files — leaving exactly one `RangeStore` (#70).
            highlightProviders: [MarkdownCompositeHighlightProvider()],
            // Folding **off** (`NoLineFoldProvider`, shared with `DiffPane`). The stock fold calculator
            // traps whenever the buffer grows *while a fold walk is in flight*. Mounting only after load
            // (`FilePreviewPane`) fixed the empty→full launch race, but not later growth: an external
            // reload (`FileDocument.reloadFromDisk` → `replaceCharacters` on the bound storage, the core
            // "an agent rewrote the file you have open" case) or rapid typing can still grow the buffer
            // mid-walk and trap (crash `Steward-2026-07-28-204703`). Folding an editor over a live,
            // externally-mutated buffer is fundamentally exposed, so it takes the never-folds provider.
            foldProvider: NoLineFoldProvider(),
            coordinators: [context.coordinator]
        )
        // Bind the document's shared storage: the editor now edits *this* instance in place, so a
        // keystroke mutates `document.textStorage` and a disk reload's `replaceCharacters` shows up
        // live. `textView` exists immediately after `init`; `setTextStorage` re-wires the highlighter
        // and layout onto the new storage (exactly what the stock `SourceEditor` does).
        controller.textView.setTextStorage(document.textStorage)
        // Touching `controller.view` forces `loadView()`, realizing `scrollView` (an
        // implicitly-unwrapped optional the controller only builds there) so it can be clipped below.
        // The controller's `view` is the pane's whole surface (scroll view, gutter, find bar), which is
        // what the click-driven highlight must match against — but it's a plain container that ignores
        // typing, so ⌘1 (f-159) has to target the text view inside it instead.
        focus.register(controller.view, as: .editor, focusTarget: controller.textView)
        // Clip the scroll view to its bounds. CodeEditSourceEditor mounts the line-number gutter as a
        // *floating* subview of the scroll view, sized to the full document height and pinned at a
        // slightly-negative top. Since macOS 14 `NSView.clipsToBounds` defaults to **false**, so its
        // line numbers would paint upward past the top edge — over the file-tab bar stacked directly
        // above the editor (#88). Clipping the scroll view bounds the gutter's position within it.
        controller.scrollView.clipsToBounds = true
        context.coordinator.bind(document: document, controller: controller)
        return controller
    }

    func updateNSViewController(_ controller: TextViewController, context: Context) {
        // Per-file identity means the document never changes under a given controller, so there's no
        // text to push and no file to switch — only editability (`.loading → .text`, #25) and the
        // soft-wrap toggle (#68) arrive as a new configuration, applied in place by the diff below.
        context.coordinator.syncConfiguration(controller: controller, isEditable: isEditable, wrapLines: wrapLines)
    }

    /// Per-editor state and behavior that outlives a `body` re-evaluation: the write-back ping that
    /// flips the dirty dot, the ⌘V link-paste monitor, and the post-layout cursor/scroll restore. A
    /// `TextViewCoordinator` so the controller can call back into it; SwiftUI retains this instance
    /// (the controller holds coordinators weakly), and per-file `.id` gives each open file its own.
    // `@preconcurrency`: `TextViewCoordinator`'s callbacks are declared `nonisolated`, but the
    // controller only ever invokes them on the main thread (text editing is main-thread work), so
    // the main-actor methods below satisfy them with a runtime isolation check rather than a static one.
    @MainActor
    final class Coordinator: @preconcurrency TextViewCoordinator {
        /// The document this editor edits. Weak: the `FileDocumentStore` owns it for as long as the
        /// tab is open, and this coordinator must not outlive that.
        private weak var document: FileDocument?

        /// The controller's text view, held weakly so the ⌘V paste monitor can read its selection and
        /// the write-back observer can read its contents. The controller owns it; set in `bind`.
        private weak var textView: TextView?

        /// The last-built editor configuration and the inputs it was built for. The `darkPlus` theme
        /// and layout are fixed, so the only things that vary are `behavior.isEditable` — `false`
        /// while `.loading` (#25) — and `appearance.wrapLines` (#68). Cached so `updateNSViewController`
        /// (which runs on every keystroke, as `revision` bumps) doesn't rebuild it unless one flips.
        private var cachedConfiguration: SourceEditorConfiguration?
        private var cachedIsEditable: Bool?
        private var cachedWrapLines: Bool?

        /// Guards the one-time post-layout restore of the saved caret/scroll (`controllerDidAppear`
        /// can fire more than once — e.g. a preview toggle — but the restore must run only on first
        /// appearance, or a later appearance would yank the user back to the saved position).
        private var didRestore = false

        /// Local key-down monitor backing "paste a URL over a selection to make a markdown link"
        /// (Fizzy f-123). App-global by necessity (`addLocalMonitorForEvents` has no per-view scope),
        /// but gated to only act when this editor's text view is first responder in the key window, so
        /// ⌘V elsewhere is untouched. Removed in `deinit`.
        ///
        /// `nonisolated(unsafe)` because Swift 6's nonisolated `deinit` can't otherwise touch this
        /// non-`Sendable` opaque token: it's only ever assigned on the main thread (`bind`) and read
        /// once at teardown, so there's no concurrent access for the checker to guard.
        private nonisolated(unsafe) var pasteMonitor: Any?

        /// Wire the coordinator to its document and controller: capture the text view, start the
        /// write-back observer, and install the paste monitor. Called from `makeNSViewController`
        /// once the controller (and its text view) exist.
        func bind(document: FileDocument, controller: TextViewController) {
            self.document = document
            self.textView = controller.textView
            // Write edits back as a dirty-dot *ping*, not a value: the editor already mutated the
            // document's shared storage, so there's nothing to copy — `noteTextChanged` just bumps
            // `revision`. Observing `TextView.textDidChangeNotification` (rather than the
            // `textViewDidChangeText` delegate callback) is deliberate: that callback is skipped
            // whenever a TextFormation filter handles the mutation itself (e.g. `NewlineProcessingFilter`
            // on every Return), so a bare newline would never flip the dirty dot. The notification is
            // posted after *any* edit, filter-handled or not.
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(textViewTextDidChange(_:)),
                name: TextView.textDidChangeNotification,
                object: controller.textView
            )
            installPasteMonitor(for: controller.textView)
        }

        deinit {
            NotificationCenter.default.removeObserver(self)
            if let pasteMonitor {
                NSEvent.removeMonitor(pasteMonitor)
            }
        }

        /// The editor configuration for `isEditable`/`wrapLines`, rebuilt only when one of those
        /// flips. The `darkPlus` theme is appearance-independent, so nothing recomputes on a
        /// light/dark switch; the `.loading → .text` flip changes `behavior.isEditable` and the
        /// toolbar toggle changes `appearance.wrapLines` (#68).
        func configuration(isEditable: Bool, wrapLines: Bool) -> SourceEditorConfiguration {
            if let cachedConfiguration, cachedIsEditable == isEditable, cachedWrapLines == wrapLines {
                return cachedConfiguration
            }
            let configuration = SourceEditorConfiguration(
                appearance: .init(
                    theme: .darkPlus,
                    font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                    wrapLines: wrapLines,
                    // Bracket-pair emphasis OFF (f-190). Its matcher builds an `NSRange` from
                    // `caret ..< min(visibleRange.max + 4096, docEnd)` with no guard against the caret
                    // sitting past that limit — a caret set *outside* the visible range (restoring a
                    // deep caret on switch-back, a find-jump) underflows `NSUInteger` and throws an
                    // uncaught `NSRangeException` (crash `Steward-2026-07-13-221254`). The vendored copy
                    // guarded this; un-vendoring (f-190) drops the guard. Emphasis runs *synchronously*
                    // when the caret is set, before any scroll brings the caret into view, so it can't
                    // be dodged by reordering the restore — the only reliable, fully-stock fix is to not
                    // run the matcher. The cost is the matching-bracket flash; the crash class is gone.
                    bracketPairEmphasis: nil
                ),
                behavior: .init(isEditable: isEditable),
                // Breathing room around the code so the first line isn't jammed against the tab-bar
                // divider and the text isn't flush to the gutter / right edge.
                layout: .init(additionalTextInsets: NSEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)),
                // Minimap disabled entirely (Fizzy f-68); folding ribbon hidden to match the
                // `NoLineFoldProvider` in the `TextViewController` init (nothing to fold).
                peripherals: .init(showMinimap: false, showFoldingRibbon: false)
            )
            cachedConfiguration = configuration
            cachedIsEditable = isEditable
            cachedWrapLines = wrapLines
            return configuration
        }

        /// Apply an editability/wrap change to the live controller. The diff avoids restyle churn on
        /// every keystroke and flips read-only→editable when the load lands (#25) or soft-wrap when
        /// toggled (#68) — each applied in place by CodeEditSourceEditor, no rebuild.
        func syncConfiguration(controller: TextViewController, isEditable: Bool, wrapLines: Bool) {
            let configuration = configuration(isEditable: isEditable, wrapLines: wrapLines)
            if controller.configuration != configuration {
                controller.configuration = configuration
            }
        }

        // MARK: Link-on-paste (Fizzy f-123)

        /// Install the ⌘V monitor that turns "paste a URL over a selection" into a markdown link.
        /// A `[weak self]` local monitor that returns the event to let normal handling proceed, or
        /// `nil` to swallow it once we've handled the paste ourselves.
        private func installPasteMonitor(for textView: TextView) {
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
        /// `MarkdownLinkPaste` gate declines and the default paste proceeds. Anchoring on `isKeyWindow`
        /// keeps the app-global monitor from rewriting the selection in a focused-but-background editor.
        private func handlePasteShortcut(_ event: NSEvent) -> Bool {
            let modifiers: NSEvent.ModifierFlags = [.command, .shift, .control, .option]
            guard event.modifierFlags.intersection(modifiers) == .command,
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

        // MARK: TextViewCoordinator

        func prepareCoordinator(controller: TextViewController) {}

        /// The editor became visible and is laid out. Restore the saved caret/scroll now (not before
        /// layout — see below), and kick a highlight pass for the visible lines.
        func controllerDidAppear(controller: TextViewController) {
            restore(controller: controller)
            refreshHighlighting(on: controller)
        }

        /// The editor is going away (a file switch tears down this per-file controller). Stash the
        /// caret/scroll into the document so returning to this file restores where you were.
        func controllerDidDisappear(controller: TextViewController) {
            stashState(from: controller)
        }

        /// Keep the document's saved cursor position current as the user moves the caret, so the
        /// stash on disappear (and any interim teardown) has an up-to-date value.
        func textViewDidChangeSelection(controller: TextViewController, newPositions: [CursorPosition]) {
            document?.editorState.cursorPositions = newPositions
        }

        /// Restore this file's saved caret and scroll offset, **once**, after layout.
        ///
        /// Deferred to `controllerDidAppear` (rather than the initializer) so the text view is framed
        /// first: line layout is lazy, so a deep scroll offset applied before layout would clamp
        /// against a not-yet-tall-enough document and land above where you left off. If the view isn't
        /// laid out yet (`visibleTextRange == nil`), retry a few times rather than restore into an
        /// empty window. The caret is safe to set at any point now that bracket emphasis is off (see
        /// `configuration`), so no `scrollToVisible` gymnastics are needed to keep it in range.
        private func restore(controller: TextViewController, retriesRemaining: Int = 3) {
            guard !didRestore, let state = document?.editorState else { return }
            guard controller.textView.visibleTextRange != nil else {
                if retriesRemaining > 0 {
                    Task { @MainActor [weak self, weak controller] in
                        guard let self, let controller else { return }
                        self.restore(controller: controller, retriesRemaining: retriesRemaining - 1)
                    }
                }
                return
            }
            didRestore = true
            if let positions = state.cursorPositions, !positions.isEmpty {
                controller.setCursorPositions(positions, scrollToVisible: false)
            }
            guard let scrollPosition = state.scrollPosition else { return }
            // Defer the scroll one runloop: line layout is lazy, so a deep offset applied immediately
            // would clamp against a not-yet-tall-enough document and land above where you left off.
            Task { @MainActor [weak controller] in
                guard let controller else { return }
                controller.scrollView.scroll(controller.scrollView.contentView, to: scrollPosition)
                controller.scrollView.reflectScrolledClipView(controller.scrollView.contentView)
            }
        }

        /// Capture the live caret/scroll into the document's editor state (on switch-away).
        private func stashState(from controller: TextViewController) {
            guard let document else { return }
            document.editorState.cursorPositions = controller.cursorPositions
            document.editorState.scrollPosition = controller.scrollView.contentView.bounds.origin
        }

        /// Kick the syntax highlighter into coloring the currently-visible lines (#31). The
        /// highlighter is built during `loadView`, while the view is off-screen with an empty visible
        /// range, so it never hears the initial visible range until the first manual scroll. We replay
        /// that missing signal by posting the clip view's bounds-changed notification — the very one a
        /// small scroll sends — with a zero delta, a no-op for every other observer. Deferred to the
        /// next runloop so AppKit has laid the view out on-screen (a real visible range); retried a few
        /// times if layout still isn't ready, rather than leaving the file unhighlighted.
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

        /// The text view's contents changed (from `TextView.textDidChangeNotification`, registered in
        /// `bind`): ping the document so `isDirty` re-reads and the tab's unsaved dot lights up. The
        /// editor already mutated the document's shared storage, so there's no value to push — this is
        /// just the change signal.
        @objc private func textViewTextDidChange(_ notification: Notification) {
            document?.noteTextChanged()
        }
    }
}
