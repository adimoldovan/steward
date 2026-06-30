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
}
