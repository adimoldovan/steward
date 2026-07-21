import XCTest
@testable import Steward

/// Unit tests for `MarkdownHTML` — the markdown → HTML rendering behind the preview's web view (f-206).
///
/// This is the coverage the MarkdownUI preview couldn't have: it was a third-party SwiftUI render
/// surface no test could reach, so everything below used to be pinned only by the manual harness in
/// `Tools/markdown-preview-test`. Rendering through a string makes the GFM syntax coverage, the
/// dangerous-tag filter, and the page's security policy all assertable headlessly.
final class MarkdownHTMLTests: XCTestCase {
    // MARK: - GitHub-flavored syntax

    /// Plain CommonMark still works — the baseline the extensions sit on.
    func testRendersEmphasisAndHeadings() {
        XCTAssertTrue(MarkdownHTML.body(markdown: "# Title").contains("<h1>Title</h1>"))
        XCTAssertTrue(MarkdownHTML.body(markdown: "*hi*").contains("<em>hi</em>"))
    }

    /// Tables are a GFM extension, not CommonMark: without `table` attached they'd render as a
    /// paragraph full of pipes.
    func testRendersTables() {
        let html = MarkdownHTML.body(markdown: """
        | a | b |
        | - | - |
        | 1 | 2 |
        """)
        XCTAssertTrue(html.contains("<table>"))
        XCTAssertTrue(html.contains("<th>a</th>"))
        XCTAssertTrue(html.contains("<td>1</td>"))
    }

    func testRendersStrikethrough() {
        XCTAssertTrue(MarkdownHTML.body(markdown: "~~gone~~").contains("<del>gone</del>"))
    }

    /// Task lists render as disabled checkboxes — and, notably, with **no class**: the `task-list-item`
    /// class GitHub's own pages carry is added downstream by GitHub, not by cmark. That's why the
    /// stylesheet matches these structurally (`li:has(> input[type="checkbox"])`) rather than by class,
    /// and this test is the contract between the two.
    func testRendersTaskLists() {
        let html = MarkdownHTML.body(markdown: "- [x] done\n- [ ] todo")
        XCTAssertTrue(html.contains("<li><input type=\"checkbox\" checked=\"\" disabled=\"\" /> done"))
        XCTAssertTrue(html.contains("<li><input type=\"checkbox\" disabled=\"\" /> todo"))
        XCTAssertFalse(html.contains("task-list-item"))
    }

    /// A bare URL becomes a link, as it does on GitHub.
    func testAutolinksBareURLs() {
        XCTAssertTrue(MarkdownHTML.body(markdown: "see https://example.com now")
            .contains("<a href=\"https://example.com\">"))
    }

    func testRendersFootnotes() {
        let html = MarkdownHTML.body(markdown: "text[^1]\n\n[^1]: note")
        XCTAssertTrue(html.contains("class=\"footnotes\""))
    }

    /// Fenced blocks carry their language, which `CMARK_OPT_GITHUB_PRE_LANG` puts on the `<pre>`.
    func testFencedCodeCarriesItsLanguage() {
        XCTAssertTrue(MarkdownHTML.body(markdown: "```swift\nlet x = 1\n```").contains("lang=\"swift\""))
    }

    // MARK: - Raw HTML: what passes, what doesn't

    /// Raw HTML is deliberately *not* blanked out (`CMARK_OPT_UNSAFE`), so a README's `<details>` block
    /// renders as the disclosure it is rather than vanishing — the common case that motivates allowing
    /// raw HTML at all.
    func testPassesThroughHarmlessRawHTML() {
        let html = MarkdownHTML.body(markdown: "<details><summary>More</summary>\n\nbody\n\n</details>")
        XCTAssertTrue(html.contains("<details>"))
        XCTAssertTrue(html.contains("<summary>More</summary>"))
    }

    /// …but the `tagfilter` extension escapes the dangerous ones, so a `<script>` in a README is text on
    /// the page, not a tag. The first of the two layers guarding the web view (the page's
    /// `script-src 'none'` policy is the second).
    ///
    /// Only the opening `<` is escaped — `&lt;script>`, not `&lt;script&gt;` — which is exactly what
    /// GitHub's own filter does, and is enough: no tag is formed, so the rest is inert text.
    func testEscapesDangerousTags() {
        let html = MarkdownHTML.body(markdown: "<script>alert(1)</script>")
        XCTAssertFalse(html.contains("<script>"))
        XCTAssertTrue(html.contains("&lt;script>alert(1)&lt;/script>"))
    }

    func testEscapesIframeAndStyleTags() {
        XCTAssertFalse(MarkdownHTML.body(markdown: "<iframe src=\"x\"></iframe>").contains("<iframe"))
        XCTAssertFalse(MarkdownHTML.body(markdown: "<style>body{}</style>").contains("<style>"))
    }

    /// An embedded NUL must not truncate the document: cmark is fed an explicit byte count precisely so
    /// it doesn't need NUL-terminated input.
    func testRendersPastAnEmbeddedNul() {
        XCTAssertTrue(MarkdownHTML.body(markdown: "before\u{0}\n\nafter").contains("after"))
    }

    func testEmptyDocumentRendersEmptyBody() {
        XCTAssertEqual(MarkdownHTML.body(markdown: ""), "")
    }

    // MARK: - The page around the body

    /// The policy that makes allowing raw HTML above safe. `script-src 'none'` kills inline handlers and
    /// `javascript:` URLs; `default-src 'none'` leaves the page no network reach at all, so nothing it
    /// could read has anywhere to go.
    func testDocumentCarriesTheSecurityPolicy() {
        let page = MarkdownHTML.document(markdown: "hi", baseURL: nil)
        XCTAssertTrue(page.contains("Content-Security-Policy"))
        XCTAssertTrue(page.contains("script-src 'none'"))
        XCTAssertTrue(page.contains("default-src 'none'"))
    }

    /// Local images are served under the app's own scheme, so that's what `img-src` must allow — a policy
    /// naming `file:` here would leave every local image blocked.
    func testPolicyAllowsImagesFromTheResourceScheme() {
        XCTAssertTrue(MarkdownHTML.contentSecurityPolicy.contains("img-src \(MarkdownPreviewResources.scheme):"))
    }

    /// The `<base href>` is what makes `images/foo.png` in a README resolve against the file's own
    /// directory (f-181).
    func testDocumentCarriesTheBaseHref() {
        let base = URL(string: "steward-markdown:///Users/me/repo/docs/")!
        XCTAssertTrue(MarkdownHTML.document(markdown: "hi", baseURL: base)
            .contains("<base href=\"steward-markdown:///Users/me/repo/docs/\">"))
    }

    /// A document with no location renders without a base rather than with an empty one, which would
    /// resolve relative references against the page itself.
    func testDocumentWithoutBaseURLOmitsTheBaseTag() {
        XCTAssertFalse(MarkdownHTML.document(markdown: "hi", baseURL: nil).contains("<base"))
    }

    /// The pane replaces this element's contents to re-render, so the page must actually contain it —
    /// otherwise every edit after the first would silently do nothing.
    func testDocumentContainsTheContentElement() {
        XCTAssertTrue(MarkdownHTML.document(markdown: "hi", baseURL: nil)
            .contains("id=\"\(MarkdownHTML.contentElementID)\""))
    }

    /// The two ways the pane installs a render — into a fresh page, and into the live one — must agree,
    /// so the page built from source and the page built from that source's rendered body are identical.
    func testDocumentFromBodyMatchesDocumentFromMarkdown() {
        let markdown = "# Title\n\ntext"
        XCTAssertEqual(
            MarkdownHTML.document(markdown: markdown, baseURL: nil),
            MarkdownHTML.document(body: MarkdownHTML.body(markdown: markdown), baseURL: nil)
        )
    }

    /// A quote in a path would otherwise close the `href` attribute and let the rest of the URL become
    /// markup. Not reachable from a normal path, but the escape is why it isn't.
    func testEscapesAttributeValues() {
        XCTAssertEqual(MarkdownHTML.attribute("a\"b&c<d"), "a&quot;b&amp;c&lt;d")
    }
}
