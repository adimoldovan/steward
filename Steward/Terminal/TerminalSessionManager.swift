import Combine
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
/// `ObservableObject` drives the sidebar's per-row status dot (#7) via `openWorkspaceIDs`,
/// which is published as sessions are created and evicted.
@MainActor
final class TerminalSessionManager: ObservableObject {
    /// Process-wide instance. Held for the app's lifetime so sessions outlive any view.
    static let shared = TerminalSessionManager()

    /// Live sessions by workspace id. Deliberately *not* `@Published`: the session objects
    /// it returns are observable in their own right, which is what the panes watch; the
    /// sidebar instead observes the lightweight `openWorkspaceIDs` mirror below.
    private var sessions: [Workspace.ID: WorkspaceSession] = [:]

    /// Ids of workspaces with a live (retained) session, mirroring the keys of `sessions`.
    /// "A session is cached," which is *not* the same as "a process is running": stopping
    /// both panes leaves the session cached (its terminal NSViews/scrollback held in memory)
    /// but nothing running. Mutated only alongside `sessions` in `session(for:)` / `evict`,
    /// which run from a view's `.task` (open) or a user-action handler such as the sidebar's
    /// delete (evict) — never during view-body evaluation — so publishing here can't trip
    /// SwiftUI's "modifying state during view update" guard.
    @Published private(set) var openWorkspaceIDs: Set<Workspace.ID> = []

    /// Ids of workspaces with at least one **running** pane (`claude` or shell process alive),
    /// the subset of `openWorkspaceIDs` that is actually consuming CPU/memory/tokens. This is
    /// what the sidebar status dot reflects (#8): a workspace whose panes are all stopped drops
    /// out of this set and goes gray even though its session stays cached. Maintained by
    /// `runningObservers` (below), which republish each session's aggregate `isRunning`.
    @Published private(set) var runningWorkspaceIDs: Set<Workspace.ID> = []

    /// One Combine subscription per open session, forwarding that session's `isRunning` into
    /// `runningWorkspaceIDs`. Keyed by workspace id so `evict(_:)` can tear the subscription
    /// down; dropping the `AnyCancellable` cancels it.
    private var runningObservers: [Workspace.ID: AnyCancellable] = [:]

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
        openWorkspaceIDs.insert(workspace.id)
        // Mirror the session's running state into `runningWorkspaceIDs`. `$isRunning` emits its
        // current value synchronously on subscribe, so a session spawned with a valid path lands
        // in the set immediately, while one that failed to spawn (invalid path) stays out — the
        // dot is correct from the first frame, then tracks later stop/start/restart transitions.
        let id = workspace.id
        // `removeDuplicates` so only real running↔stopped transitions touch `runningWorkspaceIDs`:
        // mutating the `@Published` Set fires SwiftUI updates even when membership is unchanged, so
        // a redundant same-value emission would churn the sidebar. The session already dedups
        // upstream; repeating it here keeps the manager self-contained rather than relying on that.
        runningObservers[id] = session.$isRunning.removeDuplicates().sink { [weak self] running in
            guard let self else { return }
            if running { self.runningWorkspaceIDs.insert(id) }
            else { self.runningWorkspaceIDs.remove(id) }
        }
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
        openWorkspaceIDs.remove(id)
        // Cancel the running-state subscription (dropping the `AnyCancellable`) so it doesn't
        // outlive the evicted session. `stop()` above already drove `isRunning` to false through
        // the sink, clearing the id from `runningWorkspaceIDs`; the explicit remove is a harmless
        // backstop that keeps eviction self-contained regardless of the session's prior state.
        runningObservers[id] = nil
        runningWorkspaceIDs.remove(id)
    }
}

/// The pair of terminals backing one workspace: pane 1 auto-runs `claude`, pane 2 is a free
/// login shell, both rooted at the workspace path. Owned by `TerminalSessionManager` so the
/// underlying terminal views are retained across workspace switches.
///
/// `ObservableObject` solely to publish the aggregate `isRunning` below; the panes still
/// observe the two `TerminalController`s directly for their own state.
@MainActor
final class WorkspaceSession: ObservableObject {
    /// Pane 1: a login shell that auto-runs the workspace's claude command.
    let claude: TerminalController
    /// Pane 2: a free login shell in the same path.
    let shell: TerminalController

    /// True while **either** pane has a live process — the workspace-level running/stopped
    /// signal the sidebar dot needs (#8). Derived from the two controllers' `isRunning` and
    /// republished on every transition (stop/start/restart, or a natural shell exit) so a
    /// workspace whose panes are all stopped reads as stopped even while its session stays
    /// cached. `TerminalSessionManager` forwards this into `runningWorkspaceIDs`.
    @Published private(set) var isRunning = false

    private var cancellable: AnyCancellable?

    init(workspace: Workspace) {
        claude = TerminalController(
            path: workspace.expandedPath,
            command: workspace.claudeCommand ?? "claude"
        )
        shell = TerminalController(path: workspace.expandedPath)

        // `@Published` emits the current value on subscribe, so `combineLatest` fires once both
        // controllers have reported in — synchronously, during init — leaving `isRunning` at the
        // correct aggregate before this returns; it then updates on every later pane transition.
        // `removeDuplicates` keeps a single pane stopping (with the other still up) from churning
        // the value when the OR result is unchanged.
        cancellable = claude.$isRunning
            .combineLatest(shell.$isRunning)
            .map { $0 || $1 }
            .removeDuplicates()
            .sink { [weak self] running in self?.isRunning = running }
    }

    /// Stop both panes, releasing their ptys and child processes.
    func stop() {
        claude.stop()
        shell.stop()
    }
}
