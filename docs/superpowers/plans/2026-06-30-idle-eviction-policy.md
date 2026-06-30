# Idle-Eviction Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically stop a background workspace's `claude`/shell processes once it has been out of foreground *and* output-quiet past configurable thresholds, reclaiming CPU/memory/tokens while keeping the session cached.

**Architecture:** A global, opt-in policy stored in `~/.config/steward/workspaces.json`. `TerminalSessionManager` tracks two per-session timestamps (last output, last left-foreground), and a ~30s Combine timer sweeps cached sessions, calling the existing `WorkspaceSession.stop()` on any that are running and idle. Stopping flips the workspace out of `runningWorkspaceIDs`, so the sidebar dot greys automatically. Time is read through an injected clock so the sweep logic is unit-testable without waiting real minutes.

**Tech Stack:** Swift 6, SwiftUI, Combine, SwiftTerm 1.13, XCTest. Built with xcodegen + xcodebuild.

## Global Constraints

- `SWIFT_VERSION: "6.0"` (strict concurrency) — new callback/timer code must mirror the existing `onBell` callback wiring and the existing Combine `.sink` patterns in `TerminalSessionManager`, which already compile under this mode.
- After adding any **new source file**, run `xcodegen generate` before building (the `.xcodeproj` is generated from `project.yml`).
- CLI builds/tests need `-skipPackagePluginValidation` (CodeEditSourceEditor bundles a SwiftLint plugin).
- Build/test command (run from repo root):
  `xcodegen generate && xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`
  To run a single test class, append `-only-testing:StewardTests/<ClassName>`.
- Do NOT add `Co-Authored-By` lines to commits.
- Policy is **disabled by default**: an absent config block, or `enabled: false`, means the sweep does nothing.

---

## File Structure

- `Steward/Models/IdleEvictionConfig.swift` *(new)* — the `Codable` policy struct + defaults. One responsibility: the config value type.
- `Steward/Models/Workspace.swift` *(modify)* — add `idleEviction` to `WorkspaceFile`.
- `Steward/Stores/WorkspaceStore.swift` *(modify)* — decode/expose the config; preserve it on save.
- `Steward/Terminal/TerminalPaneView.swift` *(modify)* — add an `onOutput`/`onActivity` callback so pty output can update a timestamp.
- `Steward/Terminal/TerminalSessionManager.swift` *(modify)* — injected clock, timestamp tracking, config setter, idle sweep.
- `Steward/Views/WorkspaceListView.swift` *(modify)* — push the store's config into the manager at launch and on reload.
- Tests: `StewardTests/IdleEvictionConfigTests.swift` *(new)*, plus additions to `WorkspaceStoreTests.swift`, `TerminalControllerTests.swift`, `TerminalSessionManagerTests.swift`.

---

## Task 1: `IdleEvictionConfig` model

**Files:**
- Create: `Steward/Models/IdleEvictionConfig.swift`
- Create: `StewardTests/IdleEvictionConfigTests.swift`

**Interfaces:**
- Produces:
  - `struct IdleEvictionConfig: Codable, Equatable` with `var enabled: Bool`, `var foregroundIdleMinutes: Int`, `var outputQuietMinutes: Int`.
  - Memberwise `init(enabled:foregroundIdleMinutes:outputQuietMinutes:)`.
  - `init(from:)` that fills defaults for any missing key (hand-edit tolerance).
  - `static let disabled = IdleEvictionConfig(enabled: false, foregroundIdleMinutes: 30, outputQuietMinutes: 2)`.

- [ ] **Step 1: Write the failing tests**

Create `StewardTests/IdleEvictionConfigTests.swift`:

```swift
import XCTest
@testable import Steward

/// Unit tests for `IdleEvictionConfig` decoding — the policy is hand-editable JSON, so a
/// partial block must fill defaults rather than fail to decode.
final class IdleEvictionConfigTests: XCTestCase {
    private func decode(_ json: String) throws -> IdleEvictionConfig {
        try JSONDecoder().decode(IdleEvictionConfig.self, from: Data(json.utf8))
    }

    /// A full block decodes every field verbatim.
    func testDecodesFullBlock() throws {
        let config = try decode("""
        { "enabled": true, "foregroundIdleMinutes": 45, "outputQuietMinutes": 5 }
        """)
        XCTAssertEqual(config, IdleEvictionConfig(
            enabled: true, foregroundIdleMinutes: 45, outputQuietMinutes: 5))
    }

    /// A partial block fills the missing fields from defaults instead of throwing.
    func testPartialBlockFillsDefaults() throws {
        let config = try decode(#"{ "enabled": true }"#)
        XCTAssertTrue(config.enabled)
        XCTAssertEqual(config.foregroundIdleMinutes, 30)
        XCTAssertEqual(config.outputQuietMinutes, 2)
    }

    /// An empty object decodes to the disabled defaults.
    func testEmptyObjectDecodesToDefaults() throws {
        XCTAssertEqual(try decode("{}"), .disabled)
    }
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `xcodegen generate && xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/IdleEvictionConfigTests`
Expected: FAIL — `IdleEvictionConfig` does not exist (compile error).

- [ ] **Step 3: Create the model**

Create `Steward/Models/IdleEvictionConfig.swift`:

```swift
import Foundation

/// Global, opt-in policy for reclaiming idle background sessions, stored as an optional
/// `idleEviction` block in `~/.config/steward/workspaces.json` (issue #17). The block is
/// hand-editable, so a partial object fills the missing fields from `disabled`'s defaults
/// rather than failing to decode.
///
/// A session is reclaimed only when it has been out of the foreground for
/// `foregroundIdleMinutes` *and* produced no pty output for `outputQuietMinutes` — the AND
/// guards against stopping a quiet-but-mid-task `claude`.
struct IdleEvictionConfig: Codable, Equatable {
    /// Master switch. Default (and absent-block) value is `false`: pure opt-in.
    var enabled: Bool
    /// Minutes a workspace must be out of the foreground before it can be reclaimed.
    var foregroundIdleMinutes: Int
    /// Minutes without any pty output (either pane) before it can be reclaimed.
    var outputQuietMinutes: Int

    init(enabled: Bool, foregroundIdleMinutes: Int, outputQuietMinutes: Int) {
        self.enabled = enabled
        self.foregroundIdleMinutes = foregroundIdleMinutes
        self.outputQuietMinutes = outputQuietMinutes
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled)
            ?? Self.disabled.enabled
        foregroundIdleMinutes = try container.decodeIfPresent(Int.self, forKey: .foregroundIdleMinutes)
            ?? Self.disabled.foregroundIdleMinutes
        outputQuietMinutes = try container.decodeIfPresent(Int.self, forKey: .outputQuietMinutes)
            ?? Self.disabled.outputQuietMinutes
    }

    /// The policy when no block is present: off, with conservative thresholds ready for the
    /// user to flip `enabled: true`.
    static let disabled = IdleEvictionConfig(
        enabled: false, foregroundIdleMinutes: 30, outputQuietMinutes: 2)
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `xcodegen generate && xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/IdleEvictionConfigTests`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add Steward/Models/IdleEvictionConfig.swift StewardTests/IdleEvictionConfigTests.swift project.yml Steward.xcodeproj
git commit -m "#17: Add IdleEvictionConfig policy model"
```

---

## Task 2: Surface the config through `WorkspaceFile` + `WorkspaceStore`

**Files:**
- Modify: `Steward/Models/Workspace.swift` (the `WorkspaceFile` struct, ~lines 85-90)
- Modify: `Steward/Stores/WorkspaceStore.swift` (load ~53-97, save ~154-173)
- Modify: `StewardTests/WorkspaceStoreTests.swift`

**Interfaces:**
- Consumes: `IdleEvictionConfig` (Task 1).
- Produces:
  - `WorkspaceFile` gains `var idleEviction: IdleEvictionConfig?`.
  - `WorkspaceStore` gains `@Published private(set) var idleEviction: IdleEvictionConfig?`, set on successful load (and cleared to `nil` for a missing/empty file), and re-encoded on `save()` so app writes never drop a hand-written block.

- [ ] **Step 1: Write the failing tests**

Append to `StewardTests/WorkspaceStoreTests.swift` (before the final `}`):

```swift
    // MARK: - Idle-eviction config (#17)

    /// A present `idleEviction` block is decoded and exposed.
    func testLoadsIdleEvictionConfig() throws {
        try writeConfig("""
        {
          "workspaces": [],
          "idleEviction": { "enabled": true, "foregroundIdleMinutes": 20, "outputQuietMinutes": 3 }
        }
        """)
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(store.idleEviction,
            IdleEvictionConfig(enabled: true, foregroundIdleMinutes: 20, outputQuietMinutes: 3))
    }

    /// No block → `idleEviction` is nil (consumers treat nil as disabled).
    func testAbsentIdleEvictionConfigIsNil() throws {
        try writeConfig(#"{ "workspaces": [] }"#)
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNil(store.idleEviction)
    }

    /// `enabled: false` round-trips as a present-but-disabled config (not nil).
    func testDisabledIdleEvictionConfigDecodes() throws {
        try writeConfig("""
        { "workspaces": [], "idleEviction": { "enabled": false } }
        """)
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(store.idleEviction?.enabled, false)
    }

    /// An app mutation (add) must not drop a hand-written `idleEviction` block: it is
    /// re-encoded on save and still present after a reload.
    func testSavePreservesIdleEvictionConfig() throws {
        try writeConfig("""
        {
          "workspaces": [],
          "idleEviction": { "enabled": true, "foregroundIdleMinutes": 15, "outputQuietMinutes": 1 }
        }
        """)
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a", type: .code))

        let reloaded = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(reloaded.workspaces.map(\.id), ["a"])
        XCTAssertEqual(reloaded.idleEviction,
            IdleEvictionConfig(enabled: true, foregroundIdleMinutes: 15, outputQuietMinutes: 1))
    }
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/WorkspaceStoreTests`
Expected: FAIL — `WorkspaceFile` has no `idleEviction`; `store.idleEviction` does not exist (compile error).

- [ ] **Step 3: Add the field to `WorkspaceFile`**

In `Steward/Models/Workspace.swift`, replace the `WorkspaceFile` struct:

```swift
/// Top-level shape of `workspaces.json`: `{ "workspaces": [ … ] }`, plus an optional
/// global `idleEviction` policy block (#17). A wrapper object (rather than a bare array)
/// leaves room for top-level settings without a format migration.
struct WorkspaceFile: Codable {
    var workspaces: [Workspace]
    /// Optional global idle-eviction policy; absent → disabled. See `IdleEvictionConfig`.
    var idleEviction: IdleEvictionConfig?
}
```

- [ ] **Step 4: Expose and persist the config in `WorkspaceStore`**

In `Steward/Stores/WorkspaceStore.swift`, add the published property next to `workspaces` (after line 19):

```swift
    /// The decoded global idle-eviction policy (#17), or nil when the config has no
    /// `idleEviction` block. Consumers (the sidebar → `TerminalSessionManager`) treat nil
    /// as disabled. Set on each successful load; preserved verbatim on `save()` so an app
    /// mutation never drops a hand-written block.
    @Published private(set) var idleEviction: IdleEvictionConfig?
```

In `load()`, set it on the clean paths. Replace the missing-file early return (lines 54-58):

```swift
        guard FileManager.default.fileExists(atPath: configURL.path) else {
            workspaces = []
            idleEviction = nil
            loadError = nil
            return
        }
```

Replace the empty/whitespace early return (lines 67-72):

```swift
            if String(data: raw, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? false {
                workspaces = []
                idleEviction = nil
                loadError = nil
                return
            }
```

In the success path, set it right after `workspaces = file.workspaces` (line 91):

```swift
            workspaces = file.workspaces
            idleEviction = file.idleEviction
            loadError = nil
```

(Leave the malformed and duplicate-id branches untouched: like `workspaces`, the last-known `idleEviction` is preserved when the file can't be parsed.)

In `save()`, preserve it. Replace the encode line (line 161):

```swift
            let data = try encoder.encode(
                WorkspaceFile(workspaces: workspaces, idleEviction: idleEviction))
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/WorkspaceStoreTests`
Expected: PASS (existing tests + 4 new).

- [ ] **Step 6: Commit**

```bash
git add Steward/Models/Workspace.swift Steward/Stores/WorkspaceStore.swift StewardTests/WorkspaceStoreTests.swift
git commit -m "#17: Decode and persist idleEviction config in WorkspaceStore"
```

---

## Task 3: pty-output activity callback

**Files:**
- Modify: `Steward/Terminal/TerminalPaneView.swift` (`ReadyDetectingTerminalView` ~167-195; `TerminalController` ~28, ~65-68)
- Modify: `StewardTests/TerminalControllerTests.swift`

**Interfaces:**
- Produces:
  - `ReadyDetectingTerminalView` gains `var onOutput: (() -> Void)?`, invoked on every `dataReceived(slice:)`.
  - `TerminalController` gains `var onActivity: (() -> Void)?`, fired from the view's `onOutput` (wired in init, mirroring `onBell`).

- [ ] **Step 1: Write the failing tests**

Append to `StewardTests/TerminalControllerTests.swift` (before the `controllerCleanup` property):

```swift
    /// The terminal view fires `onOutput` each time the child produces output — the signal the
    /// session manager turns into a "last activity" timestamp for idle-eviction (#17). Uses a
    /// missing path so no process launches; `dataReceived` is invoked directly.
    func testTerminalViewFiresOnOutput() {
        let controller = TerminalController(path: nonexistentPath())
        var fired = false
        controller.terminalView.onOutput = { fired = true }

        controller.terminalView.dataReceived(slice: ArraySlice([UInt8(0x41)]))

        XCTAssertTrue(fired)
    }

    /// The controller forwards the view's output signal through its own `onActivity`, so the
    /// owner wires activity against the controller rather than reaching into the view.
    func testControllerForwardsOnActivity() {
        let controller = TerminalController(path: nonexistentPath())
        var fired = false
        controller.onActivity = { fired = true }

        controller.terminalView.onOutput?()

        XCTAssertTrue(fired)
    }
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalControllerTests`
Expected: FAIL — `onOutput` / `onActivity` do not exist (compile error).

- [ ] **Step 3: Add the view callback**

In `Steward/Terminal/TerminalPaneView.swift`, add to `ReadyDetectingTerminalView` next to `onBell` (after line 178):

```swift
    /// Invoked each time the child process produces output (every `dataReceived`). The
    /// session manager uses this as a "last pty activity" signal for idle-eviction (#17).
    /// Delivered on the main thread (the `LocalProcess` default dispatch queue).
    var onOutput: (() -> Void)?
```

In `dataReceived(slice:)` (lines 180-187), fire it after the `super` call. Replace the method body:

```swift
    override func dataReceived(slice: ArraySlice<UInt8>) {
        super.dataReceived(slice: slice)
        onOutput?()
        guard !didFireFirstOutput else { return }
        didFireFirstOutput = true
        let callback = onFirstOutput
        onFirstOutput = nil
        callback?()
    }
```

- [ ] **Step 4: Add the controller callback and wire it**

In `TerminalController`, add next to `onBell` (after line 28):

```swift
    /// Called on the main actor each time the running program produces output. Forwarded from
    /// the terminal view's `onOutput`; the session manager uses it as the workspace's "last pty
    /// activity" timestamp for idle-eviction (#17). Set by the owner after init.
    var onActivity: (() -> Void)?
```

In `init`, wire it next to the `onBell` forwarding (after line 67):

```swift
        // Forward the view's output callback through this controller's `onActivity`, so the
        // owner tracks activity against the controller rather than the terminal view.
        self.terminalView.onOutput = { [weak self] in self?.onActivity?() }
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalControllerTests`
Expected: PASS (existing tests + 2 new).

- [ ] **Step 6: Commit**

```bash
git add Steward/Terminal/TerminalPaneView.swift StewardTests/TerminalControllerTests.swift
git commit -m "#17: Add pty-output activity callback to terminal"
```

---

## Task 4: idle tracking and sweep in `TerminalSessionManager`

**Files:**
- Modify: `Steward/Terminal/TerminalSessionManager.swift` (init ~62, `session(for:)` ~73-98, `setForeground` ~110-116, `evict` ~129-142)
- Modify: `StewardTests/TerminalSessionManagerTests.swift`

**Interfaces:**
- Consumes: `IdleEvictionConfig` (Task 1); `WorkspaceSession.stop()`; `TerminalController.onActivity` (Task 3).
- Produces (all `internal`, callable from `@testable` tests):
  - `init(now: @escaping () -> Date = { Date() })`.
  - `func setIdleEvictionConfig(_ config: IdleEvictionConfig)` — stores it and (re)schedules the sweep timer.
  - `func isSessionIdle(_ id: Workspace.ID) -> Bool` — pure decision: enabled AND not foreground AND left-foreground ≥ threshold AND output-quiet ≥ threshold.
  - `func evaluateIdleSessions()` — stops every cached session that is running and `isSessionIdle`.

- [ ] **Step 1: Add the stored state, clock, config setter, and sweep (no test yet — scaffolding the seam the tests drive)**

In `Steward/Terminal/TerminalSessionManager.swift`, add stored properties after `foregroundWorkspaceID` (line 60):

```swift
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
```

Replace `init() {}` (line 62):

```swift
    init(now: @escaping () -> Date = { Date() }) {
        self.now = now
    }
```

Add the config setter, sweep, and decision method just before the closing `}` of the class (after `evict`, line 142):

```swift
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
    /// `runningWorkspaceIDs` via its running-state subscription, greying the sidebar dot.
    func evaluateIdleSessions() {
        guard idleEvictionConfig.enabled else { return }
        for (id, session) in sessions where session.isRunning && isSessionIdle(id) {
            session.stop()
        }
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
```

In `session(for:)`, seed the timestamps and wire activity. After `openWorkspaceIDs.insert(workspace.id)` (line 77) and the existing `let id = workspace.id` (line 82), add the seeding (place it right after `let id = workspace.id`):

```swift
        // Seed both idle clocks at creation: a background-spawned session was never foreground,
        // so its grace period runs from now (#17).
        let createdAt = now()
        lastOutputAt[id] = createdAt
        leftForegroundAt[id] = createdAt
```

And wire `onActivity` next to the existing `onBell` wiring (after line 96, `session.claude.onBell = ...`):

```swift
        // Any pty output on either pane bumps the workspace's last-activity timestamp (#17).
        let bumpActivity: () -> Void = { [weak self] in
            guard let self else { return }
            self.lastOutputAt[id] = self.now()
        }
        session.claude.onActivity = bumpActivity
        session.shell.onActivity = bumpActivity
```

In `setForeground(_:)` (lines 110-116), stamp the outgoing workspace. Replace the method body:

```swift
    func setForeground(_ id: Workspace.ID?) {
        let previous = foregroundWorkspaceID
        foregroundWorkspaceID = id
        // Record when the outgoing workspace *left* the foreground — this is the moment its
        // out-of-foreground idle clock starts (#17). App-backgrounding passes nil, which still
        // stamps the workspace that was foreground.
        if let previous, previous != id { leftForegroundAt[previous] = now() }
        if let id, attentionWorkspaceIDs.contains(id) { attentionWorkspaceIDs.remove(id) }
    }
```

In `evict(_:)` (lines 129-142), clear the timestamp entries. Add before the closing `}` of the method (after `attentionWorkspaceIDs.remove(id)`):

```swift
        // Drop idle-tracking state so an evicted id doesn't linger in the timestamp maps (#17).
        lastOutputAt[id] = nil
        leftForegroundAt[id] = nil
```

- [ ] **Step 2: Write the failing tests**

Append to `StewardTests/TerminalSessionManagerTests.swift` (before the `managerCleanup` property):

```swift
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

        // Immediately after leaving, NOT idle — only the output clock (38 min) is past; the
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
        let session = manager.session(for: Workspace(id: "idle", name: "idle", path: dir.path, type: .code))
        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("idle"))

        manager.evaluateIdleSessions()

        XCTAssertFalse(session.isRunning)
        XCTAssertFalse(manager.runningWorkspaceIDs.contains("idle"))
        // Stop-only: the session is still cached, ready to restart with scrollback intact.
        XCTAssertTrue(manager.openWorkspaceIDs.contains("idle"))
        XCTAssertTrue(manager.hasSession(for: "idle"))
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
        let session = manager.session(for: Workspace(id: "keep", name: "keep", path: dir.path, type: .code))
        XCTAssertTrue(session.isRunning)

        manager.evaluateIdleSessions()

        XCTAssertTrue(session.isRunning)
        XCTAssertTrue(manager.runningWorkspaceIDs.contains("keep"))
    }
```

- [ ] **Step 3: Run the tests to verify they pass**

(Step 1 already added the implementation, so these should pass now.)
Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalSessionManagerTests`
Expected: PASS (existing tests + 8 new). If any new test fails to compile, the `internal` access on `isSessionIdle` / `evaluateIdleSessions` / `setIdleEvictionConfig` is the likely cause — confirm none are marked `private`.

- [ ] **Step 4: Commit**

```bash
git add Steward/Terminal/TerminalSessionManager.swift StewardTests/TerminalSessionManagerTests.swift
git commit -m "#17: Track idle time and sweep idle sessions in TerminalSessionManager"
```

---

## Task 5: wire the store's config into the manager

**Files:**
- Modify: `Steward/Views/WorkspaceListView.swift` (`body` `.onAppear`/`.onChange` ~37-47, helper near `updateForeground` ~51-54)

**Interfaces:**
- Consumes: `store.idleEviction` (Task 2); `TerminalSessionManager.setIdleEvictionConfig` (Task 4).

This task has no unit test (it wires a singleton to a SwiftUI view); it is verified by a green build, the existing UI test suite, and a manual check. Keep the change minimal.

- [ ] **Step 1: Push the config at launch and on change**

In `Steward/Views/WorkspaceListView.swift`, add an `.onChange` for the config alongside the existing modifiers in `body` (after line 46, `.onChange(of: controlActiveState) { updateForeground() }`):

```swift
        .onChange(of: store.idleEviction) { applyIdleEvictionConfig() }
```

In `.onAppear` (lines 37-40), call it once on launch so the loaded config is applied. Replace the `.onAppear` block:

```swift
        .onAppear {
            syncSelection()
            updateForeground()
            applyIdleEvictionConfig()
        }
```

Add the helper next to `updateForeground()` (after line 54):

```swift
    /// Push the global idle-eviction policy (#17) into the session manager. Re-run when the
    /// store reloads the config (the sidebar "Reload" button republishes `idleEviction`); a
    /// nil block means the policy is disabled.
    private func applyIdleEvictionConfig() {
        TerminalSessionManager.shared.setIdleEvictionConfig(store.idleEviction ?? .disabled)
    }
```

- [ ] **Step 2: Build and run the full test suite**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`
Expected: PASS — the whole suite (all `StewardTests`, `StewardUITests`) is green.

- [ ] **Step 3: Manual verification**

Add an enabled block with tiny thresholds to a throwaway config and confirm the policy fires. With the app pointed at a test config (`STEWARD_CONFIG_PATH`), add:

```jsonc
"idleEviction": { "enabled": true, "foregroundIdleMinutes": 1, "outputQuietMinutes": 1 }
```

Open two workspaces (both dots green), leave one selected, and wait ~1–2 min without switching to the other. The unselected, output-quiet workspace's dot should turn gray (its processes stopped) within one sweep (~30s) after crossing the threshold; the selected one stays green. Set `"enabled": false`, click Reload, and confirm no further auto-stops occur. Record the observed result in the commit/PR description.

- [ ] **Step 4: Commit**

```bash
git add Steward/Views/WorkspaceListView.swift
git commit -m "#17: Apply idle-eviction config from store at launch and reload"
```

---

## Self-Review

**Spec coverage:**
- Config (struct + `WorkspaceFile` + store, disabled-by-default, hand-editable) → Tasks 1, 2. ✔
- Last-output timestamp via pty output → Task 3 + Task 4 (`lastOutputAt`, `onActivity`). ✔
- `leftForegroundAt` "out of foreground for N minutes" semantic (stamp on leaving) → Task 4. ✔
- Hybrid AND sweep, stop-only, foreground exempt, sidebar dot via `runningWorkspaceIDs` → Task 4 (`isSessionIdle`, `evaluateIdleSessions`) + the stop-test asserting cached-but-not-running. ✔
- Injectable clock + exposed sweep/decision for tests → Task 4. ✔
- Timer trigger (enabled only when policy on) → Task 4 (`rescheduleIdleSweep`). ✔
- App wiring at launch + Reload → Task 5. ✔
- All spec tests (1–7) → Task 4's 8 tests + Task 1/2's decode tests. ✔
- Acceptance (reclaimed without user action, dot reflects change, disablable) → Task 4 stop-test + Task 5 manual check + disabled-by-default tests. ✔

**Placeholder scan:** No TBD/TODO; every code step shows complete code. ✔

**Type consistency:** `IdleEvictionConfig(enabled:foregroundIdleMinutes:outputQuietMinutes:)`, `.disabled`, `store.idleEviction: IdleEvictionConfig?`, `setIdleEvictionConfig(_:)`, `isSessionIdle(_:)`, `evaluateIdleSessions()`, `onOutput`, `onActivity`, `lastOutputAt`, `leftForegroundAt` are used identically across tasks. ✔

**Out of scope (per spec):** full evict mode, per-workspace overrides, auto-relaunch, settings UI. Not planned. ✔
