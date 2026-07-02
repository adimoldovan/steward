import SwiftUI
import XCTest
@testable import Steward

/// Tests the pure geometry behind `SplitView` (issue #26): the weighted default layout used before
/// anything is autosaved. Pane *minimums* are enforced by `NSSplitViewItem.minimumThickness`, so
/// only the default divider placement needs testing here. All coordinates are points along the axis.
final class SplitLayoutTests: XCTestCase {
    private let divider: CGFloat = 1

    func testEqualWeightsSplitEvenly() {
        // Two equal panes in 100pt (1pt divider) → 49.5 of content each, divider at 49.5.
        let positions = SplitLayout.defaultPositions(total: 100, weights: [1, 1], dividerThickness: divider)
        XCTAssertEqual(positions.count, 1)
        XCTAssertEqual(positions.first ?? .nan, 49.5, accuracy: 0.001)
    }

    func testViewerAndTerminalsGetEqualDefaultWidth() {
        // The workspace columns: browser/viewer/terminals with weights [1, 2, 2]. The viewer and
        // terminals panes must come out equal — the second half of issue #26.
        let total: CGFloat = 1205
        let positions = SplitLayout.defaultPositions(total: total, weights: [1, 2, 2], dividerThickness: divider)
        XCTAssertEqual(positions.count, 2)

        let browserWidth = positions[0]
        let viewerWidth = positions[1] - positions[0] - divider
        let terminalsWidth = total - positions[1] - divider
        XCTAssertEqual(viewerWidth, terminalsWidth, accuracy: 0.001, "Viewer and terminals must default equal")
        XCTAssertEqual(viewerWidth, browserWidth * 2, accuracy: 0.001, "Weight 2 pane is twice the weight 1 pane")
    }

    func testThreeEqualPanesSplitIntoEvenThirdsAndIncreaseMonotonically() {
        let positions = SplitLayout.defaultPositions(total: 300, weights: [1, 1, 1], dividerThickness: divider)
        XCTAssertEqual(positions.count, 2)
        XCTAssertLessThan(positions[0], positions[1], "Divider coordinates must increase across the axis")

        let first = positions[0]
        let second = positions[1] - positions[0] - divider
        let third = 300 - positions[1] - divider
        XCTAssertEqual(first, second, accuracy: 0.001)
        XCTAssertEqual(second, third, accuracy: 0.001)
    }

    func testSinglePaneHasNoDividers() {
        XCTAssertEqual(SplitLayout.defaultPositions(total: 100, weights: [1], dividerThickness: divider), [])
    }

    func testZeroWeightsAreSafe() {
        XCTAssertEqual(SplitLayout.defaultPositions(total: 100, weights: [0, 0], dividerThickness: divider), [])
    }

    func testNonPositiveWeightIsRejected() {
        // A partial zero or a negative weight is malformed — no positions, so the caller leaves
        // AppKit's default layout in place rather than placing zero-width or out-of-order panes.
        XCTAssertEqual(SplitLayout.defaultPositions(total: 100, weights: [0, 1], dividerThickness: divider), [])
        XCTAssertEqual(SplitLayout.defaultPositions(total: 100, weights: [2, -1], dividerThickness: divider), [])
    }

    func testTotalTooSmallForDividersYieldsNoPositions() {
        // Two panes need one 1pt divider; a 0.5pt total leaves no usable room.
        XCTAssertEqual(SplitLayout.defaultPositions(total: 0.5, weights: [1, 1], dividerThickness: divider), [])
    }

    // MARK: - Pinned panes (#85)

    /// The commands bar case: a pinned middle pane reserves its exact thickness and the two flexible
    /// terminals split the rest *equally* — the bar never steals a weighted third and gets clamped.
    func testPinnedMiddlePaneReservesItsThicknessAndKeepsFlexiblePanesEqual() {
        let total: CGFloat = 804
        let positions = SplitLayout.defaultPositions(
            total: total, weights: [1, 1, 1], fixedThicknesses: [nil, 44, nil], dividerThickness: divider)
        XCTAssertEqual(positions.count, 2)

        let claude = positions[0]
        let commands = positions[1] - positions[0] - divider
        let shell = total - positions[1] - divider
        XCTAssertEqual(commands, 44, accuracy: 0.001, "Pinned pane keeps its exact thickness")
        XCTAssertEqual(claude, shell, accuracy: 0.001, "Flexible panes split the remainder equally")
    }

    /// A pinned *first* pane reserves its thickness off the front; the two flexible panes after it
    /// still split the remainder by weight. Guards the loop's leading-boundary handling.
    func testPinnedFirstPaneReservesItsThickness() {
        let total: CGFloat = 604
        let positions = SplitLayout.defaultPositions(
            total: total, weights: [1, 1, 1], fixedThicknesses: [50, nil, nil], dividerThickness: divider)
        XCTAssertEqual(positions.count, 2)

        let first = positions[0]
        let middle = positions[1] - positions[0] - divider
        let last = total - positions[1] - divider
        XCTAssertEqual(first, 50, accuracy: 0.001, "Pinned first pane keeps its exact thickness")
        XCTAssertEqual(middle, last, accuracy: 0.001, "The two flexible panes split the remainder equally")
    }

    /// A pinned *last* pane is never visited by the divider loop (`0..<count-1`) — it only shrinks
    /// `usable` — so the flexible panes before it must still come out equal and the trailing pane must
    /// land at exactly its pinned thickness. Guards the trailing-boundary handling.
    func testPinnedLastPaneReservesItsThickness() {
        let total: CGFloat = 604
        let positions = SplitLayout.defaultPositions(
            total: total, weights: [1, 1, 1], fixedThicknesses: [nil, nil, 50], dividerThickness: divider)
        XCTAssertEqual(positions.count, 2)

        let first = positions[0]
        let middle = positions[1] - positions[0] - divider
        let last = total - positions[1] - divider
        XCTAssertEqual(last, 50, accuracy: 0.001, "Pinned last pane keeps its exact thickness")
        XCTAssertEqual(first, middle, accuracy: 0.001, "The two flexible panes split the remainder equally")
    }

    /// `Pane.pinnedThickness` reports a fixed thickness only when max *equals* min (a true pin, #85);
    /// a mere upper cap (max > min) still flexes below it and so reads as nil, and an unset max is nil.
    func testPanePinnedThicknessOnlyWhenMaxEqualsMin() {
        XCTAssertEqual(SplitView.Pane(minThickness: 44, maxThickness: 44) { EmptyView() }.pinnedThickness, 44)
        XCTAssertNil(SplitView.Pane(minThickness: 40, maxThickness: 100) { EmptyView() }.pinnedThickness)
        XCTAssertNil(SplitView.Pane(minThickness: 40) { EmptyView() }.pinnedThickness)
    }

    /// A pinned pane's own `weight` is irrelevant — it's reserved by thickness, so the flexible panes
    /// come out identically whatever weight the pinned one carries.
    func testPinnedPaneWeightIsIgnored() {
        let a = SplitLayout.defaultPositions(
            total: 500, weights: [1, 0.2, 1], fixedThicknesses: [nil, 44, nil], dividerThickness: divider)
        let b = SplitLayout.defaultPositions(
            total: 500, weights: [1, 99, 1], fixedThicknesses: [nil, 44, nil], dividerThickness: divider)
        XCTAssertEqual(a, b)
    }

    /// The no-fixed overload equals the fixed-aware call with all-nil thicknesses — the flexible path
    /// is unchanged by the #85 addition.
    func testUnpinnedOverloadMatchesAllNilFixedThicknesses() {
        let weights: [CGFloat] = [1, 2, 2]
        let plain = SplitLayout.defaultPositions(total: 1205, weights: weights, dividerThickness: divider)
        let explicit = SplitLayout.defaultPositions(
            total: 1205, weights: weights, fixedThicknesses: [nil, nil, nil], dividerThickness: divider)
        XCTAssertEqual(plain, explicit)
    }

    /// An all-pinned split has no flexible pane to absorb the remainder, so there's no weighted layout
    /// to place — return empty and leave AppKit's own layout in place.
    func testAllPinnedYieldsNoPositions() {
        XCTAssertEqual(
            SplitLayout.defaultPositions(
                total: 300, weights: [1, 1], fixedThicknesses: [100, 100], dividerThickness: divider),
            [])
    }

    /// A `fixedThicknesses` array whose count doesn't match `weights` is malformed input — no positions.
    func testMismatchedFixedThicknessCountYieldsNoPositions() {
        XCTAssertEqual(
            SplitLayout.defaultPositions(
                total: 300, weights: [1, 1, 1], fixedThicknesses: [nil, 44], dividerThickness: divider),
            [])
    }

    /// When the pinned strips plus dividers already consume the whole extent, the flexible panes have
    /// no room — return empty rather than placing decreasing/negative dividers.
    func testPinnedThicknessLeavingNoFlexibleRoomYieldsNoPositions() {
        // 100pt total, 1pt divider, an 80 + 40 pinned pair (before the second flex pane) overflows.
        XCTAssertEqual(
            SplitLayout.defaultPositions(
                total: 100, weights: [1, 1, 1], fixedThicknesses: [80, 40, nil], dividerThickness: divider),
            [])
    }
}
