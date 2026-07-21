import XCTest
@testable import Steward

/// Unit tests for how the markdown preview reaches local files and what a click on a link does (f-206) —
/// `MarkdownPreviewResources` and `MarkdownPreviewLink`. Both are pure decisions split out from the web
/// view's delegate precisely so they're assertable here rather than only by clicking around in the app.
final class MarkdownPreviewResourcesTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-markdown-preview-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - URL mapping

    func testResourceURLCarriesTheFilePathUnderTheScheme() {
        let url = MarkdownPreviewResources.resourceURL(for: URL(fileURLWithPath: "/Users/me/repo/a.png"))
        XCTAssertEqual(url?.absoluteString, "steward-markdown:///Users/me/repo/a.png")
    }

    /// A path with a space has to survive the round trip, since the URL form percent-encodes it and the
    /// file form must not.
    func testRoundTripsPathsNeedingPercentEncoding() throws {
        let directory = tempDir.appendingPathComponent("my repo", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("a b.png")
        let resource = try XCTUnwrap(MarkdownPreviewResources.resourceURL(for: file))
        XCTAssertEqual(
            MarkdownPreviewResources.fileURL(for: resource, confinedTo: tempDir),
            file.standardizedFileURL
        )
    }

    func testResourceURLRejectsNonFileURLs() {
        XCTAssertNil(MarkdownPreviewResources.resourceURL(for: URL(string: "https://example.com/a.png")!))
    }

    /// The handler must not serve anything requested under a scheme that isn't ours.
    func testFileURLRejectsAnotherScheme() {
        let url = URL(string: "https://example.com/a.png")!
        XCTAssertNil(MarkdownPreviewResources.fileURL(for: url, confinedTo: tempDir))
    }

    /// A relative path would otherwise resolve against the process's current directory — somewhere the
    /// preview has no business reading from.
    func testFileURLRejectsARelativePath() {
        let url = URL(string: "steward-markdown:a.png")!
        XCTAssertNil(MarkdownPreviewResources.fileURL(for: url, confinedTo: tempDir))
    }

    /// The containment check, and the reason it exists: `![](../../../../etc/passwd)` in any README
    /// resolves to an absolute path under our scheme, and must not be readable through the handler.
    func testFileURLRejectsPathsOutsideTheRoot() {
        // What `![](../../…/etc/passwd)` reaches the handler as: `resourceURL(for:)` standardizes the
        // `..` segments away, so by here it's a plain absolute path outside the root.
        let resource = URL(string: "steward-markdown:///etc/passwd")!
        XCTAssertNil(MarkdownPreviewResources.fileURL(for: resource, confinedTo: tempDir))
    }

    /// Prefix matching is by path *component*: a sibling directory whose name starts with the root's is
    /// not inside it.
    func testFileURLRejectsASiblingNamedLikeTheRoot() {
        let root = URL(fileURLWithPath: "/Users/me/repo", isDirectory: true)
        let resource = URL(string: "steward-markdown:///Users/me/repo-backup/secret.png")!
        XCTAssertNil(MarkdownPreviewResources.fileURL(for: resource, confinedTo: root))
    }

    func testFileURLAcceptsAPathInsideTheRoot() {
        let resource = MarkdownPreviewResources.resourceURL(for: tempDir.appendingPathComponent("a.png"))!
        XCTAssertEqual(
            MarkdownPreviewResources.fileURL(for: resource, confinedTo: tempDir),
            tempDir.appendingPathComponent("a.png").standardizedFileURL
        )
    }

    /// The base is the document's *directory* with a trailing slash: RFC 3986 drops the last segment of a
    /// base that lacks one, which would resolve `images/a.png` against the parent folder.
    func testBaseURLIsTheDirectoryWithATrailingSlash() {
        let base = MarkdownPreviewResources.baseURL(forDocumentAt: URL(fileURLWithPath: "/Users/me/repo/README.md"))
        XCTAssertEqual(base?.absoluteString, "steward-markdown:///Users/me/repo/")
    }

    // MARK: - Link routing

    func testWebLinksGoToTheSystemHandler() {
        let url = URL(string: "https://example.com")!
        XCTAssertEqual(route(url), .external(url))
    }

    func testMailtoLinksGoToTheSystemHandler() {
        let url = URL(string: "mailto:me@example.com")!
        XCTAssertEqual(route(url), .external(url))
    }

    /// A `#heading` link resolves to the base plus a fragment, and must scroll in place rather than be
    /// mistaken for a file to open — the base is a directory, so opening it would target a folder.
    func testInPageAnchorsStayInThePage() {
        let anchor = URL(string: base()!.absoluteString + "#heading")!
        XCTAssertEqual(route(anchor), .allow)
    }

    /// A relative link to a sibling file arrives already resolved against the base, so it reaches routing
    /// as an absolute URL under our scheme — and opens as a tab.
    func testLinksToProjectFilesOpenAsTabs() throws {
        let file = tempDir.appendingPathComponent("other.md")
        try "hi".write(to: file, atomically: true, encoding: .utf8)
        let resource = MarkdownPreviewResources.resourceURL(for: file)!
        XCTAssertEqual(route(resource), .openFile(file.standardizedFileURL))
    }

    /// A heading anchor on *another* file opens that file; the fragment is dropped, since the editor
    /// can't scroll to an anchor. Without stripping it the path would carry the `#heading` and no file
    /// would be found at all.
    func testLinksToAnotherFileWithAFragmentOpenThatFile() throws {
        let file = tempDir.appendingPathComponent("other.md")
        try "hi".write(to: file, atomically: true, encoding: .utf8)
        let resource = URL(string: MarkdownPreviewResources.resourceURL(for: file)!.absoluteString + "#heading")!
        XCTAssertEqual(route(resource), .openFile(file.standardizedFileURL))
    }

    /// A link to a file that isn't there does nothing rather than opening an empty tab.
    func testLinksToMissingFilesAreIgnored() {
        let resource = MarkdownPreviewResources.resourceURL(for: tempDir.appendingPathComponent("gone.md"))!
        XCTAssertEqual(route(resource), .ignore)
    }

    /// Nothing opens a directory as a file tab.
    func testLinksToDirectoriesAreIgnored() {
        let resource = MarkdownPreviewResources.resourceURL(for: tempDir)!
        XCTAssertEqual(route(resource), .ignore)
    }

    /// A link out of the workspace doesn't open a tab — `[fix me](/Users/me/.ssh/config)` in a README
    /// would otherwise be one click from an editable buffer over that file.
    func testLinksOutsideTheRootAreIgnored() throws {
        let outside = tempDir.appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        let file = outside.appendingPathComponent("secret.txt")
        try "hi".write(to: file, atomically: true, encoding: .utf8)
        let resource = MarkdownPreviewResources.resourceURL(for: file)!

        XCTAssertEqual(route(resource, root: tempDir.appendingPathComponent("inside", isDirectory: true)), .ignore)
    }

    /// Anything else is refused outright, rather than letting the preview navigate away from the document
    /// it exists to render.
    func testUnknownSchemesAreIgnored() {
        XCTAssertEqual(route(URL(string: "ftp://example.com/x")!), .ignore)
        XCTAssertEqual(route(URL(string: "javascript:alert(1)")!), .ignore)
    }

    // MARK: - Navigations that aren't clicks

    /// The page load the pane issues itself is the one non-click navigation allowed through — and only
    /// while the pane says it just asked for one.
    func testThePanesOwnPageLoadIsAllowed() {
        XCTAssertEqual(route(base()!, navigation: .paneLoad), .allow)
    }

    /// The same URL, unannounced, is a document-driven navigation: `<meta http-equiv="refresh"
    /// content="0;url=./">` resolves to exactly the page's own URL, so URL equality alone would sanction
    /// it — and it would reload the pane, losing the scroll position, on every render.
    func testARefreshToThePagesOwnURLIsRefused() {
        XCTAssertEqual(route(base()!, navigation: .document), .ignore)
    }

    /// A `<meta http-equiv="refresh">` in a README — which `tagfilter` does not strip, and which CSP
    /// does not govern — must not turn the preview into a live remote page inside the app window.
    func testDocumentDrivenNavigationsAreRefused() {
        XCTAssertEqual(route(URL(string: "https://evil.example/")!, navigation: .document), .ignore)
    }

    /// The flag alone doesn't sanction a navigation elsewhere.
    func testASelfLoadFlagDoesNotAllowAnotherDestination() {
        XCTAssertEqual(route(URL(string: "https://evil.example/")!, navigation: .paneLoad), .ignore)
    }

    // MARK: - Debounce

    /// An edit to the file already on screen waits out the typing debounce; a change of file doesn't, so
    /// opening the split paints at once rather than showing the previous file for a fifth of a second.
    func testOnlyEditsToTheShownFileAreDebounced() {
        let file = URL(fileURLWithPath: "/repo/README.md")
        XCTAssertTrue(MarkdownPreview.shouldDebounce(rendered: file, showing: file))
        XCTAssertFalse(MarkdownPreview.shouldDebounce(rendered: nil, showing: file))
        XCTAssertFalse(MarkdownPreview.shouldDebounce(rendered: URL(fileURLWithPath: "/repo/a.md"), showing: file))
    }

    /// Even a navigation to a file the preview *would* open on a click is refused when the document,
    /// rather than the reader, asked for it.
    func testDocumentDrivenNavigationsToProjectFilesAreRefused() throws {
        let file = tempDir.appendingPathComponent("other.md")
        try "hi".write(to: file, atomically: true, encoding: .utf8)
        let resource = MarkdownPreviewResources.resourceURL(for: file)!
        XCTAssertEqual(route(resource, navigation: .document), .ignore)
    }

    // MARK: - Helpers

    private func route(
        _ url: URL,
        root: URL? = nil,
        navigation: MarkdownPreviewLink.Navigation = .click
    ) -> MarkdownPreviewLink {
        MarkdownPreviewLink.route(url, base: base(), root: root ?? tempDir, navigation: navigation)
    }

    private func base() -> URL? {
        MarkdownPreviewResources.baseURL(forDocumentAt: tempDir.appendingPathComponent("README.md"))
    }
}
