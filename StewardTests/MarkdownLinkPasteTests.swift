import XCTest
@testable import Steward

/// Unit tests for `MarkdownLinkPaste`'s pure decisions (Fizzy f-123): when a ⌘V should wrap the
/// selection into a markdown link, which clipboards count as "a URL", and how the link string is
/// built and escaped. The AppKit event interception in `EditorPane.Coordinator` is out of scope here.
final class MarkdownLinkPasteTests: XCTestCase {
    // MARK: - URL detection

    func testSchemeURLsAreLinks() {
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "https://example.com"), "https://example.com")
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "http://example.com/a?b=c#d"),
                       "http://example.com/a?b=c#d")
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "ftp://host/file"), "ftp://host/file")
    }

    /// A bare `www.` host is normalized to an absolute `https://` URL — a relative `[x](www.…)`
    /// destination wouldn't render as an external link in markdown.
    func testWWWHostIsNormalizedToHTTPS() {
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "www.example.com"),
                       "https://www.example.com")
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "WWW.Example.com/path"),
                       "https://WWW.Example.com/path")
    }

    /// Only a small allowlist of schemes becomes a link; a pasted `javascript://…` (or other exotic
    /// scheme) pastes verbatim rather than turning into a clickable link.
    func testDisallowedSchemesAreNotLinks() {
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "javascript://alert(1)"))
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "data://text/html,x"))
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "file:///Users/x/a.md"),
                       "file:///Users/x/a.md")
    }

    func testSurroundingWhitespaceIsTrimmed() {
        XCTAssertEqual(MarkdownLinkPaste.linkURL(fromPasteboard: "  https://example.com\n"),
                       "https://example.com")
    }

    func testNonURLClipboardsAreNotLinks() {
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: ""))
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "   "))
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "just some text"))
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "example.com")) // no scheme, no www.
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "www"))         // no dotted host after www.
    }

    /// Internal whitespace means it's prose (or a multi-line paste) that merely *contains* a URL, not a
    /// bare link — those should paste verbatim, not get wrapped.
    func testURLWithInternalWhitespaceIsNotALink() {
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "see https://example.com now"))
        XCTAssertNil(MarkdownLinkPaste.linkURL(fromPasteboard: "https://example.com\nhttps://two.com"))
    }

    // MARK: - Link building & escaping

    func testBuildsBasicLink() {
        XCTAssertEqual(MarkdownLinkPaste.markdownLink(text: "Example", url: "https://example.com"),
                       "[Example](https://example.com)")
    }

    func testEscapesBracketsInLabel() {
        XCTAssertEqual(MarkdownLinkPaste.markdownLink(text: "a [b] c", url: "https://x.com"),
                       "[a \\[b\\] c](https://x.com)")
    }

    /// A backslash must be escaped *before* the brackets, or a label ending in `\` would escape the
    /// closing `]` and the link would never render.
    func testEscapesBackslashInLabel() {
        XCTAssertEqual(MarkdownLinkPaste.markdownLink(text: "path\\", url: "https://x.com"),
                       "[path\\\\](https://x.com)")
    }

    /// A `)` in the destination would close the link early, so a URL with parentheses uses the
    /// angle-bracket destination form.
    func testWrapsParenthesizedURLInAngleBrackets() {
        XCTAssertEqual(
            MarkdownLinkPaste.markdownLink(text: "wiki", url: "https://en.wikipedia.org/wiki/Foo_(bar)"),
            "[wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)"
        )
    }

    // MARK: - Combined replacement gate

    func testReplacementRequiresMarkdownSelectionAndURL() {
        // Happy path.
        XCTAssertEqual(
            MarkdownLinkPaste.linkReplacement(
                pasteboard: "https://example.com", selectedText: "click here", isMarkdown: true),
            "[click here](https://example.com)"
        )
        // Not markdown → no interception.
        XCTAssertNil(MarkdownLinkPaste.linkReplacement(
            pasteboard: "https://example.com", selectedText: "click here", isMarkdown: false))
        // Empty selection → nothing to wrap.
        XCTAssertNil(MarkdownLinkPaste.linkReplacement(
            pasteboard: "https://example.com", selectedText: "", isMarkdown: true))
        // Clipboard isn't a URL → normal paste.
        XCTAssertNil(MarkdownLinkPaste.linkReplacement(
            pasteboard: "not a url", selectedText: "click here", isMarkdown: true))
        // Multi-line selection → a newline in a link label doesn't render, so paste normally.
        XCTAssertNil(MarkdownLinkPaste.linkReplacement(
            pasteboard: "https://example.com", selectedText: "line one\nline two", isMarkdown: true))
    }

    /// A `www.` clipboard flows through `linkReplacement` as an absolute `https://` destination.
    func testReplacementNormalizesWWWHost() {
        XCTAssertEqual(
            MarkdownLinkPaste.linkReplacement(
                pasteboard: "www.example.com", selectedText: "site", isMarkdown: true),
            "[site](https://www.example.com)"
        )
    }
}
