import XCTest
@testable import Steward

private extension DiffLineNumbers.Row {
    /// Stands for a line `DiffLineNumbers` emits nothing for. Not part of its own vocabulary, but it
    /// reads better than `nil` down the expectations below.
    static let blank = DiffLineNumbers.Row(old: nil, new: nil)
}

/// Unit tests for `DiffLineNumbers` (f-241) — the old/new file line numbers the diff gutter draws.
/// The counting itself is simple; what these pin is where it *stops*: headers carry no numbers, a
/// second file's header block resets the count, and an unparseable hunk header leaves its body blank
/// rather than numbering it from a stale hunk.
final class DiffLineNumbersTests: XCTestCase {
    private typealias Row = DiffLineNumbers.Row

    private func rows(_ lines: [String]) -> [Row] {
        rows(in: lines.joined(separator: "\n"))
    }

    /// The offset-keyed rows read back in document order, with a blank for each line that has none —
    /// which is what the assertions below are written against. `testRowsAreKeyedByLineStartOffset`
    /// covers the keys themselves, so a slip in this walk can't hide one there.
    private func rows(in text: String) -> [Row] {
        let byOffset = DiffLineNumbers.rows(in: text)
        var offset = 0
        return text.components(separatedBy: "\n").map { line in
            defer { offset += line.utf16.count + 1 }
            return byOffset[offset] ?? .blank
        }
    }

    func testCountsBothSidesFromTheHunkHeader() {
        let diff = [
            "diff --git a/Cart.swift b/Cart.swift",
            "index 1111111..2222222 100644",
            "--- a/Cart.swift",
            "+++ b/Cart.swift",
            "@@ -12,4 +14,5 @@ struct Cart {",
            " let items: [Item]",
            "-    var total = 0",
            "+    var total = 1",
            "+    var tax = 0",
            " }",
        ]
        XCTAssertEqual(rows(diff), [
            .blank,                     // diff --git
            .blank,                     // index
            .blank,                     // --- a/…
            .blank,                     // +++ b/…
            .blank,                     // @@
            Row(old: 12, new: 14),     // context — advances both
            Row(old: 13, new: nil),    // removed — only in the old file
            Row(old: nil, new: 15),    // added — only in the new file
            Row(old: nil, new: 16),
            Row(old: 14, new: 17),     // context resumes after the block
        ])
    }

    func testSecondHunkRestartsFromItsOwnHeader() {
        let diff = [
            "@@ -1,2 +1,2 @@",
            " one",
            "-two",
            "+TWO",
            "@@ -40,2 +40,2 @@",
            " forty",
            "-forty one",
            "+FORTY ONE",
        ]
        XCTAssertEqual(rows(diff), [
            .blank,
            Row(old: 1, new: 1),
            Row(old: 2, new: nil),
            Row(old: nil, new: 2),
            .blank,
            Row(old: 40, new: 40),
            Row(old: 41, new: nil),
            Row(old: nil, new: 41),
        ])
    }

    /// A second file's `diff --git` clears the counters, so its header block is unnumbered even
    /// though the previous file's hunk left the count mid-flight.
    func testNextFileHeaderStopsCounting() {
        let diff = [
            "@@ -1,1 +1,1 @@",
            "-old",
            "+new",
            "diff --git a/Other.swift b/Other.swift",
            "--- a/Other.swift",
            "+++ b/Other.swift",
            "@@ -7,1 +7,1 @@",
            " kept",
        ]
        XCTAssertEqual(rows(diff), [
            .blank,
            Row(old: 1, new: nil),
            Row(old: nil, new: 1),
            .blank,
            .blank,
            .blank,
            .blank,
            Row(old: 7, new: 7),
        ])
    }

    /// A removed line whose *content* starts with `---` must count as a deletion, not read as a path
    /// header — the same hunk-awareness `DiffLineClassifier` provides for the coloring (#39).
    func testMarkerLikeContentInsideAHunkIsCounted() {
        let diff = [
            "@@ -1,2 +1,2 @@",
            "--- a stale markdown rule",
            "+++ a new one",
        ]
        XCTAssertEqual(rows(diff), [
            .blank,
            Row(old: 1, new: nil),
            Row(old: nil, new: 1),
        ])
    }

    /// `\ No newline at end of file` is metadata about the line before it: it takes no number of its
    /// own and doesn't advance either side.
    func testNoNewlineMarkerTakesNoNumber() {
        let diff = [
            "@@ -1,2 +1,2 @@",
            "-last",
            "\\ No newline at end of file",
            "+last!",
            " after",
        ]
        XCTAssertEqual(rows(diff), [
            .blank,
            Row(old: 1, new: nil),
            .blank,
            Row(old: nil, new: 1),
            Row(old: 2, new: 2),
        ])
    }

    /// A one-line side omits the comma and count (`@@ -3 +3,2 @@`).
    func testHunkHeaderWithoutCounts() {
        XCTAssertEqual(rows(["@@ -3 +3,2 @@", " kept", "+added"]), [
            .blank,
            Row(old: 3, new: 3),
            Row(old: nil, new: 4),
        ])
    }

    /// A new file's hunk starts the old side at 0, but nothing on that side is ever emitted — the
    /// whole hunk is additions, so the old column stays blank.
    func testAddedFileNumbersOnlyTheNewSide() {
        XCTAssertEqual(rows(["@@ -0,0 +1,2 @@", "+one", "+two"]), [
            .blank,
            Row(old: nil, new: 1),
            Row(old: nil, new: 2),
        ])
    }

    /// A combined (merge) diff's `@@@` header lists three sides; rather than mis-reading two of them,
    /// it parses as nothing and its body goes unnumbered.
    func testUnparseableHunkHeaderLeavesItsBodyBlank() {
        XCTAssertEqual(rows(["@@@ -1,1 -1,1 +1,1 @@@", " kept", "+added"]), [.blank, .blank, .blank])
    }

    /// Lines before the first `@@` never carry numbers, even ones the classifier can't identify as
    /// git metadata (a `--stat` summary, say, prepended by a git config).
    func testLinesBeforeTheFirstHunkAreBlank() {
        let text = " Cart.swift | 2 +-\n@@ -1,1 +1,1 @@\n kept"
        XCTAssertEqual(rows(in: text), [.blank, .blank, Row(old: 1, new: 1)])
        // Nothing is *stored* for them either. The line above can't tell a numberless row from an
        // absent one, since it reads a missing key back as `.blank`.
        XCTAssertEqual(DiffLineNumbers.rows(in: text).count, 1)
    }

    /// Git's diffs end with a newline, which leaves the editor a phantom empty last line. It's a line
    /// of neither file, so it takes no number.
    func testTrailingNewlineLeavesThePhantomLastLineBlank() {
        XCTAssertEqual(rows(in: "@@ -1,1 +1,1 @@\n kept\n"), [
            .blank,
            Row(old: 1, new: 1),
            .blank,
        ])
    }

    /// The keys are UTF-16 offsets of each line's start, which is what lets the gutter match a row to
    /// a line the *editor* found — the two disagree on what a line is (the editor also breaks on a
    /// lone `\r` and on U+2028), and an offset simply misses rather than shifting every later row.
    func testRowsAreKeyedByLineStartOffset() {
        // "@@ -7,2 +7,2 @@\n" is 16 units, " one\n" 5, "-twó\n" 5 (the accent is one UTF-16 unit).
        let byOffset = DiffLineNumbers.rows(in: "@@ -7,2 +7,2 @@\n one\n-twó\n+two\n")
        XCTAssertEqual(byOffset, [
            16: Row(old: 7, new: 7),
            21: Row(old: 8, new: nil),
            26: Row(old: nil, new: 8),
        ])
    }

    /// A line break the editor recognizes but git doesn't (a lone `\r`) shifts every later line by
    /// one. Keying by offset means those lines simply go unnumbered, rather than every line below it
    /// showing its neighbour's number.
    func testALineBreakGitDoesntSeeLeavesLaterLinesUnmatchedRatherThanWrong() {
        let byOffset = DiffLineNumbers.rows(in: "@@ -1,2 +1,2 @@\n on\re\n-two\n")
        // " on\re" is one line to git, starting at 16 — and nothing starts at 20, where the editor
        // would begin its "e" line.
        XCTAssertEqual(byOffset[16], Row(old: 1, new: 1))
        XCTAssertNil(byOffset[20])
    }
}
