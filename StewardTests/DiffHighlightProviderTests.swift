import XCTest
@testable import Steward

/// Unit tests for `DiffLineClassifier` (#39) — the hunk-aware classifier behind the diff viewer's
/// line coloring. Covers the marker precedence in a file's header block and, crucially, the
/// disambiguation that only hunk-awareness provides: a removed/added line whose content starts with
/// `--`/`++` must read as a deletion/addition, not as a `---`/`+++` path header.
final class DiffHighlightProviderTests: XCTestCase {
    /// Classify a sequence of lines in order, as the provider does over a document.
    private func roles(_ lines: [String]) -> [DiffLineRole] {
        var classifier = DiffLineClassifier()
        return lines.map { classifier.classify($0) }
    }

    func testTypicalTrackedFileDiff() {
        let diff = [
            "diff --git a/Cart.swift b/Cart.swift",
            "index 1111111..2222222 100644",
            "--- a/Cart.swift",
            "+++ b/Cart.swift",
            "@@ -1,4 +1,4 @@ struct Cart {",
            " let items: [Item]",
            "-    var total = 0",
            "+    var total = 1",
            " }",
        ]
        XCTAssertEqual(roles(diff), [
            .fileHeader,   // diff --git
            .fileHeader,   // index
            .fileHeader,   // --- a/…
            .fileHeader,   // +++ b/…
            .hunkHeader,   // @@
            .context,      // unchanged
            .deletion,     // -
            .addition,     // +
            .context,      // unchanged
        ])
    }

    func testUntrackedFileDiffUsesNoIndexHeaders() {
        // The `--no-index` form used for untracked files (GitDiffReader): the `--- /dev/null` and
        // `new file mode` lines are headers, and the whole body is additions.
        let diff = [
            "diff --git a/New.swift b/New.swift",
            "new file mode 100644",
            "index 0000000..3333333",
            "--- /dev/null",
            "+++ b/New.swift",
            "@@ -0,0 +1,2 @@",
            "+import Foundation",
            "+let answer = 42",
        ]
        XCTAssertEqual(roles(diff), [
            .fileHeader, .fileHeader, .fileHeader, .fileHeader, .fileHeader,
            .hunkHeader, .addition, .addition,
        ])
    }

    func testDeletedContentStartingWithDashesIsDeletionNotHeader() {
        // Regression: a deleted SQL `-- comment` becomes `--- comment` in the diff, and a deleted
        // Markdown `---` rule becomes `----`. Inside a hunk both must read as deletions, not headers.
        let diff = [
            "@@ -1,2 +1,0 @@",
            "--- this is a deleted SQL comment",
            "----",
        ]
        XCTAssertEqual(roles(diff), [.hunkHeader, .deletion, .deletion])
    }

    func testAddedContentStartingWithPlusesIsAdditionNotHeader() {
        // Regression: an added C++ `++i;` becomes `+++i;` in the diff — an addition, not a header.
        let diff = [
            "@@ -0,0 +1 @@",
            "+++i; // pre-increment",
        ]
        XCTAssertEqual(roles(diff), [.hunkHeader, .addition])
    }

    func testPathHeadersBeforeHunkAreFileHeaders() {
        // The same `--- `/`+++ ` text in a file's header block (before any `@@`) is a path header.
        let diff = [
            "--- a/Steward/Files/FileViewerView.swift",
            "+++ b/Steward/Files/FileViewerView.swift",
        ]
        XCTAssertEqual(roles(diff), [.fileHeader, .fileHeader])
    }

    func testHunkHeaderWithTrailingContext() {
        XCTAssertEqual(roles(["@@ -1,4 +1,6 @@"]), [.hunkHeader])
        XCTAssertEqual(roles(["@@ -1,4 +1,6 @@ func body()"]), [.hunkHeader])
    }

    func testMetadataLinesInHeaderBlock() {
        let diff = [
            "diff --git a/foo b/bar",
            "old mode 100644",
            "new mode 100755",
            "similarity index 95%",
            "rename from foo",
            "rename to bar",
            "deleted file mode 100644",
        ]
        XCTAssertEqual(roles(diff), Array(repeating: .fileHeader, count: 7))
    }

    func testNoNewlineMarkerIsFileHeader() {
        // The `\ No newline at end of file` marker can appear in the header block or in a hunk body;
        // it is metadata in both, never a deletion despite no leading `-`.
        XCTAssertEqual(roles(["\\ No newline at end of file"]), [.fileHeader])
        XCTAssertEqual(
            roles(["@@ -1 +1 @@", "-old", "\\ No newline at end of file"]),
            [.hunkHeader, .deletion, .fileHeader]
        )
    }

    func testContextLinesAreContext() {
        let diff = [
            "@@ -1,2 +1,2 @@",
            "     unchanged code",
            "",
        ]
        XCTAssertEqual(roles(diff), [.hunkHeader, .context, .context])
    }

    func testHeaderBlockNonMetadataLineIsContext() {
        // A line in the header block that isn't recognised git metadata (e.g. a "Binary files
        // differ" notice) stays neutral rather than being mis-colored.
        XCTAssertEqual(roles(["Binary files a/img.png and b/img.png differ"]), [.context])
    }

    // MARK: - coloredRanges (chunk clipping / early-exit)

    func testColoredRangesClipsStraddlingLineAndKeepsHunkStateFromStart() {
        // The editor queries in chunks that can start mid-line. A query starting *inside* the
        // `-removed line` line (past its `-` marker) must still color it as a deletion — proving the
        // scan reconstructs hunk state from offset 0, not from the chunk — and clip it to the query.
        let text = "diff --git a/f b/f\n@@ -1,2 +1,2 @@\n-removed line\n+added line" as NSString
        let removedStart = text.range(of: "-removed line").location
        let midRemoved = removedStart + 3
        let query = NSRange(location: midRemoved, length: text.length - midRemoved)

        let result = DiffHighlightProvider.coloredRanges(in: text, for: query)

        XCTAssertEqual(result.first?.role, .deletion)
        XCTAssertEqual(result.first?.range.location, midRemoved, "deletion clipped to the query start")
        XCTAssertTrue(result.contains { $0.role == .addition }, "the +added line is colored")
        // Header/hunk lines sit entirely before the query and must be excluded, not abort the scan.
        XCTAssertFalse(result.contains { $0.role == .fileHeader || $0.role == .hunkHeader })
    }

    func testColoredRangesIncludesLineStraddlingUpperBound() {
        // A line straddling the query's *upper* edge must still be colored (clipped to the end), i.e.
        // the early-exit doesn't stop one line too soon.
        let text = "@@ -1,2 +1,2 @@\n-removed line\n+added line" as NSString
        let addedStart = text.range(of: "+added line").location
        let queryEnd = addedStart + 3
        let query = NSRange(location: 0, length: queryEnd)

        let result = DiffHighlightProvider.coloredRanges(in: text, for: query)

        guard let addition = result.first(where: { $0.role == .addition }) else {
            return XCTFail("the +added line should still be colored")
        }
        XCTAssertEqual(addition.range.location, addedStart)
        XCTAssertEqual(addition.range.upperBound, queryEnd, "addition clipped to the query end")
    }

    func testColoredRangesSplitsOnNewlineOnlyNotOtherUnicodeBreaks() {
        // #96: git delimits diff lines by "\n" alone. `.byLines` would also break on CR, VT,
        // form-feed, NEL and U+2028/U+2029; any of those *inside* a hunk line would split it, and a
        // tail matching the `diff ` prefix would flip the classifier out of the hunk and miscolor the
        // rest. Each embedded separator must stay part of its one deletion line, leaving the following
        // `+added line` correctly colored as an addition.
        for separator in ["\u{000C}", "\r", "\u{000B}", "\u{0085}", "\u{2028}", "\u{2029}"] {
            let scalar = separator.unicodeScalars.first!
            let line = "-foo\(separator)diff bar"
            let text = "@@ -1,2 +1,2 @@\n\(line)\n+added line" as NSString
            let result = DiffHighlightProvider.coloredRanges(
                in: text, for: NSRange(location: 0, length: text.length)
            )

            XCTAssertFalse(
                result.contains { $0.role == .fileHeader },
                "U+\(String(format: "%04X", scalar.value)) must not split the line into a header"
            )
            XCTAssertEqual(
                result.first { $0.role == .deletion }?.range, text.range(of: line),
                "U+\(String(format: "%04X", scalar.value)): the whole line stays one deletion"
            )
            XCTAssertTrue(
                result.contains { $0.role == .addition },
                "U+\(String(format: "%04X", scalar.value)): the following +added line stays an addition"
            )
        }
    }
}
