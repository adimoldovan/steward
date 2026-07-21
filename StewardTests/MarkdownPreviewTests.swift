import XCTest
import CodeEditLanguages
@testable import Steward

/// Unit tests for `MarkdownPreview`'s pure decisions (#42): which files count as markdown (the gate for
/// the tab-bar preview toggle and the split), and whether the rendered-preview split should show. What
/// the preview *renders* is covered by `MarkdownHTMLTests` and `MarkdownPreviewWebViewTests`.
final class MarkdownPreviewTests: XCTestCase {
    // MARK: - Markdown detection

    func testMarkdownExtensionsAreMarkdown() {
        XCTAssertTrue(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/README.md")))
        XCTAssertTrue(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/notes.markdown")))
    }

    func testDetectionIsCaseInsensitiveOnExtension() {
        XCTAssertTrue(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/README.MD")))
    }

    func testNonMarkdownFilesAreNotMarkdown() {
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/main.swift")))
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/data.json")))
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/plain.txt")))
    }

    func testExtensionlessFileIsNotMarkdown() {
        XCTAssertFalse(MarkdownPreview.isMarkdown(url: URL(fileURLWithPath: "/x/README")))
    }

    /// The URL and language overloads must agree, since one gates the tab-bar toggle (URL) and the other
    /// gates the split inside the viewer (the document's already-detected language).
    func testURLAndLanguageOverloadsAgree() {
        let markdown = CodeLanguage.detectLanguageFrom(url: URL(fileURLWithPath: "/x/README.md"))
        XCTAssertTrue(MarkdownPreview.isMarkdown(markdown))
        let swift = CodeLanguage.detectLanguageFrom(url: URL(fileURLWithPath: "/x/main.swift"))
        XCTAssertFalse(MarkdownPreview.isMarkdown(swift))
    }

    /// Lock the gate to the *production* detection path: the split inside the viewer reads
    /// `document.language`, i.e. `FileDocument.detectLanguage`, which layers `extraLanguagesByExtension`
    /// over `CodeLanguage.detectLanguageFrom`. Guards the URL-overload agreement above against a future
    /// markdown-ish extension being added to that override map.
    @MainActor
    func testProductionLanguageDetectionMatches() {
        XCTAssertTrue(MarkdownPreview.isMarkdown(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/x/README.md"))))
        XCTAssertFalse(MarkdownPreview.isMarkdown(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/x/main.swift"))))
    }

    // MARK: - Preview gate

    func testPreviewShownOnlyForMarkdownWhileEnabled() {
        XCTAssertTrue(MarkdownPreview.showsPreview(isMarkdown: true, previewEnabled: true))
        XCTAssertFalse(MarkdownPreview.showsPreview(isMarkdown: true, previewEnabled: false))
        XCTAssertFalse(MarkdownPreview.showsPreview(isMarkdown: false, previewEnabled: true))
        XCTAssertFalse(MarkdownPreview.showsPreview(isMarkdown: false, previewEnabled: false))
    }

    // MARK: - Split geometry (f-195)

    // The resizable preview's whole geometry is these pure functions, so its behavior is pinned here
    // rather than by synthesizing drag events against a view.

    func testFractionWithinBoundsIsUnchanged() {
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.5, available: 1000, minPaneWidth: 200), 0.5)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.25, available: 1000, minPaneWidth: 200), 0.25)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.75, available: 1000, minPaneWidth: 200), 0.75)
        // Just inside the narrow cutoff, where the floors leave only a sliver of range either side of
        // centre: the clamp still resolves it rather than giving up to the even-split fallback.
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.9, available: 401, minPaneWidth: 200), 1 - 200.0 / 401.0)
    }

    /// Dragging past either end stops at the floor rather than squeezing a pane away.
    func testFractionIsClampedToLeaveBothPanesAboveTheFloor() {
        // 200/1000 = 0.2 either side.
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.05, available: 1000, minPaneWidth: 200), 0.2)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.95, available: 1000, minPaneWidth: 200), 0.8)
        // Well outside [0, 1] — a drag flung far past the edge is still just the floor.
        XCTAssertEqual(MarkdownPreview.clampedFraction(-3, available: 1000, minPaneWidth: 200), 0.2)
        XCTAssertEqual(MarkdownPreview.clampedFraction(4, available: 1000, minPaneWidth: 200), 0.8)
    }

    /// The floors themselves are reachable — the clamp bounds the drag, it doesn't shrink its range.
    func testFractionExactlyAtTheFloorIsHonoured() {
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.2, available: 1000, minPaneWidth: 200), 0.2)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.8, available: 1000, minPaneWidth: 200), 0.8)
    }

    /// Too narrow for both floors: split the shortfall evenly rather than pin one half to its floor and
    /// starve the other. At exactly `2 × min` the floors meet in the middle, so an even split is the only
    /// thing that fits — the last width with no choice left to make.
    func testTooNarrowToHonourBothFloorsFallsBackToAnEvenSplit() {
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.9, available: 300, minPaneWidth: 200), 0.5)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.9, available: 399, minPaneWidth: 200), 0.5)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.9, available: 400, minPaneWidth: 200), 0.5)
    }

    /// `isResizable` gates the divider's drag and cursor, so its boundary is pinned in its own right.
    /// `2 × min` is the last *non*-resizable width, not the first resizable one: both floors technically
    /// fit there, but only by meeting at the centre — leaving a gesture with nowhere to travel.
    func testIsResizableOnlyWhenTheFloorsLeaveRoomToChoose() {
        XCTAssertFalse(MarkdownPreview.isResizable(available: 399, minPaneWidth: 200))
        XCTAssertFalse(MarkdownPreview.isResizable(available: 400, minPaneWidth: 200))
        XCTAssertTrue(MarkdownPreview.isResizable(available: 401, minPaneWidth: 200))
        XCTAssertFalse(MarkdownPreview.isResizable(available: 0, minPaneWidth: 200))
        XCTAssertFalse(MarkdownPreview.isResizable(available: -50, minPaneWidth: 200))
    }

    /// The invariant tying the two together: wherever `isResizable` opens the gesture, the clamp must be
    /// able to resolve two different inputs to two different shares. Break it and the divider offers a
    /// drag that can only ever write the fallback — silently destroying the user's stored share on the
    /// first nudge. Swept across the boundary rather than asserted at it, since the failure is an
    /// off-by-one and a single hand-picked width is exactly what misses those.
    func testAResizableRowAlwaysHasSomewhereToDragTo() {
        for available in stride(from: 380.0, through: 420.0, by: 1)
        where MarkdownPreview.isResizable(available: available, minPaneWidth: 200) {
            XCTAssertNotEqual(
                MarkdownPreview.clampedFraction(0.9, available: available, minPaneWidth: 200),
                MarkdownPreview.clampedFraction(0.1, available: available, minPaneWidth: 200),
                "available=\(available): drag is live but every input lands on the same share"
            )
        }
    }

    // MARK: - Dragging the divider (f-195)

    /// The pane must track the pointer 1:1: `available` points of travel move the share by a full 1.0.
    ///
    /// `DragGesture` reports translation cumulatively from mouse-down, so a drag twice as far from the same
    /// anchor must land twice as far — not four times. That's the property the *anchor* exists to hold:
    /// folding each step into the running share instead would compound it, and the pane would race away
    /// from the pointer.
    func testDragTranslatesPointsIntoShareFromTheAnchor() {
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.5, translation: 100, available: 1000, minPaneWidth: 200),
            0.6
        )
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.5, translation: 200, available: 1000, minPaneWidth: 200),
            0.7
        )
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.5, translation: -100, available: 1000, minPaneWidth: 200),
            0.4
        )
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.5, translation: 0, available: 1000, minPaneWidth: 200),
            0.5
        )
    }

    /// A drag flung past either end stops at the floor — the same clamp the stored share is read through.
    func testDragIsClampedToTheFloors() {
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.5, translation: -900, available: 1000, minPaneWidth: 200),
            0.2
        )
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.5, translation: 900, available: 1000, minPaneWidth: 200),
            0.8
        )
    }

    /// A row too narrow to resize has no share to drag to. The divider drops its gesture there, so this is
    /// belt-and-braces — but it's also what keeps `translation / available` from dividing by zero.
    func testDragOnANonResizableRowFallsBackToAnEvenSplit() {
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.3, translation: 50, available: 399, minPaneWidth: 200),
            0.5
        )
        XCTAssertEqual(
            MarkdownPreview.draggedFraction(anchor: 0.3, translation: 50, available: 0, minPaneWidth: 200),
            0.5
        )
    }

    /// A zero/negative container (first layout pass, or a divider wider than the row) has no meaningful
    /// split. Must not divide by it — `200/0` is `.infinity`, and clamping to an infinite floor would
    /// hand a NaN width to the frame.
    func testNonPositiveAvailableWidthFallsBackToAnEvenSplit() {
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.7, available: 0, minPaneWidth: 200), 0.5)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.7, available: -50, minPaneWidth: 200), 0.5)
    }

    /// `@AppStorage` reads a hand-editable defaults value, so a garbage fraction must not reach a frame
    /// width: `min`/`max` pass NaN straight through, and a NaN frame breaks layout.
    func testNonFiniteFractionFallsBackToAnEvenSplit() {
        XCTAssertEqual(MarkdownPreview.clampedFraction(.nan, available: 1000, minPaneWidth: 200), 0.5)
        XCTAssertEqual(MarkdownPreview.clampedFraction(.infinity, available: 1000, minPaneWidth: 200), 0.5)
        XCTAssertEqual(MarkdownPreview.clampedFraction(-.infinity, available: 1000, minPaneWidth: 200), 0.5)
    }

    /// The persisted default is the same even split the clamp falls back to — the layout the preview had
    /// before it became draggable (f-195), and what double-clicking the divider restores. Pins the
    /// derivation, so moving `evenSplit` moves the stored default and the fallbacks together.
    func testStoredDefaultIsTheEvenSplit() {
        XCTAssertEqual(CGFloat(EditorPreferences.markdownPreviewSplitDefault), MarkdownPreview.evenSplit)
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.9, available: 100, minPaneWidth: 200), MarkdownPreview.evenSplit)
    }

    // MARK: - Production constants

    /// Everything above passes `minPaneWidth` explicitly, which leaves the real constants — the ones the
    /// view actually uses — unexercised: `minPaneWidth = 2000` would freeze the divider at an even split in
    /// every real window with the suite still green. These call through the defaults instead.
    func testProductionConstantsLeaveATypicalPaneResizable() {
        // A file viewer roughly a third of a 1440pt window — comfortably resizable, and a stored share
        // either side of centre survives untouched.
        XCTAssertTrue(MarkdownPreview.isResizable(available: 800))
        XCTAssertEqual(MarkdownPreview.clampedFraction(0.35, available: 800), 0.35)
        XCTAssertEqual(MarkdownPreview.draggedFraction(anchor: 0.5, translation: 80, available: 800), 0.6)
    }

    /// The two halves divide the row *minus* the rule between them, so the divider's width is load-bearing
    /// arithmetic rather than decoration. The floor at zero is the guard that matters: the call site
    /// multiplies this into a frame width, and a first layout pass can propose a row narrower than the rule
    /// itself.
    func testAvailableWidthIsTheRowLessTheRuleAndNeverNegative() {
        XCTAssertEqual(MarkdownPreview.availableWidth(rowWidth: 1000), 1000 - MarkdownPreview.dividerWidth)
        XCTAssertEqual(MarkdownPreview.availableWidth(rowWidth: 0), 0)
        XCTAssertEqual(MarkdownPreview.availableWidth(rowWidth: MarkdownPreview.dividerWidth / 2), 0)
    }
}
