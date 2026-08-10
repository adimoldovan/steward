import XCTest
@testable import Steward

/// Unit tests for `SidebarDrop` (f-249): turning a sidebar drag over the rendered rows into the move the
/// store applies — which workspaces move, what they land before, and which group they join.
final class SidebarDropTests: XCTestCase {
    private func root(_ id: String, group: String? = nil) -> SidebarItem {
        .workspace(Workspace(id: id, name: id, path: "~/\(id)", group: group))
    }

    private func worktree(_ id: String, of parent: String) -> SidebarItem {
        .worktree(Workspace(id: id, name: id, path: "~/wt/\(id)", parentID: parent))
    }

    private func header(_ name: String, count: Int, first: String) -> SidebarItem {
        .group(name: name, count: count, needsAttention: false, firstRootID: first)
    }

    private func resolve(_ rows: [SidebarItem], _ from: Int, _ to: Int) -> SidebarDrop.Move? {
        SidebarDrop.resolve(rows: rows, from: IndexSet(integer: from), to: to)
    }

    /// The plain ungrouped case: a workspace dropped above another lands before it, in no group.
    func testUngroupedReorder() {
        let rows = [root("a"), root("b"), root("c")]

        XCTAssertEqual(resolve(rows, 2, 0), SidebarDrop.Move(ids: ["c"], before: "a", group: nil))
    }

    /// Dropping past the last row anchors to nothing — the store appends.
    func testDropAtTheEndHasNoAnchor() {
        let rows = [root("a"), root("b")]

        XCTAssertEqual(resolve(rows, 0, 2), SidebarDrop.Move(ids: ["a"], before: nil, group: nil))
    }

    /// The folder behavior: dropped inside a group's block, a workspace joins that group.
    func testDropInsideAGroupJoinsIt() {
        let rows = [header("Work", count: 2, first: "a"), root("a", group: "Work"),
                    root("c", group: "Work"), root("b")]

        // Between the two members of "Work".
        XCTAssertEqual(resolve(rows, 3, 2), SidebarDrop.Move(ids: ["b"], before: "c", group: "Work"))
    }

    /// Dropped straight under a group's header — the first slot inside it — a workspace joins the group
    /// and lands before its current first member.
    func testDropUnderAHeaderJoinsTheGroupAtItsFront() {
        let rows = [root("b"), header("Work", count: 1, first: "a"), root("a", group: "Work")]

        XCTAssertEqual(resolve(rows, 0, 2), SidebarDrop.Move(ids: ["b"], before: "a", group: "Work"))
    }

    /// A collapsed group renders no member rows, so the header itself has to anchor the drop: dropping
    /// *above* a folded group must land before the group's block, not after it.
    func testDropAboveACollapsedGroupAnchorsToItsFirstMember() {
        // "Work" is folded shut: only its header is rendered.
        let rows = [root("b"), header("Work", count: 2, first: "a"), root("d")]

        XCTAssertEqual(resolve(rows, 2, 1), SidebarDrop.Move(ids: ["d"], before: "a", group: nil))
    }

    /// A worktree row anchors nothing: a drop after one belongs before its parent's next sibling, and the
    /// group is read from the parent above it rather than from the worktree.
    func testWorktreeRowsAreTransparentToTheScan() {
        let rows = [root("a", group: "Work"), worktree("a1", of: "a"), root("b"), root("c")]

        // Dropped between "a" and its worktree: inside "a"'s block, so before "a"'s next sibling.
        XCTAssertEqual(resolve(rows, 3, 1), SidebarDrop.Move(ids: ["c"], before: "b", group: "Work"))
    }

    /// A drop that lands where the row already is resolves to nothing — otherwise a zero-distance drag
    /// would silently pull an ungrouped workspace into the group above it.
    func testZeroDistanceDropIsNotAMove() {
        let rows = [header("Work", count: 1, first: "a"), root("a", group: "Work"), root("b")]

        XCTAssertNil(resolve(rows, 2, 2), "dropped on its own row")
        XCTAssertNil(resolve(rows, 2, 3), "dropped in the gap just below itself")
    }

    /// A contiguous multi-row drag moves as one block, and is likewise a no-op anywhere inside its own
    /// span.
    func testContiguousMultiRowDrag() {
        let rows = [root("a"), root("b"), root("c"), root("d")]

        XCTAssertEqual(
            SidebarDrop.resolve(rows: rows, from: IndexSet([2, 3]), to: 0),
            SidebarDrop.Move(ids: ["c", "d"], before: "a", group: nil))
        XCTAssertNil(SidebarDrop.resolve(rows: rows, from: IndexSet([2, 3]), to: 3))
    }

    /// A drag whose anchor would be one of the moved rows reads on to the next unmoved one, so the block
    /// can't be told to land before a row that's moving with it.
    func testAnchorSkipsTheMovedRows() {
        let rows = [root("a"), root("b"), root("c")]

        XCTAssertEqual(
            SidebarDrop.resolve(rows: rows, from: IndexSet([0, 2]), to: 1),
            SidebarDrop.Move(ids: ["a", "c"], before: "b", group: nil))
    }

    /// Neither a worktree nor a group header is draggable, and an out-of-range offset resolves to
    /// nothing rather than trapping.
    func testUndraggableRowsAndBadOffsetsResolveToNothing() {
        let rows = [header("Work", count: 1, first: "a"), root("a", group: "Work"),
                    worktree("a1", of: "a")]

        XCTAssertNil(resolve(rows, 0, 3), "group header")
        XCTAssertNil(resolve(rows, 2, 0), "worktree")
        XCTAssertNil(resolve(rows, 7, 0), "offset past the end")
        XCTAssertNil(SidebarDrop.resolve(rows: rows, from: IndexSet(), to: 0), "empty selection")
    }
}
