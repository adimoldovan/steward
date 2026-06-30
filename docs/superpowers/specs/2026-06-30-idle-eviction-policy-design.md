# Idle-Eviction Policy for Background Sessions — Design

**Issue:** [#17](https://github.com/adimoldovan/steward/issues/17) — M2: Idle-eviction policy for background sessions
**Date:** 2026-06-30
**Status:** Approved

## Goal

Automatically reclaim background terminal sessions that have been idle for a while, so N open workspaces don't accumulate ptys + live `claude` processes (CPU/memory/tokens) indefinitely. Opt-in, configurable, and disablable.

## Decisions

1. **Idle = hybrid signal.** A session is reclaimed only when it has been out of foreground for `foregroundIdleMinutes` **and** has produced no pty output for `outputQuietMinutes`. The AND guards against killing a session that merely looks quiet but is mid-task (e.g. `claude` blocked on a slow tool/model call), and against killing a session you walked away from but which is still working.
2. **Stop-only, not full evict.** When idle, call `stop()` on both panes — terminates the `claude` + shell processes and releases the ptys (the resource win). The `WorkspaceSession` stays cached, preserving scrollback/terminal views. Full `evict()` (which also drops cached views) is out of scope for this cut.
3. **Global config, disabled by default.** One app-wide policy stored in the existing `WorkspaceFile` (`~/.config/steward/workspaces.json`). Pure opt-in: absent or `enabled: false` → policy does nothing.

## Existing code this builds on

- `TerminalSessionManager` (`Steward/Terminal/TerminalSessionManager.swift`) — `@MainActor` singleton. Caches `sessions: [Workspace.ID: WorkspaceSession]`; publishes `runningWorkspaceIDs`; tracks `foregroundWorkspaceID` via `setForeground(_:)`; has `evict(_:)`.
- `WorkspaceSession` — owns `claude` + `shell` `TerminalController`s; publishes aggregate `isRunning`.
- `TerminalController` (`Steward/Terminal/TerminalPaneView.swift`) — owns the pty/process; has `stop()`; already threads an `onBell` callback up from the terminal view.
- `ReadyDetectingTerminalView.dataReceived(slice:)` — main-thread hook called on every chunk of pty output.
- `WorkspaceStore` (`Steward/Stores/WorkspaceStore.swift`) — loads/reloads `WorkspaceFile` from JSON5; the place to surface decoded config.
- Sidebar dot (`Steward/Views/WorkspaceListView.swift`) — derives green/gray from `runningWorkspaceIDs`; flips automatically when panes stop.

## Section 1 — Configuration

New `Codable` struct:

```swift
struct IdleEvictionConfig: Codable, Equatable {
    var enabled: Bool = false
    var foregroundIdleMinutes: Int = 30
    var outputQuietMinutes: Int = 2
}
```

`WorkspaceFile` gains `var idleEviction: IdleEvictionConfig?`. Config block in `workspaces.json`:

```jsonc
{
  "workspaces": [ /* ... */ ],
  "idleEviction": {
    "enabled": false,
    "foregroundIdleMinutes": 30,
    "outputQuietMinutes": 2
  }
}
```

- Absent block → decoded as `nil` → treated as disabled.
- `WorkspaceStore` exposes the decoded config (a published `idleEviction: IdleEvictionConfig?`). The config is applied at app launch and whenever the store reloads — there is no automatic config file-watch today, so re-applying an edit means relaunching or clicking the sidebar's existing **Reload** button (which calls `store.load()`, republishing the config and re-applying the policy).
- Adding the optional field must not break existing `workspaces.json` files that lack it, nor the store's hand-edit-safety behavior (file never overwritten while unparseable).

## Section 2 — Activity tracking

Two timestamp maps in `TerminalSessionManager`:

- `lastOutputAt: [Workspace.ID: Date]` — bumped on every pty output. Wire `ReadyDetectingTerminalView.dataReceived(slice:)` → new `onActivity` callback on `TerminalController` → manager stamps the timestamp for that workspace. Mirrors the existing `onBell` threading. Both panes feed the same workspace timestamp; any output on either pane keeps the session alive.
- `leftForegroundAt: [Workspace.ID: Date]` — records when a workspace **left** the foreground (not when it entered). On each `setForeground(_:)` transition, stamp the **outgoing** foreground id (the previous `foregroundWorkspaceID`, if non-nil and changing) with `now`. App-backgrounding calls `setForeground(nil)`, which likewise stamps the outgoing id, starting its idle clock. The current foreground workspace is exempt from eviction via condition 1, so its entry is irrelevant while it stays foreground; it gets a fresh stamp when it later leaves. This is what gives condition 2 its true "out of foreground for N minutes" meaning — stamping on *entry* instead would make a workspace viewed longer than the threshold evictable the instant the user switched away, leaving only the output-quiet clock to protect it.

Session creation (`session(for:)`) seeds both timestamps to "now" so a freshly-spawned background session — which was never foregrounded — gets a full grace period before it can be reclaimed.

`evict(_:)` clears both map entries alongside its existing cleanup so stale ids don't linger.

## Section 3 — The idle sweep

- **Timer.** A repeating `Timer` at ~30s cadence on the main actor, created only while `idleEviction.enabled`. Toggling config off invalidates it; toggling on (re)starts it. Coarse cadence is fine — thresholds are in minutes.
- **Per-session decision.** For each id in `sessions` whose `WorkspaceSession.isRunning` is `true`, stop it when **all** hold:
  1. `id != foregroundWorkspaceID` — never reclaim the workspace currently being viewed.
  2. `now - leftForegroundAt[id] >= foregroundIdleMinutes`.
  3. `now - lastOutputAt[id] >= outputQuietMinutes`.
- **Action.** `session.claude.stop()` + `session.shell.stop()`. The existing running-state subscription flips the workspace out of `runningWorkspaceIDs` → sidebar dot goes gray automatically. Session stays cached; scrollback preserved.
- Already-stopped sessions (`isRunning == false`) are skipped.

**Whole-app backgrounding.** When the app is inactive, `foregroundWorkspaceID` is `nil`, so even the last-selected workspace becomes eligible once its clocks expire. Intended: walking away from the entire app past the threshold should reclaim resources. Returning shows stopped panes with scrollback intact.

**No auto-relaunch.** Returning to a stopped workspace shows the dead panes; relaunching `claude` is a separate concern, out of scope here.

## Section 4 — Testability & testing

- **Injectable clock.** `TerminalSessionManager` takes a `now: () -> Date` (defaults to `Date.init`). All timestamp reads/writes go through it; tests advance a mutable fake clock.
- **Exposed sweep.** The decision logic lives in a non-private `evaluateIdleSessions()` the timer calls each tick; tests call it directly instead of waiting on the timer.
- **Injectable config.** The manager reads an `IdleEvictionConfig` (settable/injectable) so a test can enable it with tiny thresholds.

Tests to add (`StewardTests/TerminalSessionManagerTests.swift`):

1. Disabled config → sweep stops nothing.
2. Out-of-foreground + output-quiet past thresholds → both panes stopped, id leaves `runningWorkspaceIDs`, session still cached (`hasSession` true).
3. Foreground workspace is exempt even when clocks expired.
4. Hybrid AND: output-quiet but recently left foreground (and the reverse) → not stopped.
5. Recent pty output bumps `lastOutputAt` → not stopped.
6. **Left-foreground semantic:** a workspace held foreground longer than `foregroundIdleMinutes`, then switched away, is **not** immediately eligible — its idle clock starts at the moment it left foreground. Only after `foregroundIdleMinutes` (with the output clock also expired) does it get stopped. This guards the specific regression of stamping on entry.
7. `IdleEvictionConfig` decodes from a `WorkspaceFile` JSON fixture; absent block → disabled.

Plus a `WorkspaceStore` decode test for the new config block (present, absent, and `enabled: false`).

## Acceptance (from the issue)

- An idle session's processes are reclaimed after the configured threshold without user action. ✔ (sweep + stop-only)
- The sidebar dot reflects the change. ✔ (automatic via `runningWorkspaceIDs`)
- The policy can be disabled. ✔ (default off; `enabled: false`)

## Out of scope

- Full evict mode (dropping cached views).
- Per-workspace overrides / opt-out.
- Auto-relaunch on return.
- Any settings UI — config is hand-edited JSON, consistent with the rest of the app today.
