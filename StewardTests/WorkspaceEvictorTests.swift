import AppKit
import XCTest
@testable import Steward

/// Tests `WorkspaceEvictor.evictPersistedState` — the per-workspace cleanup the sidebar's delete-row
/// path delegates to (#53). `SplitView.evictPersistedLayout` is covered in its own depth by
/// `SplitViewPersistenceTests`; these tests instead assert the *seam* drives all three evictions
/// (terminal session, files session, split-layout keys) so a regression that dropped or reordered one
/// of them is caught — the gap left when the call was an inline one-liner inside the private
/// `deleteWorkspaces`. Throwaway managers and a throwaway `UserDefaults` suite keep it off the real
/// singletons and the user's defaults.
@MainActor
final class WorkspaceEvictorTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suiteName = "steward.tests.workspace-evictor"

    override func setUp() {
        super.setUp()
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        super.tearDown()
    }

    /// A workspace whose path doesn't exist, so the terminal controllers take their `startupError`
    /// branch and never spawn a real shell or `claude` (the same trick `TerminalSessionManagerTests`
    /// uses to exercise session lifecycle without side effects).
    private func makeWorkspace(id: String) -> Workspace {
        Workspace(id: id, name: id, path: "/steward-tests/does-not-exist/\(id)")
    }

    /// Run the seam against the test `defaults`, defaulting any collaborator a given test doesn't
    /// assert on to a fresh throwaway — so each test passes only the manager whose eviction it checks.
    private func evict(
        _ id: Workspace.ID,
        terminals: TerminalSessionManager = TerminalSessionManager(),
        files: WorkspaceFilesManager? = nil
    ) {
        WorkspaceEvictor.evictPersistedState(
            for: id,
            terminals: terminals,
            files: files ?? WorkspaceFilesManager(defaults: defaults),
            defaults: defaults
        )
    }

    /// A live split for `id` must be *detached* by the eviction, or the detail view's teardown — which
    /// runs after the delete — would write its frames and its remembered Activity height (f-251) back
    /// under a workspace that no longer exists.
    func testEvictionDetachesTheWorkspacesLiveSplits() {
        let name = SplitView.activityAutosaveName(for: "gone")
        let controller = SplitViewController()
        controller.view.frame = NSRect(x: 0, y: 0, width: 400, height: 400)
        for _ in 0..<2 {
            let child = NSViewController()
            child.view = NSView()
            controller.addSplitViewItem(NSSplitViewItem(viewController: child))
        }
        controller.splitView.autosaveName = name
        controller.view.layoutSubtreeIfNeeded() // registers it as live
        // A real autosave name writes to `UserDefaults.standard`, which the eviction under test only
        // reaches through the throwaway suite — so on a *regressed* run, the one this test exists to
        // catch, the frames would be left in the real app domain. Clean up by construction.
        addTeardownBlock { @MainActor in
            controller.splitView.autosaveName = nil
            UserDefaults.standard.removeObject(forKey: SplitView.autosaveFramesKey(for: name))
        }
        XCTAssertNotNil(SplitViewController.liveController(forAutosaveName: name))

        evict("gone")

        XCTAssertNil(controller.splitView.autosaveName)
    }

    /// Seed every split-layout key a live workspace accumulates — an autosave frame blob and a
    /// current-count seed flag for each of its splits — mirroring `SplitViewPersistenceTests`.
    private func seedSplitLayout(for id: Workspace.ID) {
        for name in SplitView.persistedAutosaveNames(for: id) {
            defaults.set(Data([1, 2, 3]), forKey: SplitView.autosaveFramesKey(for: name))
            defaults.set(true, forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2")
        }
    }

    private func assertSplitLayoutEvicted(for id: Workspace.ID) {
        for name in SplitView.persistedAutosaveNames(for: id) {
            XCTAssertNil(defaults.object(forKey: SplitView.autosaveFramesKey(for: name)),
                         "autosave frames for \(name) should be removed")
            XCTAssertNil(defaults.object(forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2"),
                         "seed flag for \(name) should be removed")
        }
    }

    private func assertSplitLayoutSurvives(for id: Workspace.ID) {
        for name in SplitView.persistedAutosaveNames(for: id) {
            XCTAssertNotNil(defaults.object(forKey: SplitView.autosaveFramesKey(for: name)),
                            "autosave frames for \(name) must survive")
            XCTAssertNotNil(defaults.object(forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2"),
                            "seed flag for \(name) must survive")
        }
    }

    /// The seam tears down the workspace's live terminal session, so its detached child processes are
    /// reclaimed rather than orphaned in the manager once the row disappears.
    func testEvictsTerminalSession() {
        let terminals = TerminalSessionManager()
        _ = terminals.session(for: makeWorkspace(id: "a"))
        XCTAssertTrue(terminals.openWorkspaceIDs.contains("a"))

        evict("a", terminals: terminals)

        XCTAssertFalse(terminals.openWorkspaceIDs.contains("a"))
        XCTAssertFalse(terminals.hasSession(for: "a"))
    }

    /// The seam drops the workspace's files session and its persisted open files (#38), so a later
    /// workspace reusing the id can't inherit the deleted one's tabs.
    func testEvictsFilesSessionAndPersistedOpenFiles() {
        defaults.set(Data([9]), forKey: WorkspaceFilesSession.defaultsKey(for: "a"))

        evict("a", files: WorkspaceFilesManager(defaults: defaults))

        XCTAssertNil(defaults.object(forKey: WorkspaceFilesSession.defaultsKey(for: "a")),
                     "the files manager must drop the persisted open-files key on eviction")
    }

    /// The seam reclaims the workspace's persisted split-layout keys (the #30 cleanup) — the call the
    /// delete path previously made inline and left unasserted (the #53 gap).
    func testEvictsSplitLayoutKeys() {
        seedSplitLayout(for: "a")

        evict("a")

        assertSplitLayoutEvicted(for: "a")
    }

    /// One pass evicts all three kinds of state together: terminal session, files session, and
    /// split-layout keys. Guards against a future edit dropping or short-circuiting one branch — the
    /// whole point of routing the delete path through a single asserted seam.
    func testEvictsEverythingInOnePass() {
        let terminals = TerminalSessionManager()
        let files = WorkspaceFilesManager(defaults: defaults)
        _ = terminals.session(for: makeWorkspace(id: "a"))
        defaults.set(Data([9]), forKey: WorkspaceFilesSession.defaultsKey(for: "a"))
        seedSplitLayout(for: "a")

        evict("a", terminals: terminals, files: files)

        XCTAssertFalse(terminals.hasSession(for: "a"), "terminal session evicted")
        XCTAssertNil(defaults.object(forKey: WorkspaceFilesSession.defaultsKey(for: "a")), "open files evicted")
        assertSplitLayoutEvicted(for: "a")
    }

    // MARK: - confirmAndEvict (f-82, f-172)

    /// A throwaway summary for the confirmAndEvict tests, which inject their own `confirm` and so never
    /// exercise the wording — the value is irrelevant, only that it's threaded through.
    private let summary = WorkspaceDeletionGuard.DeletionSummary(rootNames: ["root"], worktreeCount: 1)

    /// A workspace with a real file so an editable buffer can be opened and dirtied — the scoped
    /// dirty-document set `confirmAndEvict` hands the prompt.
    private func makeWorkspaceWithDirtyBuffer(
        id: String, in files: WorkspaceFilesManager
    ) async throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-evictor-\(id)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("file.txt")
        try "v1".write(to: url, atomically: true, encoding: .utf8)
        let doc = files.session(for: id).documents.document(for: url)
        await doc.settle()   // the read is off-main (#25) — settle before editing so it goes dirty
        doc.text = "edited"
        XCTAssertTrue(doc.isDirty)
        return url
    }

    /// When the prompt cancels, nothing is evicted and `false` is returned — the fix for f-82: a Cancel
    /// on the unsaved-changes alert leaves the actual dirty buffer (and the whole session) intact so no
    /// edit is lost. Driven end-to-end with a real dirty buffer, since preserving that edit is the whole
    /// point of the guard.
    func testConfirmAndEvictAbortLeavesEverythingIntact() async throws {
        let terminals = TerminalSessionManager()
        let files = WorkspaceFilesManager(defaults: defaults)
        _ = terminals.session(for: makeWorkspace(id: "a"))
        let fileURL = try await makeWorkspaceWithDirtyBuffer(id: "a", in: files)
        seedSplitLayout(for: "a")

        let proceed = WorkspaceEvictor.confirmAndEvict(
            ids: ["a"], summary: summary, terminals: terminals, files: files, defaults: defaults,
            confirm: { _, _ in false })

        XCTAssertFalse(proceed, "a cancelled prompt must report the delete should not proceed")
        XCTAssertTrue(terminals.hasSession(for: "a"), "terminal session survives an aborted delete")
        XCTAssertTrue(files.hasSession(for: "a"), "files session survives an aborted delete")
        XCTAssertTrue(files.session(for: "a").documents.document(for: fileURL).isDirty,
                      "the unsaved edit is preserved — the guard's core promise")
        assertSplitLayoutSurvives(for: "a")
    }

    /// When the prompt proceeds, every workspace in the set is evicted and `true` is returned — the
    /// guard gates the eviction but doesn't otherwise change the delete's effect.
    func testConfirmAndEvictProceedEvictsWholeSet() {
        let terminals = TerminalSessionManager()
        let files = WorkspaceFilesManager(defaults: defaults)
        _ = terminals.session(for: makeWorkspace(id: "root"))
        _ = terminals.session(for: makeWorkspace(id: "child"))
        defaults.set(Data([9]), forKey: WorkspaceFilesSession.defaultsKey(for: "root"))
        defaults.set(Data([9]), forKey: WorkspaceFilesSession.defaultsKey(for: "child"))

        let proceed = WorkspaceEvictor.confirmAndEvict(
            ids: ["root", "child"], summary: summary, terminals: terminals, files: files, defaults: defaults,
            confirm: { _, _ in true })

        XCTAssertTrue(proceed)
        XCTAssertFalse(terminals.hasSession(for: "root"), "root terminal session evicted")
        XCTAssertFalse(terminals.hasSession(for: "child"), "child terminal session evicted")
        XCTAssertNil(defaults.object(forKey: WorkspaceFilesSession.defaultsKey(for: "root")))
        XCTAssertNil(defaults.object(forKey: WorkspaceFilesSession.defaultsKey(for: "child")))
    }

    /// The prompt is handed exactly the dirty buffers of the workspaces being evicted — scoped to the
    /// set, so a dirty buffer in a workspace *outside* the delete is never surfaced (or lost).
    func testConfirmAndEvictScopesDirtyDocumentsToTheSet() async throws {
        let files = WorkspaceFilesManager(defaults: defaults)
        let goneURL = try await makeWorkspaceWithDirtyBuffer(id: "gone", in: files)
        _ = try await makeWorkspaceWithDirtyBuffer(id: "keep", in: files)   // dirty, but not in the set

        var presented: [URL]?
        let proceed = WorkspaceEvictor.confirmAndEvict(
            ids: ["gone"], summary: summary, terminals: TerminalSessionManager(), files: files,
            defaults: defaults,
            confirm: { docs, _ in presented = docs.map(\.url); return true })

        XCTAssertTrue(proceed)
        XCTAssertEqual(presented, [goneURL], "only the deleted subtree's dirty buffer is offered to the prompt")
        XCTAssertFalse(files.hasSession(for: "gone"), "the deleted workspace's session is evicted")
        XCTAssertTrue(files.hasSession(for: "keep"), "a sibling outside the delete is untouched")
    }

    /// The seam threads the delete's summary straight to the prompt (f-172), so the clean-removal alert
    /// can name the workspace and its worktree count.
    func testConfirmAndEvictPassesSummaryToConfirm() {
        let expected = WorkspaceDeletionGuard.DeletionSummary(rootNames: ["Repo"], worktreeCount: 2)
        var received: WorkspaceDeletionGuard.DeletionSummary?

        let proceed = WorkspaceEvictor.confirmAndEvict(
            ids: ["root"], summary: expected, terminals: TerminalSessionManager(),
            files: WorkspaceFilesManager(defaults: defaults), defaults: defaults,
            confirm: { _, summary in received = summary; return true })

        XCTAssertTrue(proceed)
        XCTAssertEqual(received, expected)
    }

    /// Eviction is scoped to the named workspace — a sibling's state of every kind survives, so
    /// deleting one row never disturbs another's terminal session, open files, or split layout.
    func testEvictionIsScopedToTheNamedWorkspace() {
        let terminals = TerminalSessionManager()
        let files = WorkspaceFilesManager(defaults: defaults)
        _ = terminals.session(for: makeWorkspace(id: "keep"))
        defaults.set(Data([9]), forKey: WorkspaceFilesSession.defaultsKey(for: "keep"))
        seedSplitLayout(for: "keep")

        evict("gone", terminals: terminals, files: files)

        XCTAssertTrue(terminals.hasSession(for: "keep"), "sibling terminal session survives")
        XCTAssertNotNil(defaults.object(forKey: WorkspaceFilesSession.defaultsKey(for: "keep")),
                        "sibling open files survive")
        assertSplitLayoutSurvives(for: "keep")
    }

    // MARK: - confirmDeletingArchivedWorktree (f-108)

    /// The auto-purge (`force: true`) disposes of week-old archives deliberately and must never prompt —
    /// even when the worktree still holds an unsaved buffer. It proceeds without consulting the prompt.
    func testConfirmDeletingArchivedWorktreeForceNeverPrompts() async throws {
        let files = WorkspaceFilesManager(defaults: defaults)
        _ = try await makeWorkspaceWithDirtyBuffer(id: "wt", in: files)

        let proceed = WorkspaceEvictor.confirmDeletingArchivedWorktree(
            id: "wt", force: true, files: files,
            confirm: { _ in XCTFail("the auto-purge must not prompt"); return false })

        XCTAssertTrue(proceed, "a forced purge always proceeds")
    }

    /// The interactive Delete (`force: false`) confirms; a proceed answer returns true.
    func testConfirmDeletingArchivedWorktreeProceedsWhenConfirmed() async throws {
        let files = WorkspaceFilesManager(defaults: defaults)
        _ = try await makeWorkspaceWithDirtyBuffer(id: "wt", in: files)

        let proceed = WorkspaceEvictor.confirmDeletingArchivedWorktree(
            id: "wt", force: false, files: files, confirm: { _ in true })

        XCTAssertTrue(proceed)
    }

    /// A cancelled prompt aborts the interactive Delete, so the caller leaves the worktree in place and
    /// its unsaved buffer survives, still dirty — the whole point of the guard.
    func testConfirmDeletingArchivedWorktreeAbortsWhenCancelled() async throws {
        let files = WorkspaceFilesManager(defaults: defaults)
        let fileURL = try await makeWorkspaceWithDirtyBuffer(id: "wt", in: files)

        let proceed = WorkspaceEvictor.confirmDeletingArchivedWorktree(
            id: "wt", force: false, files: files, confirm: { _ in false })

        XCTAssertFalse(proceed, "a cancelled prompt must report the delete should not proceed")
        XCTAssertTrue(files.session(for: "wt").documents.document(for: fileURL).isDirty,
                      "the unsaved edit is preserved on cancel")
    }

    /// The prompt is handed exactly this worktree's dirty buffers — a dirty buffer in another workspace
    /// is never surfaced, so an unrelated workspace's edits aren't dragged into this delete.
    func testConfirmDeletingArchivedWorktreeScopesDirtyDocumentsToTheWorktree() async throws {
        let files = WorkspaceFilesManager(defaults: defaults)
        let targetURL = try await makeWorkspaceWithDirtyBuffer(id: "wt", in: files)
        _ = try await makeWorkspaceWithDirtyBuffer(id: "other", in: files)   // dirty, but not this worktree

        var presented: [URL]?
        let proceed = WorkspaceEvictor.confirmDeletingArchivedWorktree(
            id: "wt", force: false, files: files,
            confirm: { docs in presented = docs.map(\.url); return true })

        XCTAssertTrue(proceed)
        XCTAssertEqual(presented, [targetURL], "only this worktree's dirty buffer is offered to the prompt")
    }
}
