import XCTest
@testable import Steward

/// Unit tests for `ActiveWorkspaceRestore` — the remembered set of active workspaces and the staggered
/// loop that re-spawns them at launch (f-257). The persistence tests run against a dedicated
/// `UserDefaults` suite, cleared around each test, so nothing touches the user's real defaults; the
/// loop tests inject a stub spawn and a zero stagger, so no pty is ever started.
@MainActor
final class ActiveWorkspaceRestoreTests: XCTestCase {
    private let suiteName = "steward.tests.active-workspaces"
    private var defaults: UserDefaults!

    override func setUp() {
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
        // The test host is a real app instance, so its sidebar has already claimed this process's
        // restore; drop that claim so the rule below is exercised from a known state.
        ActiveWorkspaceRestore.releaseClaim()
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
    }

    private func workspace(_ id: String, archivedAt: Date? = nil) -> Workspace {
        Workspace(id: id, name: id, path: "~/\(id)", archivedAt: archivedAt)
    }

    // MARK: - What is remembered

    /// The round trip the feature rests on: what was active at quit is what comes back — in the
    /// config's order, not the saved set's arbitrary one, so the restore walks the sidebar top-down.
    func testRestorableIDsFollowConfigOrder() {
        ActiveWorkspaceRestore.save(["c", "a"], to: defaults)
        let ids = ActiveWorkspaceRestore.restorableIDs(
            from: defaults, in: [workspace("a"), workspace("b"), workspace("c")])
        XCTAssertEqual(ids, ["a", "c"])
    }

    /// A workspace deleted (or hand-removed from the config) since the last run is skipped rather than
    /// resurrecting anything.
    func testUnknownIDsAreSkipped() {
        ActiveWorkspaceRestore.save(["gone", "a"], to: defaults)
        XCTAssertEqual(
            ActiveWorkspaceRestore.restorableIDs(from: defaults, in: [workspace("a")]), ["a"])
    }

    /// Nothing saved (a first run) restores nothing.
    func testNothingSavedRestoresNothing() {
        XCTAssertTrue(
            ActiveWorkspaceRestore.restorableIDs(from: defaults, in: [workspace("a")]).isEmpty)
    }

    /// Persistence disabled (nil defaults, the UI-testing case) neither reads nor writes.
    func testDisabledPersistenceIsInert() {
        ActiveWorkspaceRestore.save(["a"], to: nil)
        XCTAssertTrue(ActiveWorkspaceRestore.restorableIDs(from: nil, in: [workspace("a")]).isEmpty)
    }

    // MARK: - Claiming the restore

    /// The whole claim rule in one test, deliberately: the flags are process-wide, so splitting this
    /// across cases would make them depend on execution order. A process gets one restore — a second
    /// window's claim is refused and must not disturb the one in flight — and persistence is suspended
    /// for exactly its span, since a save landing mid-loop would write the handful running so far as if
    /// it were the whole set.
    func testRestoreIsClaimedOnceAndSuspendsPersistenceForItsSpan() {
        XCTAssertFalse(ActiveWorkspaceRestore.isRestoring)
        XCTAssertTrue(ActiveWorkspaceRestore.beginRestore())
        XCTAssertTrue(ActiveWorkspaceRestore.isRestoring)

        XCTAssertFalse(ActiveWorkspaceRestore.beginRestore())
        XCTAssertTrue(ActiveWorkspaceRestore.isRestoring)

        ActiveWorkspaceRestore.endRestore()
        XCTAssertFalse(ActiveWorkspaceRestore.isRestoring)
        XCTAssertFalse(ActiveWorkspaceRestore.beginRestore())
    }

    /// A run that opened no session at all reports nothing rather than writing an empty set. The case
    /// that matters: a `workspaces.json` with a typo loads as an empty list, so nothing restores and
    /// nothing opens — and a blind write would erase the remembered workspaces on top of the typo.
    func testARunWithNoSessionsLeavesTheRememberedSetAlone() {
        ActiveWorkspaceRestore.save(["a"], to: defaults)
        ActiveWorkspaceRestore.record(running: [], opened: [], to: defaults)
        XCTAssertEqual(
            ActiveWorkspaceRestore.restorableIDs(from: defaults, in: [workspace("a")]), ["a"])
    }

    /// Once a session has been opened the app does have something to say, including that nothing is
    /// running any more — a workspace stopped by hand must not come back next launch.
    func testARunWithSessionsRecordsAnEmptySet() {
        ActiveWorkspaceRestore.save(["a"], to: defaults)
        ActiveWorkspaceRestore.record(running: [], opened: ["a"], to: defaults)
        XCTAssertTrue(
            ActiveWorkspaceRestore.restorableIDs(from: defaults, in: [workspace("a")]).isEmpty)
    }

    // MARK: - The spawn loop

    /// Every remembered workspace is spawned, once, in the given order.
    func testRestoreSpawnsEachWorkspaceInOrder() async {
        let all = [workspace("a"), workspace("b")]
        var spawned: [Workspace.ID] = []
        await ActiveWorkspaceRestore.restore(
            ids: ["a", "b"], workspaces: { all }, stagger: .zero) { spawned.append($0.id) }
        XCTAssertEqual(spawned, ["a", "b"])
    }

    /// The stagger paces *spawns*, not iterations: an id that is gone by its turn must not cost a slot,
    /// and nothing may be waited on before the first spawn. Timed with a real (small) stagger, since a
    /// zero one cannot tell the two loops apart.
    func testStaggerPacesSpawnsRatherThanIterations() async {
        let live = [workspace("a"), workspace("c")]
        let stagger = Duration.milliseconds(300)
        let started = ContinuousClock.now
        await ActiveWorkspaceRestore.restore(
            ids: ["a", "b", "c"], workspaces: { live }, stagger: stagger) { _ in }
        // Three ids, two spawns, one gap: an "always sleep" loop would take two.
        let elapsed = ContinuousClock.now - started
        XCTAssertGreaterThanOrEqual(elapsed, stagger)
        XCTAssertLessThan(elapsed, stagger * 2)
    }

    /// The staleness guard: the loop spans seconds, so a workspace deleted while it is walking must not
    /// be spawned from the captured list — that would leave a `claude` and a shell running for a row
    /// that no longer exists, with no UI left to stop them.
    func testRestoreSkipsAWorkspaceDeletedMidLoop() async {
        var live = [workspace("a"), workspace("b")]
        var spawned: [Workspace.ID] = []
        await ActiveWorkspaceRestore.restore(
            ids: ["a", "b"], workspaces: { live }, stagger: .zero
        ) { workspace in
            spawned.append(workspace.id)
            live.removeAll { $0.id == "b" }
        }
        XCTAssertEqual(spawned, ["a"])
    }

    /// An archived worktree is never spawned: archiving tears its session down deliberately.
    func testRestoreSkipsArchivedWorktrees() async {
        let all = [workspace("a", archivedAt: Date()), workspace("b")]
        var spawned: [Workspace.ID] = []
        await ActiveWorkspaceRestore.restore(
            ids: ["a", "b"], workspaces: { all }, stagger: .zero) { spawned.append($0.id) }
        XCTAssertEqual(spawned, ["b"])
    }

    /// The live lookup also means a workspace edited mid-restore spawns with its *current* value — a
    /// changed remote command rebuilds the session, so spawning the captured one would use the old
    /// prefix.
    func testRestoreSpawnsTheCurrentWorkspaceValue() async {
        var live = [workspace("a"), workspace("b")]
        var spawnedCommands: [String?] = []
        await ActiveWorkspaceRestore.restore(
            ids: ["a", "b"], workspaces: { live }, stagger: .zero
        ) { workspace in
            spawnedCommands.append(workspace.remoteCommand)
            live[1].remoteCommand = "orb -m dev-vm"
        }
        XCTAssertEqual(spawnedCommands, [nil, "orb -m dev-vm"])
    }
}
