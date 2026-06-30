import XCTest
@testable import Steward

/// Unit tests for `TerminalSessionManager` — the lazy-create + cache-by-id behaviour that
/// lets a workspace's terminals survive navigation (PLAN.md, "Critical design point").
///
/// Each test uses a workspace whose path does not exist, so the controllers take their
/// `startupError` branch and never spawn a real shell or `claude` — the manager's identity
/// and eviction logic is exercised without side effects. A fresh `TerminalSessionManager()`
/// (not the shared singleton) keeps the tests isolated from each other.
@MainActor
final class TerminalSessionManagerTests: XCTestCase {
    private func makeWorkspace(id: String) -> Workspace {
        Workspace(id: id, name: id, path: "/steward-tests/does-not-exist/\(id)", type: .code)
    }

    /// The same workspace id returns the *same* session instance — the caching guarantee
    /// that keeps a running session alive across switches.
    func testSessionIsCachedByWorkspaceId() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let first = manager.session(for: workspace)
        let second = manager.session(for: workspace)

        XCTAssertTrue(first === second)
        // And the same underlying controllers (hence the same terminal NSViews) come back.
        XCTAssertTrue(first.claude === second.claude)
        XCTAssertTrue(first.shell === second.shell)
    }

    /// Distinct workspaces get distinct sessions.
    func testDifferentWorkspacesGetDifferentSessions() {
        let manager = TerminalSessionManager()

        let a = manager.session(for: makeWorkspace(id: "a"))
        let b = manager.session(for: makeWorkspace(id: "b"))

        XCTAssertFalse(a === b)
    }

    /// `hasSession` only reports true after a session has actually been opened — it must not
    /// force one into existence (so a status indicator can't spawn a session as a side effect).
    func testHasSessionReflectsLazyCreation() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        XCTAssertFalse(manager.hasSession(for: workspace.id))
        _ = manager.session(for: workspace)
        XCTAssertTrue(manager.hasSession(for: workspace.id))
    }

    /// `openWorkspaceIDs` (which workspaces have a cached session) mirrors the live sessions:
    /// empty initially, gains an id when a session opens, loses it on eviction.
    func testOpenWorkspaceIDsTracksLiveSessions() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        XCTAssertTrue(manager.openWorkspaceIDs.isEmpty)

        _ = manager.session(for: workspace)
        XCTAssertEqual(manager.openWorkspaceIDs, [workspace.id])

        // Re-requesting a cached session must not duplicate or change the set.
        _ = manager.session(for: workspace)
        XCTAssertEqual(manager.openWorkspaceIDs, [workspace.id])

        manager.evict(workspace.id)
        XCTAssertTrue(manager.openWorkspaceIDs.isEmpty)
    }

    /// Eviction forgets the session; the next `session(for:)` builds a fresh one.
    func testEvictDropsSessionAndNextLookupRebuilds() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let original = manager.session(for: workspace)
        manager.evict(workspace.id)

        XCTAssertFalse(manager.hasSession(for: workspace.id))
        let rebuilt = manager.session(for: workspace)
        XCTAssertFalse(original === rebuilt)
    }

    /// The claude pane is armed with the workspace's command while the shell pane is free;
    /// both are rooted at the workspace's expanded path.
    func testSessionWiresClaudeCommandAndPath() {
        let manager = TerminalSessionManager()
        let workspace = Workspace(
            id: "w", name: "W", path: "/steward-tests/does-not-exist/w",
            type: .code, claudeCommand: "claude --resume"
        )

        let session = manager.session(for: workspace)

        XCTAssertEqual(session.claude.command, "claude --resume")
        XCTAssertNil(session.shell.command)
        XCTAssertEqual(session.claude.path, workspace.expandedPath)
        XCTAssertEqual(session.shell.path, workspace.expandedPath)
    }

    /// A session whose panes never spawned (invalid path) is *open* but not *running*: it
    /// belongs to `openWorkspaceIDs` (cached) yet stays out of `runningWorkspaceIDs` (the
    /// sidebar dot signal, #8), so the dot reads stopped while the session is still cached.
    func testOpenButStoppedSessionIsNotRunning() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let session = manager.session(for: workspace)

        XCTAssertFalse(session.isRunning)
        XCTAssertTrue(manager.openWorkspaceIDs.contains(workspace.id))
        XCTAssertFalse(manager.runningWorkspaceIDs.contains(workspace.id))
    }

    /// `runningWorkspaceIDs` tracks a real session's live processes: a session spawned in a
    /// valid directory is running on open, drops out of the set when both panes are stopped,
    /// and the session itself reports the aggregate via `isRunning`. Eviction is the cleanup
    /// path and must also leave the set. This is the only test here that launches real shells,
    /// so it creates a temp directory and tears the session down in a `defer`.
    func testRunningWorkspaceIDsTracksLiveProcesses() throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            managerCleanup?.evict("live")
            try? FileManager.default.removeItem(at: dir)
        }

        let manager = TerminalSessionManager()
        managerCleanup = manager
        let workspace = Workspace(id: "live", name: "live", path: dir.path, type: .code)

        let session = manager.session(for: workspace)
        // Real spawn sets `isRunning` synchronously; the manager forwards it on subscribe.
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("live"))

        // Stopping ONE pane must keep the workspace running — the other pane is still alive,
        // still burning CPU/tokens. This exercises the aggregate `||` the feature hinges on:
        // the dot stays green until *both* panes are down.
        session.shell.stop()
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("live"))

        // Stopping the second pane frees the last process: now stopped, but the session stays
        // cached — out of the running set, still in the open set.
        session.claude.stop()
        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("live"))
        XCTAssertTrue(manager.openWorkspaceIDs.contains("live"))

        // Restarting a stopped pane re-arms the dot: the start/restart transition puts the
        // workspace back in the running set.
        session.claude.restart()
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("live"))

        // Eviction forgets the session entirely and clears it from the running set too.
        manager.evict("live")
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("live"))
        XCTAssertFalse(manager.openWorkspaceIDs.contains("live"))
    }

    // MARK: - Attention (#33)

    /// A bell from the claude pane flags the workspace as needing attention when it isn't the
    /// one the user is looking at — the orange sidebar dot signal (#33).
    func testClaudeBellFlagsAttentionWhenNotForeground() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let session = manager.session(for: workspace)
        XCTAssertFalse(manager.attentionWorkspaceIDs.contains("a"))

        // Simulate Claude ringing the terminal bell.
        session.claude.terminalView.onBell?()

        XCTAssertTrue(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// Exercises the real `bell(source:)` override — not just the `onBell` closure the other
    /// tests poke. A bell on the claude terminal view must flow through the override →
    /// `onBell` → controller → manager and flag attention, guarding the one hop (the
    /// `ReadyDetectingTerminalView.bell` override and the controller's forwarding closure)
    /// the closure-level tests bypass.
    func testBellOverrideFlagsAttention() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")
        let session = manager.session(for: workspace)

        let view = session.claude.terminalView
        view.bell(source: view.getTerminal())

        XCTAssertTrue(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// A bell for the workspace the user is currently viewing (foreground) is ignored — they can
    /// already see Claude finished, so the dot stays unlit.
    func testClaudeBellIgnoredWhenForeground() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let session = manager.session(for: workspace)
        manager.setForeground("a")

        session.claude.terminalView.onBell?()

        XCTAssertFalse(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// A bell from the *shell* pane is not a Claude signal and must not flag attention.
    func testShellBellDoesNotFlagAttention() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let session = manager.session(for: workspace)
        session.shell.terminalView.onBell?()

        XCTAssertFalse(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// Returning to a flagged workspace (it becomes the foreground) clears its attention dot.
    func testForegroundingClearsAttention() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")

        let session = manager.session(for: workspace)
        session.claude.terminalView.onBell?()
        XCTAssertTrue(manager.attentionWorkspaceIDs.contains("a"))

        manager.setForeground("a")
        XCTAssertFalse(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// Foregrounding one workspace doesn't clear another's pending attention — only the viewed
    /// one is cleared.
    func testForegroundingOneWorkspaceLeavesOthersFlagged() {
        let manager = TerminalSessionManager()
        let a = manager.session(for: makeWorkspace(id: "a"))
        let b = manager.session(for: makeWorkspace(id: "b"))

        a.claude.terminalView.onBell?()
        b.claude.terminalView.onBell?()
        XCTAssertEqual(manager.attentionWorkspaceIDs, ["a", "b"])

        manager.setForeground("a")
        XCTAssertEqual(manager.attentionWorkspaceIDs, ["b"])
    }

    /// Clearing the foreground (app backgrounded, `nil`) leaves pending attention intact and lets
    /// later bells flag again — including for the workspace that was previously foreground.
    func testClearingForegroundReenablesFlagging() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")
        let session = manager.session(for: workspace)

        manager.setForeground("a")
        manager.setForeground(nil)

        session.claude.terminalView.onBell?()
        XCTAssertTrue(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// Eviction drops the workspace's pending attention so no stale orange dot survives a session
    /// the user can no longer return to.
    func testEvictClearsAttention() {
        let manager = TerminalSessionManager()
        let workspace = makeWorkspace(id: "a")
        let session = manager.session(for: workspace)

        session.claude.terminalView.onBell?()
        XCTAssertTrue(manager.attentionWorkspaceIDs.contains("a"))

        manager.evict("a")
        XCTAssertFalse(manager.attentionWorkspaceIDs.contains("a"))
    }

    /// Holds the one manager whose session spawns real shells so the `defer`ed cleanup can tear
    /// it down even if the test exits early — guarding against leaking the child processes.
    private var managerCleanup: TerminalSessionManager?
}
