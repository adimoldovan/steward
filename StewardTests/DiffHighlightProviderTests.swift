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

    // MARK: - Word-level highlighting (#194)

    /// The text of every run colored with `role`, in document order.
    private func runs(_ diff: String, _ role: DiffLineRole) -> [String] {
        let text = diff as NSString
        return DiffHighlightProvider
            .coloredRanges(in: text, for: NSRange(location: 0, length: text.length))
            .filter { $0.role == role }
            .map { text.substring(with: $0.range) }
    }

    func testPairedLinesMuteSharedTextAndKeepTheEditAtFullColor() {
        // #194: only `old`/`new` — and the markers — stay at the line color; the text both lines
        // share is handed to the muted roles.
        let diff = """
        @@ -1,1 +1,1 @@
        -let name = "old value here"
        +let name = "new value here"
        """
        XCTAssertEqual(runs(diff, .deletion), ["-", "old"])
        XCTAssertEqual(runs(diff, .deletionUnchanged), ["let name = \"", " value here\""])
        XCTAssertEqual(runs(diff, .addition), ["+", "new"])
        XCTAssertEqual(runs(diff, .additionUnchanged), ["let name = \"", " value here\""])
    }

    func testPureInsertionKeepsWholeLineColor() {
        // No removed counterpart to diff against, so the pre-#194 whole-line coloring stands.
        let diff = """
        @@ -0,0 +1,2 @@
        +import Foundation
        +let answer = 42
        """
        XCTAssertEqual(runs(diff, .addition), ["+import Foundation", "+let answer = 42"])
        XCTAssertEqual(runs(diff, .additionUnchanged), [])
    }

    func testDissimilarPairKeepsWholeLineColor() {
        // The lines share no word text, so they aren't read as one edit and neither is split up.
        let diff = """
        @@ -1,1 +1,1 @@
        -import Foundation
        +let answer = 42
        """
        XCTAssertEqual(runs(diff, .deletion), ["-import Foundation"])
        XCTAssertEqual(runs(diff, .addition), ["+let answer = 42"])
        XCTAssertEqual(runs(diff, .deletionUnchanged), [])
        XCTAssertEqual(runs(diff, .additionUnchanged), [])
    }

    func testLinesInABlockPairByPosition() {
        let diff = """
        @@ -1,2 +1,2 @@
        -let first = "alpha one"
        -let second = "beta two"
        +let first = "alpha ONE"
        +let second = "beta TWO"
        """
        XCTAssertEqual(runs(diff, .deletion), ["-", "one", "-", "two"])
        XCTAssertEqual(runs(diff, .addition), ["+", "ONE", "+", "TWO"])
    }

    func testDeletionAfterAdditionStartsANewBlock() {
        // Git writes each block's removed lines before its added ones, so the second `-` opens a new
        // block and must pair with the `+` after it, not with the one before.
        let diff = """
        @@ -1,4 +1,4 @@
        -let first = "alpha one"
        +let first = "alpha ONE"
        -let second = "beta two"
        +let second = "beta TWO"
        """
        XCTAssertEqual(runs(diff, .deletion), ["-", "one", "-", "two"])
        XCTAssertEqual(runs(diff, .addition), ["+", "ONE", "+", "TWO"])
    }

    func testNoNewlineMarkerBetweenPairedLinesDoesNotBreakPairing() {
        // Editing the last line of a file with no trailing newline puts the `\` marker *between* the
        // removed and added lines. It's metadata about the line before it, not a break in the block:
        // the pair must still word-diff, and the marker must still be emitted in document order.
        let diff = """
        @@ -1 +1 @@
        -let name = "old value here"
        \\ No newline at end of file
        +let name = "new value here"
        \\ No newline at end of file
        """
        XCTAssertEqual(runs(diff, .deletion), ["-", "old"])
        XCTAssertEqual(runs(diff, .addition), ["+", "new"])
        XCTAssertEqual(runs(diff, .fileHeader).count, 2)
        assertOrderedAndNonOverlapping(diff)
    }

    func testBlockPairingDoesNotDependOnTheQueriedChunk() {
        // The editor queries in chunks that start and end anywhere. Every chunk must color its part
        // of the document exactly as a whole-document query would — otherwise a line's color would
        // depend on where the query happened to be cut, and would shift under the reader as they
        // scrolled. Checked at *every* cut point, since the interesting ones are inside a block.
        //
        // Two blocks, so a cut can land with one block skipped (its span outside the query) and the
        // other word-diffed — the arrangement the span-skip in `flushBlock` exists to handle. The
        // second block holds two pairs, so a cut can also fall *between* pairs of one block, which is
        // what the finer per-pair skip in `blockRanges` turns on.
        assertChunkIndependent("""
        @@ -1,6 +1,6 @@
        -let name = "old value here"
        +let name = "new value here"
         unchanged
        -let other = "first thing"
        -let third = "alpha here"
        +let other = "second thing"
        +let third = "beta here"
        """)

        // The runs that never close: no context line ends these blocks, so they're what the early exit
        // has to reason about rather than wait out (`blockIsSettled`).
        assertChunkIndependent(
            "@@ -0,0 +1,12 @@\n" + (0..<12).map { "+let line\($0) = \($0)" }.joined(separator: "\n")
        )
        assertChunkIndependent(
            "@@ -1,12 +0,0 @@\n" + (0..<12).map { "-let line\($0) = \($0)" }.joined(separator: "\n")
        )
        // A block that settles and then runs on: everything past the last pair is unpaired addition.
        assertChunkIndependent("""
        @@ -1,8 +1,8 @@
        -let a = "one value"
        +let a = "1 value"
        +let extra = "tail one"
        +let more = "tail two"
        """)
    }

    /// Assert that splitting a query in two colors exactly as the whole-document query does, for every
    /// cut point in `diff`.
    private func assertChunkIndependent(
        _ diff: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let text = diff as NSString
        let whole = DiffHighlightProvider.coloredRanges(
            in: text, for: NSRange(location: 0, length: text.length)
        )
        for cut in 0...text.length {
            let head = NSRange(location: 0, length: cut)
            let tail = NSRange(location: cut, length: text.length - cut)
            // The two halves together must reconstruct the whole-document coloring: each range
            // clipped to the half it lands in, and nothing gained, lost or re-roled.
            let rejoined = DiffHighlightProvider.coloredRanges(in: text, for: head)
                + DiffHighlightProvider.coloredRanges(in: text, for: tail)
            let expected = [head, tail].flatMap { half in
                whole.compactMap { colored -> (range: NSRange, role: DiffLineRole)? in
                    let clipped = NSIntersectionRange(colored.range, half)
                    return clipped.length > 0 ? (clipped, colored.role) : nil
                }
            }
            XCTAssertEqual(rejoined.map(\.range), expected.map(\.range), "cut at \(cut)", file: file, line: line)
            XCTAssertEqual(rejoined.map(\.role), expected.map(\.role), "cut at \(cut)", file: file, line: line)
        }
    }

    func testScanStopsAtTheQueryInsideAnUnbrokenAdditionRun() {
        // A new file's diff (`--no-index`, for an untracked file) is one unbroken run of additions: no
        // context line ever closes the block, so a rule that waited for the block to *end* would read
        // the whole file on every query, however small. With no removed lines there is nothing to pair,
        // so the scan owes the rest of the file nothing.
        let diff = "@@ -0,0 +1,50 @@\n" + (0..<50).map { "+let line\($0) = \($0)" }.joined(separator: "\n")
        let text = diff as NSString

        let scan = DiffHighlightProvider.scan(in: text, for: NSRange(location: 0, length: 40))

        XCTAssertLessThan(scan.scannedUpTo, 100, "the scan must stop at the query, not at EOF")
        XCTAssertGreaterThan(text.length, 700, "…and the file it stopped short of is much longer")
    }

    func testScanStopsAsSoonAsTheAdditionsCatchUp() {
        // The pairing is final the moment the additions match the removals — every line after that is
        // an addition with no counterpart. So the scan stops there, not at the end of the block.
        let pairs = """
        @@ -1,32 +1,32 @@
        -let a = "one value"
        -let b = "two value"
        +let a = "1 value"
        +let b = "2 value"
        """
        let diff = pairs + "\n" + (0..<30).map { "+let extra\($0) = \($0)" }.joined(separator: "\n")
        let text = diff as NSString

        let scan = DiffHighlightProvider.scan(in: text, for: NSRange(location: 0, length: 40))

        XCTAssertEqual(
            scan.scannedUpTo, text.range(of: "+let b = \"2 value\"").upperBound + 1,
            "the scan stops on the line that completed the last pair"
        )
    }

    func testScanReadsOutADeletedFilesRunWhateverTheQuery() {
        // The documented cost of the rule: all of a block's removals precede all of its additions, so a
        // visible removed line's counterpart can be arbitrarily far ahead and there's no way to know it
        // isn't coming. A deleted file's run is read out even for a query on its first line.
        let diff = "@@ -1,50 +0,0 @@\n" + (0..<50).map { "-let line\($0) = \($0)" }.joined(separator: "\n")
        let text = diff as NSString

        let scan = DiffHighlightProvider.scan(in: text, for: NSRange(location: 0, length: 40))

        XCTAssertEqual(scan.scannedUpTo, text.length, "a removal run has to be read to its end")
    }

    func testWordDiffedRangesNeverSplitAGraphemeCluster() {
        // Ranges go straight to the text storage, so none may land inside a surrogate pair or a
        // combining sequence — the marker is stripped, and the segments re-anchored, by the same
        // UTF-16 unit precisely so the two can't drift apart.
        let diffs = [
            "@@ -1 +1 @@\n-let flag = \"🇬🇧 old\"\n+let flag = \"👨‍👩‍👧‍👦 new\"",
            "@@ -1 +1 @@\n-let e\u{0301}tat = \"old value\"\n+let e\u{0301}tat = \"new value\"",
        ]
        for diff in diffs {
            let text = diff as NSString
            let ranges = DiffHighlightProvider.coloredRanges(
                in: text, for: NSRange(location: 0, length: text.length)
            )
            for colored in ranges {
                XCTAssertEqual(
                    text.rangeOfComposedCharacterSequences(for: colored.range), colored.range,
                    "\(colored.range) splits a grapheme cluster in \(diff)"
                )
            }
        }
    }

    func testWordDiffedLineIsColoredEndToEnd() {
        // Every unit of a word-diffed line must carry a color: a mis-anchored segment would leave a
        // character uncolored at one end while the marker took the slack at the other.
        let diff = "@@ -1 +1 @@\n-let name = \"old value here\"\n+let name = \"new value here\""
        let text = diff as NSString
        let ranges = DiffHighlightProvider.coloredRanges(
            in: text, for: NSRange(location: 0, length: text.length)
        )
        for line in [text.range(of: "-let name = \"old value here\""),
                     text.range(of: "+let name = \"new value here\"")] {
            let covered = ranges
                .map { NSIntersectionRange($0.range, line) }
                .filter { $0.length > 0 }
                .reduce(0) { $0 + $1.length }
            XCTAssertEqual(covered, line.length, "the whole line must be colored")
        }
    }

    func testCarriageReturnsDoNotBreakTheWordDiff() {
        // A CRLF file's diff lines end with a stray `\r` before the `\n` the scan splits on. It must
        // ride along as ordinary trailing whitespace, not derail the pairing (#96 is the neighbouring
        // hazard: `\r` must not be treated as a line break).
        let diff = "@@ -1 +1 @@\r\n-let name = \"old value here\"\r\n+let name = \"new value here\"\r\n"
        XCTAssertEqual(runs(diff, .deletion), ["-", "old"])
        XCTAssertEqual(runs(diff, .addition), ["+", "new"])
    }

    func testUnequalBlockPairsByPositionAndLeavesTheRestWholeLine() {
        // Three removed lines against one added: only the first pair is word-diffed; the leftovers
        // have no counterpart and keep the whole-line color.
        let diff = """
        @@ -1,3 +1,1 @@
        -let first = "alpha one"
        -let second = "beta two"
        -let third = "gamma three"
        +let first = "alpha ONE"
        """
        XCTAssertEqual(
            runs(diff, .deletion),
            ["-", "one", "-let second = \"beta two\"", "-let third = \"gamma three\""]
        )
        XCTAssertEqual(runs(diff, .deletionUnchanged), ["let first = \"alpha ", "\""])
        XCTAssertEqual(runs(diff, .addition), ["+", "ONE"])
    }

    func testColoredRangesAreOrderedAndNonOverlapping() {
        // `StyledRangeContainer` silently drops any highlight starting before the previous one ended.
        assertOrderedAndNonOverlapping("""
        diff --git a/Cart.swift b/Cart.swift
        index 1111111..2222222 100644
        --- a/Cart.swift
        +++ b/Cart.swift
        @@ -1,6 +1,6 @@ struct Cart {
         let items: [Item]
        -    var total = 0
        -    var label = "old text here"
        +    var total = 1
        +    var label = "new text here"
         }
        """)
    }

    private func assertOrderedAndNonOverlapping(
        _ diff: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let text = diff as NSString
        let ranges = DiffHighlightProvider.coloredRanges(
            in: text, for: NSRange(location: 0, length: text.length)
        )
        for (previous, next) in zip(ranges, ranges.dropFirst()) {
            XCTAssertLessThanOrEqual(
                previous.range.upperBound, next.range.location,
                "\(previous.range) overlaps or precedes \(next.range)", file: file, line: line
            )
        }
    }
}
