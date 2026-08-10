# Remote VM Workspaces (OrbStack) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-workspace `remoteCommand` prefix (e.g. `orb -m dev-vm`) that runs both terminal panes and workspace command buttons inside an OrbStack VM, while all file-based panes keep using the local `~/OrbStack` bridge path.

**Architecture:** No new execution machinery. Both panes stay local login shells; "remote" is only text typed into them (the claude pane's auto-run command gets the prefix, the shell pane auto-types the prefix). Workspace command buttons translate the bridge root to the VM path. Two automatic git behaviors (auto-pull, worktree "+") are hard-gated off for remote workspaces. Spec: `docs/superpowers/specs/2026-08-10-remote-vm-workspaces-design.md`.

**Tech Stack:** Swift / SwiftUI, XCTest, XcodeGen.

## Global Constraints

- Run unit tests with: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation` (never the `StewardUITests` scheme — it pops up the app GUI).
- To run a single test class, append e.g. `-only-testing:StewardTests/RemoteWorkspaceTests`.
- After creating any **new** file, run `xcodegen generate` (the project is generated from `project.yml`).
- Work directly on `main` (repo convention; no feature branch).
- Match surrounding comment style: doc comments explain *why*, reference the feature as "remote workspaces"; no change-narration comments.
- `TerminalController.spawn()` must not change — the design's core invariant.

---

### Task 1: `Workspace.remoteCommand` field

**Files:**
- Modify: `Steward/Models/Workspace.swift` (field after `claudeCommand` ~line 20; init ~line 119; computed helpers near `fizzyBoard` ~line 244)
- Create: `StewardTests/RemoteWorkspaceTests.swift`

**Interfaces:**
- Produces: `Workspace.remoteCommand: String?` (stored, optional, decodes nil when absent), `Workspace.resolvedRemoteCommand: String?` (trimmed, nil when unset/blank), `Workspace.isRemote: Bool`. All later tasks consume these.

- [ ] **Step 1: Write the failing tests**

Create `StewardTests/RemoteWorkspaceTests.swift`:

```swift
import XCTest

@testable import Steward

/// Tests for the remote-workspace model surface: the `remoteCommand` field decodes leniently
/// (absent in every pre-existing config), and `resolvedRemoteCommand` collapses blank/whitespace
/// to nil so "field cleared with spaces" reads the same as "never set".
final class RemoteWorkspaceTests: XCTestCase {
    func testResolvedRemoteCommandNilWhenAbsent() {
        let workspace = Workspace(name: "w", path: "/tmp")
        XCTAssertNil(workspace.resolvedRemoteCommand)
        XCTAssertFalse(workspace.isRemote)
    }

    func testResolvedRemoteCommandCollapsesBlankToNil() {
        let workspace = Workspace(name: "w", path: "/tmp", remoteCommand: "   ")
        XCTAssertNil(workspace.resolvedRemoteCommand)
        XCTAssertFalse(workspace.isRemote)
    }

    func testResolvedRemoteCommandTrims() {
        let workspace = Workspace(name: "w", path: "/tmp", remoteCommand: " orb -m dev-vm ")
        XCTAssertEqual(workspace.resolvedRemoteCommand, "orb -m dev-vm")
        XCTAssertTrue(workspace.isRemote)
    }

    func testDecodesConfigWithoutRemoteCommandKey() throws {
        let json = #"{"id":"a","name":"a","path":"/tmp"}"#
        let workspace = try JSONDecoder().decode(Workspace.self, from: Data(json.utf8))
        XCTAssertNil(workspace.remoteCommand)
    }
}
```

- [ ] **Step 2: Register the new file and verify the tests fail**

Run: `xcodegen generate`
Then: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/RemoteWorkspaceTests`
Expected: build FAILS — `Workspace` has no `remoteCommand` init parameter / `resolvedRemoteCommand`.

- [ ] **Step 3: Add the field, init parameter, and helpers**

In `Steward/Models/Workspace.swift`, directly after the `claudeCommand` property:

```swift
    /// Optional prefix that runs this workspace's terminal work on a remote machine — an OrbStack
    /// VM, e.g. `orb -m dev-vm` (remote workspaces). The claude pane prepends it to its command and
    /// the shell pane auto-types it, so everything that *executes* happens in the VM while the
    /// file-based panes keep reading the local `~/OrbStack` bridge `path`. Free-form shell text at
    /// the same trust level as `claudeCommand`. Absent in older configs → decodes to nil (a local
    /// workspace); read `resolvedRemoteCommand` for the nil/blank-collapsed value.
    var remoteCommand: String?
```

In the memberwise `init` (~line 119): add `remoteCommand: String? = nil,` after the `claudeCommand` parameter, and `self.remoteCommand = remoteCommand` after `self.claudeCommand = claudeCommand`.

Near `fizzyBoard` (~line 244), add:

```swift
    /// The remote prefix (remote workspaces), trimmed and collapsed to nil when unset or blank —
    /// so a field cleared with spaces reads the same as "local workspace". Keeps every reader from
    /// re-spelling the trim.
    var resolvedRemoteCommand: String? {
        let trimmed = remoteCommand?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty ?? true) ? nil : trimmed
    }

    /// Whether this workspace runs its terminals on a remote machine. Gates the automatic git
    /// machinery (auto-pull, the worktree "+") that would otherwise run Mac-side git — with the
    /// Mac's credentials — against the personal repo over the bridge path.
    var isRemote: Bool { resolvedRemoteCommand != nil }
```

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/RemoteWorkspaceTests`
Expected: 4 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add Steward/Models/Workspace.swift StewardTests/RemoteWorkspaceTests.swift Steward.xcodeproj
git commit -m "Remote workspaces: add Workspace.remoteCommand field"
```

---

### Task 2: Bridge-path → VM-path translation helper

**Files:**
- Modify: `Steward/Terminal/TerminalController.swift` (next to `rootedCommand`, ~line 254)
- Test: `StewardTests/TerminalControllerTests.swift` (append next to the `rootedCommand` tests, ~line 262)

**Interfaces:**
- Produces: `TerminalController.vmWorkspaceRoot(forBridgePath: String) -> String?` — `/Users/<user>/OrbStack/<machine>/<vmPath>` → `/<vmPath>`; nil for any non-bridge path. Input is always an *expanded* path (Steward tilde-expands at init), never a literal `~` form. Task 4 consumes this.

- [ ] **Step 1: Write the failing tests**

Append to `StewardTests/TerminalControllerTests.swift`:

```swift
    func testVMWorkspaceRootTranslatesBridgePath() {
        XCTAssertEqual(
            TerminalController.vmWorkspaceRoot(
                forBridgePath: "/Users/adi/OrbStack/dev-vm/home/adi/code/proj"),
            "/home/adi/code/proj")
    }

    func testVMWorkspaceRootMachineRootTranslatesToVMRoot() {
        XCTAssertEqual(
            TerminalController.vmWorkspaceRoot(forBridgePath: "/Users/adi/OrbStack/dev-vm"), "/")
    }

    func testVMWorkspaceRootNilForNonBridgePaths() {
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: "/Users/adi/code/proj"))
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: "/opt/OrbStack/dev-vm/home"))
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: "/Users/adi/OrbStackX/vm/p"))
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: ""))
    }
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalControllerTests`
Expected: build FAILS — `vmWorkspaceRoot` not defined.

- [ ] **Step 3: Implement the helper**

In `Steward/Terminal/TerminalController.swift`, directly below `rootedCommand`:

```swift
    /// Translate an OrbStack bridge path — `/Users/<user>/OrbStack/<machine>/<vmPath>` — to the
    /// path the same directory has *inside* the VM (`/<vmPath>`), or nil when `path` isn't a
    /// bridge path. Remote workspaces root their command buttons at the translated path: the
    /// buttons type into a VM shell, where the Mac-side bridge path doesn't exist. Expects an
    /// already-expanded path (both `TerminalController.path` and `Workspace.expandedPath` are).
    /// Pure and static so the string surgery is unit-testable, like `rootedCommand`.
    static func vmWorkspaceRoot(forBridgePath path: String) -> String? {
        let components = (path as NSString).pathComponents
        // ["/", "Users", "<user>", "OrbStack", "<machine>", <vmPath components...>]
        guard components.count >= 5, components.first == "/",
            components[1] == "Users", components[3] == "OrbStack"
        else { return nil }
        return "/" + components.dropFirst(5).joined(separator: "/")
    }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalControllerTests`
Expected: PASS (all, including the 3 new ones).

- [ ] **Step 5: Commit**

```bash
git add Steward/Terminal/TerminalController.swift StewardTests/TerminalControllerTests.swift
git commit -m "Remote workspaces: add bridge-path to VM-path translation"
```

---

### Task 3: `TerminalController` command-root override

**Files:**
- Modify: `Steward/Terminal/TerminalController.swift` (stored properties ~line 25; `init` ~line 82; `runInWorkspaceRoot` ~line 165)
- Test: `StewardTests/TerminalControllerTests.swift`

**Interfaces:**
- Consumes: nothing new.
- Produces: `TerminalController.init(path:commandProvider:shell:commandRoot:)` with `commandRoot: String? = nil`; `let commandRoot: String?`; internal `var workspaceRootForCommands: String` (`commandRoot ?? path`) used by `runInWorkspaceRoot`. Task 4 passes `commandRoot`.

- [ ] **Step 1: Write the failing test**

Append to `StewardTests/TerminalControllerTests.swift`:

```swift
    func testCommandRootOverridesWorkspaceRootForCommands() {
        let overridden = TerminalController(path: "/", commandRoot: "/home/adi/proj")
        XCTAssertEqual(overridden.workspaceRootForCommands, "/home/adi/proj")
        overridden.stop()

        let plain = TerminalController(path: "/")
        XCTAssertEqual(plain.workspaceRootForCommands, "/")
        plain.stop()
    }
```

- [ ] **Step 2: Run test to verify it fails**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalControllerTests`
Expected: build FAILS — no `commandRoot` parameter / `workspaceRootForCommands`.

- [ ] **Step 3: Implement**

In `TerminalController`, after the `shell` property:

```swift
    /// Root used for `runInWorkspaceRoot` when it must differ from the spawn cwd. Remote
    /// workspaces set this to the translated VM path: their command buttons type into a VM shell,
    /// where the Mac-side bridge `path` (which must stay the spawn cwd) doesn't exist. Nil — every
    /// local workspace — falls back to `path`.
    let commandRoot: String?

    /// The root command buttons cd to: the injected VM path for a remote workspace, else `path`.
    var workspaceRootForCommands: String { commandRoot ?? path }
```

Change the init signature to:

```swift
    init(
        path: String, commandProvider: (() -> String?)? = nil, shell: String? = nil,
        commandRoot: String? = nil
    ) {
```

and add `self.commandRoot = commandRoot` next to the other stored-property assignments.

Change `runInWorkspaceRoot`:

```swift
    func runInWorkspaceRoot(_ command: String) {
        run(Self.rootedCommand(command, workspaceRoot: workspaceRootForCommands))
    }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalControllerTests`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add Steward/Terminal/TerminalController.swift StewardTests/TerminalControllerTests.swift
git commit -m "Remote workspaces: let command buttons target an overridden root"
```

---

### Task 4: `WorkspaceSession` remote wiring

**Files:**
- Modify: `Steward/Terminal/TerminalSessionManager.swift` (`WorkspaceSession.init`, ~lines 283–310)
- Test: `StewardTests/TerminalSessionManagerTests.swift`

**Interfaces:**
- Consumes: `Workspace.resolvedRemoteCommand` (Task 1), `TerminalController.vmWorkspaceRoot(forBridgePath:)` (Task 2), `TerminalController.init(... commandRoot:)` (Task 3).
- Produces: for a remote workspace — claude pane command `"<remoteCommand> <claudeCommand ?? "claude">"`, shell pane auto-types `remoteCommand` and carries the translated `commandRoot`. Local workspaces are byte-for-byte unchanged.

- [ ] **Step 1: Write the failing tests**

Append to `StewardTests/TerminalSessionManagerTests.swift` (top-level test methods on the existing class; match its style):

```swift
    func testRemoteWorkspacePrefixesBothPanes() {
        let workspace = Workspace(
            name: "r", path: "/Users/x/OrbStack/dev-vm/home/x/proj",
            remoteCommand: "orb -m dev-vm")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        // The prefixed command's first token isn't `claude`, so resolveClaudeCommand passes it
        // through verbatim — no Mac-side ~/.claude/projects lookup (the VM keeps its own store).
        XCTAssertEqual(session.claude.commandProvider?(), "orb -m dev-vm claude")
        XCTAssertEqual(session.shell.commandProvider?(), "orb -m dev-vm")
        XCTAssertEqual(session.shell.commandRoot, "/home/x/proj")
    }

    func testRemoteWorkspaceKeepsClaudeCommandOverride() {
        let workspace = Workspace(
            name: "r", path: "/Users/x/OrbStack/dev-vm/home/x/proj",
            claudeCommand: "claude --model opus", remoteCommand: "orb -m dev-vm")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        XCTAssertEqual(session.claude.commandProvider?(), "orb -m dev-vm claude --model opus")
    }

    func testLocalWorkspaceShellHasNoProviderOrCommandRoot() {
        let workspace = Workspace(name: "l", path: "/tmp")
        let session = WorkspaceSession(workspace: workspace)
        defer { session.stop() }

        XCTAssertNil(session.shell.commandProvider)
        XCTAssertNil(session.shell.commandRoot)
    }
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalSessionManagerTests`
Expected: `testRemoteWorkspacePrefixesBothPanes` and `testRemoteWorkspaceKeepsClaudeCommandOverride` FAIL (claude provider returns the un-prefixed command; shell provider/commandRoot are nil). `testLocalWorkspaceShellHasNoProviderOrCommandRoot` may already pass.

- [ ] **Step 3: Implement in `WorkspaceSession.init`**

Replace the line `let base = workspace.claudeCommand ?? "claude"` with:

```swift
        // A remote workspace prefixes both panes with its remote command (e.g. `orb -m dev-vm`):
        // the claude pane runs claude inside the VM, the shell pane drops into a VM shell. The
        // prefixed command's first token is no longer `claude`, so `resolveClaudeCommand` returns
        // it verbatim — no Mac-side session lookup, by design (the VM keeps its own store; the
        // user resumes with /resume in-pane).
        let remote = workspace.resolvedRemoteCommand
        let claudeBase = workspace.claudeCommand ?? "claude"
        let base = remote.map { "\($0) \(claudeBase)" } ?? claudeBase
```

Replace the line `shell = TerminalController(path: workspace.expandedPath)` with:

```swift
        // The shell pane of a remote workspace auto-types the remote command into its local login
        // shell, landing in a VM shell at the translated cwd; command buttons then cd to the VM
        // path (`commandRoot`), since the bridge path doesn't exist inside the VM. A remote
        // workspace whose path isn't a bridge path keeps the Mac root — the cd then fails visibly
        // in-pane rather than running the command in the wrong directory.
        shell = TerminalController(
            path: workspace.expandedPath,
            commandProvider: remote.map { command in { command } },
            commandRoot: remote != nil
                ? TerminalController.vmWorkspaceRoot(forBridgePath: workspace.expandedPath) : nil
        )
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/TerminalSessionManagerTests`
Expected: PASS (all, including the 3 new ones).

- [ ] **Step 5: Commit**

```bash
git add Steward/Terminal/TerminalSessionManager.swift StewardTests/TerminalSessionManagerTests.swift
git commit -m "Remote workspaces: run both panes through the remote prefix"
```

---

### Task 5: Hard-gate auto-pull for remote workspaces

**Files:**
- Modify: `Steward/Git/AutoPullCoordinator.swift` (`activate`, ~line 76)
- Test: `StewardTests/AutoPullCoordinatorTests.swift`

**Interfaces:**
- Consumes: `Workspace.isRemote` (Task 1).
- Produces: `activate(_:)` is a no-op for remote workspaces regardless of the user's auto-pull toggle.

- [ ] **Step 1: Write the failing test**

In `StewardTests/AutoPullCoordinatorTests.swift`, add a `remoteCommand: String? = nil` parameter to the `makeRepoWorkspace` helper and pass it through to the `Workspace` initializer:

```swift
    private func makeRepoWorkspace(
        id: String = "a", autoPull: Bool? = true, archivedAt: Date? = nil,
        remoteCommand: String? = nil
    ) throws -> Workspace {
        let dir = tempDir.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data().write(to: dir.appendingPathComponent(".git"))
        return Workspace(
            id: id, name: id, path: dir.path, remoteCommand: remoteCommand,
            archivedAt: archivedAt, autoPullOnActivate: autoPull)
    }
```

Then add the test (mirror `testToggleOffSkips`'s shape — construct the coordinator and box the same way that test does):

```swift
    /// A remote workspace never auto-pulls, even with the toggle on: the pull would run Mac-side
    /// git — with the Mac's credentials — against the personal repo over the bridge path, the
    /// exact account mixing remote workspaces exist to prevent. A hard gate, not a default.
    func testRemoteWorkspaceSkips() async throws {
        let box = Box()
        let coordinator = makeCoordinator(box: box)
        coordinator.activate(
            try makeRepoWorkspace(autoPull: true, remoteCommand: "orb -m dev-vm"))
        await drain()
        XCTAssertTrue(box.pulls.isEmpty)
    }
```

(If the file's other skip-tests use a different settle helper than `drain()`, use whatever `testToggleOffSkips` uses.)

- [ ] **Step 2: Run test to verify it fails**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/AutoPullCoordinatorTests`
Expected: `testRemoteWorkspaceSkips` FAILS (a pull was recorded).

- [ ] **Step 3: Add the gate**

In `AutoPullCoordinator.activate`, extend the guard (and its doc comment's no-op list — add "a remote workspace"):

```swift
        guard let workspace,
              workspace.autoPullsOnActivate,
              !workspace.isRemote,
              workspace.isGitRepository,
              !workspace.isArchived,
              !inFlight.contains(workspace.id) else { return }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/AutoPullCoordinatorTests`
Expected: PASS (all).

- [ ] **Step 5: Commit**

```bash
git add Steward/Git/AutoPullCoordinator.swift StewardTests/AutoPullCoordinatorTests.swift
git commit -m "Remote workspaces: never auto-pull over the bridge"
```

---

### Task 6: Disable the worktree "+" for remote workspaces

**Files:**
- Modify: `Steward/Views/WorkspaceListView.swift` — three sites: the row's `onAddWorktree` closure (~line 453), `addWorktree(for:)` (~line 833), `repoParent` (~line 1285... the `guard parent.parentID == nil, isGitRepository(parent)` line, ~1293)

**Interfaces:**
- Consumes: `Workspace.isRemote` (Task 1).
- Produces: no worktree affordance (row "+", ⇧-click, File-menu "New Worktree…") for a remote workspace. Covers both worktree kinds: plain worktrees (the session-pinning hook passes a Mac-side `--settings` path that doesn't exist in the VM) and git worktrees (untested Mac-side `git worktree add` on the bridge; f-104 prompt seeding would launch the Mac's claude).

This is SwiftUI view plumbing with no unit-test seam (the gates live in private view helpers); the logic being gated is one boolean from Task 1, already tested. Verify by build + the manual pass in Task 8.

- [ ] **Step 1: Gate the row affordance**

At the row's `onAddWorktree:` (~line 453), change the condition:

```swift
                onAddWorktree: store.canMutate && !workspace.isRemote
                    ? { shiftHeld in
```

(body unchanged). Add one comment line above it, matching the existing comment block's style:

```swift
                // Remote workspaces get no worktree affordance: both worktree kinds would run
                // Mac-side machinery against the VM bridge (see the remote-workspaces spec).
```

- [ ] **Step 2: Gate `addWorktree(for:)`** (defends the File-menu/shortcut routes)

At the top of `addWorktree(for:)` (~line 833):

```swift
    private func addWorktree(for workspace: Workspace) {
        guard !workspace.isRemote else { return }
```

- [ ] **Step 3: Gate `repoParent`** (the menu-bar "New Worktree…" resolution)

In the computed helper around line 1293, extend the final guard:

```swift
        guard parent.parentID == nil, !parent.isRemote, isGitRepository(parent) else { return nil }
```

- [ ] **Step 4: Build and run the full unit suite**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`
Expected: builds; all tests PASS (no behavior change for local workspaces).

- [ ] **Step 5: Commit**

```bash
git add Steward/Views/WorkspaceListView.swift
git commit -m "Remote workspaces: disable the worktree affordances"
```

---

### Task 7: Settings sheet field

**Files:**
- Modify: `Steward/Models/WorkspaceSettings.swift`
- Modify: `Steward/Stores/WorkspaceStore.swift` (`setWorkspaceSettings`, ~line 362)
- Modify: `Steward/Views/WorkspaceSettingsView.swift` (state ~line 42; seeding ~line 71; a new Section after the "GitHub CLI" Section ~line 129; `onSave` ~line 196; trimmed helper ~line 278)
- Test: `StewardTests/WorkspaceStoreTests.swift`

**Interfaces:**
- Consumes: `Workspace.remoteCommand` (Task 1).
- Produces: `WorkspaceSettings.remoteCommand: String? = nil`; `setWorkspaceSettings` persists it; the sheet edits it.

- [ ] **Step 1: Write the failing test**

In `StewardTests/WorkspaceStoreTests.swift`, next to the existing `setWorkspaceSettings` round-trip tests (~line 459 onward; the class already has `configURL` set up), add:

```swift
    /// `setWorkspaceSettings` persists the remote command (remote workspaces) and it round-trips
    /// through a reload; setting it back to nil clears the key.
    func testSetWorkspaceSettingsPersistsRemoteCommand() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil, remoteCommand: "orb -m dev-vm"),
            for: "a")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "a" }
        XCTAssertEqual(reloaded?.remoteCommand, "orb -m dev-vm")
        XCTAssertTrue(reloaded?.isRemote ?? false)

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil, remoteCommand: nil),
            for: "a")
        XCTAssertNil(WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "a" }?.remoteCommand)
    }
```

(Field order in the initializer call must match the struct's declaration order; `remoteCommand` goes last.)

- [ ] **Step 2: Run test to verify it fails**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation -only-testing:StewardTests/WorkspaceStoreTests`
Expected: build FAILS — `WorkspaceSettings` has no `remoteCommand`.

- [ ] **Step 3: Implement**

`WorkspaceSettings.swift` — add as the last field:

```swift
    /// The remote prefix that runs this workspace's terminals in a VM (remote workspaces), e.g.
    /// `orb -m dev-vm`; nil (blank field) means a local workspace.
    var remoteCommand: String? = nil
```

`WorkspaceStore.setWorkspaceSettings` — add alongside the other assignments:

```swift
        workspaces[index].remoteCommand = settings.remoteCommand
```

`WorkspaceSettingsView.swift`:
- State (next to `ghCommand`, ~line 42): `@State private var remoteCommand: String`
- Seed (next to the others, ~line 71): `_remoteCommand = State(initialValue: workspace.remoteCommand ?? "")`
- New Section directly after the "GitHub CLI" Section:

```swift
                // The remote prefix (remote workspaces): its own section — it changes where the
                // terminals *execute*, orthogonal to the GitHub/git behavior above.
                Section {
                    TextField("Remote command", text: $remoteCommand, prompt: Text("orb -m dev-vm"))
                } header: {
                    Text("Remote")
                } footer: {
                    Text("Prefix that runs this workspace's terminals on a remote machine, e.g. orb -m dev-vm for an OrbStack VM (with the workspace path on the ~/OrbStack bridge). Leave blank for a local workspace. Auto-pull and worktrees are disabled while set, and the branch menu's Fetch/Pull/Push still run Mac-side git — push and pull from the VM shell instead.")
                }
```

- Trimmed helper (next to `trimmedGhCommand`, ~line 278):

```swift
    private var trimmedRemoteCommand: String? {
        let trimmed = remoteCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
```

- `onSave` (~line 196): add `remoteCommand: trimmedRemoteCommand` as the last `WorkspaceSettings` argument.

- [ ] **Step 4: Run the full unit suite**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`
Expected: PASS (all — the `= nil` default keeps every existing `WorkspaceSettings(...)` call site compiling).

- [ ] **Step 5: Commit**

```bash
git add Steward/Models/WorkspaceSettings.swift Steward/Stores/WorkspaceStore.swift Steward/Views/WorkspaceSettingsView.swift StewardTests/WorkspaceStoreTests.swift
git commit -m "Remote workspaces: edit the remote command from the settings sheet"
```

---

### Task 8: Documentation + full verification

**Files:**
- Modify: `README.md`
- Reference: the manual checklist in `docs/superpowers/specs/2026-08-10-remote-vm-workspaces-design.md` (Phase 0 table + the button-after-Restart row)

- [ ] **Step 1: Add a README section**

After the "Plain worktrees (non-git workspaces)" section, add:

```markdown
## Remote workspaces (OrbStack VMs)

A workspace with a **remote command** set (per-workspace settings, e.g. `orb -m dev-vm`) runs
everything that *executes* inside an OrbStack Linux VM, while the file-based panes stay local:
the workspace path is the OrbStack bridge (`~/OrbStack/<machine>/…`), which the file browser,
editor, diff, and FSEvents watcher treat as an ordinary folder. The claude pane prepends the
prefix to its command (so `claude` runs in the VM, against the VM's own `~/.claude` — separate
account, history, and memory), the shell pane auto-types the prefix to drop into a VM shell, and
command buttons `cd` to the *translated* VM path since the bridge path doesn't exist inside the
VM. Built for keeping two Claude/GitHub identities fully apart (work Mac, personal VM); design
and threat model in `docs/superpowers/specs/2026-08-10-remote-vm-workspaces-design.md`.

Deliberate limits: auto-pull and the worktree "+" are disabled for remote workspaces (both would
run Mac-side git — with the Mac's credentials — against the VM's repo over the bridge), the
branch menu's Fetch/Pull/Push still run Mac-side git (push/pull from the VM shell instead), and
there is no auto-resume — Claude's session store lives in the VM, so use `/resume` in-pane.
```

- [ ] **Step 2: Run the full unit suite one last time**

Run: `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`
Expected: PASS.

- [ ] **Step 3: Manual verification (user-run, listed for handoff)**

Ask the user to re-run the spec's Phase 0 table against a workspace configured **via the new settings field** (not hand-set commands), plus the new row: click a command button immediately after Restart — it must execute in the VM shell. Also confirm a remote workspace's sidebar row shows no worktree "+".

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "Remote workspaces: document the OrbStack setup"
```
