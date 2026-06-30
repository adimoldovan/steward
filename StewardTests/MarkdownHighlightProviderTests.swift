import XCTest
import CodeEditSourceEditor
import CodeEditTextView
@testable import Steward

/// Unit tests for `MarkdownHighlightProvider`'s pure classification (#52) — the line/inline scanning
/// behind markdown coloring. Covers block classification (headings, quotes, list markers), inline
/// spans (code, link URLs), fenced-code-block suppression, and the chunk-clipping the editor relies on
/// when it queries mid-document.
final class MarkdownHighlightProviderTests: XCTestCase {
    // MARK: - Block classification

    func testHeadingsRequireHashThenSpace() {
        XCTAssertTrue(MarkdownHighlightProvider.isHeading("# Title"))
        XCTAssertTrue(MarkdownHighlightProvider.isHeading("###### Six"))
        XCTAssertTrue(MarkdownHighlightProvider.isHeading("   ## Indented up to three spaces"))
        XCTAssertTrue(MarkdownHighlightProvider.isHeading("#"), "a bare # is an empty heading")
        // Not headings:
        XCTAssertFalse(MarkdownHighlightProvider.isHeading("#tag"), "no separating space")
        XCTAssertFalse(MarkdownHighlightProvider.isHeading("####### Seven hashes"))
        XCTAssertFalse(MarkdownHighlightProvider.isHeading("    # Four-space indent is code"))
        XCTAssertFalse(MarkdownHighlightProvider.isHeading("Not # a heading"))
    }

    func testBlockQuotes() {
        XCTAssertTrue(MarkdownHighlightProvider.isBlockQuote("> quoted"))
        XCTAssertTrue(MarkdownHighlightProvider.isBlockQuote("  > indented quote"))
        XCTAssertFalse(MarkdownHighlightProvider.isBlockQuote("    > four-space indent"))
        XCTAssertFalse(MarkdownHighlightProvider.isBlockQuote("a > b"))
    }

    func testListMarkers() {
        func marker(_ line: String) -> NSRange? { MarkdownHighlightProvider.listMarkerRange(in: line as NSString) }
        // Bulleted and ordered markers, returning just the marker range.
        XCTAssertEqual(marker("- item"), NSRange(location: 0, length: 1))
        XCTAssertEqual(marker("* item"), NSRange(location: 0, length: 1))
        XCTAssertEqual(marker("+ item"), NSRange(location: 0, length: 1))
        XCTAssertEqual(marker("  - nested"), NSRange(location: 2, length: 1))
        XCTAssertEqual(marker("1. ordered"), NSRange(location: 0, length: 2))
        XCTAssertEqual(marker("12) ordered"), NSRange(location: 0, length: 3))
        // Not list items — the marker needs trailing whitespace, so emphasis and decimals are safe.
        XCTAssertNil(marker("*emphasis*"))
        XCTAssertNil(marker("1.5 is a number"))
        XCTAssertNil(marker("    - four-space indent"))
        XCTAssertNil(marker("text - dash"))
    }

    // MARK: - Inline scanning

    func testInlineCodeSpans() {
        func code(_ line: String) -> [NSRange] { MarkdownHighlightProvider.inlineCodeRanges(in: line as NSString) }
        XCTAssertEqual(code("use `foo()` here"), [NSRange(location: 4, length: 7)])
        // A double-backtick span can contain a single backtick.
        XCTAssertEqual(code("`` a`b ``"), [NSRange(location: 0, length: 9)])
        // An unmatched backtick is literal — no span.
        XCTAssertEqual(code("a ` lone tick"), [])
        // Two spans on one line.
        XCTAssertEqual(code("`a` and `b`"), [NSRange(location: 0, length: 3), NSRange(location: 8, length: 3)])
    }

    func testLinkURLRanges() {
        func urls(_ line: String) -> [NSRange] {
            MarkdownHighlightProvider.linkURLRanges(in: line as NSString, avoiding: [])
        }
        XCTAssertEqual(urls("see [docs](https://x.com) now"), [NSRange(location: 10, length: 15)])
        // Image syntax shares the destination shape.
        XCTAssertEqual(urls("![alt](img.png)"), [NSRange(location: 6, length: 9)])
        // A `[text](url)` written inside a code span isn't a link.
        let codeLine = "`[x](y)`" as NSString
        let codeRanges = MarkdownHighlightProvider.inlineCodeRanges(in: codeLine)
        XCTAssertEqual(MarkdownHighlightProvider.linkURLRanges(in: codeLine, avoiding: codeRanges), [])
    }

    func testLineSpansHeadingClaimsWholeLineNotInline() {
        // A heading short-circuits inline scanning: the whole line is one heading span even though it
        // contains inline code.
        let spans = MarkdownHighlightProvider.lineSpans(line: "# Title with `code`", lineStart: 0)
        XCTAssertEqual(spans.count, 1)
        XCTAssertEqual(spans.first?.element, .heading)
        XCTAssertEqual(spans.first?.range, NSRange(location: 0, length: 19))
    }

    func testLineSpansListMarkerPlusInlineCode() {
        // A list item keeps its marker colored and still scans inline spans in the content.
        let line = "- run `make`"
        let spans = MarkdownHighlightProvider.lineSpans(line: line, lineStart: 100)
        XCTAssertEqual(spans.map(\.element), [.listMarker, .inlineCode])
        XCTAssertEqual(spans.first?.range, NSRange(location: 100, length: 1))
        XCTAssertEqual(spans.last?.range, NSRange(location: 106, length: 6))
    }

    // MARK: - Fenced code blocks

    func testFenceTrackerTogglesAndMatchesCharacter() {
        var fence = FenceTracker()
        XCTAssertTrue(fence.consumeDelimiter("```swift"), "an info-string opener is a delimiter")
        XCTAssertTrue(fence.inFence)
        // A tilde line does not close a backtick fence — it's just content inside it.
        XCTAssertFalse(fence.consumeDelimiter("~~~"))
        XCTAssertTrue(fence.inFence, "still inside the backtick fence")
        XCTAssertTrue(fence.consumeDelimiter("```"))
        XCTAssertFalse(fence.inFence)
        // Fewer than three backticks isn't a fence.
        XCTAssertFalse(fence.consumeDelimiter("`` not a fence"))
        XCTAssertFalse(fence.inFence)
    }

    func testFenceTrackerTildeBlock() {
        // A `~~~` block opens and closes on tildes; a `` ``` `` line inside it is just content.
        var fence = FenceTracker()
        XCTAssertTrue(fence.consumeDelimiter("~~~"))
        XCTAssertTrue(fence.inFence)
        XCTAssertFalse(fence.consumeDelimiter("```"), "backticks don't close a tilde fence")
        XCTAssertTrue(fence.inFence)
        XCTAssertTrue(fence.consumeDelimiter("~~~"))
        XCTAssertFalse(fence.inFence)
    }

    func testColoredRangesSuppressesMarkdownInsideFences() {
        // A `#` line inside a fenced code block (e.g. a shell comment) must NOT be colored as a
        // heading — tree-sitter's injection handles the interior, this provider stays out.
        let text = """
        # Real Heading
        ```bash
        # this is a shell comment, not a heading
        echo hi
        ```
        # Heading After
        """ as NSString

        let result = MarkdownHighlightProvider.coloredRanges(in: text, for: NSRange(location: 0, length: text.length))
        let headings = result.filter { $0.element == .heading }
        XCTAssertEqual(headings.count, 2, "only the two real headings, not the in-fence # line")
        // First and last heading lines, never the comment between the fences.
        XCTAssertEqual(headings.first?.range.location, 0)
        XCTAssertEqual(text.substring(with: headings.first!.range), "# Real Heading")
        XCTAssertEqual(text.substring(with: headings.last!.range), "# Heading After")
    }

    // MARK: - coloredRanges (chunk clipping / early-exit)

    func testColoredRangesClipsStraddlingLineAndKeepsFenceStateFromStart() {
        // The editor queries chunks that can start mid-line and mid-document. A query starting *inside*
        // a fenced block must still see the fence open (state reconstructed from offset 0) and so emit
        // no heading for an in-fence `#` line.
        let text = """
        ```
        # not a heading, inside the fence
        ```
        # Real Heading
        """ as NSString
        let realHeading = text.range(of: "# Real Heading")
        let query = NSRange(location: realHeading.location + 2, length: text.length - realHeading.location - 2)

        let result = MarkdownHighlightProvider.coloredRanges(in: text, for: query)

        XCTAssertEqual(result.count, 1)
        XCTAssertEqual(result.first?.element, .heading)
        XCTAssertEqual(result.first?.range.location, realHeading.location + 2, "heading clipped to query start")
        XCTAssertEqual(result.first?.range.upperBound, realHeading.location + realHeading.length)
    }

    func testColoredRangesIncludesLineStraddlingUpperBound() {
        // A heading line straddling the query's upper edge is still colored, clipped to the end.
        let text = "intro\n# Heading" as NSString
        let headingStart = text.range(of: "# Heading").location
        let queryEnd = headingStart + 3
        let query = NSRange(location: 0, length: queryEnd)

        let result = MarkdownHighlightProvider.coloredRanges(in: text, for: query)

        guard let heading = result.first(where: { $0.element == .heading }) else {
            return XCTFail("the heading line should still be colored")
        }
        XCTAssertEqual(heading.range.location, headingStart)
        XCTAssertEqual(heading.range.upperBound, queryEnd, "heading clipped to the query end")
    }

    func testColoredRangesEmptyForPlainText() {
        let text = "Just a paragraph of plain prose with no markdown structure." as NSString
        let result = MarkdownHighlightProvider.coloredRanges(in: text, for: NSRange(location: 0, length: text.length))
        XCTAssertTrue(result.isEmpty)
    }

    func testColoredRangesBlockQuoteWholeLine() {
        // A block quote claims the whole line, even when it contains inline code.
        let text = "> quoted `code`" as NSString
        let result = MarkdownHighlightProvider.coloredRanges(in: text, for: NSRange(location: 0, length: text.length))
        XCTAssertEqual(result.count, 1)
        XCTAssertEqual(result.first?.element, .blockQuote)
        XCTAssertEqual(result.first?.range, NSRange(location: 0, length: text.length))
    }

    func testHeadingAcceptsTabAfterHashes() {
        XCTAssertTrue(MarkdownHighlightProvider.isHeading("#\tTabbed"))
    }

    // MARK: - Overlap contract (W2)

    func testLinkDestinationContainingCodeSpanDoesNotOverlap() {
        // `[t](\`u\`)` — the code span binds tighter, so no link URL range is emitted that would
        // overlap (and suppress) it. The editor drops overlapping ranges, so this must stay clean.
        let line = "[t](`u`)" as NSString
        let codeRanges = MarkdownHighlightProvider.inlineCodeRanges(in: line)
        XCTAssertFalse(codeRanges.isEmpty, "the `u` code span is found")
        XCTAssertEqual(
            MarkdownHighlightProvider.linkURLRanges(in: line, avoiding: codeRanges), [],
            "no link URL range that intersects the code span"
        )
        // And the assembled inline spans are strictly ordered and non-overlapping.
        let spans = MarkdownHighlightProvider.inlineSpans(in: line)
        assertOrderedNonOverlapping(spans.map(\.range))
    }

    func testInlineSpansAlwaysOrderedAndNonOverlapping() {
        let line = "a `x` then [link](url) and `y`" as NSString
        let spans = MarkdownHighlightProvider.inlineSpans(in: line)
        assertOrderedNonOverlapping(spans.map(\.range))
    }

    /// The editor's `applyHighlightResult` silently drops ranges that are out of order or overlap a
    /// prior one, so the provider must never emit such ranges.
    private func assertOrderedNonOverlapping(_ ranges: [NSRange], file: StaticString = #filePath, line: UInt = #line) {
        for (previous, next) in zip(ranges, ranges.dropFirst()) {
            XCTAssertLessThanOrEqual(previous.upperBound, next.location, "ranges must be ordered and non-overlapping", file: file, line: line)
        }
    }

    // MARK: - applyEdit invalidation (W1)

    func testInvalidationRangeExtendsBackToLineStart() {
        // An edit in the middle of a line must invalidate from the *start* of that line (so an inline
        // span beginning before the edit offset is re-queried) through the end of the document.
        let text = "line one\nuse `foo` here\nline three" as NSString
        let editOffset = text.range(of: "foo").location // mid-line, after the opening backtick
        let invalid = MarkdownHighlightProvider.invalidationRange(forEditAt: editOffset, in: text)
        let secondLineStart = text.range(of: "use `foo`").location
        XCTAssertEqual(invalid.location, secondLineStart, "extends back to the edited line's start")
        XCTAssertEqual(invalid.upperBound, text.length, "extends to end of document")
    }

    func testInvalidationRangeClampsOutOfBoundsLocation() {
        let text = "short" as NSString
        let invalid = MarkdownHighlightProvider.invalidationRange(forEditAt: 999, in: text)
        XCTAssertEqual(invalid, NSRange(location: 0, length: text.length), "an EOF/over-length edit clamps safely")
    }

    // MARK: - Language gate

    @MainActor
    func testNonMarkdownFileGetsNoHighlights() {
        // The provider is shared across all files via the one reused controller, so it must emit
        // nothing until `setUp` reports a markdown language. Default state (never set up) is
        // non-markdown, so even a markdown-looking buffer yields no highlights. (The non-markdown
        // branch calls completion synchronously, so the captured value is ready by the assertion.)
        let provider = MarkdownHighlightProvider()
        let textView = TextView(string: "# Heading")
        var captured: [HighlightRange] = []
        provider.queryHighlightsFor(textView: textView, range: NSRange(location: 0, length: 9)) { result in
            captured = (try? result.get()) ?? []
        }
        XCTAssertTrue(captured.isEmpty, "non-markdown files get no markdown highlights (gate defaults closed)")
    }
}
