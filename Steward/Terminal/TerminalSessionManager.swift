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
/// `ObservableObject` drives the sidebar's per-row status indicator (#7) via `openWorkspaceIDs`,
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
    /// what the sidebar status indicator reflects (#8): a workspace whose panes are all stopped drops
    /// out of this set and its row name mutes even though its session stays cached. Maintained by
    /// `runningObservers` (below), which republish each session's aggregate `isRunning`.
    @Published private(set) var runningWorkspaceIDs: Set<Workspace.ID> = []

    /// One Combine subscription per open session, forwarding that session's `isRunning` into
    /// `runningWorkspaceIDs`. Keyed by workspace id so `evict(_:)` can tear the subscription
    /// down; dropping the `AnyCancellable` cancels it.
    private var runningObservers: [Workspace.ID: AnyCancellable] = [:]

    /// Ids of workspaces whose claude pane has signaled — rang the terminal bell — since the
    /// user last had them in the foreground. This is the orange "needs attention" sidebar row
    /// (#33): Claude Code rings the bell when a turn finishes or it needs an answer, so a
    /// workspace the user isn't looking at lights up until they return to it. A *subset shape*
    /// independent of `runningWorkspaceIDs`: a finished turn may still be "running" (claude
    /// awaiting input) yet also need attention, so orange takes priority over the running style.
    @Published private(set) var attentionWorkspaceIDs: Set<Workspace.ID> = []

    /// The workspace the user is currently looking at: the selected workspace while the app is
    /// active, else nil (a different selection, or the app backgrounded). A claude bell for this
    /// workspace is ignored — the user can already see it — and a workspace entering the
    /// foreground has its pending attention cleared. Set by the sidebar via `setForeground(_:)`.
    private var foregroundWorkspaceID: Workspace.ID?

    /// Clock used for all idle-eviction timestamps. Injectable so tests can advance time
    /// without waiting real minutes; production uses the wall clock.
    private let now: () -> Date

    /// Wall-clock time each workspace last produced pty output (either pane). Seeded when the
    /// session is created and bumped on every `onActivity`. One half of the idle signal (#17).
    private var lastOutputAt: [Workspace.ID: Date] = [:]

    /// Wall-clock time each workspace last *left* the foreground (not when it entered). Seeded
    /// at session creation (a background-spawned session was never foreground) and re-stamped
    /// for the outgoing workspace on every `setForeground` transition. The other half of the
    /// idle signal: this is what makes condition 2 mean "out of foreground for N minutes".
    private var leftForegroundAt: [Workspace.ID: Date] = [:]

    /// The active global policy (#17). Defaults to disabled until the sidebar pushes the
    /// store's config via `setIdleEvictionConfig`.
    private var idleEvictionConfig = IdleEvictionConfig.disabled

    /// The repeating idle-sweep subscription, live only while the policy is enabled. Dropping
    /// the cancellable invalidates the timer.
    private var idleSweepCancellable: AnyCancellable?

    /// How often the idle sweep runs. Coarse relative to the minute-scale thresholds.
    static let idleSweepInterval: TimeInterval = 30

    /// Minimum gap between successive `lastOutputAt` writes for a workspace. Streaming `claude`
    /// output fires `onActivity` very frequently (potentially thousands/sec), but the timestamp
    /// only matters at the 30s-sweep / minute-threshold granularity, so re-stamping is coalesced:
    /// a bump is skipped while the existing stamp is fresher than this. That makes the stored time
    /// lag true activity by at most this interval — negligible against the minute-scale idle
    /// thresholds — while collapsing a burst of chunks into a single write (#56).
    static let activityCoalesceInterval: TimeInterval = 1

    init(now: @escaping () -> Date = { Date() }) {
        self.now = now
    }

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
        // A session captures the remote prefix at init — inside both `commandProvider` closures and
        // in `commandRoot` — so it can't be updated in place: a changed remote command has to rebuild.
        // Enforced here, at the one lookup every caller routes through, so a cached session can never
        // outlive the prefix it was built with however the workspace changed (the settings sheet, a
        // hand-edit to `workspaces.json` picked up by Reload). The sheet also evicts up front, since a
        // session only rebuilds on its *next* lookup and nothing looks an unselected workspace up.
        if let existing = sessions[workspace.id] {
            guard existing.remoteCommand != workspace.resolvedRemoteCommand else { return existing }
            evict(workspace.id)
        }
        let session = WorkspaceSession(workspace: workspace)
        sessions[workspace.id] = session
        openWorkspaceIDs.insert(workspace.id)
        // Mirror the session's running state into `runningWorkspaceIDs`. `$isRunning` emits its
        // current value synchronously on subscribe, so a session spawned with a valid path lands
        // in the set immediately, while one that failed to spawn (invalid path) stays out — the
        // indicator is correct from the first frame, then tracks later stop/start/restart transitions.
        let id = workspace.id
        // Seed both idle clocks at creation: a background-spawned session was never foreground,
        // so its grace period runs from now (#17).
        let createdAt = now()
        lastOutputAt[id] = createdAt
        leftForegroundAt[id] = createdAt
        // `removeDuplicates` so only real running↔stopped transitions touch `runningWorkspaceIDs`:
        // mutating the `@Published` Set fires SwiftUI updates even when membership is unchanged, so
        // a redundant same-value emission would churn the sidebar. The session already dedups
        // upstream; repeating it here keeps the manager self-contained rather than relying on that.
        runningObservers[id] = session.$isRunning.removeDuplicates().sink { [weak self] running in
            guard let self else { return }
            if running { self.runningWorkspaceIDs.insert(id) }
            else { self.runningWorkspaceIDs.remove(id) }
        }
        // Light the "needs attention" state when *this workspace's* claude pane rings the bell
        // (#33). Only the claude pane is wired — a bell from the free shell isn't a Claude
        // signal. The closure is retained by the terminal view (in turn owned by the session),
        // and the session is owned here, so `[weak self]` avoids the manager keeping itself alive.
        session.claude.onBell = { [weak self] in self?.flagAttention(for: id) }
        // Any pty output on either pane bumps the workspace's last-activity timestamp (#17),
        // coalesced so a burst of streaming chunks re-stamps at most once per
        // `activityCoalesceInterval` rather than on every chunk (#56). The stored stamp is the
        // reference point, so no extra per-workspace bookkeeping is needed.
        let bumpActivity: () -> Void = { [weak self] in
            guard let self else { return }
            let current = self.now()
            if let last = self.lastOutputAt[id],
               current.timeIntervalSince(last) < Self.activityCoalesceInterval { return }
            self.lastOutputAt[id] = current
        }
        session.claude.onActivity = bumpActivity
        session.shell.onActivity = bumpActivity
        return session
    }

    /// Whether a session has already been opened for `id` (e.g. to drive a running/stopped
    /// indicator without forcing a session to spawn).
    func hasSession(for id: Workspace.ID) -> Bool { sessions[id] != nil }

    /// Record which workspace the user is currently viewing — the selected workspace while the
    /// app is active, else nil — and clear that workspace's pending attention (the user is now
    /// looking at it, #33). The sidebar calls this on selection and app-active changes.
    ///
    /// One global value, fine under the current one-window model; a second window would need this
    /// keyed per window (see the same one-detail-view assumption in `TerminalPaneView`).
    func setForeground(_ id: Workspace.ID?) {
        let previous = foregroundWorkspaceID
        foregroundWorkspaceID = id
        // Record when the outgoing workspace *left* the foreground — this is the moment its
        // out-of-foreground idle clock starts (#17). App-backgrounding passes nil, which still
        // stamps the workspace that was foreground.
        if let previous, previous != id { leftForegroundAt[previous] = now() }
        // Only publish when membership actually changes: this runs on every selection and
        // app-active change, and a no-op write to the `@Published` set still re-renders every
        // sidebar row. Mirrors the `removeDuplicates` guarding of `runningWorkspaceIDs`.
        if let id, attentionWorkspaceIDs.contains(id) { attentionWorkspaceIDs.remove(id) }
    }

    /// Flag `id` as needing attention because its claude pane rang the bell — unless the user is
    /// already looking at it (it's the foreground workspace), in which case the signal is moot.
    private func flagAttention(for id: Workspace.ID) {
        // Skip when already flagged so a program spamming BEL doesn't churn the `@Published` set
        // (and re-render the sidebar) on every bell.
        guard id != foregroundWorkspaceID, !attentionWorkspaceIDs.contains(id) else { return }
        attentionWorkspaceIDs.insert(id)
    }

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
        // Drop any pending attention for the evicted workspace: with no session left there's
        // nothing for the user to return to, so a lingering orange row would be stale (#33).
        attentionWorkspaceIDs.remove(id)
        // Drop idle-tracking state so an evicted id doesn't linger in the timestamp maps (#17).
        lastOutputAt[id] = nil
        leftForegroundAt[id] = nil
    }

    /// Apply the global idle-eviction policy and (re)schedule the sweep. The sidebar calls this
    /// at launch and whenever the store reloads the config (#17). Disabling stops the sweep.
    func setIdleEvictionConfig(_ config: IdleEvictionConfig) {
        idleEvictionConfig = config
        rescheduleIdleSweep()
    }

    /// (Re)build the repeating sweep subscription. Runs only while the policy is enabled; the
    /// `Timer.publish` fires on the main run loop, matching this actor. Mirrors the file's other
    /// Combine `.sink`s — `[weak self]` so the timer doesn't keep the manager alive.
    private func rescheduleIdleSweep() {
        idleSweepCancellable = nil
        guard idleEvictionConfig.enabled else { return }
        idleSweepCancellable = Timer
            .publish(every: Self.idleSweepInterval, on: .main, in: .common)
            .autoconnect()
            .sink { [weak self] _ in self?.evaluateIdleSessions() }
    }

    /// Stop every cached session that is running and idle, reclaiming its processes/ptys while
    /// leaving the session cached (scrollback preserved). `stop()` drives the session out of
    /// `runningWorkspaceIDs` via its running-state subscription, muting the sidebar row.
    func evaluateIdleSessions() {
        guard idleEvictionConfig.enabled else { return }
        for (id, session) in sessions where session.isRunning && isSessionIdle(id) {
            session.stop()
        }
    }

    /// Manually reclaim one workspace's running session on demand (f-72): stop both panes,
    /// releasing their `claude`/shell processes and ptys, while leaving the session cached so
    /// scrollback is preserved and reselecting the workspace can restart it. This is the same
    /// teardown the idle sweep performs per session (`evaluateIdleSessions`) — but user-invoked
    /// from the sidebar context menu, so it is *not* gated on the idle-eviction policy being
    /// enabled, and it can idle the foreground workspace the sweep exempts. A no-op when the
    /// workspace has no cached session; `stop()` itself is a no-op on an already-stopped pane.
    func sendToIdle(_ id: Workspace.ID) {
        sessions[id]?.stop()
    }

    /// Whether `id`'s session has crossed both idle thresholds: out of foreground for
    /// `foregroundIdleMinutes` AND output-quiet for `outputQuietMinutes`. The current
    /// foreground workspace is never idle. Missing timestamps read as "not idle" (safe).
    func isSessionIdle(_ id: Workspace.ID) -> Bool {
        guard idleEvictionConfig.enabled, id != foregroundWorkspaceID else { return false }
        let current = now()
        guard let left = leftForegroundAt[id],
              current.timeIntervalSince(left) >= Double(idleEvictionConfig.foregroundIdleMinutes) * 60
        else { return false }
        guard let output = lastOutputAt[id],
              current.timeIntervalSince(output) >= Double(idleEvictionConfig.outputQuietMinutes) * 60
        else { return false }
        return true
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
    /// signal the sidebar row indicator needs (#8). Derived from the two controllers' `isRunning` and
    /// republished on every transition (stop/start/restart, or a natural shell exit) so a
    /// workspace whose panes are all stopped reads as stopped even while its session stays
    /// cached. `TerminalSessionManager` forwards this into `runningWorkspaceIDs`.
    @Published private(set) var isRunning = false

    private var cancellable: AnyCancellable?

    /// The remote prefix this session was built with (nil for a local workspace). Both panes bake it
    /// in at init, so `TerminalSessionManager.session(for:)` compares against this to decide whether a
    /// cached session still matches its workspace or has to be rebuilt.
    let remoteCommand: String?

    init(workspace: Workspace) {
        // Resolve the claude command at spawn time, not once here: if a resumable Claude
        // session already exists for this path, launch `claude --continue` so the pane picks
        // up the prior conversation; otherwise plain `claude`. Re-evaluated on every respawn
        // (app restart, idle-eviction restart, manual restart), so a session written during
        // the first run makes the next spawn resume automatically (#83). `TerminalController`
        // stays generic — the Claude-specific logic lives here.
        //
        // Workspaces in a shared-cwd family (f-189) — a plain worktree, and the non-git parent it shares a
        // folder with — pin a per-space Claude session (via `ClaudeSpaceStore`) so each pane resumes its
        // OWN conversation instead of `--continue` grabbing whichever sibling ran most recently in the
        // shared cwd. Resolved per spawn: a plain worktree always ensures its sidecar exists, then any
        // registered space launches pinned + with the recording hook; everything else keeps `--continue`.
        // See `ClaudeSpaceStore` and `resolveClaudeCommand`.
        // A remote workspace prefixes both panes with its remote command (e.g. `orb -m dev-vm`):
        // the claude pane runs claude inside the VM, the shell pane drops into a VM shell. The
        // prefixed command's first token is no longer `claude`, so `resolveClaudeCommand` returns
        // it verbatim — no Mac-side session lookup, by design (the VM keeps its own store; the
        // user resumes with /resume in-pane).
        let remote = workspace.resolvedRemoteCommand
        remoteCommand = remote
        // The VM-side path of the workspace folder, and nil when the path isn't an OrbStack bridge
        // path. Both panes cd to it on the far side of the prefix, since `orb` ignores the Mac-side
        // cwd and would otherwise land in the VM user's home — claude against the wrong tree, the
        // shell nowhere near the project. Without a translatable path there's nowhere to cd, so the
        // prefix goes on bare, as before: the pane lands in `$HOME` visibly rather than silently
        // running somewhere unintended.
        let vmRoot = remote.flatMap {
            _ in RemoteShell.vmWorkspaceRoot(forBridgePath: workspace.expandedPath)
        }
        let claudeBase = workspace.claudeCommand ?? "claude"
        let base =
            remote.map {
                RemoteShell.command(
                    claudeBase, remote: $0, workspaceRoot: workspace.expandedPath)
            } ?? claudeBase
        let claudePath = workspace.expandedPath
        let id = workspace.id
        let isPlainWorktree = workspace.isPlainWorktree
        claude = TerminalController(
            path: workspace.expandedPath,
            commandProvider: {
                let spaces = ClaudeSpaceStore.shared
                if isPlainWorktree { spaces.ensureSpace(id, sessionID: UUID().uuidString) }
                return ClaudeSessionStore.resolveClaudeCommand(
                    base: base, path: claudePath, space: spaces.launch(for: id))
            }
        )
        // The shell pane of a remote workspace auto-types the remote command into its local login
        // shell, landing in an interactive VM shell already at the workspace root. `$SHELL` is the VM
        // user's own login shell, resolved there rather than assumed here (a `/bin/sh` fallback keeps
        // the pane alive on a VM that leaves it unset). Command buttons still cd to the VM path
        // (`commandRoot`), since they run whatever the shell's cwd has since become — and since the
        // bridge path doesn't exist inside the VM. A remote workspace whose path isn't a bridge path
        // keeps the Mac root — the cd then fails visibly in-pane rather than running the command in
        // the wrong directory.
        // Not `RemoteShell.command`: its bare-prefix fallback would leave `${SHELL}` to expand on the
        // *Mac* (only the rooted form single-quotes the far-side script), so a non-bridge path falls
        // back to the prefix alone — which opens the VM's own login shell anyway.
        let shellCommand = remote.map { command in
            vmRoot.map {
                RemoteShell.rooted(
                    #""${SHELL:-/bin/sh}" -l"#, remote: command, vmRoot: $0)
            } ?? command
        }
        shell = TerminalController(
            path: workspace.expandedPath,
            commandProvider: shellCommand.map { command in { command } },
            commandRoot: vmRoot
        )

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
