import XCTest
import CodeEditSourceEditor
import CodeEditTextView
@testable import Steward

/// Unit tests for `MarkdownCompositeHighlightProvider`'s pure merge (#70) — the logic that folds
/// tree-sitter's code highlights together with `MarkdownHighlightProvider`'s structure spans into the
/// single ordered, non-overlapping list the editor's `applyHighlightResult` requires. The composite's
/// async fan-out to the two inner providers is left to the live editor; the merge/clip/precedence math
/// (where a mistake silently drops coloring) is tested directly here.
final class MarkdownCompositeHighlightProviderTests: XCTestCase {
    // MARK: - subtract

    func testSubtractReturnsWholeRangeWhenNoBlockers() {
        let range = NSRange(location: 0, length: 10)
        XCTAssertEqual(MarkdownCompositeHighlightProvider.subtract(range, blockers: []), [range])
    }

    func testSubtractClipsAroundBlockersInTheMiddle() {
        // A blocker in the middle splits the range into the parts before and after it.
        let range = NSRange(location: 0, length: 10)
        let pieces = MarkdownCompositeHighlightProvider.subtract(range, blockers: [NSRange(location: 3, length: 4)])
        XCTAssertEqual(pieces, [NSRange(location: 0, length: 3), NSRange(location: 7, length: 3)])
    }

    func testSubtractDropsRangeFullyCovered() {
        let range = NSRange(location: 5, length: 4)
        XCTAssertEqual(MarkdownCompositeHighlightProvider.subtract(range, blockers: [NSRange(location: 0, length: 20)]), [])
    }

    func testSubtractIgnoresNonOverlappingBlockers() {
        // Blockers entirely before or after the range don't clip it.
        let range = NSRange(location: 10, length: 5)
        let blockers = [NSRange(location: 0, length: 5), NSRange(location: 20, length: 5)]
        XCTAssertEqual(MarkdownCompositeHighlightProvider.subtract(range, blockers: blockers), [range])
    }

    func testSubtractTrimsOverlappingEnds() {
        // A blocker overlapping only the head trims the head; one overlapping only the tail trims the tail.
        let range = NSRange(location: 5, length: 10) // [5, 15)
        let headTrim = MarkdownCompositeHighlightProvider.subtract(range, blockers: [NSRange(location: 0, length: 8)])
        XCTAssertEqual(headTrim, [NSRange(location: 8, length: 7)])
        let tailTrim = MarkdownCompositeHighlightProvider.subtract(range, blockers: [NSRange(location: 12, length: 10)])
        XCTAssertEqual(tailTrim, [NSRange(location: 5, length: 7)])
    }

    func testSubtractWithTwoInteriorBlockersLeavesThreeGaps() {
        // Two non-adjacent interior blockers split the range into the three gaps around them.
        let range = NSRange(location: 0, length: 20)
        let blockers = [NSRange(location: 4, length: 3), NSRange(location: 12, length: 4)]
        let pieces = MarkdownCompositeHighlightProvider.subtract(range, blockers: blockers)
        XCTAssertEqual(pieces, [
            NSRange(location: 0, length: 4),   // before the first blocker
            NSRange(location: 7, length: 5),   // between the two blockers
            NSRange(location: 16, length: 4)   // after the second blocker
        ])
    }

    // MARK: - orderedNonOverlapping

    func testOrderedNonOverlappingSortsAndDropsOverlaps() {
        // Out of order input with an overlap: sort by position, keep the first of the overlap (the
        // same keep-first rule the editor applies), drop the later overlapping range.
        let highlights = [
            HighlightRange(range: NSRange(location: 10, length: 5), capture: .string),
            HighlightRange(range: NSRange(location: 0, length: 6), capture: .keyword),
            HighlightRange(range: NSRange(location: 4, length: 4), capture: .comment) // overlaps [0,6)
        ]
        let result = MarkdownCompositeHighlightProvider.orderedNonOverlapping(highlights)
        XCTAssertEqual(result.map(\.range), [NSRange(location: 0, length: 6), NSRange(location: 10, length: 5)])
        XCTAssertEqual(result.map(\.capture), [.keyword, .string])
    }

    func testOrderedNonOverlappingKeepsAdjacentRanges() {
        // Touching-but-not-overlapping ranges (lowerBound == previous upperBound) are both kept.
        let highlights = [
            HighlightRange(range: NSRange(location: 0, length: 5), capture: .keyword),
            HighlightRange(range: NSRange(location: 5, length: 5), capture: .string)
        ]
        XCTAssertEqual(MarkdownCompositeHighlightProvider.orderedNonOverlapping(highlights).count, 2)
    }

    func testOrderedNonOverlappingDropsEmptyRanges() {
        let highlights = [HighlightRange(range: NSRange(location: 3, length: 0), capture: .keyword)]
        XCTAssertTrue(MarkdownCompositeHighlightProvider.orderedNonOverlapping(highlights).isEmpty)
    }

    // MARK: - merge

    func testMergeInterleavesNonOverlappingSpansInOrder() {
        // Disjoint tree-sitter and markdown spans are combined into one position-ordered list.
        let treeSitter = [HighlightRange(range: NSRange(location: 20, length: 5), capture: .type)]
        let markdown = [HighlightRange(range: NSRange(location: 0, length: 4), capture: .keyword)]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: markdown)
        XCTAssertEqual(merged.map(\.range), [NSRange(location: 0, length: 4), NSRange(location: 20, length: 5)])
        XCTAssertEqual(merged.map(\.capture), [.keyword, .type])
    }

    func testMergeClipsTreeSitterAroundMarkdownSpan() {
        // A tree-sitter span overlapping a markdown span is clipped to the parts outside it, so the
        // markdown coloring survives (markdown wins) and the result stays non-overlapping.
        let treeSitter = [HighlightRange(range: NSRange(location: 0, length: 20), capture: .type)]
        let markdown = [HighlightRange(range: NSRange(location: 5, length: 5), capture: .keyword)]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: markdown)
        // markdown [5,10) kept whole; tree-sitter [0,20) split into [0,5) and [10,20).
        XCTAssertEqual(
            merged.map(\.range),
            [NSRange(location: 0, length: 5), NSRange(location: 5, length: 5), NSRange(location: 10, length: 10)]
        )
        XCTAssertEqual(merged.map(\.capture), [.type, .keyword, .type])
        assertOrderedNonOverlapping(merged.map(\.range))
    }

    func testMergeDropsTreeSitterSpanFullyUnderMarkdown() {
        // A markdown heading claims a whole line; a tree-sitter span inside it is clipped away entirely.
        let treeSitter = [HighlightRange(range: NSRange(location: 2, length: 4), capture: .type)]
        let markdown = [HighlightRange(range: NSRange(location: 0, length: 10), capture: .keyword)]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: markdown)
        XCTAssertEqual(merged.map(\.range), [NSRange(location: 0, length: 10)])
        XCTAssertEqual(merged.map(\.capture), [.keyword])
    }

    func testMergeWithNoMarkdownReturnsTreeSitterOrdered() {
        // Non-markdown files pass tree-sitter through unchanged (aside from the editor's own ordering).
        let treeSitter = [
            HighlightRange(range: NSRange(location: 8, length: 3), capture: .string),
            HighlightRange(range: NSRange(location: 0, length: 4), capture: .keyword)
        ]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: [])
        XCTAssertEqual(merged.map(\.range), [NSRange(location: 0, length: 4), NSRange(location: 8, length: 3)])
        XCTAssertEqual(merged.map(\.capture), [.keyword, .string])
    }

    func testMergeBothEmptyReturnsEmpty() {
        XCTAssertTrue(MarkdownCompositeHighlightProvider.merge(treeSitter: [], markdown: []).isEmpty)
    }

    func testMergePreservesTreeSitterModifiersOnClippedPieces() {
        // Clipping a tree-sitter span around a markdown span must carry its `modifiers` onto each piece.
        let modifiers: CaptureModifierSet = [.declaration]
        let treeSitter = [HighlightRange(range: NSRange(location: 0, length: 20), capture: .type, modifiers: modifiers)]
        let markdown = [HighlightRange(range: NSRange(location: 5, length: 5), capture: .keyword)]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: markdown)
        let treeSitterPieces = merged.filter { $0.capture == .type }
        XCTAssertEqual(treeSitterPieces.count, 2)
        XCTAssertTrue(treeSitterPieces.allSatisfy { $0.modifiers == modifiers }, "modifiers survive clipping")
    }

    func testMergeDedupesOverlappingMarkdownRanges() {
        // Overlapping markdown ranges (should never happen, but the merge dedupes defensively) collapse
        // to the first, keeping the result ordered and non-overlapping.
        let markdown = [
            HighlightRange(range: NSRange(location: 0, length: 6), capture: .keyword),
            HighlightRange(range: NSRange(location: 4, length: 6), capture: .comment) // overlaps the first
        ]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: [], markdown: markdown)
        XCTAssertEqual(merged.map(\.range), [NSRange(location: 0, length: 6)])
        assertOrderedNonOverlapping(merged.map(\.range))
    }

    func testMergeKeepsTreeSitterPiecesAdjacentToMarkdownBoundaries() {
        // A tree-sitter span touching a markdown span exactly at a boundary is neither clipped nor
        // dropped — adjacency (lowerBound == previous upperBound) is allowed, only true overlap is not.
        let treeSitter = [
            HighlightRange(range: NSRange(location: 0, length: 5), capture: .type),   // ends where md starts
            HighlightRange(range: NSRange(location: 10, length: 5), capture: .type)   // starts where md ends
        ]
        let markdown = [HighlightRange(range: NSRange(location: 5, length: 5), capture: .keyword)]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: markdown)
        XCTAssertEqual(merged.map(\.range), [
            NSRange(location: 0, length: 5),
            NSRange(location: 5, length: 5),
            NSRange(location: 10, length: 5)
        ])
        XCTAssertEqual(merged.map(\.capture), [.type, .keyword, .type])
        assertOrderedNonOverlapping(merged.map(\.range))
    }

    func testMergeAlwaysProducesOrderedNonOverlappingResult() {
        // A messier mix: overlapping tree-sitter spans plus several markdown spans must still yield a
        // strictly ordered, non-overlapping list (what the editor requires).
        let treeSitter = [
            HighlightRange(range: NSRange(location: 0, length: 12), capture: .type),
            HighlightRange(range: NSRange(location: 6, length: 10), capture: .comment), // overlaps the first
            HighlightRange(range: NSRange(location: 30, length: 5), capture: .string)
        ]
        let markdown = [
            HighlightRange(range: NSRange(location: 2, length: 3), capture: .keyword),
            HighlightRange(range: NSRange(location: 32, length: 2), capture: .keyword)
        ]
        let merged = MarkdownCompositeHighlightProvider.merge(treeSitter: treeSitter, markdown: markdown)
        assertOrderedNonOverlapping(merged.map(\.range))
    }

    /// The editor's `applyHighlightResult` silently drops ranges that are out of order or overlap a
    /// prior one, so the merge must never emit such ranges.
    private func assertOrderedNonOverlapping(_ ranges: [NSRange], file: StaticString = #filePath, line: UInt = #line) {
        for (previous, next) in zip(ranges, ranges.dropFirst()) {
            XCTAssertLessThanOrEqual(
                previous.upperBound, next.location,
                "ranges must be ordered and non-overlapping", file: file, line: line
            )
        }
    }
}
