import XCTest
@testable import Steward

/// Unit tests for `WorkspaceStore` — the pure load/save/mutate logic PLAN.md flags as the
/// part "most likely to break silently". Each test points the store at a throwaway file in
/// a unique temp directory, so nothing touches the real `~/.config/steward`.
@MainActor
final class WorkspaceStoreTests: XCTestCase {
    private var tempDir: URL!
    private var configURL: URL!

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated properties below is
    // warning-free — XCTest awaits them on the main actor.
    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        // The store is responsible for creating the config dir on save, so we deliberately
        // do NOT pre-create it here.
        configURL = tempDir.appendingPathComponent("workspaces.json")
    }

    override func tearDown() async throws {
        // Restore write permission first: a test that failed mid-way may have left the directory
        // read-only (see `setConfigDirWritable`), which would block the cleanup.
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: tempDir.path)
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func writeConfig(_ contents: String) throws {
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        try contents.write(to: configURL, atomically: true, encoding: .utf8)
    }

    // MARK: - Loading

    /// JSON5 niceties — `//` comments and trailing commas — load correctly, and all
    /// fields (including the optionals) decode. This is the core "hand-edits are reflected"
    /// acceptance criterion.
    func testLoadsJSON5WithCommentsAndTrailingCommas() throws {
        try writeConfig("""
        {
          // the projects I'm juggling
          "workspaces": [
            {
              "id": "steward",
              "name": "Steward",
              "path": "~/code/ghcom/adimoldovan/steward",
              "type": "code",            // legacy key: no longer modeled, ignored on load
              "claudeCommand": "claude",
              "ghCommand": "ghe",        // trailing comma below is legal in JSON5
            },
            {
              "id": "notes",
              "name": "Notes",
              "path": "~/notes",
            },
          ],
        }
        """)

        let store = WorkspaceStore(configURL: configURL)

        XCTAssertNil(store.loadError)
        XCTAssertEqual(store.workspaces.count, 2)

        let steward = store.workspaces[0]
        XCTAssertEqual(steward.id, "steward")
        XCTAssertEqual(steward.name, "Steward")
        XCTAssertEqual(steward.claudeCommand, "claude")
        XCTAssertEqual(steward.ghCommand, "ghe")

        let notes = store.workspaces[1]
        XCTAssertEqual(notes.name, "Notes")
        // Optionals absent in the file decode to nil, not a crash.
        XCTAssertNil(notes.claudeCommand)
        XCTAssertNil(notes.ghCommand)
    }

    /// The broader JSON5 surface a hand-editor may lean on — block comments, single-quoted
    /// strings, and unquoted keys — all load, since `.json5Allowed` accepts them.
    func testLoadsBroaderJSON5Syntax() throws {
        try writeConfig("""
        {
          /* block comment */
          workspaces: [          // unquoted key above
            {
              id: 'steward',      // single-quoted strings, unquoted keys
              name: 'Steward',
              path: '~/code/steward',
              type: 'code',
              pullRequestsFilter: 'none',
            },
          ],
        }
        """)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNil(store.loadError)
        XCTAssertEqual(store.workspaces.count, 1)
        XCTAssertEqual(store.workspaces[0].id, "steward")
        // `"none"` decodes to the renamed case, not nil.
        XCTAssertEqual(store.workspaces[0].pullRequestsFilter, .noPullRequests)
    }

    /// `~` in a stored path expands for use, while the raw stored value is preserved.
    func testTildeExpansion() throws {
        let workspace = Workspace(id: "w", name: "W", path: "~/projects/w")
        let home = FileManager.default.homeDirectoryForCurrentUser.path

        XCTAssertEqual(workspace.path, "~/projects/w")
        XCTAssertFalse(workspace.expandedPath.hasPrefix("~"))
        XCTAssertEqual(workspace.expandedPath, "\(home)/projects/w")
    }

    /// The "+" folder picker (#18) turns a chosen directory into a workspace: name from the
    /// folder, path stored home-relative, and a fresh UUID id.
    func testForFolderDerivesWorkspaceFromURL() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let url = home.appendingPathComponent("projects/my-app", isDirectory: true)

        let workspace = Workspace.forFolder(at: url)

        XCTAssertEqual(workspace.name, "my-app")
        XCTAssertEqual(workspace.path, "~/projects/my-app")
        XCTAssertEqual(workspace.expandedPath, "\(home.path)/projects/my-app")
        XCTAssertNil(workspace.claudeCommand)
        XCTAssertNotNil(UUID(uuidString: workspace.id), "id should be a generated UUID")
    }

    /// A folder outside the home directory keeps its absolute path (no `~` to abbreviate).
    func testForFolderKeepsAbsolutePath() {
        let url = URL(fileURLWithPath: "/opt/notes", isDirectory: true)

        let workspace = Workspace.forFolder(at: url)

        XCTAssertEqual(workspace.name, "notes")
        XCTAssertEqual(workspace.path, "/opt/notes")
    }

    /// Each call mints a distinct id, so the factory never produces colliding ids even from
    /// the same folder (the sidebar dedups same-folder picks separately, by path).
    func testForFolderGeneratesUniqueIDs() {
        let url = URL(fileURLWithPath: "/tmp/repo", isDirectory: true)

        XCTAssertNotEqual(Workspace.forFolder(at: url).id, Workspace.forFolder(at: url).id)
    }

    /// A missing config file is first-run, not an error: empty list, no `loadError`.
    func testMissingFileYieldsEmptyListNoError() {
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertNil(store.loadError)
    }

    // MARK: - Persistence

    /// add / remove / move each persist: a fresh store reading the same file sees the
    /// mutation. Covers the "add/remove/reorder persist" acceptance criterion.
    func testMutationsPersistAcrossReload() {
        let store = WorkspaceStore(configURL: configURL)

        let a = Workspace(id: "a", name: "Alpha", path: "~/a")
        let b = Workspace(id: "b", name: "Bravo", path: "~/b")
        let c = Workspace(id: "c", name: "Charlie", path: "~/c")
        store.add(a)
        store.add(b)
        store.add(c)

        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["a", "b", "c"])

        // Reorder: move "c" in front of "a". All three are ungrouped top-level roots, so `moveRoots`
        // reorders them exactly like a flat move.
        store.moveRoots(ids: ["c"], before: "a", group: nil)
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["c", "a", "b"])

        // Remove the middle one by id.
        store.remove(ids: ["a"])
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["c", "b"])
    }

    /// A full encode → decode round-trip preserves every field, including optionals that
    /// are present on one workspace and absent on another.
    func testRoundTripPreservesAllFields() {
        let store = WorkspaceStore(configURL: configURL)
        let full = Workspace(
            id: "full", name: "Full", path: "~/full",
            claudeCommand: "/usr/local/bin/claude", ghCommand: "ghe", group: "Work",
            pullRequestsFilter: .noPullRequests
        )
        let sparse = Workspace(id: "sparse", name: "Sparse", path: "~/sparse")
        store.add(full)
        store.add(sparse)

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        XCTAssertEqual(reloaded, [full, sparse])
    }

    /// A failed write sets `saveError` — the sidebar renders it (card-#166) so a mutation that
    /// never reached disk doesn't silently vanish on the next launch — and the next successful
    /// save clears it again.
    func testSaveErrorIsSetOnWriteFailureAndClearedOnSuccess() throws {
        try writeConfig(#"{ "workspaces": [] }"#)
        let store = WorkspaceStore(configURL: configURL)

        try setConfigDirWritable(false)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        // Memory and disk have diverged: the workspace is in the list but nothing was written.
        XCTAssertEqual(store.workspaces.map(\.id), ["a"])
        XCTAssertTrue(try XCTUnwrap(store.saveError).contains(configURL.path))

        try setConfigDirWritable(true)
        store.add(Workspace(id: "b", name: "Bravo", path: "~/b"))

        XCTAssertNil(store.saveError)
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["a", "b"])
    }

    /// A reload that resyncs memory from disk clears a stale `saveError` — otherwise the banner
    /// (card-#166) would be stuck, since a later `loadError` disables the saves that clear it.
    func testSuccessfulReloadClearsSaveError() throws {
        try writeConfig(#"{ "workspaces": [] }"#)
        let store = WorkspaceStore(configURL: configURL)

        try setConfigDirWritable(false)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        XCTAssertNotNil(store.saveError)

        try setConfigDirWritable(true)
        store.load()

        // The unwritten mutation is gone, so there's no divergence left to report.
        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertNil(store.saveError)
    }

    /// A reload that *fails* keeps `saveError`: it leaves the unwritten mutation in memory, so the
    /// divergence is still real — and `loadError` describes a different problem, not that one.
    func testFailedReloadKeepsSaveError() throws {
        try writeConfig(#"{ "workspaces": [] }"#)
        let store = WorkspaceStore(configURL: configURL)

        try setConfigDirWritable(false)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        XCTAssertNotNil(store.saveError)

        try setConfigDirWritable(true)
        try writeConfig("{ not json at all")
        store.load()

        XCTAssertNotNil(store.loadError)
        XCTAssertEqual(store.workspaces.map(\.id), ["a"])
        XCTAssertNotNil(store.saveError)
    }

    /// The missing-file branch clears the flag too — it empties the list, so memory agrees with the
    /// absent file and there's no divergence left to report.
    func testReloadOfMissingFileClearsSaveError() throws {
        try writeConfig(#"{ "workspaces": [] }"#)
        let store = WorkspaceStore(configURL: configURL)

        try setConfigDirWritable(false)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        XCTAssertNotNil(store.saveError)

        try setConfigDirWritable(true)
        try FileManager.default.removeItem(at: configURL)
        store.load()

        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertNil(store.saveError)
    }

    /// Same as `testFailedReloadKeepsSaveError` for the other early return that must keep the flag:
    /// duplicate ids, which are rejected by hand rather than by a thrown decode error.
    func testReloadWithDuplicateIDsKeepsSaveError() throws {
        try writeConfig(#"{ "workspaces": [] }"#)
        let store = WorkspaceStore(configURL: configURL)

        try setConfigDirWritable(false)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        XCTAssertNotNil(store.saveError)

        try setConfigDirWritable(true)
        try writeConfig("""
        {
          "workspaces": [
            { "id": "dupe", "name": "One", "path": "~/one" },
            { "id": "dupe", "name": "Two", "path": "~/two" },
          ],
        }
        """)
        store.load()

        XCTAssertNotNil(store.loadError)
        XCTAssertEqual(store.workspaces.map(\.id), ["a"])
        XCTAssertNotNil(store.saveError)
    }

    /// Flips the config directory's write permission. Read-only, the atomic write can't create its
    /// temporary file, so `save()` fails while the config itself still reads back fine.
    private func setConfigDirWritable(_ writable: Bool) throws {
        // Permissions don't restrain root, so the write would succeed and the test would fail with a
        // baffling "saveError was nil". Only relevant if the suite ever runs in a root CI container.
        try XCTSkipIf(getuid() == 0, "0o500 doesn't stop root from writing")
        try FileManager.default.setAttributes(
            [.posixPermissions: writable ? 0o700 : 0o500], ofItemAtPath: tempDir.path)
    }

    // MARK: - Folder lookup (f-169)

    /// `workspace(atExpandedPath:)` matches on the expanded path, so a `~/…` entry and the absolute
    /// form of the same folder resolve to one another — what lets "Add Workspace" recognize a folder
    /// it already holds. An unrelated folder matches nothing.
    func testWorkspaceAtExpandedPathMatchesTildeAndAbsoluteForms() {
        let store = WorkspaceStore(configURL: configURL)
        let home = NSHomeDirectory()
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        store.add(Workspace(id: "b", name: "Bravo", path: "\(home)/b"))

        XCTAssertEqual(store.workspace(atExpandedPath: "\(home)/a")?.id, "a")
        XCTAssertEqual(store.workspace(atExpandedPath: "\(home)/b")?.id, "b")
        XCTAssertNil(store.workspace(atExpandedPath: "\(home)/nope"))
    }

    /// When several rows share one folder — a plain worktree (f-189) shares its parent's — the root
    /// wins over the child, even in a hand-written config that lists the child first (the order
    /// `addWorktree` never produces).
    func testWorkspaceAtExpandedPathPrefersRootOverWorktreeSharingTheFolder() throws {
        try writeConfig("""
        {
          "workspaces": [
            { "id": "plain", "name": "Plain", "path": "~/repo", "parentID": "repo" },
            { "id": "repo", "name": "Repo", "path": "~/repo" },
          ],
        }
        """)
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertEqual(
            store.workspace(atExpandedPath: "\(NSHomeDirectory())/repo")?.id, "repo")
    }

    /// An archived row (#89) still matches its folder — so the pick can unarchive and select it —
    /// but loses to a visible row on the same folder. Once every match is archived, the root wins
    /// again, so the folder never resolves to a child while its parent is also archived.
    func testWorkspaceAtExpandedPathPrefersVisibleOverArchived() throws {
        // Child-first, as in the root-preference test: with the parent first, array order alone
        // would satisfy the all-archived assertion below and the root preference wouldn't be tested.
        try writeConfig("""
        {
          "workspaces": [
            { "id": "plain", "name": "Plain", "path": "~/repo", "parentID": "repo" },
            { "id": "repo", "name": "Repo", "path": "~/repo" },
          ],
        }
        """)
        let store = WorkspaceStore(configURL: configURL)
        store.archive(id: "repo")

        let path = "\(NSHomeDirectory())/repo"
        XCTAssertEqual(store.workspace(atExpandedPath: path)?.id, "plain")

        store.archive(id: "plain")
        XCTAssertEqual(store.workspace(atExpandedPath: path)?.id, "repo")
    }

    // MARK: - Custom commands (#29)

    /// `setCommands` replaces a workspace's commands and persists them, and the round-trip decodes
    /// them back — the core "custom commands survive a reload" behavior. Only the targeted workspace
    /// is touched.
    func testSetCommandsPersistsAcrossReload() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        store.add(Workspace(id: "b", name: "Bravo", path: "~/b"))

        let commands = [
            WorkspaceCommand(name: "build", command: "make"),
            WorkspaceCommand(name: "package", command: "make dist"),
        ]
        store.setCommands(commands, for: "a")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        XCTAssertEqual(reloaded.first { $0.id == "a" }?.commands, commands)
        // The other workspace is untouched — no commands leaked onto it.
        XCTAssertNil(reloaded.first { $0.id == "b" }?.commands)
    }

    /// A config without a `commands` key decodes to nil (no buttons), and `commandList` collapses
    /// that to an empty array — the no-migration path for hand-written/older configs.
    func testAbsentCommandsDecodeToNil() throws {
        try writeConfig("""
        { "workspaces": [ { "id": "a", "name": "Alpha", "path": "~/a" } ] }
        """)

        let workspace = try XCTUnwrap(WorkspaceStore(configURL: configURL).workspaces.first)
        XCTAssertNil(workspace.commands)
        XCTAssertEqual(workspace.commandList, [])
    }

    /// A command's optional `shortcut` (#90) round-trips through save/reload, and a command without one
    /// keeps `shortcut` nil — the field is persisted alongside name/command without a format migration.
    func testCommandShortcutPersistsAcrossReload() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        let commands = [
            WorkspaceCommand(name: "build", command: "make", shortcut: "cmd+b"),
            WorkspaceCommand(name: "test", command: "swift test"),
        ]
        store.setCommands(commands, for: "a")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "a" }?.commands
        XCTAssertEqual(reloaded?.first?.shortcut, "cmd+b")
        XCTAssertNil(reloaded?.last?.shortcut)
    }

    /// A command with no `shortcut` key decodes to nil (no shortcut) — the no-migration path for
    /// hand-written/older configs that predate the field.
    func testAbsentCommandShortcutDecodesToNil() throws {
        try writeConfig("""
        { "workspaces": [ { "id": "a", "name": "Alpha", "path": "~/a",
          "commands": [ { "name": "build", "command": "make" } ] } ] }
        """)

        let workspace = try XCTUnwrap(WorkspaceStore(configURL: configURL).workspaces.first)
        XCTAssertNil(workspace.commandList.first?.shortcut)
        XCTAssertNil(workspace.commandList.first?.parsedShortcut)
    }

    /// `setCommands` for an unknown id is a no-op — it neither crashes nor rewrites the file.
    func testSetCommandsUnknownIDIsNoOp() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        store.setCommands([WorkspaceCommand(name: "x", command: "y")], for: "missing")

        XCTAssertNil(WorkspaceStore(configURL: configURL).workspaces.first?.commands)
    }

    /// `setCommands` is refused while the config is unparseable, like the other mutations: the
    /// recoverable hand-edit on disk is never clobbered.
    func testSetCommandsIsRefusedWhileConfigUnparseable() throws {
        try writeConfig("{ not valid json5 [")
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertFalse(store.canMutate)

        store.setCommands([WorkspaceCommand(name: "x", command: "y")], for: "a")

        // The malformed file is preserved verbatim (no save ran).
        XCTAssertEqual(try String(contentsOf: configURL, encoding: .utf8), "{ not valid json5 [")
    }

    // MARK: - Issue/PR pane settings (#94, #95)

    /// `setWorkspaceSettings` persists the issues toggle and PR filter for the targeted workspace and they
    /// round-trip through a reload; the other workspace is untouched.
    func testSetIssueSettingsPersistsAcrossReload() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        store.add(Workspace(id: "b", name: "Bravo", path: "~/b"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: false, pullRequestsFilter: .all,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil),
            for: "a")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        let a = reloaded.first { $0.id == "a" }
        XCTAssertEqual(a?.issuesEnabled, false)
        XCTAssertEqual(a?.pullRequestsFilter, .all)
        XCTAssertEqual(a?.showsIssues, false)
        XCTAssertEqual(a?.resolvedPullRequestsFilter, .all)
        XCTAssertTrue(a?.showsPullRequests ?? false)
        // The other workspace keeps its defaults (nil → issues on, PRs mine).
        let b = reloaded.first { $0.id == "b" }
        XCTAssertNil(b?.issuesEnabled)
        XCTAssertNil(b?.pullRequestsFilter)
        XCTAssertEqual(b?.showsIssues, true)
        XCTAssertEqual(b?.resolvedPullRequestsFilter, .mine)
    }

    /// Saving settings clears any legacy `pullRequestsEnabled` key (#99) so the new `pullRequestsFilter`
    /// is the sole authority and no stale bool lingers to contradict it in the hand-edited config.
    func testSetIssueSettingsClearsLegacyPullRequestsEnabled() throws {
        // A config written before the filter existed, with the pane explicitly turned off via the old key.
        try writeConfig("""
        { "workspaces": [ { "id": "a", "name": "Alpha", "path": "~/a", "pullRequestsEnabled": false } ] }
        """)
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(store.workspaces.first?.pullRequestsEnabled, false)
        XCTAssertEqual(store.workspaces.first?.resolvedPullRequestsFilter, .noPullRequests)

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil),
            for: "a")

        let a = WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "a" }
        XCTAssertNil(a?.pullRequestsEnabled)
        XCTAssertEqual(a?.pullRequestsFilter, .mine)
        XCTAssertEqual(a?.resolvedPullRequestsFilter, .mine)
    }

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
        XCTAssertNil(
            WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "a" }?.remoteCommand)
    }

    /// Marking a parent remote marks its existing worktrees remote too. Inheritance at creation only
    /// covers children made *after* the switch; a repo that already had worktrees would otherwise keep
    /// auto-pulling and running claude Mac-side on every one of them — the leak the gate exists to stop.
    func testSetWorkspaceSettingsPropagatesRemoteCommandToWorktrees() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(Workspace(id: "w", name: "Worktree", path: "~/p-worktrees/w", parentID: "p"))

        store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p")
        XCTAssertEqual(
            WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "w" }?.remoteCommand,
            "orb -m dev-vm")

        // Clearing the parent clears the children too, so they don't strand a stale prefix.
        store.setWorkspaceSettings(remoteSettings(nil), for: "p")
        XCTAssertNil(
            WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "w" }?.remoteCommand)
    }

    /// A worktree may carry its own remote command, so the cascade only runs when the *parent's*
    /// command actually changed — otherwise saving an unrelated parent setting (toggling Issues)
    /// would silently wipe the child's.
    func testUnrelatedParentSettingsSaveKeepsAWorktreeRemoteCommand() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(Workspace(id: "w", name: "Worktree", path: "~/p-worktrees/w", parentID: "p"))
        store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "w")

        var parentSettings = remoteSettings(nil)
        parentSettings.issuesEnabled = false
        store.setWorkspaceSettings(parentSettings, for: "p")

        XCTAssertEqual(
            WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "w" }?.remoteCommand,
            "orb -m dev-vm")
    }

    /// Plain worktrees (f-189) are left out of the cascade: they share their parent's folder and rely
    /// on Claude session pinning, which a prefixed command silently drops — the same reason the
    /// sidebar refuses to create one under a remote workspace.
    func testRemoteCascadeSkipsPlainWorktrees() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(
            Workspace(id: "w", name: "Plain", path: "~/p", parentID: "p", plainWorktree: true))

        store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p")

        XCTAssertNil(
            WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "w" }?.remoteCommand)
    }

    /// Clearing the parent *does* reach plain worktrees, unlike setting. The skip exists so a prefix
    /// is never pushed onto a shared folder; applied to a clear it would strand one already there —
    /// left by an earlier build's unconditional cascade or a hand-edit — with no way back.
    func testRemoteCascadeClearsAPlainWorktreeThatCarriesACommand() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(
            Workspace(
                id: "w", name: "Plain", path: "~/p", remoteCommand: "orb -m dev-vm", parentID: "p",
                plainWorktree: true))
        store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p")

        store.setWorkspaceSettings(remoteSettings(nil), for: "p")

        XCTAssertNil(
            WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "w" }?.remoteCommand)
    }

    /// The cascade reports which children it rewrote, so the caller can evict their sessions. Nothing
    /// else looks a worktree's session up unless it's the selected workspace, so an unselected one
    /// would otherwise keep its Mac-side claude and shell running for as long as the app is up.
    func testSetWorkspaceSettingsReturnsTheCascadedWorktreeIDs() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(Workspace(id: "w", name: "Worktree", path: "~/p-worktrees/w", parentID: "p"))

        XCTAssertEqual(
            store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p"), ["p", "w"])
    }

    /// The edited workspace is reported alongside its worktrees. The sheet is routinely opened for a
    /// workspace that isn't the selected one — a right-clicked row, or the File menu, which resolves a
    /// selected worktree up to its parent — and only the selected one is ever looked up again.
    func testSetWorkspaceSettingsReportsTheEditedWorkspaceItself() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))

        XCTAssertEqual(store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p"), ["p"])
    }

    /// A child is reported only when its *resolved* command changed, matching how the parent's own
    /// change is detected. A hand-edited stray space resolves to the same prefix, so rewriting it
    /// would evict a session that the detail view — keyed on the resolved value — never re-resolves,
    /// leaving dead panes on screen.
    func testRemoteCascadeSkipsAWorktreeThatOnlyDiffersByWhitespace() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(
            Workspace(
                id: "w", name: "Worktree", path: "~/p-worktrees/w",
                remoteCommand: "orb -m dev-vm ", parentID: "p"))

        XCTAssertEqual(store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p"), ["p"])
    }

    /// A save that leaves the remote command alone cascades to nothing, so it evicts nothing either.
    func testSetWorkspaceSettingsReturnsNoIDsWhenTheRemoteCommandIsUnchanged() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(Workspace(id: "w", name: "Worktree", path: "~/p-worktrees/w", parentID: "p"))
        store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "p")

        var settings = remoteSettings("orb -m dev-vm")
        settings.issuesEnabled = false
        XCTAssertEqual(store.setWorkspaceSettings(settings, for: "p"), [])
    }

    /// Settings on a worktree never reach back up to its parent or across to its siblings.
    func testSetWorkspaceSettingsOnWorktreeDoesNotTouchParent() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "p", name: "Parent", path: "~/p"))
        store.add(Workspace(id: "w", name: "Worktree", path: "~/p-worktrees/w", parentID: "p"))

        store.setWorkspaceSettings(remoteSettings("orb -m dev-vm"), for: "w")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        XCTAssertEqual(reloaded.first { $0.id == "w" }?.remoteCommand, "orb -m dev-vm")
        XCTAssertNil(reloaded.first { $0.id == "p" }?.remoteCommand)
    }

    /// Default settings carrying just a remote command, so the remote tests don't re-spell the struct.
    private func remoteSettings(_ remoteCommand: String?) -> WorkspaceSettings {
        WorkspaceSettings(
            issuesEnabled: true, pullRequestsFilter: .mine, issueSource: .github,
            fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true, browserURL: nil,
            remoteCommand: remoteCommand)
    }

    /// `setWorkspaceSettings` persists the Fizzy source and board id (#95), and they round-trip through a
    /// reload into `resolvedIssueSource` / `fizzyBoard`.
    func testSetIssueSettingsPersistsFizzySourceAndBoard() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .fizzy, fizzyBoardID: "board-123", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil),
            for: "a")

        let a = WorkspaceStore(configURL: configURL).workspaces.first { $0.id == "a" }
        XCTAssertEqual(a?.issueSource, .fizzy)
        XCTAssertEqual(a?.resolvedIssueSource, .fizzy)
        XCTAssertEqual(a?.fizzyBoardID, "board-123")
        XCTAssertEqual(a?.fizzyBoard, "board-123")
    }

    /// `setWorkspaceSettings` persists a per-workspace gh override (#gh-alias) and it round-trips through a
    /// reload into `resolvedGhCommand`; a nil (blank field) drops the key and reads back as the default `gh`.
    func testSetWorkspaceSettingsPersistsGhCommand() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        store.add(Workspace(id: "b", name: "Bravo", path: "~/b"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: "ghe", autoPullOnActivate: true,
                browserURL: nil),
            for: "a")
        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil),
            for: "b")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        let a = reloaded.first { $0.id == "a" }
        XCTAssertEqual(a?.ghCommand, "ghe")
        XCTAssertEqual(a?.resolvedGhCommand, "ghe")
        let b = reloaded.first { $0.id == "b" }
        XCTAssertNil(b?.ghCommand)
        XCTAssertEqual(b?.resolvedGhCommand, "gh")
    }

    /// The hand-editable `pullRequestsFilter` tokens are exactly `all` / `mine` / `none` (#99) — the
    /// contract the card promises for `workspaces.json`. Pins the raw-value decode so a rename can't
    /// silently break a hand-written config (the in-memory round-trip test only proves encode↔decode
    /// symmetry, not the literal on-disk spelling).
    func testPullRequestsFilterTokensDecodeFromConfig() throws {
        try writeConfig("""
        { "workspaces": [
          { "id": "a", "name": "Alpha", "path": "~/a", "pullRequestsFilter": "all" },
          { "id": "b", "name": "Bravo", "path": "~/b", "pullRequestsFilter": "mine" },
          { "id": "c", "name": "Charlie", "path": "~/c", "pullRequestsFilter": "none" }
        ] }
        """)

        let byID = Dictionary(
            uniqueKeysWithValues: WorkspaceStore(configURL: configURL).workspaces.map { ($0.id, $0) })
        XCTAssertEqual(byID["a"]?.pullRequestsFilter, .all)
        XCTAssertEqual(byID["b"]?.pullRequestsFilter, .mine)
        XCTAssertEqual(byID["c"]?.pullRequestsFilter, .noPullRequests)
        XCTAssertFalse(byID["c"]?.showsPullRequests ?? true)
    }

    /// A config without the toggle/source keys decodes to nil, which the accessors collapse to their
    /// defaults (panes on, source GitHub) — the no-migration path for hand-written/older configs.
    func testAbsentIssueSettingsDecodeToDefaults() throws {
        try writeConfig("""
        { "workspaces": [ { "id": "a", "name": "Alpha", "path": "~/a" } ] }
        """)

        let workspace = try XCTUnwrap(WorkspaceStore(configURL: configURL).workspaces.first)
        XCTAssertNil(workspace.issuesEnabled)
        XCTAssertNil(workspace.pullRequestsEnabled)
        XCTAssertNil(workspace.pullRequestsFilter)
        XCTAssertNil(workspace.issueSource)
        XCTAssertNil(workspace.fizzyBoardID)
        XCTAssertTrue(workspace.showsIssues)
        XCTAssertTrue(workspace.showsPullRequests)
        XCTAssertEqual(workspace.resolvedPullRequestsFilter, .mine)
        XCTAssertEqual(workspace.resolvedIssueSource, .github)
        XCTAssertNil(workspace.fizzyBoard)
        XCTAssertNil(workspace.autoPullOnActivate)
        XCTAssertTrue(workspace.autoPullsOnActivate)
    }

    /// `setWorkspaceSettings` persists the auto-pull toggle (f-103) for the targeted workspace and it
    /// round-trips through a reload; the other workspace keeps its default (nil → on).
    func testSetWorkspaceSettingsPersistsAutoPull() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        store.add(Workspace(id: "b", name: "Bravo", path: "~/b"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: false,
                browserURL: nil),
            for: "a")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        let a = reloaded.first { $0.id == "a" }
        XCTAssertEqual(a?.autoPullOnActivate, false)
        XCTAssertFalse(a?.autoPullsOnActivate ?? true)
        // The untouched workspace keeps its default (nil → on).
        let b = reloaded.first { $0.id == "b" }
        XCTAssertNil(b?.autoPullOnActivate)
        XCTAssertTrue(b?.autoPullsOnActivate ?? false)
    }

    /// `setWorkspaceSettings` persists the browser default URL (f-138) for the targeted workspace and it
    /// round-trips through a reload; a nil (blank field) drops the key and reads back as `about:blank`.
    func testSetWorkspaceSettingsPersistsBrowserURL() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))
        store.add(Workspace(id: "b", name: "Bravo", path: "~/b"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: "http://localhost:3000"),
            for: "a")
        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: true, pullRequestsFilter: .mine,
                issueSource: .github, fizzyBoardID: "", ghCommand: nil, autoPullOnActivate: true,
                browserURL: nil),
            for: "b")

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        let a = reloaded.first { $0.id == "a" }
        XCTAssertEqual(a?.browserURL, "http://localhost:3000")
        XCTAssertEqual(a?.resolvedBrowserURL, "http://localhost:3000")
        let b = reloaded.first { $0.id == "b" }
        XCTAssertNil(b?.browserURL)
        XCTAssertEqual(b?.resolvedBrowserURL, "about:blank")
    }

    /// `setWorkspaceSettings` for an unknown id is a no-op — it neither crashes nor rewrites the file.
    func testSetIssueSettingsUnknownIDIsNoOp() {
        let store = WorkspaceStore(configURL: configURL)
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: false, pullRequestsFilter: .noPullRequests,
                issueSource: .fizzy, fizzyBoardID: "x", ghCommand: "ghe", autoPullOnActivate: true,
                browserURL: nil),
            for: "missing")

        let a = WorkspaceStore(configURL: configURL).workspaces.first
        XCTAssertNil(a?.issuesEnabled)
        XCTAssertNil(a?.pullRequestsFilter)
        XCTAssertNil(a?.issueSource)
    }

    /// `setWorkspaceSettings` is refused while the config is unparseable, like the other mutations: the
    /// recoverable hand-edit on disk is never clobbered.
    func testSetIssueSettingsIsRefusedWhileConfigUnparseable() throws {
        try writeConfig("{ not valid json5 [")
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertFalse(store.canMutate)

        store.setWorkspaceSettings(
            WorkspaceSettings(
                issuesEnabled: false, pullRequestsFilter: .noPullRequests,
                issueSource: .fizzy, fizzyBoardID: "x", ghCommand: "ghe", autoPullOnActivate: true,
                browserURL: nil),
            for: "a")

        XCTAssertEqual(try String(contentsOf: configURL, encoding: .utf8), "{ not valid json5 [")
    }

    // MARK: - Malformed-file safety

    /// A malformed file surfaces an error, keeps the app usable, and — critically — is
    /// never overwritten by a subsequent mutation. This is the "bad JSON neither crashes
    /// nor clobbers" acceptance criterion.
    func testMalformedFileSetsErrorAndIsNotClobbered() throws {
        let malformed = "{ this is not valid json5 ["
        try writeConfig(malformed)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNotNil(store.loadError)
        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertFalse(store.canMutate)

        // A mutation must NOT write over the broken file, and must NOT silently mutate the
        // in-memory list either (which would show a phantom workspace the sidebar believes
        // was saved).
        store.add(Workspace(id: "x", name: "X", path: "~/x"))
        XCTAssertTrue(store.workspaces.isEmpty, "Mutation leaked into memory while file was broken")

        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertEqual(onDisk, malformed, "Malformed file was overwritten — hand-edit lost")
    }

    /// An empty or whitespace-only file (e.g. a `touch`ed config) is treated as a fresh
    /// empty list, not a parse error — so the app can bootstrap the file rather than wedge.
    func testEmptyOrWhitespaceFileIsEmptyListNotError() throws {
        try writeConfig("   \n\t  \n")
        let store = WorkspaceStore(configURL: configURL)

        XCTAssertNil(store.loadError)
        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertTrue(store.canMutate)

        // And it can be bootstrapped from within the app.
        store.add(Workspace(id: "a", name: "A", path: "~/a"))
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["a"])
    }

    /// Duplicate ids are rejected as malformed (they break list identity and make
    /// `remove(id:)` ambiguous), and the file is protected like any other parse error.
    func testDuplicateIdsAreRejectedAndNotClobbered() throws {
        let contents = """
        { "workspaces": [
            { "id": "dup", "name": "One", "path": "~/one" },
            { "id": "dup", "name": "Two", "path": "~/two" },
        ] }
        """
        try writeConfig(contents)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNotNil(store.loadError)
        XCTAssertTrue(store.workspaces.isEmpty)

        store.add(Workspace(id: "z", name: "Z", path: "~/z"))
        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertEqual(onDisk, contents)
    }

    /// Valid JSON5 syntax but an unknown value for a modeled enum (here `pullRequestsFilter`) is
    /// still a decode failure, and gets the same no-clobber protection. (An unknown value for a key
    /// Steward no longer models, like the legacy `type`, is simply ignored — that's covered
    /// by `testLoadsJSON5WithCommentsAndTrailingCommas`, whose fixture still carries `type`.)
    func testUnknownEnumValueIsTreatedAsMalformed() throws {
        let contents = """
        { "workspaces": [ { "id": "x", "name": "X", "path": "~/x", "pullRequestsFilter": "everything" } ] }
        """
        try writeConfig(contents)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNotNil(store.loadError)

        store.add(Workspace(id: "y", name: "Y", path: "~/y"))
        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertEqual(onDisk, contents)
    }

    /// After a malformed load, fixing the file and reloading clears the error and
    /// re-enables persistence.
    func testReloadAfterFixClearsErrorAndReenablesSave() throws {
        try writeConfig("{ broken")
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNotNil(store.loadError)

        try writeConfig("""
        { "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "type": "code" } ] }
        """)
        store.load()
        XCTAssertNil(store.loadError)
        XCTAssertEqual(store.workspaces.map(\.id), ["a"])

        // Saving works again now that the file parses.
        store.add(Workspace(id: "b", name: "B", path: "~/b"))
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["a", "b"])
    }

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
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a"))

        let reloaded = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(reloaded.workspaces.map(\.id), ["a"])
        XCTAssertEqual(reloaded.idleEviction,
            IdleEvictionConfig(enabled: true, foregroundIdleMinutes: 15, outputQuietMinutes: 1))
    }
}
