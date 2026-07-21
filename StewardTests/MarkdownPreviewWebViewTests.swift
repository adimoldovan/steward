import AppKit
import WebKit
import XCTest
@testable import Steward

/// Integration tests for the markdown preview's actual web view (f-206), driving a real `WKWebView`
/// headlessly — no window, so this is a unit test rather than a UI one.
///
/// These pin the two claims the pane rests on that no string comparison can reach:
///
/// 1. The scheme handler really does serve a local image to the page. This is the whole reason for the
///    custom scheme (`MarkdownPreviewResources`) — `WKWebView` refuses `file:` subresources of a page
///    loaded from a string — and getting it wrong means every image in every README renders blank, which
///    is the f-181 regression this replaces the old `NetworkImage` workaround for.
/// 2. The pane's own scripting still runs under the page's `script-src 'none'` policy, because it
///    evaluates in `WKContentWorld.defaultClient`. If that exemption didn't hold, the preview would paint
///    once and then never update again while the file was edited beside it.
@MainActor
final class MarkdownPreviewWebViewTests: XCTestCase {
    private var tempDir: URL!
    /// Web views hold their navigation delegate weakly, so the coordinators under test are kept alive
    /// here for the length of the test rather than by the view they drive.
    private var coordinators: [MarkdownWebView.Coordinator] = []

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-markdown-webview-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        coordinators.removeAll()
        try? FileManager.default.removeItem(at: tempDir)
    }

    /// A relative image reference resolves through the `<base href>` to the scheme handler, which serves
    /// the file off disk — so the image decodes at its real size instead of coming back blank.
    func testServesLocalImagesThroughTheSchemeHandler() async throws {
        try writePNG(named: "pic.png", width: 7, height: 3)
        let webView = try await loadPage(for: "![alt](pic.png)")

        let width = try await eval("document.images[0].naturalWidth", in: webView)
        XCTAssertEqual(width as? Int, 7, "the image should have decoded at its real width")
    }

    /// A reference to a file that isn't there fails the request rather than serving something else; the
    /// image is simply broken, as it would be on GitHub.
    func testMissingImagesFailRatherThanResolveElsewhere() async throws {
        let webView = try await loadPage(for: "![alt](missing.png)")

        let width = try await eval("document.images[0].naturalWidth", in: webView)
        XCTAssertEqual(width as? Int, 0)
    }

    /// The re-render path: replacing the content element from a *client* content world works even though
    /// the page's own policy is `script-src 'none'`. This is the exemption the debounced update depends
    /// on — and the reason the preview can keep its scroll position instead of reloading the page.
    func testClientWorldScriptingWorksUnderScriptSrcNone() async throws {
        let webView = try await loadPage(for: "first")
        let before = try await eval("document.body.textContent.trim()", in: webView)
        XCTAssertEqual(before as? String, "first")

        _ = try await eval(
            "document.getElementById('\(MarkdownHTML.contentElementID)').innerHTML = '<p>second</p>'",
            in: webView
        )

        let after = try await eval("document.body.textContent.trim()", in: webView)
        XCTAssertEqual(after as? String, "second")
    }

    /// The counterpart to the above: script that arrives *as page content* is dead. Injected through the
    /// same client-world seam an edit uses, so it bypasses the `tagfilter` escaping and tests the policy
    /// itself rather than the parser in front of it — belt and braces, separately.
    func testPageContentScriptsDoNotRun() async throws {
        let webView = try await loadPage(for: "text")

        _ = try await eval(
            """
            document.getElementById('\(MarkdownHTML.contentElementID)').innerHTML =
              "<script>window.__ran = true;<\\/script><img src=x onerror='window.__ran = true'>";
            """,
            in: webView
        )
        // Give an inline handler the turn of the run loop it would need to fire.
        try await Task.sleep(for: .milliseconds(300))

        let ran = try await eval("window.__ran === true", in: webView, world: .page)
        XCTAssertEqual(ran as? Bool, false, "the page's own script should be blocked by script-src 'none'")
    }

    /// The confinement, end to end: a document that reaches out of the workspace gets a broken image,
    /// not the file. The unit test next door pins the decision; this pins that the handler applies it.
    func testImagesOutsideTheWorkspaceAreNotServed() async throws {
        let outside = tempDir.appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        try writePNG(at: outside.appendingPathComponent("pic.png"), width: 7, height: 3)

        let webView = try await loadPage(for: "![alt](outside/pic.png)", root: tempDir.appendingPathComponent("in"))

        let width = try await eval("document.images[0].naturalWidth", in: webView)
        XCTAssertEqual(width as? Int, 0)
    }

    /// A file too big to be an image isn't read at all. Serving it would mean a synchronous multi-megabyte
    /// read — and an equally large copy in memory — on the main thread, for a `<img>` a document chose.
    func testOversizedFilesAreNotServed() async throws {
        try Data(count: 4096).write(to: tempDir.appendingPathComponent("pic.png"))
        let webView = try await loadPage(for: "![alt](pic.png)", maximumBytes: 1024)

        let width = try await eval("document.images[0].naturalWidth", in: webView)
        XCTAssertEqual(width as? Int, 0)
    }

    /// A *directory* under the scheme has no size to check and is refused there, rather than reaching
    /// `Data(contentsOf:)`. The page's own base URL is one, so this is the shape of every request the
    /// handler sees for something that isn't a file.
    func testDirectoriesAreNotServed() async throws {
        let directory = tempDir.appendingPathComponent("images", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

        let webView = try await loadPage(for: "![alt](images/)")

        let width = try await eval("document.images[0].naturalWidth", in: webView)
        XCTAssertEqual(width as? Int, 0)
    }

    /// A disclosure the reader opened survives the next edit. The swap replaces the content element's
    /// markup wholesale, and the re-rendered `<details>` carries no `open` attribute, so without the
    /// save-and-restore in `Coordinator.swap` every keystroke would snap it shut.
    func testDetailsStayOpenAcrossARerender() async throws {
        let webView = try await loadPage(for: "<details><summary>s</summary>\n\nbody\n\n</details>")
        _ = try await eval("document.querySelector('details').open = true", in: webView)

        _ = try await eval(swapScript(for: "<details><summary>s</summary><p>edited</p></details>"), in: webView)

        let open = try await eval("document.querySelector('details').open", in: webView)
        XCTAssertEqual(open as? Bool, true)
    }

    /// The mirror case: a disclosure written `<details open>` in the source but *closed* by the reader
    /// must not spring back open on the next keystroke.
    func testClosedDetailsStayClosedAcrossARerender() async throws {
        let webView = try await loadPage(for: "<details open><summary>s</summary>\n\nbody\n\n</details>")
        _ = try await eval("document.querySelector('details').open = false", in: webView)

        _ = try await eval(swapScript(for: "<details open><summary>s</summary><p>edited</p></details>"), in: webView)

        let open = try await eval("document.querySelector('details').open", in: webView)
        XCTAssertEqual(open as? Bool, false)
    }

    // MARK: - The coordinator

    /// The delegate the pane actually installs must allow the pane's *own* page load — the one thing
    /// the default-deny policy has to let through. Get this wrong and every preview is blank, which no
    /// test of the pure routing function can catch: it asserts the decision, not the URL WebKit hands
    /// over for a `loadHTMLString`.
    func testTheCoordinatorLoadsAndThenSwapsInPlace() async throws {
        let (webView, coordinator) = makeCoordinatedWebView()
        coordinator.load(MarkdownHTML.body(markdown: "first"), documentURL: document(), into: webView)
        try await waitForText("first", in: webView)

        // A live page marker: only a *navigation* would clear it, so it distinguishes an in-place swap
        // from a reload.
        _ = try await eval("window.__marker = 1", in: webView)
        coordinator.update(MarkdownHTML.body(markdown: "second"), documentURL: document(), in: webView)
        try await waitForText("second", in: webView)

        let marker = try await eval("window.__marker === 1", in: webView)
        XCTAssertEqual(marker as? Bool, true, "an edit should swap in place, not reload the page")
    }

    /// A change of *file* reloads instead, since the `<base href>` images resolve against changes with it.
    func testTheCoordinatorReloadsOnAFileChange() async throws {
        let (webView, coordinator) = makeCoordinatedWebView()
        coordinator.load(MarkdownHTML.body(markdown: "first"), documentURL: document(), into: webView)
        try await waitForText("first", in: webView)
        _ = try await eval("window.__marker = 1", in: webView)

        let other = tempDir.appendingPathComponent("nested/other.md")
        coordinator.update(MarkdownHTML.body(markdown: "second"), documentURL: other, in: webView)
        try await waitForText("second", in: webView)

        let marker = try await eval("window.__marker === 1", in: webView)
        XCTAssertEqual(marker as? Bool, false, "a different file should reload the page under its own base")
    }

    /// Clicking a link to a project file opens it as a tab instead of navigating the preview to it.
    ///
    /// End to end on purpose: the delegate method that decides this has an exacting signature — its
    /// completion handler is `@MainActor` — and a near-miss compiles into a method WebKit never calls, in
    /// which case every navigation is allowed, links replace the document with themselves, and no unit
    /// test of the routing function notices.
    func testClickingALinkToAProjectFileOpensItAsATab() async throws {
        let target = tempDir.appendingPathComponent("other.md")
        try "hi".write(to: target, atomically: true, encoding: .utf8)
        let opened = OpenedFiles()
        let (webView, coordinator) = makeCoordinatedWebView(onOpenFile: { opened.urls.append($0) })

        coordinator.load(MarkdownHTML.body(markdown: "[other](other.md)"), documentURL: document(), into: webView)
        try await waitForText("other", in: webView)
        _ = try await eval("document.querySelector('a').click()", in: webView)
        try await Task.sleep(for: .milliseconds(400))

        XCTAssertEqual(opened.urls, [target.standardizedFileURL])
        let text = try await eval("document.body.textContent.trim()", in: webView)
        XCTAssertEqual(text as? String, "other", "the preview should not have navigated to the file")
    }

    /// A document cannot move the pane. `tagfilter` doesn't strip `<meta http-equiv="refresh">` and CSP
    /// governs neither navigation nor `form-action`, so the navigation delegate is the only thing between
    /// a cloned repo's README and a live remote page rendering inside the app window — with the app's
    /// chrome around it, which is what makes it a credible place to ask for a password.
    ///
    /// Left allowed, this navigates: verified against a real web view, for a refresh both in the loaded
    /// page and in markup inserted afterwards.
    func testADocumentCannotNavigateThePaneAway() async throws {
        let (webView, coordinator) = makeCoordinatedWebView()
        let body = "<meta http-equiv=\"refresh\" content=\"0;url=https://example.com/\">\n<p>hello</p>"
        coordinator.load(body, documentURL: document(), into: webView)
        try await waitForText("hello", in: webView)

        // Polled rather than slept once, so a machine slow enough to not have fired the refresh yet
        // doesn't turn this into a test that passes without testing anything.
        let base = MarkdownPreviewResources.baseURL(forDocumentAt: document())?.absoluteString
        let deadline = Date().addingTimeInterval(2)
        while Date() < deadline {
            XCTAssertEqual(webView.url?.absoluteString, base, "the pane navigated away from the document")
            let text = try await eval("document.body.textContent.trim()", in: webView)
            XCTAssertEqual(text as? String, "hello", "the preview should still be showing the document")
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    /// The same thing aimed at the page's *own* URL, which is the case a URL comparison can't tell from
    /// the pane's own load: it has to be refused too, or a README reloads the pane — losing the reader's
    /// scroll position — every time it renders.
    func testARefreshToThePagesOwnURLIsRefused() async throws {
        let (webView, coordinator) = makeCoordinatedWebView()
        let body = "<meta http-equiv=\"refresh\" content=\"0;url=./\">\n<p>hello</p>"
        coordinator.load(body, documentURL: document(), into: webView)
        try await waitForText("hello", in: webView)
        try await Task.sleep(for: .milliseconds(500))

        // A live page marker: only a *navigation* clears it, so it distinguishes a swap from a reload.
        _ = try await eval("window.__marker = 1", in: webView)
        coordinator.update("<p>edited</p>", documentURL: document(), in: webView)
        try await waitForText("edited", in: webView)

        let marker = try await eval("window.__marker === 1", in: webView)
        XCTAssertEqual(marker as? Bool, true, "the document's refresh should not have reset the pane's state")
    }

    /// A page that dies under the pane is rebuilt on the next edit rather than leaving it blank forever.
    ///
    /// Provoked by destroying the content element, which is what a swap sees when the page is gone: the
    /// swap can't land, and re-issuing the *swap* would fail identically on every later keystroke. The
    /// web content process being killed under memory pressure is the other way in, and reports through
    /// `webViewWebContentProcessDidTerminate` rather than `didFail` — same recovery.
    func testAPageThatDiesUnderThePaneIsRebuilt() async throws {
        let (webView, coordinator) = makeCoordinatedWebView()
        coordinator.load(MarkdownHTML.body(markdown: "first"), documentURL: document(), into: webView)
        try await waitForText("first", in: webView)

        _ = try await eval("document.getElementById('\(MarkdownHTML.contentElementID)').remove()", in: webView)
        coordinator.update(MarkdownHTML.body(markdown: "second"), documentURL: document(), in: webView)

        try await waitForText("second", in: webView)
    }

    /// An edit that lands *while the page is still loading* is applied when it finishes — and one that
    /// puts the document back the way the shell already renders it withdraws the queued body, rather
    /// than painting text the file no longer contains.
    func testAnEditDuringLoadingIsAppliedAndCanBeWithdrawn() async throws {
        let (webView, coordinator) = makeCoordinatedWebView()
        let first = MarkdownHTML.body(markdown: "first")
        coordinator.load(first, documentURL: document(), into: webView)
        coordinator.update(MarkdownHTML.body(markdown: "typed"), documentURL: document(), in: webView)
        coordinator.update(first, documentURL: document(), in: webView)

        try await waitForText("first", in: webView)
        try await Task.sleep(for: .milliseconds(300))
        let text = try await eval("document.body.textContent.trim()", in: webView)
        XCTAssertEqual(text as? String, "first")
    }

    // MARK: - Helpers

    /// Collects what the pane asked to open, from inside the coordinator's callback.
    private final class OpenedFiles {
        var urls: [URL] = []
    }

    /// A web view wired to the real `Coordinator`, through the same factory `makeNSView` uses — so a
    /// setting added to the production configuration is one these tests actually exercise.
    private func makeCoordinatedWebView(
        onOpenFile: @escaping (URL) -> Void = { _ in }
    ) -> (WKWebView, MarkdownWebView.Coordinator) {
        let webView = MarkdownWebView.makeWebView(root: tempDir)
        webView.frame = .init(x: 0, y: 0, width: 400, height: 400)
        let coordinator = MarkdownWebView.Coordinator(root: tempDir, onOpenFile: onOpenFile)
        webView.navigationDelegate = coordinator
        coordinators.append(coordinator)
        return (webView, coordinator)
    }

    private func document() -> URL {
        tempDir.appendingPathComponent("README.md")
    }

    /// Polls until the page's text is `expected`, so the assertions don't race the load or the swap.
    /// Fails rather than hanging if it never arrives.
    private func waitForText(_ expected: String, in webView: WKWebView, timeout: TimeInterval = 5) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last: String?
        while Date() < deadline {
            last = try? await eval("document.body.textContent.trim()", in: webView) as? String
            if last == expected { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("expected the page to show \(expected), it showed \(last ?? "nothing")")
    }

    /// The exact script `MarkdownWebView.Coordinator` runs on a re-render, so the test exercises the
    /// production swap rather than a copy of it.
    @MainActor
    private func swapScript(for bodyHTML: String) -> String {
        MarkdownWebView.Coordinator.swapScript(bodyHTML: bodyHTML) ?? ""
    }

    /// Loads the rendered `markdown` into a web view configured exactly as the pane configures it, and
    /// returns once the page has finished loading.
    private func loadPage(
        for markdown: String,
        root: URL? = nil,
        maximumBytes: Int = MarkdownResourceSchemeHandler.maximumResourceBytes
    ) async throws -> WKWebView {
        let webView = MarkdownWebView.makeWebView(root: root ?? tempDir, maximumResourceBytes: maximumBytes)
        webView.frame = .init(x: 0, y: 0, width: 400, height: 400)
        let waiter = LoadWaiter()
        webView.navigationDelegate = waiter

        let base = MarkdownPreviewResources.baseURL(forDocumentAt: tempDir.appendingPathComponent("README.md"))
        webView.loadHTMLString(
            MarkdownHTML.document(body: MarkdownHTML.body(markdown: markdown), baseURL: base),
            baseURL: base
        )
        try await waiter.wait()
        // `didFinish` fires when the document is parsed, which can precede an image decoding, so settle
        // one more turn before anything reads `naturalWidth`.
        try await Task.sleep(for: .milliseconds(300))
        // Retained through the awaits above only by this local; the web view holds its delegate weakly.
        withExtendedLifetime(waiter) {}
        return webView
    }

    private func eval(
        _ script: String,
        in webView: WKWebView,
        world: WKContentWorld = .defaultClient
    ) async throws -> Any {
        try await webView.evaluateJavaScript(script, in: nil, contentWorld: world)
    }

    /// Writes a real PNG of a known size, so a decoded `naturalWidth` distinguishes "served" from
    /// "served something else".
    ///
    /// Built as a bitmap of exact *pixel* dimensions rather than by drawing into an `NSImage`: that
    /// route goes through the display's scale factor, so on a Retina screen it would quietly write a
    /// file twice the requested size and the assertion below would be measuring the display, not the
    /// handler.
    private func writePNG(named name: String, width: Int, height: Int) throws {
        try writePNG(at: tempDir.appendingPathComponent(name), width: width, height: height)
    }

    private func writePNG(at url: URL, width: Int, height: Int) throws {
        let bitmap = try XCTUnwrap(NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: width,
            pixelsHigh: height,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ))
        let data = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        try data.write(to: url)
    }

    /// Bridges `didFinish`/`didFail` to an `await`. A plain `XCTestExpectation` would do, but this keeps
    /// the failure path from hanging the suite for the full timeout.
    private final class LoadWaiter: NSObject, WKNavigationDelegate {
        private var continuation: CheckedContinuation<Void, Error>?
        private var finished: Result<Void, Error>?

        func wait() async throws {
            if let finished { return try finished.get() }
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            complete(.success(()))
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            complete(.failure(error))
        }

        func webView(
            _ webView: WKWebView,
            didFailProvisionalNavigation navigation: WKNavigation!,
            withError error: Error
        ) {
            complete(.failure(error))
        }

        private func complete(_ result: Result<Void, Error>) {
            guard finished == nil else { return }
            finished = result
            continuation?.resume(with: result)
            continuation = nil
        }
    }
}
