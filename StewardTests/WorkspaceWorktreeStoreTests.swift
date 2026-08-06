import XCTest
@testable import Steward

/// Unit tests for the worktree side of `WorkspaceStore` (#55): the parent/child grouping, the
/// worktree add/remove mutations, root reordering that keeps children grouped, and the `parentID`
/// round-trip (including backward compatibility with configs that predate the field). Each test
/// points the store at a throwaway file so nothing touches the real `~/.config/steward`.
@MainActor
final class WorkspaceWorktreeStoreTests: XCTestCase {
    private var tempDir: URL!
    private var configURL: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-worktree-store-\(UUID().uuidString)", isDirectory: true)
        configURL = tempDir.appendingPathComponent("workspaces.json")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func writeConfig(_ contents: String) throws {
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        try contents.write(to: configURL, atomically: true, encoding: .utf8)
    }

    private func worktree(id: String, of parentID: String) -> Workspace {
        Workspace(id: id, name: id, path: "~/wt/\(id)", parentID: parentID)
    }

    // MARK: - Grouping

    /// `rootWorkspaces` is the parent-less workspaces; `worktrees(of:)` is the children of a parent.
    func testRootsAndWorktreesPartitionTheList() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.add(Workspace(id: "other", name: "Other", path: "~/other"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))

        XCTAssertEqual(store.rootWorkspaces.map(\.id), ["repo", "other"])
        XCTAssertEqual(store.worktrees(of: "repo").map(\.id), ["wt1", "wt2"])
        XCTAssertEqual(store.worktrees(of: "other").map(\.id), [])
    }

    /// A worktree whose parent doesn't exist (a hand-edited orphan) surfaces as a root rather than
    /// vanishing from the sidebar.
    func testOrphanWorktreeShowsAsRoot() throws {
        try writeConfig("""
        { "workspaces": [
            { "id": "child", "name": "Child", "path": "~/child", "parentID": "ghost" }
        ] }
        """)
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertEqual(store.rootWorkspaces.map(\.id), ["child"])
    }

    /// A workspace that points at itself (`parentID == id`, a hand-edit) surfaces as a root and is
    /// not pulled in as its own child — so it appears exactly once and never vanishes.
    func testSelfReferencingWorkspaceShowsAsRootOnce() throws {
        try writeConfig("""
        { "workspaces": [
            { "id": "loop", "name": "Loop", "path": "~/loop", "parentID": "loop" }
        ] }
        """)
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertEqual(store.rootWorkspaces.map(\.id), ["loop"])
        XCTAssertEqual(store.worktrees(of: "loop").map(\.id), [], "self-ref must not be its own child")
    }

    /// A two-node cycle (a↔b, neither top-level) surfaces both as roots rather than hiding them —
    /// only a genuine top-level workspace (nil parentID) is a valid worktree parent.
    func testCycleSurfacesBothAsRoots() throws {
        try writeConfig("""
        { "workspaces": [
            { "id": "a", "name": "A", "path": "~/a", "parentID": "b" },
            { "id": "b", "name": "B", "path": "~/b", "parentID": "a" }
        ] }
        """)
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertEqual(Set(store.rootWorkspaces.map(\.id)), ["a", "b"])
        XCTAssertEqual(store.worktrees(of: "a").map(\.id), [])
        XCTAssertEqual(store.worktrees(of: "b").map(\.id), [])
    }

    // MARK: - isWorktree (#78)

    /// `isWorktree` is true only for a genuine child of a top-level workspace; a root is not a
    /// worktree. This is what gates the issues/PR pane (shown on the main worktree only).
    func testIsWorktreeClassifiesRootsAndChildren() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        XCTAssertFalse(store.isWorktree(store.workspaces.first { $0.id == "repo" }!))
        XCTAssertTrue(store.isWorktree(store.workspaces.first { $0.id == "wt" }!))
    }

    /// A workspace with a dangling/cyclic `parentID` surfaces as a root (see `rootWorkspaces`), so
    /// `isWorktree` reports false for it — it keeps the issues/PR pane rather than losing it to a
    /// hand-edited orphan reference.
    func testIsWorktreeFalseForOrphanAndCycle() throws {
        try writeConfig("""
        { "workspaces": [
            { "id": "child", "name": "Child", "path": "~/child", "parentID": "ghost" },
            { "id": "a", "name": "A", "path": "~/a", "parentID": "b" },
            { "id": "b", "name": "B", "path": "~/b", "parentID": "a" }
        ] }
        """)
        let store = WorkspaceStore(configURL: configURL)

        for id in ["child", "a", "b"] {
            XCTAssertFalse(store.isWorktree(store.workspaces.first { $0.id == id }!),
                           "\(id) is surfaced as a root, so it is not a worktree")
        }
    }

    // MARK: - Add

    /// A new worktree is inserted right after its parent's existing block, keeping the flat array
    /// grouped (parent immediately followed by its worktrees) rather than appended at the end.
    func testAddWorktreeGroupsAfterParent() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "A", path: "~/a"))
        store.add(Workspace(id: "b", name: "B", path: "~/b"))
        store.addWorktree(worktree(id: "a1", of: "a"))
        store.addWorktree(worktree(id: "a2", of: "a"))

        // a, a1, a2 grouped; b after the whole block.
        XCTAssertEqual(store.workspaces.map(\.id), ["a", "a1", "a2", "b"])
    }

    /// A worktree with an unknown parent id is not added (no dangling child created by the app).
    func testAddWorktreeIgnoresUnknownParent() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "A", path: "~/a"))

        store.addWorktree(worktree(id: "x", of: "nope"))

        XCTAssertEqual(store.workspaces.map(\.id), ["a"])
    }

    /// Adding a worktree persists — a fresh store reading the same file sees it, `parentID` intact.
    func testAddWorktreePersists() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        let reloaded = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(reloaded.worktrees(of: "repo").map(\.id), ["wt"])
        XCTAssertEqual(reloaded.workspaces.first(where: { $0.id == "wt" })?.parentID, "repo")
    }

    // MARK: - Remove

    /// `remove(ids:)` drops exactly the listed workspaces and persists.
    func testRemoveByIdsRemovesAndPersists() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))

        store.remove(ids: ["wt1"])

        XCTAssertEqual(store.workspaces.map(\.id), ["repo", "wt2"])
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["repo", "wt2"])
    }

    /// Cascading a parent delete (parent id + its worktree ids, as the sidebar builds it) removes the
    /// whole block.
    func testRemoveByIdsCascadesParentAndChildren() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.add(Workspace(id: "other", name: "Other", path: "~/other"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))

        store.remove(ids: ["repo", "wt1", "wt2"])

        XCTAssertEqual(store.workspaces.map(\.id), ["other"])
    }

    // MARK: - Move roots

    /// Reordering roots keeps each root's worktrees grouped beneath it. Moving the second root to the
    /// front carries its (empty) child set, and the first root keeps its children.
    func testMoveRootsKeepsWorktreesGrouped() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "A", path: "~/a"))
        store.add(Workspace(id: "b", name: "B", path: "~/b"))
        store.addWorktree(worktree(id: "a1", of: "a"))

        // roots are [a, b]; move b (index 1) to the front.
        store.moveRoots(fromOffsets: IndexSet(integer: 1), toOffset: 0)

        XCTAssertEqual(store.workspaces.map(\.id), ["b", "a", "a1"])
        XCTAssertEqual(store.rootWorkspaces.map(\.id), ["b", "a"])
        XCTAssertEqual(store.worktrees(of: "a").map(\.id), ["a1"])
    }

    /// `moveRoots` persists the regrouped order.
    func testMoveRootsPersists() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "A", path: "~/a"))
        store.add(Workspace(id: "b", name: "B", path: "~/b"))
        store.addWorktree(worktree(id: "a1", of: "a"))
        store.moveRoots(fromOffsets: IndexSet(integer: 1), toOffset: 0)

        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["b", "a", "a1"])
    }

    /// `moveRoots` never drops a workspace the one-level regroup wouldn't place — e.g. a hand-edited
    /// grandchild (a child of a worktree). Such a workspace surfaces as its own root, so it's carried
    /// through the reorder rather than lost. Proven by asserting the full id set is preserved.
    func testMoveRootsPreservesDeeperNesting() throws {
        // a (top) → a1 (worktree of a) → deep (child of a1). `deep` isn't a child of a top-level
        // workspace, so it's a root in its own right and must survive the reorder.
        try writeConfig("""
        { "workspaces": [
            { "id": "a", "name": "A", "path": "~/a" },
            { "id": "a1", "name": "A1", "path": "~/a1", "parentID": "a" },
            { "id": "deep", "name": "Deep", "path": "~/deep", "parentID": "a1" },
            { "id": "b", "name": "B", "path": "~/b" }
        ] }
        """)
        let store = WorkspaceStore(configURL: configURL)
        let before = Set(store.workspaces.map(\.id))

        // Move the last root to the front; the exact order isn't the point — losslessness is.
        let rootCount = store.rootWorkspaces.count
        store.moveRoots(fromOffsets: IndexSet(integer: rootCount - 1), toOffset: 0)

        XCTAssertEqual(Set(store.workspaces.map(\.id)), before, "no workspace may be dropped")
        XCTAssertEqual(store.worktrees(of: "a").map(\.id), ["a1"])
    }

    // MARK: - Archive (#89)

    /// Archiving a worktree stamps `archivedAt`, drops it from `worktrees(of:)` (leaves the sidebar),
    /// and surfaces it in `archivedWorktrees` — while it still lives in `workspaces` so unarchive can
    /// restore it. Persists across a reload.
    func testArchiveHidesFromSidebarAndListsInArchive() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))

        store.archive(id: "wt1", at: Date(timeIntervalSince1970: 1000))

        XCTAssertEqual(store.worktrees(of: "repo").map(\.id), ["wt2"], "archived worktree leaves sidebar")
        XCTAssertEqual(store.archivedWorktrees.map(\.id), ["wt1"])
        XCTAssertTrue(store.workspaces.contains { $0.id == "wt1" }, "still in the flat list for restore")

        let reloaded = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(reloaded.archivedWorktrees.map(\.id), ["wt1"], "archive persists")
        XCTAssertEqual(reloaded.worktrees(of: "repo").map(\.id), ["wt2"])
    }

    /// Unarchiving clears `archivedAt`, returning the worktree to the sidebar and out of the archive.
    func testUnarchiveRestoresToSidebar() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))
        store.archive(id: "wt")

        store.unarchive(id: "wt")

        XCTAssertEqual(store.archivedWorktrees.map(\.id), [])
        XCTAssertEqual(store.worktrees(of: "repo").map(\.id), ["wt"])
        XCTAssertNil(store.workspaces.first { $0.id == "wt" }?.archivedAt)
    }

    /// Archiving an already-archived worktree is a no-op — the original `archivedAt` (the retention
    /// clock) isn't reset by a second archive.
    func testArchiveIsIdempotentAndKeepsOriginalTimestamp() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))
        let first = Date(timeIntervalSince1970: 1000)
        store.archive(id: "wt", at: first)

        store.archive(id: "wt", at: Date(timeIntervalSince1970: 9999))

        XCTAssertEqual(store.workspaces.first { $0.id == "wt" }?.archivedAt, first)
    }

    /// `archivedWorktrees` is ordered by `archivedAt` descending — most recently archived first —
    /// regardless of the order the worktrees were added or archived in (#67).
    func testArchivedWorktreesSortedByArchivedAtDescending() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))
        store.addWorktree(worktree(id: "wt3", of: "repo"))

        // Archive out of chronological order to prove the sort, not insertion order, decides.
        store.archive(id: "wt1", at: Date(timeIntervalSince1970: 2000))
        store.archive(id: "wt2", at: Date(timeIntervalSince1970: 1000))
        store.archive(id: "wt3", at: Date(timeIntervalSince1970: 3000))

        XCTAssertEqual(store.archivedWorktrees.map(\.id), ["wt3", "wt1", "wt2"])

        let reloaded = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(
            reloaded.archivedWorktrees.map(\.id), ["wt3", "wt1", "wt2"],
            "order survives a reload")
    }

    /// Worktrees archived at the exact same instant keep their insertion order — the sort is stable,
    /// so equal `archivedAt` never reshuffles or drops entries (#67).
    func testArchivedWorktreesTieBreakIsStableByInsertionOrder() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))
        let sameInstant = Date(timeIntervalSince1970: 1000)

        store.archive(id: "wt1", at: sameInstant)
        store.archive(id: "wt2", at: sameInstant)

        XCTAssertEqual(store.archivedWorktrees.map(\.id), ["wt1", "wt2"])
    }

    /// `expiredArchivedIDs` returns exactly the archived worktrees at or past the retention window,
    /// and never an active one. Active worktrees and archives inside the window are excluded.
    func testExpiredArchivedIDsRespectsRetentionCutoff() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "fresh", of: "repo"))
        store.addWorktree(worktree(id: "old", of: "repo"))
        store.addWorktree(worktree(id: "active", of: "repo"))

        let now = Date(timeIntervalSince1970: 1_000_000)
        store.archive(id: "fresh", at: now.addingTimeInterval(-WorkspaceStore.archiveRetention / 2))
        store.archive(id: "old", at: now.addingTimeInterval(-WorkspaceStore.archiveRetention))

        XCTAssertEqual(store.expiredArchivedIDs(now: now), ["old"])
    }

    /// A worktree exactly at the retention boundary counts as expired (`>=`), and one a moment short
    /// does not.
    func testExpiredArchivedIDsBoundary() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))
        let archivedAt = Date(timeIntervalSince1970: 0)
        store.archive(id: "wt", at: archivedAt)

        let exactly = archivedAt.addingTimeInterval(WorkspaceStore.archiveRetention)
        XCTAssertEqual(store.expiredArchivedIDs(now: exactly), ["wt"], "boundary is expired")
        XCTAssertEqual(
            store.expiredArchivedIDs(now: exactly.addingTimeInterval(-1)), [],
            "a second before the boundary is not expired")
    }

    /// `allWorktrees(of:)` includes archived children (unlike `worktrees(of:)`), so a parent delete
    /// can cascade over them and not strand an archived worktree with an unresolvable parent.
    func testAllWorktreesIncludesArchived() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "active", of: "repo"))
        store.addWorktree(worktree(id: "archived", of: "repo"))
        store.archive(id: "archived")

        XCTAssertEqual(store.worktrees(of: "repo").map(\.id), ["active"])
        XCTAssertEqual(Set(store.allWorktrees(of: "repo").map(\.id)), ["active", "archived"])
    }

    /// A saved archived worktree encodes `archivedAt`; an active one does not emit the key, keeping
    /// hand-edited configs clean and older readers working.
    func testArchivedAtEncodesOnlyWhenArchived() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        var onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertFalse(onDisk.contains("archivedAt"), "active worktree should not encode archivedAt")

        store.archive(id: "wt")
        onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertTrue(onDisk.contains("archivedAt"), "archived worktree encodes archivedAt")
    }

    // MARK: - Work status (f-199)

    /// `setWorkStatus` pins a manual status on the targeted worktree and it round-trips through a reload;
    /// a sibling worktree is untouched (no status leaks onto it).
    func testSetWorkStatusPersistsAcrossReload() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt1", of: "repo"))
        store.addWorktree(worktree(id: "wt2", of: "repo"))

        store.setWorkStatus(.waitingForCI, for: "wt1")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        XCTAssertEqual(reloaded.first { $0.id == "wt1" }?.workStatus, .waitingForCI)
        XCTAssertNil(reloaded.first { $0.id == "wt2" }?.workStatus)
    }

    /// `setWorkStatus(nil, …)` clears a previously-set status — the "Clear Status" menu action — and the
    /// cleared state persists (the key is dropped, not stored as null).
    func testClearWorkStatusRemovesIt() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))
        store.setWorkStatus(.waitingForAuthorReply, for: "wt")

        store.setWorkStatus(nil, for: "wt")

        XCTAssertNil(store.workspaces.first { $0.id == "wt" }?.workStatus)
        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertFalse(onDisk.contains("workStatus"), "cleared status drops the key")
        XCTAssertNil(WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "wt" }?.workStatus)
    }

    /// The lowercase config tokens decode to their `WorkStatus` cases, so a hand-edited config reads
    /// naturally.
    func testWorkStatusTokensDecodeFromConfig() throws {
        try writeConfig("""
        { "workspaces": [
          { "id": "repo", "name": "Repo", "path": "~/repo" },
          { "id": "a", "name": "A", "path": "~/a", "parentID": "repo",
            "workStatus": "waiting-for-author-reply" },
          { "id": "b", "name": "B", "path": "~/b", "parentID": "repo",
            "workStatus": "waiting-for-ci" },
          { "id": "c", "name": "C", "path": "~/c", "parentID": "repo",
            "workStatus": "work-on-it-later" }
        ] }
        """)

        let byID = Dictionary(
            uniqueKeysWithValues: WorkspaceStore(configURL: configURL).workspaces.map { ($0.id, $0) })
        XCTAssertEqual(byID["a"]?.workStatus, .waitingForAuthorReply)
        XCTAssertEqual(byID["b"]?.workStatus, .waitingForCI)
        XCTAssertEqual(byID["c"]?.workStatus, .workOnItLater)
        // Every case has a token covered above — a case added without extending this test is caught here.
        XCTAssertEqual(WorkStatus.allCases.count, 3)
    }

    /// A config without a `workStatus` key decodes to nil (no status) — the no-migration path for
    /// hand-written/older configs, and the key is not emitted for a worktree that never set one.
    func testAbsentWorkStatusDecodesToNilAndEncodesOnlyWhenSet() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        var onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertFalse(onDisk.contains("workStatus"), "unset worktree should not encode workStatus")
        XCTAssertNil(store.workspaces.first { $0.id == "wt" }?.workStatus)

        store.setWorkStatus(.workOnItLater, for: "wt")
        onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertTrue(onDisk.contains("workStatus"), "set worktree encodes workStatus")
    }

    /// `setWorkStatus` for an unknown id is a no-op — it neither crashes nor rewrites the file.
    func testSetWorkStatusUnknownIDIsNoOp() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        store.setWorkStatus(.waitingForCI, for: "missing")

        XCTAssertNil(WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "wt" }?.workStatus)
    }

    /// `setWorkStatus` is refused while the config is unparseable, like the other mutations: the
    /// recoverable hand-edit on disk is never clobbered.
    func testSetWorkStatusIsRefusedWhileConfigUnparseable() throws {
        try writeConfig("{ not valid json5 [")
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertFalse(store.canMutate)

        store.setWorkStatus(.waitingForCI, for: "wt")

        XCTAssertEqual(try String(contentsOf: configURL, encoding: .utf8), "{ not valid json5 [")
    }

    // MARK: - Encoding

    /// A saved top-level workspace must NOT emit `"parentID": null` — the field is absent so
    /// hand-edited configs stay clean and older readers keep working. The synthesized
    /// `encodeIfPresent` handles this; this locks it against a regression.
    func testRootWorkspaceEncodesWithoutParentIDKey() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "A", path: "~/a"))

        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertFalse(onDisk.contains("parentID"), "top-level workspace should not encode parentID")
    }

    /// A saved worktree DOES encode its `parentID`, so the nesting round-trips.
    func testWorktreeEncodesParentIDKey() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertTrue(onDisk.contains("\"parentID\""), "worktree should encode its parentID")
    }

    // MARK: - Backward compatibility

    /// A config predating `parentID` loads with every workspace a root (parentID nil) — no migration,
    /// no error.
    func testConfigWithoutParentIDLoadsAsRoots() throws {
        try writeConfig("""
        { "workspaces": [
            { "id": "a", "name": "A", "path": "~/a" },
            { "id": "b", "name": "B", "path": "~/b" }
        ] }
        """)
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertNil(store.loadError)
        XCTAssertEqual(store.rootWorkspaces.map(\.id), ["a", "b"])
        XCTAssertNil(store.workspaces[0].parentID)
    }

    /// `forWorktree` builds a child rooted at the worktree path, home-relative, linked to its parent.
    func testForWorktreeFactory() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let url = home.appendingPathComponent("code/repo-worktrees/aurora", isDirectory: true)

        let child = Workspace.forWorktree(name: "aurora", at: url, parentID: "repo")

        XCTAssertEqual(child.name, "aurora")
        XCTAssertEqual(child.path, "~/code/repo-worktrees/aurora")
        XCTAssertEqual(child.parentID, "repo")
        XCTAssertNotNil(UUID(uuidString: child.id))
        // No commands passed → stays nil so the stored config keeps no empty `commands` key (#86).
        XCTAssertNil(child.commands)
        // No gh override passed → stays nil (reads back as the default `gh`).
        XCTAssertNil(child.ghCommand)
        XCTAssertEqual(child.resolvedGhCommand, "gh")
    }

    /// `forWorktree` snapshots the parent's `ghCommand` into the new worktree: a worktree points at the
    /// same repo/remote, so an enterprise repo's worktree needs the same `gh` alias or its GitHub panes
    /// can't reach the instance. A nil parent override stays nil (defaults to `gh`).
    func testForWorktreeInheritsParentGhCommand() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let url = home.appendingPathComponent("code/repo-worktrees/aurora", isDirectory: true)

        let inherited = Workspace.forWorktree(
            name: "aurora", at: url, parentID: "repo", ghCommand: "ghe")
        XCTAssertEqual(inherited.ghCommand, "ghe")
        XCTAssertEqual(inherited.resolvedGhCommand, "ghe")

        let noOverride = Workspace.forWorktree(
            name: "aurora", at: url, parentID: "repo", ghCommand: nil)
        XCTAssertNil(noOverride.ghCommand)
    }

    /// `forWorktree` snapshots the parent's custom commands into the new worktree (#86) so it starts
    /// with the same command buttons. It's a copy, not a shared reference: editing the worktree's
    /// list must not mutate the parent's.
    func testForWorktreeInheritsParentCommands() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let url = home.appendingPathComponent("code/repo-worktrees/aurora", isDirectory: true)
        let parentCommands = [
            WorkspaceCommand(name: "build", command: "make"),
            WorkspaceCommand(name: "test", command: "make test"),
        ]

        var child = Workspace.forWorktree(
            name: "aurora", at: url, parentID: "repo", commands: parentCommands)

        XCTAssertEqual(child.commands, parentCommands)

        // The copy is independent: mutating the worktree's list leaves the source array untouched.
        child.commands?.append(WorkspaceCommand(name: "lint", command: "make lint"))
        XCTAssertEqual(parentCommands.count, 2)
    }

    // MARK: - Plain worktrees (f-189)

    /// `forPlainWorktree` builds a child that SHARES its parent's path (no `-worktrees/<name>` folder),
    /// is flagged plain, and links to its parent — the non-git parallel-session case.
    func testForPlainWorktreeFactory() {
        let child = Workspace.forPlainWorktree(
            name: "draft", parentPath: "~/notes", parentID: "notes")

        XCTAssertEqual(child.name, "draft")
        XCTAssertEqual(child.path, "~/notes", "a plain worktree shares its parent's path verbatim")
        XCTAssertEqual(child.parentID, "notes")
        XCTAssertTrue(child.isPlainWorktree)
        XCTAssertNotNil(UUID(uuidString: child.id))
        // No git repo behind it → no gh override is ever copied.
        XCTAssertNil(child.ghCommand)
        // Claude session identity for a plain worktree lives in `ClaudeSpaceStore` (a per-space sidecar
        // keyed by workspace id), not on the model — so nothing session-related is stored here (f-189).
    }

    /// `forPlainWorktree` snapshots the parent's command buttons and browser URL (it's the same project),
    /// but the copy is independent — editing the child's commands must not mutate the parent's.
    func testForPlainWorktreeInheritsCommandsAndBrowserURL() {
        let parentCommands = [WorkspaceCommand(name: "serve", command: "npm run dev")]

        var child = Workspace.forPlainWorktree(
            name: "draft", parentPath: "~/notes", parentID: "notes",
            commands: parentCommands, browserURL: "http://localhost:3000")

        XCTAssertEqual(child.commands, parentCommands)
        XCTAssertEqual(child.resolvedBrowserURL, "http://localhost:3000")

        child.commands?.append(WorkspaceCommand(name: "lint", command: "eslint ."))
        XCTAssertEqual(parentCommands.count, 1)
    }

    /// `isPlainWorktree` collapses the optional flag: nil (every git worktree, and any pre-f-189 config)
    /// reads as false, only an explicit `true` reads as plain.
    func testIsPlainWorktreeDefaultsFalse() {
        XCTAssertFalse(Workspace(id: "a", name: "A", path: "~/a").isPlainWorktree)
        XCTAssertFalse(worktree(id: "wt", of: "repo").isPlainWorktree)
        XCTAssertTrue(
            Workspace.forPlainWorktree(name: "d", parentPath: "~/a", parentID: "a").isPlainWorktree)
    }

    /// `isGitBackedWorktree` is the disk-safety seam the archive/delete paths gate their git operations
    /// on (f-189): true only for a real git worktree (child of a repo), false for a top-level workspace
    /// and for a plain worktree — so `git status` / `git worktree remove` never runs against a plain
    /// worktree's shared parent folder.
    func testIsGitBackedWorktreeGatesGitOperations() {
        // Top-level workspace — not a worktree at all.
        XCTAssertFalse(Workspace(id: "repo", name: "Repo", path: "~/repo").isGitBackedWorktree)
        // Plain worktree — shares the parent folder, no git worktree to remove.
        XCTAssertFalse(
            Workspace.forPlainWorktree(name: "d", parentPath: "~/a", parentID: "a").isGitBackedWorktree)
        // Ordinary git worktree — archive/delete may run git against it.
        XCTAssertTrue(worktree(id: "wt", of: "repo").isGitBackedWorktree)
    }

    /// `isLiveGitWorktree` is the *detection* seam (f-239): the background branch/PR/CI detectors scope
    /// themselves on it, so an archived worktree — still in the store for its retention week, but drawing
    /// no sidebar row — stops costing a `git` or `gh` fork. It has to be distinct from
    /// `isGitBackedWorktree`, which stays true while archived because that's exactly when the archive and
    /// permanent-delete paths run git against it.
    func testIsLiveGitWorktreeExcludesArchived() {
        var archived = worktree(id: "wt", of: "repo")
        archived.archivedAt = Date()

        XCTAssertFalse(archived.isLiveGitWorktree)
        XCTAssertTrue(archived.isGitBackedWorktree, "archive/delete still needs to run git against it")
        XCTAssertTrue(worktree(id: "live", of: "repo").isLiveGitWorktree)
        XCTAssertFalse(Workspace(id: "repo", name: "Repo", path: "~/repo").isLiveGitWorktree)
        XCTAssertFalse(
            Workspace.forPlainWorktree(name: "d", parentPath: "~/a", parentID: "a").isLiveGitWorktree)
    }

    /// A plain worktree round-trips through the store: it persists its `plainWorktree` flag and shared
    /// path, and reloading preserves both — while an ordinary git worktree emits no `plainWorktree` key.
    func testPlainWorktreePersistsAndReloads() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "notes", name: "Notes", path: "~/notes"))
        store.addWorktree(
            Workspace(id: "draft", name: "draft", path: "~/notes", parentID: "notes",
                      plainWorktree: true))
        store.addWorktree(worktree(id: "gitwt", of: "notes"))

        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertTrue(onDisk.contains("plainWorktree"), "plain worktree encodes its flag")

        let reloaded = WorkspaceStore(configURL: configURL)
        let draft = try XCTUnwrap(reloaded.workspaces.first { $0.id == "draft" })
        XCTAssertTrue(draft.isPlainWorktree)
        XCTAssertEqual(draft.path, "~/notes")
        let gitwt = try XCTUnwrap(reloaded.workspaces.first { $0.id == "gitwt" })
        XCTAssertFalse(gitwt.isPlainWorktree, "a git worktree stays non-plain across a reload")
    }

    /// A git worktree must NOT emit `"plainWorktree": null` — the field is absent so hand-edited configs
    /// stay clean and older readers keep working (same `encodeIfPresent` guarantee as `parentID`).
    func testGitWorktreeEncodesWithoutPlainWorktreeKey() throws {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "repo", name: "Repo", path: "~/repo"))
        store.addWorktree(worktree(id: "wt", of: "repo"))

        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertFalse(onDisk.contains("plainWorktree"), "git worktree should not encode plainWorktree")
    }
}
