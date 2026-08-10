import XCTest
@testable import Steward

/// Unit tests for the group side of `WorkspaceStore` (f-249): assigning a workspace to a sidebar group,
/// and the drag commit — which reorders *and* re-groups in one persisted write, addressed as "before
/// this workspace, in this group" rather than by ordinal. Each test points the store at a throwaway file
/// so nothing touches the real `~/.config/steward`.
@MainActor
final class WorkspaceGroupStoreTests: XCTestCase {
    private var tempDir: URL!
    private var configURL: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-group-store-\(UUID().uuidString)", isDirectory: true)
        configURL = tempDir.appendingPathComponent("workspaces.json")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func writeConfig(_ contents: String) throws {
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        try contents.write(to: configURL, atomically: true, encoding: .utf8)
    }

    /// Seed a store with ungrouped roots `a`, `b`, `c`.
    private func seededStore() -> WorkspaceStore {
        let store = WorkspaceStore(configURL: configURL)
        for id in ["a", "b", "c"] {
            store.add(Workspace(id: id, name: id, path: "~/\(id)"))
        }
        return store
    }

    /// `setGroup` writes the group and persists it; passing nil ungroups again.
    func testSetGroupAssignsAndClearsAndPersists() {
        let store = seededStore()

        store.setGroup("Work", for: "b")
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "b" }?.group,
                       "Work")

        store.setGroup(nil, for: "b")
        XCTAssertNil(WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "b" }?.group)
    }

    /// `setGroup` leaves the stored order alone — grouping is applied when the sidebar renders, so a
    /// hand-ordered file isn't rewritten just because a workspace joined a group.
    func testSetGroupKeepsStoredOrder() {
        let store = seededStore()

        store.setGroup("Work", for: "a")
        store.setGroup("Work", for: "c")

        XCTAssertEqual(store.workspaces.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(WorkspaceGrouping.displayOrder(roots: store.rootWorkspaces).map(\.id),
                       ["a", "c", "b"])
    }

    /// A drag onto a group's block moves the workspace *and* joins it — the folder behavior — in one
    /// write.
    func testMoveRootsAssignsTheDropTargetGroup() {
        let store = seededStore()
        store.setGroup("Work", for: "a")

        // Dropped under "a", i.e. before "b": joins "Work" and lands right after "a".
        store.moveRoots(ids: ["c"], before: "b", group: "Work")

        XCTAssertEqual(store.workspaces.first { $0.id == "c" }?.group, "Work")
        XCTAssertEqual(store.workspaces.map(\.id), ["a", "c", "b"])
    }

    /// A nil group drags a workspace out of its group, and a nil anchor drops it last.
    func testMoveRootsWithNilGroupAndNilAnchorUngroupsAtTheEnd() {
        let store = seededStore()
        store.setGroup("Work", for: "a")
        store.setGroup("Work", for: "b")

        store.moveRoots(ids: ["a"], before: nil, group: nil)

        XCTAssertNil(store.workspaces.first { $0.id == "a" }?.group)
        XCTAssertEqual(store.workspaces.map(\.id), ["b", "c", "a"])
    }

    /// The move is applied to the *display* order, not the raw stored order: with "Work" gathering `a`
    /// and `c` around an ungrouped `b`, dropping `b` before `c` must land it between them as seen on
    /// screen — an ordinal into the stored array would put it somewhere else.
    func testMoveRootsOrdersByWhatTheSidebarShows() {
        let store = seededStore()
        store.setGroup("Work", for: "a")
        store.setGroup("Work", for: "c")

        store.moveRoots(ids: ["b"], before: "c", group: "Work")

        XCTAssertEqual(store.workspaces.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(WorkspaceGrouping.sections(roots: store.rootWorkspaces).map(\.name), ["Work"])
    }

    /// A move keeps each root's worktrees grouped beneath it and persists the result.
    func testMoveRootsKeepsWorktreesGroupedAndPersists() {
        let store = seededStore()
        store.addWorktree(
            Workspace(id: "a1", name: "a1", path: "~/wt/a1", parentID: "a"))

        store.moveRoots(ids: ["a"], before: "c", group: "Work")

        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id),
                       ["b", "a", "a1", "c"])
    }

    /// A move that names a *worktree* (or any non-root id) ignores it rather than inserting it into the
    /// root order — where the regroup would emit it twice and write a config the next load rejects for
    /// duplicate ids.
    func testMoveRootsIgnoresNonRootIDs() {
        let store = seededStore()
        store.addWorktree(Workspace(id: "a1", name: "a1", path: "~/wt/a1", parentID: "a"))

        store.moveRoots(ids: ["a1"], before: "a", group: "Work")
        store.moveRoots(ids: ["ghost"], before: "a", group: "Work")

        XCTAssertEqual(store.workspaces.map(\.id), ["a", "a1", "b", "c"])
        XCTAssertNil(store.workspaces.first { $0.id == "a1" }?.group)
        XCTAssertNil(WorkspaceStore(configURL: configURL).loadError)
    }

    /// An anchor that is itself being moved falls back to the end rather than dropping the move.
    func testMoveRootsWithAnAnchorThatIsMovingFallsBackToTheEnd() {
        let store = seededStore()

        store.moveRoots(ids: ["a", "b"], before: "a", group: nil)

        XCTAssertEqual(store.workspaces.map(\.id), ["c", "a", "b"])
    }

    /// Several workspaces move as one block, in the order given, and all land in the target group.
    func testMoveRootsMovesSeveralAsOneBlock() {
        let store = seededStore()

        store.moveRoots(ids: ["b", "c"], before: "a", group: "Work")

        XCTAssertEqual(store.workspaces.map(\.id), ["b", "c", "a"])
        XCTAssertEqual(store.workspaces.filter { $0.group == "Work" }.map(\.id), ["b", "c"])
    }

    // MARK: - Drag round-trip

    /// The seam the feature rests on: a drop resolved by `SidebarDrop` and applied by `moveRoots` must
    /// leave the *rendered* order matching where the drop line was — the two halves agreeing on what
    /// "before" means. Here the group's members aren't adjacent in the stored file, which is exactly the
    /// case an ordinal-based move got wrong.
    func testDragIntoAGroupLandsWhereTheDropLineWas() {
        let store = seededStore()
        store.setGroup("Work", for: "a")
        store.setGroup("Work", for: "c")
        // Stored: a(Work), b, c(Work) — rendered: [Work] a c, then b.
        let rows: [SidebarItem] = [
            .group(name: "Work", count: 2, needsAttention: false, firstRootID: "a"),
            .workspace(store.workspaces[0]), .workspace(store.workspaces[2]),
            .workspace(store.workspaces[1])
        ]

        // Drag "b" (row 3) onto the line between "a" and "c" (row 2).
        guard let move = SidebarDrop.resolve(rows: rows, from: IndexSet(integer: 3), to: 2) else {
            return XCTFail("the drop should resolve to a move")
        }
        XCTAssertEqual(move.group, "Work", "dropped inside the group's block, so it joins it")
        store.moveRoots(ids: move.ids, before: move.before, group: move.group)

        XCTAssertEqual(WorkspaceGrouping.displayOrder(roots: store.rootWorkspaces).map(\.id),
                       ["a", "b", "c"])
    }

    /// The same round-trip above a *collapsed* group, whose members render no rows at all: the header
    /// has to anchor the drop before the group's block, not after it.
    func testDragAboveACollapsedGroupLandsBeforeIt() {
        let store = seededStore()
        store.setGroup("Work", for: "a")
        store.setGroup("Work", for: "b")
        // Rendered with "Work" folded shut: [Work], then c.
        let rows: [SidebarItem] = [
            .group(name: "Work", count: 2, needsAttention: false, firstRootID: "a"),
            .workspace(store.workspaces[2])
        ]

        // Drag "c" (row 1) to the very top, above the folded group.
        guard let move = SidebarDrop.resolve(rows: rows, from: IndexSet(integer: 1), to: 0) else {
            return XCTFail("the drop should resolve to a move")
        }
        store.moveRoots(ids: move.ids, before: move.before, group: move.group)

        XCTAssertNil(store.workspaces.first { $0.id == "c" }?.group)
        XCTAssertEqual(WorkspaceGrouping.displayOrder(roots: store.rootWorkspaces).map(\.id),
                       ["c", "a", "b"])
    }

    /// An unparseable config disables the group mutations like every other one — the file must not be
    /// clobbered, and a silent in-memory-only change would diverge from disk.
    func testGroupMutationsAreNoOpsWhileConfigIsUnparseable() throws {
        try writeConfig("{ this is not json")
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertFalse(store.canMutate)

        store.setGroup("Work", for: "a")
        store.moveRoots(ids: ["a"], before: nil, group: "Work")

        XCTAssertTrue(store.workspaces.isEmpty)
    }
}
