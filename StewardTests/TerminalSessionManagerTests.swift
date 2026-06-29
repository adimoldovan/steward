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

    /// `openWorkspaceIDs` (the sidebar status-dot signal, #7) mirrors the live sessions:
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
}
