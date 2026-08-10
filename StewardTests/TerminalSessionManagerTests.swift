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
        Workspace(id: id, name: id, path: "/steward-tests/does-not-exist/\(id)")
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

    /// The claude pane is armed with a provider resolving the workspace's command while the
    /// shell pane is free; both are rooted at the workspace's expanded path. The path here has
    /// no Claude session store, and the command already carries `--resume`, so the provider
    /// returns it verbatim — no `--continue` is appended (#83).
    func testSessionWiresClaudeCommandAndPath() {
        let manager = TerminalSessionManager()
        let workspace = Workspace(
            id: "w", name: "W", path: "/steward-tests/does-not-exist/w",
            claudeCommand: "claude --resume"
        )

        let session = manager.session(for: workspace)

        XCTAssertEqual(session.claude.commandProvider?(), "claude --resume")
        XCTAssertNil(session.shell.commandProvider?())
        XCTAssertEqual(session.claude.path, workspace.expandedPath)
        XCTAssertEqual(session.shell.path, workspace.expandedPath)
    }

    /// A session whose panes never spawned (invalid path) is *open* but not *running*: it
    /// belongs to `openWorkspaceIDs` (cached) yet stays out of `runningWorkspaceIDs` (the
    /// sidebar status signal, #8), so the row reads stopped while the session is still cached.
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
        let workspace = Workspace(id: "live", name: "live", path: dir.path)

        let session = manager.session(for: workspace)
        // Real spawn sets `isRunning` synchronously; the manager forwards it on subscribe.
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("live"))

        // Stopping ONE pane must keep the workspace running — the other pane is still alive,
        // still burning CPU/tokens. This exercises the aggregate `||` the feature hinges on:
        // the workspace counts as running until *both* panes are down.
        session.shell.stop()
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("live"))

        // Stopping the second pane frees the last process: now stopped, but the session stays
        // cached — out of the running set, still in the open set.
        session.claude.stop()
        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("live"))
        XCTAssertTrue(manager.openWorkspaceIDs.contains("live"))

        // Restarting a stopped pane re-arms the indicator: the start/restart transition puts the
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
    /// one the user is looking at — the orange sidebar row signal (#33).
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
    /// already see Claude finished, so the row stays unlit.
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

    /// Returning to a flagged workspace (it becomes the foreground) clears its attention state.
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

    /// Eviction drops the workspace's pending attention so no stale orange row survives a session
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

    // MARK: - Idle eviction (#17)

    private func enabledConfig(foreground: Int = 30, output: Int = 2) -> IdleEvictionConfig {
        IdleEvictionConfig(enabled: true, foregroundIdleMinutes: foreground, outputQuietMinutes: output)
    }

    /// With the policy disabled, a long-idle session is never considered idle.
    func testDisabledPolicyNeverIdle() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        _ = manager.session(for: makeWorkspace(id: "a"))
        clock = Date(timeIntervalSince1970: 10_000)

        XCTAssertFalse(manager.isSessionIdle("a"))
    }

    /// Past both thresholds, out of foreground → idle.
    func testIdleWhenBothThresholdsExceeded() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig())
        _ = manager.session(for: makeWorkspace(id: "a"))

        clock = Date(timeIntervalSince1970: 40 * 60)
        XCTAssertTrue(manager.isSessionIdle("a"))
    }

    /// The foreground workspace is exempt even when both clocks have expired.
    func testForegroundWorkspaceNeverIdle() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig())
        _ = manager.session(for: makeWorkspace(id: "a"))
        manager.setForeground("a")

        clock = Date(timeIntervalSince1970: 40 * 60)
        XCTAssertFalse(manager.isSessionIdle("a"))
    }

    /// Hybrid AND: output-quiet but recently left foreground → not idle.
    func testRecentlyLeftForegroundIsNotIdle() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig())
        _ = manager.session(for: makeWorkspace(id: "a"))

        // Output went quiet long ago, but the workspace left foreground only 1 min ago.
        clock = Date(timeIntervalSince1970: 100 * 60)
        manager.setForeground("a")
        manager.setForeground(nil) // leftForegroundAt = 100 min
        clock = Date(timeIntervalSince1970: 101 * 60) // 1 min since leaving < 30
        XCTAssertFalse(manager.isSessionIdle("a"))
    }

    /// Hybrid AND: out of foreground long enough but output just arrived → not idle.
    func testRecentOutputKeepsSessionAlive() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig())
        let session = manager.session(for: makeWorkspace(id: "a"))

        clock = Date(timeIntervalSince1970: 40 * 60)
        // Output flows through the full view → controller → manager chain, bumping the clock.
        session.claude.terminalView.onOutput?()
        XCTAssertFalse(manager.isSessionIdle("a"))
    }

    /// Per-chunk activity writes are coalesced (#56): two output bumps within
    /// `activityCoalesceInterval` re-stamp only once, so the stored time stays at the *first*
    /// bump rather than advancing to the second.
    func testActivityWritesAreCoalesced() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig()) // output-quiet = 2 min
        let session = manager.session(for: makeWorkspace(id: "a"))

        // First bump well after creation: re-stamps lastOutputAt to 40 min.
        clock = Date(timeIntervalSince1970: 40 * 60)
        session.claude.terminalView.onOutput?()

        // Second bump 0.9s later — inside the 1s coalesce window, so it's skipped and the stamp
        // stays at 40 min instead of advancing to 40 min + 0.9s.
        clock = Date(timeIntervalSince1970: 40 * 60 + 0.9)
        session.claude.terminalView.onOutput?()

        // Check exactly output-quiet (2 min) after the *first* bump. Coalesced ⇒ the stamp is 40 min,
        // so the gap is exactly 2 min and the session is idle. Had the second bump re-stamped to
        // 40 min + 0.9s, the gap here would be 119.1s (< 2 min) and it would NOT be idle — so this
        // moment distinguishes a coalesced write from a non-coalesced one (the prior 81-min check
        // read idle either way and so couldn't tell them apart).
        clock = Date(timeIntervalSince1970: 42 * 60)
        XCTAssertTrue(manager.isSessionIdle("a"))
    }

    /// A bump past the coalesce window *does* re-stamp (#56): the second write advances the stored
    /// time, keeping the session alive when measured from that later bump.
    func testActivityWriteAfterCoalesceWindowReStamps() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig())
        let session = manager.session(for: makeWorkspace(id: "a"))

        clock = Date(timeIntervalSince1970: 40 * 60)
        session.claude.terminalView.onOutput?()

        // Second bump comfortably past the 1s window: re-stamps to ~45 min.
        clock = Date(timeIntervalSince1970: 45 * 60)
        session.claude.terminalView.onOutput?()

        // 1 min after the second bump: output clock (1 min < 2 min) is fresh → not idle. Had the
        // second write been coalesced away, the stamp would still read 40 min (6 min ago) → idle.
        clock = Date(timeIntervalSince1970: 46 * 60)
        XCTAssertFalse(manager.isSessionIdle("a"))
    }

    /// The idle clock starts when the workspace *leaves* the foreground, not when it entered:
    /// a workspace viewed longer than the threshold is not instantly eligible on switch-away
    /// (the regression from stamping on entry).
    func testIdleClockStartsOnLeavingForeground() {
        var clock = Date(timeIntervalSince1970: 0)
        let manager = TerminalSessionManager(now: { clock })
        manager.setIdleEvictionConfig(enabledConfig())
        _ = manager.session(for: makeWorkspace(id: "a"))

        manager.setForeground("a")
        clock = Date(timeIntervalSince1970: 40 * 60) // viewed for 40 min (> 30)
        manager.setForeground(nil)                   // leaves foreground now

        // Immediately after leaving, NOT idle — only the output clock (40 min) is past; the
        // foreground clock just reset to 0.
        XCTAssertFalse(manager.isSessionIdle("a"))

        // 31 min after leaving, both clocks are past → idle.
        clock = Date(timeIntervalSince1970: 71 * 60)
        XCTAssertTrue(manager.isSessionIdle("a"))
    }

    /// `evaluateIdleSessions` actually stops a running, idle session: its processes are
    /// reclaimed (out of `runningWorkspaceIDs`) while the session stays cached. Spawns a real
    /// shell in a temp dir; thresholds of 0 make it idle immediately, so no clock wait is
    /// needed. Foreground is nil (default), so the session is eligible.
    func testEvaluateStopsIdleRunningSession() throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            managerCleanup?.evict("idle")
            try? FileManager.default.removeItem(at: dir)
        }

        let manager = TerminalSessionManager()
        managerCleanup = manager
        manager.setIdleEvictionConfig(
            IdleEvictionConfig(enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0))
        let session = manager.session(for: Workspace(id: "idle", name: "idle", path: dir.path))
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("idle"))

        manager.evaluateIdleSessions()

        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("idle"))
        // Stop-only: the session is still cached, ready to restart with scrollback intact.
        XCTAssertTrue(manager.openWorkspaceIDs.contains("idle"))
        XCTAssertTrue(manager.hasSession(for: "idle"))
    }

    /// End-to-end whole-app-background behavior (#57, follow-up from #17): the last-selected
    /// workspace is exempt while it's the foreground, then app-backgrounding (`setForeground(nil)`)
    /// stamps its `leftForegroundAt`, makes it eligible, and the very next sweep stops it. This
    /// locks in the documented claim as a single integration test rather than a composition of the
    /// two separately-tested halves (`testIdleClockStartsOnLeavingForeground` +
    /// `testEvaluateStopsIdleRunningSession`). Real spawn in a temp dir; thresholds of 0 make the
    /// session idle the instant it loses its foreground exemption, so no clock wait is needed.
    ///
    /// Non-flaky despite a real shell: this test is `throws`, not `async`, so it has no suspension
    /// points and the spawned shell's `onActivity` callbacks (delivered on the main queue) can't
    /// interleave between statements to bump `lastOutputAt`. And with both thresholds at 0 the idle
    /// check is robust to output timing anyway — `now()` is always ≥ any earlier stamp. Don't convert
    /// this to `async`: that would let main-queue output interleave and could introduce a real race.
    func testAppBackgroundingStopsLastSelectedWorkspace() throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            managerCleanup?.evict("bg")
            try? FileManager.default.removeItem(at: dir)
        }

        let manager = TerminalSessionManager()
        managerCleanup = manager
        manager.setIdleEvictionConfig(
            IdleEvictionConfig(enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0))
        let session = manager.session(for: Workspace(id: "bg", name: "bg", path: dir.path))
        XCTAssertTrue(session.isRunning)

        // The user selects it: as the foreground workspace it's exempt, so a sweep leaves it
        // running even though both thresholds are 0.
        manager.setForeground("bg")
        manager.evaluateIdleSessions()
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("bg"))

        // The app backgrounds: foreground clears (nil), stamping `leftForegroundAt` for the
        // outgoing workspace. With the exemption gone and both thresholds at 0 it's now idle.
        manager.setForeground(nil)
        manager.evaluateIdleSessions()

        // The sweep reclaimed its processes; the session stays cached (scrollback intact).
        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("bg"))
        XCTAssertTrue(manager.openWorkspaceIDs.contains("bg"))
        XCTAssertTrue(manager.hasSession(for: "bg"))
    }

    /// A disabled policy makes `evaluateIdleSessions` a no-op even for a running session.
    func testEvaluateDoesNothingWhenDisabled() throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            managerCleanup?.evict("keep")
            try? FileManager.default.removeItem(at: dir)
        }

        let manager = TerminalSessionManager()
        managerCleanup = manager
        // Policy left disabled (never enabled).
        let session = manager.session(for: Workspace(id: "keep", name: "keep", path: dir.path))
        XCTAssertTrue(session.isRunning)

        manager.evaluateIdleSessions()

        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("keep"))
    }

    // MARK: - Send to idle (f-72)

    /// `sendToIdle` stops a running session's processes (out of `runningWorkspaceIDs`) while leaving
    /// the session cached (scrollback intact) — the manual counterpart of the idle sweep. Crucially it
    /// works with the policy left *disabled* (never enabled here): it's an explicit user override, not
    /// gated on idle eviction being on. Spawns a real shell in a temp dir.
    func testSendToIdleStopsRunningSessionAndKeepsItCached() throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            managerCleanup?.evict("manual")
            try? FileManager.default.removeItem(at: dir)
        }

        let manager = TerminalSessionManager()
        managerCleanup = manager
        // Policy left disabled on purpose — sendToIdle must not depend on it.
        let session = manager.session(for: Workspace(id: "manual", name: "manual", path: dir.path))
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("manual"))

        manager.sendToIdle("manual")

        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("manual"))
        // Stop-only, like the sweep: the session stays cached, ready to restart with scrollback intact.
        XCTAssertTrue(manager.openWorkspaceIDs.contains("manual"))
        XCTAssertTrue(manager.hasSession(for: "manual"))

        // Idempotent: a second call on the already-stopped-but-cached session is a harmless no-op —
        // it neither errors nor evicts the session (it must stay cached).
        manager.sendToIdle("manual")
        XCTAssertFalse(session.isRunning)
        XCTAssertTrue(manager.hasSession(for: "manual"))
    }

    /// `sendToIdle` even idles the *foreground* workspace the auto-sweep exempts — a manual override is
    /// an explicit choice, so it reclaims the current selection's processes rather than skipping it.
    func testSendToIdleStopsForegroundWorkspace() throws {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            managerCleanup?.evict("fg")
            try? FileManager.default.removeItem(at: dir)
        }

        let manager = TerminalSessionManager()
        managerCleanup = manager
        let session = manager.session(for: Workspace(id: "fg", name: "fg", path: dir.path))
        manager.setForeground("fg")
        XCTAssertTrue(session.isRunning)

        manager.sendToIdle("fg")

        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("fg"))
    }

    /// `sendToIdle` for a workspace with no cached session is a safe no-op: it neither crashes nor
    /// forces a session into existence (mirroring `hasSession`'s lazy-creation guarantee).
    func testSendToIdleWithNoSessionIsNoOp() {
        let manager = TerminalSessionManager()

        XCTAssertFalse(manager.hasSession(for: "ghost"))
        manager.sendToIdle("ghost")
        XCTAssertFalse(manager.hasSession(for: "ghost"))
        XCTAssertTrue(manager.openWorkspaceIDs.isEmpty)
    }

    func testRemoteWorkspacePrefixesBothPanes() {
        let workspace = Workspace(
            name: "r", path: "/Users/x/OrbStack/dev-vm/home/x/proj",
            remoteCommand: "orb -m dev-vm")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        // The prefixed command's first token isn't `claude`, so resolveClaudeCommand passes it
        // through verbatim — no Mac-side ~/.claude/projects lookup (the VM keeps its own store).
        // Both panes cd on the far side: `orb` starts in the VM user's home regardless of the
        // Mac-side cwd, so without it claude would run against the wrong tree.
        XCTAssertEqual(
            session.claude.commandProvider?(),
            #"orb -m dev-vm sh -c 'cd '\''/home/x/proj'\'' && exec claude'"#)
        XCTAssertEqual(
            session.shell.commandProvider?(),
            #"orb -m dev-vm sh -c 'cd '\''/home/x/proj'\'' && exec "${SHELL:-/bin/sh}" -l'"#)
        XCTAssertEqual(session.shell.commandRoot, "/home/x/proj")
    }

    /// A remote workspace whose path isn't an OrbStack bridge path has no VM-side root to cd to, so
    /// the prefix goes on bare — the panes land in the VM user's home, visibly, rather than being
    /// sent to a path that doesn't exist over there.
    func testRemoteWorkspaceWithoutABridgePathKeepsTheBarePrefix() {
        let workspace = Workspace(
            name: "r", path: "/steward-tests/does-not-exist/r", remoteCommand: "orb -m dev-vm")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        XCTAssertEqual(session.claude.commandProvider?(), "orb -m dev-vm claude")
        XCTAssertEqual(session.shell.commandProvider?(), "orb -m dev-vm")
        XCTAssertNil(session.shell.commandRoot)
    }

    func testRemoteWorkspaceKeepsClaudeCommandOverride() {
        let workspace = Workspace(
            name: "r", path: "/Users/x/OrbStack/dev-vm/home/x/proj",
            claudeCommand: "claude --model opus", remoteCommand: "orb -m dev-vm")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        XCTAssertEqual(
            session.claude.commandProvider?(),
            #"orb -m dev-vm sh -c 'cd '\''/home/x/proj'\'' && exec claude --model opus'"#)
    }

    func testLocalWorkspaceShellHasNoProviderOrCommandRoot() {
        // A non-existent path like the other session tests use, so `spawn()` bails at the directory
        // check instead of starting real login shells (and arming the claude pane's auto-run).
        let workspace = Workspace(name: "l", path: "/steward-tests/does-not-exist/l")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        XCTAssertNil(session.shell.commandProvider)
        XCTAssertNil(session.shell.commandRoot)
    }

    /// A session captures the remote prefix at init — in both `commandProvider` closures and in
    /// `commandRoot` — so a cached one can't be updated in place. Changing the workspace's remote
    /// command must therefore hand back a *rebuilt* session, or the panes keep running where they
    /// were: locally after setting the prefix, and in the VM after clearing it.
    func testSessionRebuildsWhenTheRemoteCommandChanges() {
        let manager = TerminalSessionManager()
        let local = Workspace(id: "w", name: "W", path: "/steward-tests/does-not-exist/w")
        let first = manager.session(for: local)
        XCTAssertNil(first.shell.commandProvider)

        var remote = local
        remote.remoteCommand = "orb -m dev-vm"
        let second = manager.session(for: remote)

        XCTAssertFalse(first === second)
        XCTAssertEqual(second.shell.commandProvider?(), "orb -m dev-vm")
        // Back to local: the prefix must not survive on the rebuilt session.
        XCTAssertNil(manager.session(for: local).shell.commandProvider)
    }

    /// An unchanged remote command keeps the cached session — the rebuild is keyed on the value, not
    /// on merely being asked again, so an ordinary revisit doesn't drop a running `claude`.
    func testSessionIsReusedWhenTheRemoteCommandIsUnchanged() {
        let manager = TerminalSessionManager()
        let workspace = Workspace(
            id: "w", name: "W", path: "/steward-tests/does-not-exist/w",
            remoteCommand: " orb -m dev-vm ")
        let first = manager.session(for: workspace)

        var retrimmed = workspace
        retrimmed.remoteCommand = "orb -m dev-vm"

        XCTAssertTrue(first === manager.session(for: workspace))
        // Whitespace-only difference collapses to the same resolved value, so still no rebuild.
        XCTAssertTrue(first === manager.session(for: retrimmed))
    }

    /// Holds the one manager whose session spawns real shells so the `defer`ed cleanup can tear
    /// it down even if the test exits early — guarding against leaking the child processes.
    private var managerCleanup: TerminalSessionManager?
}
