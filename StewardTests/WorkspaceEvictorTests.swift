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
        Workspace(id: id, name: id, path: "/steward-tests/does-not-exist/\(id)", type: .code)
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
}
