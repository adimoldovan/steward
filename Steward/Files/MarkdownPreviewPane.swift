import SwiftUI
import CodeEditLanguages
import WebKit

/// Markdown detection plus the rendered-preview half of the split markdown view (#42): a toggle in the
/// file-viewer tab bar splits a markdown file's editor in two, showing the live-rendered document beside
/// the editable source.
///
/// The pure decisions live here (not in the SwiftUI views) so they're unit-tested headlessly: what counts
/// as markdown, and whether the split should show. The rendering itself is `MarkdownHTML` — also pure,
/// also unit-tested — shown in the `WKWebView` below.
enum MarkdownPreview {
    /// Whether `language` is markdown — the *same* gate `MarkdownCompositeHighlightProvider` uses to
    /// decide whether to color markdown structure, so what highlights as markdown is exactly what
    /// previews (no separate extension list to drift).
    static func isMarkdown(_ language: CodeLanguage) -> Bool {
        language.id == .markdown
    }

    /// Whether the file at `url` is markdown, by the same detection the editor uses for its language.
    /// Routed through `CodeLanguage.detectLanguageFrom` (not `FileDocument.detectLanguage`) so it stays
    /// free of the main actor for the tab bar and tests; the two agree for markdown, since
    /// `FileDocument.detectLanguage` only overrides the result when detection returns *plain text*.
    static func isMarkdown(url: URL) -> Bool {
        isMarkdown(CodeLanguage.detectLanguageFrom(url: url))
    }

    /// Whether the viewer should split to show the rendered preview beside the source (#42): only for a
    /// markdown file, and only while the preview toggle is on. Pure so the gate is unit-tested without
    /// standing up the view.
    static func showsPreview(isMarkdown: Bool, previewEnabled: Bool) -> Bool {
        isMarkdown && previewEnabled
    }

    /// Whether a re-render should wait out the typing debounce: only when the preview is already showing
    /// the file it's re-rendering, i.e. this is an *edit*. A change of file (`rendered` naming another
    /// one, or nothing yet) renders at once, so opening the split — or switching to another markdown
    /// file in the same mounted pane — paints immediately instead of showing the previous file for a
    /// fifth of a second.
    static func shouldDebounce(rendered: URL?, showing: URL) -> Bool {
        rendered == showing
    }

    // MARK: - Split geometry (f-195)

    /// Width of the rule between the editor and the preview. The `Divider()` is framed to exactly this,
    /// rather than left at its intrinsic hairline, so the width arithmetic below is exact — the editor's
    /// share is taken from `total - dividerWidth`, and a divider that measured anything else would leave
    /// the two halves over- or under-filling the row.
    static let dividerWidth: CGFloat = 1

    /// Width of the invisible strip that catches the divider's drag. Wider than the rule it sits on — a 1pt
    /// line is far too thin to grab — so it overhangs each pane by roughly half the difference, buying a
    /// comfortable target without thickening the line itself.
    static let grabWidth: CGFloat = 10

    /// Smallest width, in points, either half of the split can be dragged to. Both halves are real work
    /// surfaces — a sliver of editor or preview is never a useful place to land — so the drag stops here
    /// rather than letting a pane be squeezed away.
    static let minPaneWidth: CGFloat = 200

    /// An even split: the editor's default share, and the fallback wherever a requested share can't be
    /// honoured. `EditorPreferences.markdownPreviewSplitDefault` derives from this rather than restating
    /// it, so the stored default and the fallbacks below can't drift apart.
    static let evenSplit: CGFloat = 0.5

    /// The width the two halves actually divide: the row minus the rule between them. Floored at zero, so
    /// a first layout pass proposing less than the divider's own width can't hand a *negative* width to
    /// the frame the call site computes from it.
    static func availableWidth(rowWidth: CGFloat) -> CGFloat {
        max(0, rowWidth - dividerWidth)
    }

    /// Whether `available` points leave a split to *choose* — room for both halves at `minPaneWidth` and
    /// then some. Below this the geometry has only one answer, so the divider drops its drag and its
    /// resize cursor (`MarkdownSplitDivider`) rather than advertising a resize it can't perform *and*
    /// overwriting the stored share with the fallback on the first nudge.
    ///
    /// Strictly greater, not `>=`: at exactly `2 × minPaneWidth` the two floors meet at the centre, so the
    /// clamp resolves every input to the same even split. A gesture there would have zero points of travel
    /// — visibly dead, yet still writing the fallback over the user's stored share on the first nudge.
    /// "Both floors fit" and "there's a choice to make" differ by exactly that one width.
    ///
    /// Also the single place a non-positive width is caught (a first layout pass, or a row narrower than
    /// the divider): every fraction below divides by `available`, and this is what keeps that safe.
    static func isResizable(available: CGFloat, minPaneWidth: CGFloat = minPaneWidth) -> Bool {
        available > 0 && available > minPaneWidth * 2
    }

    /// The editor's share of the split, clamped to what `available` points can actually honour (f-195).
    /// `available` is the row minus the divider, so `fraction * available` is the editor's width and the
    /// rest is the preview's.
    ///
    /// Two inputs can't be honoured as asked and fall back to an even split rather than a bad one: a
    /// container too narrow for both floors (splitting the shortfall evenly beats pinning one half to its
    /// floor and starving the other), and a non-finite stored fraction — `@AppStorage` reads a
    /// hand-editable defaults value, and `min`/`max` pass NaN straight through into a frame width.
    static func clampedFraction(
        _ fraction: CGFloat,
        available: CGFloat,
        minPaneWidth: CGFloat = minPaneWidth
    ) -> CGFloat {
        guard isResizable(available: available, minPaneWidth: minPaneWidth) else { return evenSplit }
        guard fraction.isFinite else { return evenSplit }
        let floor = minPaneWidth / available
        return min(max(fraction, floor), 1 - floor)
    }

    /// The editor's share after dragging the divider `translation` points from the share it held when the
    /// drag began (f-195).
    ///
    /// Anchored to where the drag *started*, because `DragGesture` reports translation cumulatively from
    /// that point: folding each step into the running share instead would compound it and send the pane
    /// racing away from the pointer. Pure, so that no-compounding property is pinned by a test rather than
    /// by inspection of a gesture closure.
    static func draggedFraction(
        anchor: CGFloat,
        translation: CGFloat,
        available: CGFloat,
        minPaneWidth: CGFloat = minPaneWidth
    ) -> CGFloat {
        guard isResizable(available: available, minPaneWidth: minPaneWidth) else { return evenSplit }
        return clampedFraction(anchor + translation / available, available: available, minPaneWidth: minPaneWidth)
    }
}

/// The rendered-markdown half of the split preview (#42). Observes its `FileDocument` so typing in the
/// editor on the left updates the preview.
///
/// Renders through a `WKWebView` (f-206) rather than MarkdownUI, for one reason: selection. MarkdownUI
/// drew each block into its own SwiftUI `Text` (one per *cell* in a table), and a SwiftUI selection never
/// spans two views — so f-200's `.textSelection` bought copying one paragraph at a time and nothing more.
/// A web view is a single document, which is how VS Code's preview works and what it gets from that: drag
/// across any number of blocks, ⌘A for the lot, and a copy that lands on the pasteboard as `public.html`
/// so pasting into another editor keeps the formatting. Local images (f-181) come along for free — the
/// two-provider `NetworkImage` workaround is gone, replaced by a `<base href>` and a scheme handler — and
/// the case that workaround still couldn't reach, a *linked* image inline with text, now renders too.
///
/// Read-only by nature: it mirrors the buffer; edits happen in the editor.
struct MarkdownPreviewPane: View {
    @ObservedObject var document: FileDocument
    /// The workspace root. Nothing outside it is served to the page or opened from a link in it — see
    /// `MarkdownPreviewResources.fileURL(for:confinedTo:)`.
    let root: URL
    /// Opens a file the preview links to, as a tab. Injected rather than reaching for `FileTabs` here, so
    /// this view stays a renderer and the tab semantics (preview slot, pinning) stay in one place.
    let onOpenFile: (URL) -> Void

    /// The HTML currently rendered, rebuilt from `document.text` on a debounce (see `.task` below) so a
    /// burst of keystrokes re-parses the document once, when typing settles, rather than on every
    /// character. Rendered immediately whenever the shown *file* changes so opening the split — or
    /// switching to another markdown file — paints at once instead of waiting out the debounce.
    @State private var rendered = ""
    /// The URL `rendered` reflects. Two jobs: it takes a change of file down the immediate
    /// (un-debounced) path while edits to the *same* file take the debounced one, and it's what the web
    /// view is handed as the page's location — so the body and the base it resolves images against are
    /// always the *same* file's, never last file's HTML under this file's base. Nil until the first paint.
    @State private var renderedURL: URL?

    var body: some View {
        MarkdownWebView(
            bodyHTML: rendered,
            documentURL: renderedURL ?? document.url,
            root: root,
            onOpenFile: onOpenFile
        )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // Re-render from the live buffer, debounced. The editor on the left owns the authoritative
            // buffer, so a preview a beat behind is fine; this keeps large documents from re-parsing on
            // every keystroke. The id restarts (and cancels) this on each edit, so a rapid burst collapses
            // to one render after it settles. A change of *file* takes the immediate path so opening the
            // split — or switching to another markdown file in the same mounted pane — paints at once
            // rather than showing the previous file for the debounce. The id carries the URL as well as
            // the edit counter precisely so that switch still re-runs when the two files happen to read
            // alike — and the counter rather than the text, so keying it doesn't copy and compare the
            // whole document on the main actor before the debounce can help.
            .task(id: RenderKey(url: document.url, revision: document.revision)) {
                if MarkdownPreview.shouldDebounce(rendered: renderedURL, showing: document.url) {
                    try? await Task.sleep(for: .milliseconds(200))
                    guard !Task.isCancelled else { return }
                }
                let html = await Self.render(document.text)
                guard !Task.isCancelled else { return }
                rendered = html
                renderedURL = document.url
            }
    }

    /// Parses and renders off the main actor. `body` is `@MainActor` and `View.task` inherits its actor,
    /// so left inline this would parse the whole document on the main thread — a visible hitch on every
    /// debounce tick for a long file.
    private static func render(_ markdown: String) async -> String {
        await Task.detached(priority: .userInitiated) { MarkdownHTML.body(markdown: markdown) }.value
    }

    /// What a re-render is keyed on: the file *and* its edit counter, so neither an edit nor a switch to
    /// a same-content file is missed.
    private struct RenderKey: Equatable {
        let url: URL
        let revision: Int
    }
}

/// The `WKWebView` behind `MarkdownPreviewPane`.
///
/// Updates swap the rendered HTML into the page's content element instead of reloading it, which is what
/// keeps the scroll position (and avoids a white flash) while the file is edited beside it. A *file*
/// change does reload, since the `<base href>` local images resolve against changes with it.
struct MarkdownWebView: NSViewRepresentable {
    /// The rendered document body — `MarkdownHTML.body`, without the page around it.
    let bodyHTML: String
    /// The markdown file being shown; its directory is the page's base.
    let documentURL: URL
    /// The workspace root, the bound on what the page can reach.
    let root: URL
    let onOpenFile: (URL) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(root: root, onOpenFile: onOpenFile)
    }

    func makeNSView(context: Context) -> WKWebView {
        let webView = Self.makeWebView(root: root)
        webView.navigationDelegate = context.coordinator
        context.coordinator.load(bodyHTML, documentURL: documentURL, into: webView)
        return webView
    }

    /// A web view configured for the preview, with no delegate attached yet. Factored out so the tests
    /// that drive a real web view get *this* configuration rather than a hand-copied one that quietly
    /// stops matching.
    ///
    /// `maximumResourceBytes` is a parameter only so a test can set a cap it can write past.
    static func makeWebView(
        root: URL,
        maximumResourceBytes: Int = MarkdownResourceSchemeHandler.maximumResourceBytes
    ) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(
            MarkdownResourceSchemeHandler(root: root, maximumBytes: maximumResourceBytes),
            forURLScheme: MarkdownPreviewResources.scheme
        )
        // A third layer under the tag filter and the page's `script-src 'none'`, and the only one that
        // isn't carried *by* the document: the engine won't run page script at all. The pane's own
        // scripting is unaffected — it evaluates in `WKContentWorld.defaultClient`, which this doesn't
        // govern (pinned by `MarkdownPreviewWebViewTests`).
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        // A `WKWebView` subclass only so its stock right-click menu can be trimmed to what works in this
        // pane (f-208) — macOS has no `WKUIDelegate` context-menu hook. See `MarkdownPreviewContextMenu`.
        let webView = MarkdownPreviewWebKitView(frame: .zero, configuration: configuration)
        // The stylesheet's own page color, so the strip the web view paints outside the document (bounce
        // area, pre-first-paint) is the editor's `#1E1E1E` rather than white.
        webView.underPageBackgroundColor = NSColor(
            red: CGFloat(MarkdownHTML.pageBackground.red) / 255,
            green: CGFloat(MarkdownHTML.pageBackground.green) / 255,
            blue: CGFloat(MarkdownHTML.pageBackground.blue) / 255,
            alpha: 1
        )
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        // `onOpenFile` is refreshed and `root` isn't, because only the first can change under a mounted
        // pane: the root belongs to the workspace, and a workspace switch rebuilds this view (and its
        // web view, which took the root when its scheme handler was installed) from scratch. Asserted
        // rather than assumed, because `root` is the confinement bound — if that rebuild ever stops
        // happening, this must fail loudly rather than quietly serve one workspace's files to another.
        assert(context.coordinator.root == root, "the preview's workspace root changed under a live web view")
        context.coordinator.onOpenFile = onOpenFile
        context.coordinator.update(bodyHTML, documentURL: documentURL, in: webView)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var onOpenFile: (URL) -> Void
        /// The workspace root this coordinator routes against. Fixed for the pane's lifetime, and the
        /// same bound the web view's scheme handler was built with.
        let root: URL

        /// The body the page has been *told* to show, and for which file — the two comparisons that
        /// decide between doing nothing, swapping the body, and reloading the page. Set the moment the
        /// instruction goes out (not when it lands), because between the two the reader can type again
        /// and type back: compared against a lagging value, that second edit reads as "already showing
        /// this" and is dropped, leaving the page on text the file no longer contains. A swap that
        /// reports failure, or a load that fails, clears it so the next update retries.
        private var loadedBody: String?
        private var loadedURL: URL?
        /// The page's base (its directory), kept for link routing.
        private var baseURL: URL?
        /// The body to install once the page finishes loading. The shell is loaded *empty* and every
        /// body — the first included — arrives through the same swap, so there's one insertion path
        /// rather than two that can disagree about what a document renders as.
        private var pendingBody: String?
        private var isLoading = false
        /// The navigation `loadHTMLString` returned, so the callbacks below can tell the pane's own load
        /// from a navigation the *document* asked for. Identity, not URL: a document's
        /// `<meta http-equiv="refresh" content="0;url=./">` resolves to exactly the URL the pane loads
        /// itself.
        private var selfNavigation: WKNavigation?
        /// Whether a load of ours is waiting on its policy decision. The decision callback isn't given a
        /// `WKNavigation` to match on, so that one step goes by this flag plus the URL instead — a
        /// document's `<meta refresh>` arrives as `.other` too, exactly like a `loadHTMLString`, so the
        /// *type* distinguishes nothing. What does the work is that our own decision is delivered before
        /// the page it loads is parsed, so nothing the document does can reach the flag first; the URL
        /// check bounds what a navigation from the *outgoing* page could consume, and `reissueLoad`
        /// recovers if one manages to.
        private var isSelfLoadPending = false
        /// Whether the current load has already been re-issued once — see `reissueLoad`. One retry, so a
        /// systematically refused load can't spin.
        private var hasReissuedLoad = false
        /// How many times the page has been rebuilt after dying under the pane — see `recover`. Reset by
        /// a swap that lands (see `swap`) — a load merely finishing proves nothing — so this bounds a
        /// *run* of failures rather than the pane's lifetime.
        private var recoveryAttempts = 0
        private static let maximumRecoveries = 3

        init(root: URL, onOpenFile: @escaping (URL) -> Void) {
            self.root = root
            self.onOpenFile = onOpenFile
        }

        func update(_ bodyHTML: String, documentURL: URL, in webView: WKWebView) {
            guard loadedURL == documentURL else {
                load(bodyHTML, documentURL: documentURL, into: webView)
                return
            }
            // Checked before the equality guard below: while a load is in flight, an edit that returns
            // the document to what's already queued has to *replace* the queued body, not fall through
            // this guard and leave the older one to be painted on `didFinish`.
            guard !isLoading else {
                pendingBody = bodyHTML
                return
            }
            guard loadedBody != bodyHTML else { return }
            swap(bodyHTML, in: webView)
        }

        func load(_ bodyHTML: String, documentURL: URL, into webView: WKWebView) {
            loadedBody = nil
            loadedURL = documentURL
            pendingBody = bodyHTML
            isLoading = true
            hasReissuedLoad = false
            baseURL = MarkdownPreviewResources.baseURL(forDocumentAt: documentURL)
            issueLoad(into: webView)
        }

        private func issueLoad(into webView: WKWebView) {
            isSelfLoadPending = true
            selfNavigation = webView.loadHTMLString(
                MarkdownHTML.document(body: "", baseURL: baseURL),
                baseURL: baseURL
            )
        }

        /// Starts the page load again after one of ours was refused — which happens only if a navigation
        /// from the *outgoing* page consumed `isSelfLoadPending` first.
        ///
        /// Worth the belt because a cancelled navigation reports nothing: no `didFail`, no
        /// `didFailProvisionalNavigation`. So without this, `isLoading` would stay set for good, every
        /// later render would be parked in `pendingBody`, and the pane would sit blank until the reader
        /// switched files — editing would never bring it back.
        private func reissueLoad(into webView: WKWebView) {
            guard isLoading, !hasReissuedLoad else { return }
            hasReissuedLoad = true
            issueLoad(into: webView)
        }

        /// Rebuilds the page after it has gone out from under the pane — the web content process was
        /// killed under memory pressure, or a swap found no document to swap into. Neither reports
        /// through `didFail`, so without this the pane stays blank and every later keystroke retries a
        /// swap that can't land; nothing but switching files would bring it back.
        ///
        /// Bounded, so a page that dies as fast as it's rebuilt gives up instead of respawning a web
        /// content process forever. The count resets on a swap that lands (see `swap`).
        private func recover(in webView: WKWebView) {
            guard let documentURL = loadedURL, !isLoading, recoveryAttempts < Self.maximumRecoveries else {
                return
            }
            recoveryAttempts += 1
            load(pendingBody ?? loadedBody ?? "", documentURL: documentURL, into: webView)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            // Whatever navigation was in flight died with the process, and whether WebKit also reports it
            // through `didFailProvisionalNavigation` is an implementation detail, not a contract. So
            // clear the in-flight state here rather than waiting to be told — `loadedURL` and
            // `pendingBody` are what `recover` rebuilds from, and they stay.
            selfNavigation = nil
            isLoading = false
            isSelfLoadPending = false
            recover(in: webView)
        }

        /// Replaces the content element's markup in place. Runs in `WKContentWorld.defaultClient` — a
        /// client world, exempt from the page's `script-src 'none'` policy, so the preview keeps its own
        /// scripting while the *document's* scripts stay dead.
        ///
        /// Carries each `<details>`' open state across the replacement, by position: a disclosure the
        /// reader opened would otherwise snap shut a fifth of a second after they typed anything, and one
        /// they closed on a `<details open>` would spring back. Positional, so inserting a disclosure
        /// above an open one moves the open state up with the index — the alternative (matching on
        /// content) breaks on the very edit being made. Disclosures *past* the end of the old list keep
        /// whatever the source says, since there's no reader intent to carry over.
        private func swap(_ bodyHTML: String, in webView: WKWebView) {
            guard let script = Self.swapScript(bodyHTML: bodyHTML) else { return }
            loadedBody = bodyHTML
            webView.evaluateJavaScript(script, in: nil, in: .defaultClient) { [weak self] result in
                // The script reports whether it found a document to swap into. A swap that doesn't land
                // means there's no page to swap into any more — the content element is gone, or the web
                // content process died under it — and re-issuing the *swap* would fail identically on
                // every later keystroke. So rebuild the page instead.
                let landed = ((try? result.get()) as? Bool) == true
                Task { @MainActor in
                    guard let self else { return }
                    // A swap that lands is the only proof the page is *usable*, so it — and not a load
                    // that merely finished — is what forgives past failures. Resetting on `didFinish`
                    // instead would clear the count on the rebuild itself, and a page that dies as fast
                    // as it's rebuilt would loop forever.
                    if landed { self.recoveryAttempts = 0 } else { self.recover(in: webView) }
                }
            }
        }

        /// The swap itself, as a script that reports whether it found a document to swap into. Split out
        /// so the re-render path is exercised by a test rather than restated in one. Nil only if the body
        /// can't be encoded as a JSON string literal, which is how it reaches the page unescaped-safe —
        /// unreachable for a Swift `String`, which can't hold an unpaired surrogate.
        static func swapScript(bodyHTML: String) -> String? {
            guard let json = try? JSONEncoder().encode(bodyHTML),
                  let literal = String(data: json, encoding: .utf8) else {
                assertionFailure("a Swift String should always encode as a JSON string literal")
                return nil
            }
            return """
            (function () {
              var content = document.getElementById('\(MarkdownHTML.contentElementID)');
              if (!content) { return false; }
              var open = Array.prototype.map.call(
                content.querySelectorAll('details'), function (d) { return d.open; }
              );
              content.innerHTML = \(literal);
              Array.prototype.forEach.call(
                content.querySelectorAll('details'),
                function (d, i) { if (i < open.length) { d.open = open[i]; } }
              );
              return true;
            })();
            """
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard navigation === selfNavigation else { return }
            selfNavigation = nil
            isLoading = false
            isSelfLoadPending = false
            if let pending = pendingBody {
                pendingBody = nil
                swap(pending, in: webView)
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            loadFailed(navigation)
        }

        /// The failure `loadHTMLString` actually reports. Without this the pane would keep `isLoading`
        /// set forever, diverting every later render into `pendingBody` and freezing the preview on
        /// whatever it last showed until the file was switched.
        func webView(
            _ webView: WKWebView,
            didFailProvisionalNavigation navigation: WKNavigation!,
            withError error: Error
        ) {
            loadFailed(navigation)
        }

        /// Forgets what the page was *going* to show, so the next update reloads it from scratch. Nothing
        /// re-drives that load here: the only source of a page is `MarkdownWebView`'s own state, and a
        /// retry from inside the delegate on a load that just failed would spin.
        ///
        /// Only for the pane's own load, matched by navigation identity. A document that tries to move
        /// the pane can produce a failure of its own — a `<meta refresh>` at the base URL is allowed as
        /// far as the scheme handler, which won't serve a *directory* — and reading that as our page
        /// failing would throw away a perfectly good one, making every later keystroke reload it.
        private func loadFailed(_ navigation: WKNavigation!) {
            guard navigation === selfNavigation else { return }
            selfNavigation = nil
            isLoading = false
            isSelfLoadPending = false
            pendingBody = nil
            loadedBody = nil
            loadedURL = nil
        }

        /// Routes clicks (`MarkdownPreviewLink`) and refuses every navigation that isn't one, bar the
        /// page load this coordinator issues itself.
        ///
        /// `decisionHandler` must be `@MainActor` — the header declares the block `WK_SWIFT_UI_ACTOR`,
        /// and a plain `@escaping (WKNavigationActionPolicy) -> Void` doesn't satisfy the protocol
        /// requirement. It still *compiles*, as a method that merely resembles the delegate callback and
        /// is never called: no policy decision reaches this class, so every navigation is allowed by
        /// default and nothing below runs.
        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            let navigation = self.navigation(for: navigationAction.navigationType, url: url)
            if navigation == .paneLoad { isSelfLoadPending = false }
            switch MarkdownPreviewLink.route(url, base: baseURL, root: root, navigation: navigation) {
            case .allow:
                decisionHandler(.allow)
            case .external(let target):
                decisionHandler(.cancel)
                NSWorkspace.shared.open(target)
            case .openFile(let target):
                decisionHandler(.cancel)
                onOpenFile(target)
            case .ignore:
                decisionHandler(.cancel)
                // The one navigation that can be refused *and* need recovering from: our own page load,
                // if something from the outgoing page took the flag first.
                if url.absoluteString == baseURL?.absoluteString { reissueLoad(into: webView) }
            }
        }

        /// Who a navigation belongs to.
        ///
        /// `.other` covers a `loadHTMLString` *and* a document's `<meta refresh>` — the type alone
        /// separates nothing — so the pane's own load is identified by the flag it set plus the URL it
        /// asked for. See `isSelfLoadPending` for why that's enough.
        private func navigation(for type: WKNavigationType, url: URL) -> MarkdownPreviewLink.Navigation {
            switch type {
            case .linkActivated: .click
            case .other where isSelfLoadPending && url.absoluteString == baseURL?.absoluteString: .paneLoad
            default: .document
            }
        }
    }
}
