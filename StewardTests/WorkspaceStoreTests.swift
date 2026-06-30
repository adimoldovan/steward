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
              "type": "code",            // code | vault | docs | misc
              "claudeCommand": "claude",
              "editor": "vscode",        // trailing comma below is legal in JSON5
            },
            {
              "id": "notes",
              "name": "Notes",
              "path": "~/notes",
              "type": "vault",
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
        XCTAssertEqual(steward.type, .code)
        XCTAssertEqual(steward.claudeCommand, "claude")
        XCTAssertEqual(steward.editor, .vscode)

        let notes = store.workspaces[1]
        XCTAssertEqual(notes.type, .vault)
        // Optionals absent in the file decode to nil, not a crash.
        XCTAssertNil(notes.claudeCommand)
        XCTAssertNil(notes.editor)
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
              editor: 'none',
            },
          ],
        }
        """)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNil(store.loadError)
        XCTAssertEqual(store.workspaces.count, 1)
        XCTAssertEqual(store.workspaces[0].id, "steward")
        // `"none"` decodes to the renamed case, not nil.
        XCTAssertEqual(store.workspaces[0].editor, .noEditor)
    }

    /// `~` in a stored path expands for use, while the raw stored value is preserved.
    func testTildeExpansion() throws {
        let workspace = Workspace(id: "w", name: "W", path: "~/projects/w", type: .code)
        let home = FileManager.default.homeDirectoryForCurrentUser.path

        XCTAssertEqual(workspace.path, "~/projects/w")
        XCTAssertFalse(workspace.expandedPath.hasPrefix("~"))
        XCTAssertEqual(workspace.expandedPath, "\(home)/projects/w")
    }

    /// The "+" folder picker (#18) turns a chosen directory into a workspace: name from the
    /// folder, path stored home-relative, default `.code` type, and a fresh UUID id.
    func testForFolderDerivesWorkspaceFromURL() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let url = home.appendingPathComponent("projects/my-app", isDirectory: true)

        let workspace = Workspace.forFolder(at: url)

        XCTAssertEqual(workspace.name, "my-app")
        XCTAssertEqual(workspace.path, "~/projects/my-app")
        XCTAssertEqual(workspace.expandedPath, "\(home.path)/projects/my-app")
        XCTAssertEqual(workspace.type, .code)
        XCTAssertNil(workspace.claudeCommand)
        XCTAssertNil(workspace.editor)
        XCTAssertNotNil(UUID(uuidString: workspace.id), "id should be a generated UUID")
    }

    /// A folder outside the home directory keeps its absolute path (no `~` to abbreviate),
    /// and the explicit `type` argument is honored.
    func testForFolderKeepsAbsolutePathAndHonorsType() {
        let url = URL(fileURLWithPath: "/opt/notes", isDirectory: true)

        let workspace = Workspace.forFolder(at: url, type: .vault)

        XCTAssertEqual(workspace.name, "notes")
        XCTAssertEqual(workspace.path, "/opt/notes")
        XCTAssertEqual(workspace.type, .vault)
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

        let a = Workspace(id: "a", name: "Alpha", path: "~/a", type: .code)
        let b = Workspace(id: "b", name: "Bravo", path: "~/b", type: .docs)
        let c = Workspace(id: "c", name: "Charlie", path: "~/c", type: .misc)
        store.add(a)
        store.add(b)
        store.add(c)

        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["a", "b", "c"])

        // Reorder: move "c" (index 2) to the front.
        store.move(fromOffsets: IndexSet(integer: 2), toOffset: 0)
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["c", "a", "b"])

        // Remove the middle one by id.
        store.remove(id: "a")
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["c", "b"])
    }

    /// A full encode → decode round-trip preserves every field, including optionals that
    /// are present on one workspace and absent on another.
    func testRoundTripPreservesAllFields() {
        let store = WorkspaceStore(configURL: configURL)
        let full = Workspace(
            id: "full", name: "Full", path: "~/full", type: .vault,
            claudeCommand: "/usr/local/bin/claude", editor: .obsidian
        )
        let sparse = Workspace(id: "sparse", name: "Sparse", path: "~/sparse", type: .misc)
        store.add(full)
        store.add(sparse)

        let reloaded = WorkspaceStore(configURL: configURL).workspaces
        XCTAssertEqual(reloaded, [full, sparse])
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
        store.add(Workspace(id: "x", name: "X", path: "~/x", type: .code))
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
        store.add(Workspace(id: "a", name: "A", path: "~/a", type: .code))
        XCTAssertEqual(WorkspaceStore(configURL: configURL).workspaces.map(\.id), ["a"])
    }

    /// Duplicate ids are rejected as malformed (they break list identity and make
    /// `remove(id:)` ambiguous), and the file is protected like any other parse error.
    func testDuplicateIdsAreRejectedAndNotClobbered() throws {
        let contents = """
        { "workspaces": [
            { "id": "dup", "name": "One", "path": "~/one", "type": "code" },
            { "id": "dup", "name": "Two", "path": "~/two", "type": "docs" },
        ] }
        """
        try writeConfig(contents)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNotNil(store.loadError)
        XCTAssertTrue(store.workspaces.isEmpty)

        store.add(Workspace(id: "z", name: "Z", path: "~/z", type: .code))
        let onDisk = try String(contentsOf: configURL, encoding: .utf8)
        XCTAssertEqual(onDisk, contents)
    }

    /// Valid JSON5 syntax but an unknown `type` value is still a decode failure, and gets
    /// the same no-clobber protection.
    func testUnknownEnumValueIsTreatedAsMalformed() throws {
        let contents = """
        { "workspaces": [ { "id": "x", "name": "X", "path": "~/x", "type": "spreadsheet" } ] }
        """
        try writeConfig(contents)

        let store = WorkspaceStore(configURL: configURL)
        XCTAssertNotNil(store.loadError)

        store.add(Workspace(id: "y", name: "Y", path: "~/y", type: .code))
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
        store.add(Workspace(id: "b", name: "B", path: "~/b", type: .docs))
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
        store.add(Workspace(id: "a", name: "Alpha", path: "~/a", type: .code))

        let reloaded = WorkspaceStore(configURL: configURL)
        XCTAssertEqual(reloaded.workspaces.map(\.id), ["a"])
        XCTAssertEqual(reloaded.idleEviction,
            IdleEvictionConfig(enabled: true, foregroundIdleMinutes: 15, outputQuietMinutes: 1))
    }
}
