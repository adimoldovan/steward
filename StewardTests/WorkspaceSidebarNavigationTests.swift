import XCTest

@testable import Steward

final class WorkspaceSidebarNavigationTests: XCTestCase {
    private let rows = ["a", "b", "c"]

    func testStepsToTheNextAndPreviousRow() {
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: "b", in: rows, moving: .next), "c")
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: "b", in: rows, moving: .previous), "a")
    }

    func testWrapsAtBothEnds() {
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: "c", in: rows, moving: .next), "a")
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: "a", in: rows, moving: .previous), "c")
    }

    func testEntersTheListFromTheNearEndWhenNothingIsSelected() {
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: nil, in: rows, moving: .next), "a")
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: nil, in: rows, moving: .previous), "c")
    }

    func testUnresolvedSelectionEntersTheListFromTheNearEnd() {
        // The selected workspace was archived or filtered out from under the selection: step in from
        // the end rather than giving up, so the shortcut still moves somewhere sensible.
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: "gone", in: rows, moving: .next), "a")
        XCTAssertEqual(
            WorkspaceSidebarNavigation.neighbor(of: "gone", in: rows, moving: .previous), "c")
    }

    func testNoNeighborForAnEmptyList() {
        XCTAssertNil(WorkspaceSidebarNavigation.neighbor(of: nil, in: [], moving: .next))
        XCTAssertNil(WorkspaceSidebarNavigation.neighbor(of: "a", in: [], moving: .previous))
    }

    func testNoNeighborForTheOnlyRowWhenItIsSelected() {
        // Wrapping would hand back the selection itself; nil instead so the menu item disables rather
        // than offering a no-op.
        XCTAssertNil(WorkspaceSidebarNavigation.neighbor(of: "a", in: ["a"], moving: .next))
        XCTAssertNil(WorkspaceSidebarNavigation.neighbor(of: "a", in: ["a"], moving: .previous))
    }

    func testSingleRowIsReachableWhenNothingIsSelected() {
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: nil, in: ["a"], moving: .next), "a")
        XCTAssertEqual(WorkspaceSidebarNavigation.neighbor(of: nil, in: ["a"], moving: .previous), "a")
    }
}
