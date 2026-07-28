import XCTest
import AppKit
import CodeEditTextView

/// Regression coverage for crash `Steward-2026-07-28-114552`: an uncaught `NSRangeException` thrown
/// from `TextLine.prepareForDisplay` during an AppKit layout pass.
///
/// Steward binds a single, long-lived `NSTextStorage` per file and re-binds it to a freshly-mounted
/// layout manager on every file switch (the f-190 editor model). When a full-buffer reload
/// (`FileDocument.replaceStorageContents`, driven off the viewer's on-appear disk reconcile) shrinks
/// that shared storage while a line's stored range still reflects the longer text, the layout
/// manager asks the storage for a substring past its end. Stock CodeEditTextView called
/// `attributedSubstring(from:)` with that out-of-bounds range and threw — inside `_NSViewLayout`,
/// where the exception is uncaught and macOS turns it into a SIGTRAP.
///
/// The vendored patch clamps the range to the storage bounds, so a transiently-stale line typesets a
/// short (or empty) substring and is re-laid-out once ranges re-sync, instead of crashing. This test
/// drives `prepareForDisplay` with a range that overshoots the storage and asserts it no longer
/// throws — a dropped patch on a dependency bump fails here.
final class EditorLineRangeClampTests: XCTestCase {
    private func displayData() -> TextLine.DisplayData {
        TextLine.DisplayData(
            maxWidth: 300,
            lineHeightMultiplier: 1.0,
            estimatedLineHeight: 16,
            breakStrategy: .word
        )
    }

    /// A line range extending past the end of the storage must not throw (the crash condition).
    func testPrepareForDisplayWithRangePastStorageEndDoesNotThrow() {
        let storage = NSTextStorage(string: "short")
        let line = TextLine()
        // Simulate the stale-range window: the storage holds 5 characters but the line still believes
        // it spans 40 — exactly what a full-buffer shrink mid-remount leaves behind.
        line.prepareForDisplay(
            displayData: displayData(),
            range: NSRange(location: 0, length: 40),
            stringRef: storage,
            markedRanges: nil,
            attachments: []
        )
    }

    /// A range whose location itself is past the end (fully out of bounds) must also be tolerated.
    func testPrepareForDisplayWithRangeStartingPastStorageEndDoesNotThrow() {
        let storage = NSTextStorage(string: "short")
        let line = TextLine()
        line.prepareForDisplay(
            displayData: displayData(),
            range: NSRange(location: 20, length: 10),
            stringRef: storage,
            markedRanges: nil,
            attachments: []
        )
    }

    /// The realistic production shape: a line whose *location* is valid but whose tail was truncated
    /// by the shrink. The clamp keeps the surviving prefix (and preserves `documentRange.location`,
    /// which a fully-out-of-bounds range collapses to 0) rather than throwing.
    func testPrepareForDisplayWithPartiallyOverlappingRangeTypesetsSurvivingPrefix() {
        let storage = NSTextStorage(string: "short")
        let line = TextLine()
        line.prepareForDisplay(
            displayData: displayData(),
            range: NSRange(location: 2, length: 40),
            stringRef: storage,
            markedRanges: nil,
            attachments: []
        )
        XCTAssertGreaterThan(line.lineFragments.count, 0, "The surviving prefix should still produce fragments")
    }

    /// An in-bounds range still typesets normally — the clamp is a no-op in the common case.
    func testPrepareForDisplayWithValidRangeStillWorks() {
        let storage = NSTextStorage(string: "hello world")
        let line = TextLine()
        line.prepareForDisplay(
            displayData: displayData(),
            range: NSRange(location: 0, length: 11),
            stringRef: storage,
            markedRanges: nil,
            attachments: []
        )
        XCTAssertGreaterThan(line.lineFragments.count, 0, "A valid line should produce fragments")
    }
}
