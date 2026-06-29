import Foundation

/// Owns the live terminal sessions for every workspace the user has opened, keyed by
/// workspace id. This is the home for the terminal `NSView`s *outside* the SwiftUI view
/// tree, so they — and any running `claude` — survive SwiftUI tearing down and rebuilding
/// the detail view when the user navigates between workspaces and back (PLAN.md,
/// "Critical design point — terminal session lifetime").
///
/// Each workspace gets a `WorkspaceSession` (its two `TerminalController`s), created lazily
/// the first time the workspace is shown and retained here until explicitly evicted.
/// `session(for:)` returns the *same* session on every later call — that identity is what
/// keeps the running session alive across switches.
///
/// `ObservableObject` is declared for the sidebar to come (#7): the running/stopped dot will
/// observe session creation and eviction. It publishes nothing yet — see `sessions`.
@MainActor
final class TerminalSessionManager: ObservableObject {
    /// Process-wide instance. Held for the app's lifetime so sessions outlive any view.
    static let shared = TerminalSessionManager()

    /// Live sessions by workspace id. Deliberately *not* `@Published`: it is mutated from
    /// within `session(for:)`, which views call during `body` evaluation — publishing there
    /// would trip SwiftUI's "modifying state during view update" guard. The session objects
    /// it returns are observable in their own right, which is what the panes watch.
    private var sessions: [Workspace.ID: WorkspaceSession] = [:]

    init() {}

    /// The session for `workspace`, creating and spawning it on first request (lazy "first
    /// open") and returning the same instance on every later call.
    ///
    /// The session is built from the workspace's current `expandedPath` and `claudeCommand`;
    /// a later hand-edit to those fields does not retroactively rebuild a cached session —
    /// `evict(_:)` then a fresh `session(for:)` is the way to pick up changes. Always replace
    /// a cached session through `evict(_:)`: it stops the old ptys/processes, which a bare
    /// overwrite of `sessions[id]` would leak (a dropped `WorkspaceSession` cannot terminate
    /// its children from `deinit`, since `stop()` is main-actor isolated).
    func session(for workspace: Workspace) -> WorkspaceSession {
        if let existing = sessions[workspace.id] { return existing }
        let session = WorkspaceSession(workspace: workspace)
        sessions[workspace.id] = session
        return session
    }

    /// Whether a session has already been opened for `id` (e.g. to drive a running/stopped
    /// indicator without forcing a session to spawn).
    func hasSession(for id: Workspace.ID) -> Bool { sessions[id] != nil }

    /// Tear down and forget the workspace's session, releasing its ptys and child processes.
    /// A subsequent `session(for:)` spawns a fresh one.
    func evict(_ id: Workspace.ID) {
        sessions[id]?.stop()
        sessions[id] = nil
    }
}

/// The pair of terminals backing one workspace: pane 1 auto-runs `claude`, pane 2 is a free
/// login shell, both rooted at the workspace path. Owned by `TerminalSessionManager` so the
/// underlying terminal views are retained across workspace switches.
///
/// Not an `ObservableObject`: nothing observes the session itself — the panes observe the
/// two `TerminalController`s directly. (When #8 adds an aggregate running/stopped state, make
/// that derived value observable then.)
@MainActor
final class WorkspaceSession {
    /// Pane 1: a login shell that auto-runs the workspace's claude command.
    let claude: TerminalController
    /// Pane 2: a free login shell in the same path.
    let shell: TerminalController

    init(workspace: Workspace) {
        claude = TerminalController(
            path: workspace.expandedPath,
            command: workspace.claudeCommand ?? "claude"
        )
        shell = TerminalController(path: workspace.expandedPath)
    }

    /// Stop both panes, releasing their ptys and child processes.
    func stop() {
        claude.stop()
        shell.stop()
    }
}
