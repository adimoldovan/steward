import XCTest
@testable import Steward

/// Unit tests for `WordDiff` (#194) — the intra-line diff behind the diff viewer's word-level
/// highlighting. Covers what gets marked as changed, the tiling contract the highlighter depends on,
/// and the gates that send a pair back to plain whole-line coloring.
final class WordDiffTests: XCTestCase {
    /// Render segments back over their line, bracketing the changed runs — so the expectations below
    /// read like the diff a person would see.
    private func rendered(_ line: String, _ segments: [WordDiff.Segment]) -> String {
        let text = line as NSString
        return segments
            .map { segment in
                let run = text.substring(with: segment.range)
                return segment.changed ? "[\(run)]" : run
            }
            .joined()
    }

    // MARK: - What changed

    func testSingleWordChangeInALongLine() {
        // The reported case (#194): one word edited inside a long line must mark only that word,
        // instead of the whole line reading as changed.
        let removed = "The quick brown fox jumps over the lazy dog and keeps running"
        let added = "The quick brown cat jumps over the lazy dog and keeps running"

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("a one-word edit must be paired")
        }
        XCTAssertEqual(
            rendered(removed, diff.removed),
            "The quick brown [fox] jumps over the lazy dog and keeps running"
        )
        XCTAssertEqual(
            rendered(added, diff.added),
            "The quick brown [cat] jumps over the lazy dog and keeps running"
        )
    }

    func testChangeInsideAStringLiteral() {
        let removed = "let name = \"old value here\""
        let added = "let name = \"new value here\""

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("the pair must be word-diffed")
        }
        XCTAssertEqual(rendered(removed, diff.removed), "let name = \"[old] value here\"")
        XCTAssertEqual(rendered(added, diff.added), "let name = \"[new] value here\"")
    }

    func testTwoSeparateChangesInOneLine() {
        // Trimming the common head and tail can't resolve this on its own — it would swallow the
        // untouched middle into one changed run. The LCS pass is what keeps `= max(` unchanged.
        let removed = "let value = max(first, second)"
        let added = "let total = max(first, third)"

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("the pair must be word-diffed")
        }
        XCTAssertEqual(rendered(removed, diff.removed), "let [value] = max(first, [second])")
        XCTAssertEqual(rendered(added, diff.added), "let [total] = max(first, [third])")
    }

    func testTrailingInsertionMarksOnlyTheInsertedText() {
        let removed = "print(a)"
        let added = "print(a, b)"

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("the pair must be word-diffed")
        }
        XCTAssertEqual(rendered(removed, diff.removed), "print(a)")
        XCTAssertEqual(rendered(added, diff.added), "print(a[, b])")
    }

    func testNumberEdit() {
        guard let diff = WordDiff.segments(removed: "    var total = 0", added: "    var total = 1") else {
            return XCTFail("the pair must be word-diffed")
        }
        XCTAssertEqual(rendered("    var total = 0", diff.removed), "    var total = [0]")
        XCTAssertEqual(rendered("    var total = 1", diff.added), "    var total = [1]")
    }

    // MARK: - The tiling contract

    func testSegmentsTileTheLineExactly() {
        // The highlighter drops any range that overlaps the one before it, so the segments must be
        // ordered, adjacent, and cover the line from 0 to its end with no gaps.
        let removed = "let value = max(first, second)"
        let added = "let total = max(first, third)"

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("the pair must be word-diffed")
        }
        for (line, segments) in [(removed, diff.removed), (added, diff.added)] {
            var expectedStart = 0
            for segment in segments {
                XCTAssertEqual(segment.range.location, expectedStart, "segments must be adjacent")
                XCTAssertGreaterThan(segment.range.length, 0, "no empty segments")
                expectedStart = segment.range.upperBound
            }
            XCTAssertEqual(expectedStart, (line as NSString).length, "segments must cover the whole line")
        }
    }

    func testSegmentsAlternateBetweenChangedAndUnchanged() {
        // Neighbouring runs of the same kind are coalesced, so no two consecutive segments agree.
        guard let diff = WordDiff.segments(
            removed: "let value = max(first, second)",
            added: "let total = max(first, third)"
        ) else {
            return XCTFail("the pair must be word-diffed")
        }
        for segments in [diff.removed, diff.added] {
            for (previous, next) in zip(segments, segments.dropFirst()) {
                XCTAssertNotEqual(previous.changed, next.changed, "adjacent segments must coalesce")
            }
        }
    }

    func testGraphemeClustersAreNeverSplit() {
        // Ranges are handed to the text storage, so one must never land inside a surrogate pair or a
        // combining sequence. Walking Characters (not UTF-16 units) is what guarantees it.
        let removed = "let flag = \"🇬🇧 done\""
        let added = "let flag = \"👨‍👩‍👧‍👦 done\""

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("the pair must be word-diffed")
        }
        for (line, segments) in [(removed, diff.removed), (added, diff.added)] {
            let text = line as NSString
            for segment in segments {
                XCTAssertEqual(
                    text.rangeOfComposedCharacterSequences(for: segment.range), segment.range,
                    "segment \(segment.range) splits a grapheme cluster in \(line)"
                )
            }
        }
    }

    // MARK: - Falling back to whole-line coloring

    func testUnrelatedLinesAreNotPaired() {
        // A removed and an added line that share only punctuation and indentation must not pair —
        // otherwise the shared `(`/`)`/`;` come out bright and speckle both lines.
        XCTAssertNil(WordDiff.segments(removed: "    import Foundation", added: "    let answer = 42"))
        XCTAssertNil(WordDiff.segments(removed: "foo(alpha);", added: "bar(beta);"))
    }

    func testIdenticalLinesAreNotPaired() {
        // Nothing changed, so there's no edit to point at, and muting the whole line would read as
        // "unchanged" — leave it to the whole-line color.
        XCTAssertNil(WordDiff.segments(removed: "let total = 0", added: "let total = 0"))
    }

    func testEmptyContentIsNotPaired() {
        XCTAssertNil(WordDiff.segments(removed: "", added: "let total = 0"))
        XCTAssertNil(WordDiff.segments(removed: "let total = 0", added: ""))
        XCTAssertNil(WordDiff.segments(removed: "", added: ""))
    }

    func testPunctuationOnlyLinesAreNotPaired() {
        // No word text to judge similarity by — `});` and `};` would otherwise pair on their braces.
        XCTAssertNil(WordDiff.segments(removed: "        });", added: "        };"))
    }

    func testMostlyRewrittenLineIsNotPaired() {
        // Sharing one short word out of a rewritten line isn't an edit worth pointing at.
        XCTAssertNil(
            WordDiff.segments(
                removed: "let configuration = ServerConfiguration(host: primaryHost)",
                added: "let renderer = MarkdownRenderer(theme: darkTheme)"
            )
        )
    }

    func testDisagreementTooLargeToDiffMarksTheWholeMiddleChanged() {
        // Two long, genuinely similar lines whose disagreeing middles are ~1200 tokens each: the LCS
        // table would need ~1.4M cells, past the cap, so the middles read as wholly changed — the
        // whole-line coloring this replaces, and a fine answer for a disagreement that size.
        //
        // An *uncapped* LCS would happily match the middles' interior spaces and slice each into many
        // alternating runs, so the three coalesced segments below are what shows the cap took effect.
        let shared = (0..<700).map { "shared\($0)" }.joined(separator: " ")
        let removedMiddle = (0..<600).map { "removed\($0)" }.joined(separator: " ")
        let addedMiddle = (0..<600).map { "added\($0)" }.joined(separator: " ")
        let removed = "\(shared) \(removedMiddle) \(shared)"
        let added = "\(shared) \(addedMiddle) \(shared)"

        guard let diff = WordDiff.segments(removed: removed, added: added) else {
            return XCTFail("the long shared head and tail keep these similar enough to pair")
        }
        XCTAssertEqual(diff.removed.map(\.changed), [false, true, false])
        XCTAssertEqual(diff.added.map(\.changed), [false, true, false])
        XCTAssertEqual(rendered(removed, diff.removed), "\(shared) [\(removedMiddle)] \(shared)")
        XCTAssertEqual(rendered(added, diff.added), "\(shared) [\(addedMiddle)] \(shared)")
    }
}
