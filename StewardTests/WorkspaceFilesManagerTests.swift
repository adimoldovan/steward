import XCTest
@testable import Steward

/// Unit tests for `WorkspaceFilesManager` / `WorkspaceFilesSession` — the retained, keyed-by-id home
/// for a workspace's open files, so they survive workspace switches (same in-memory session) and app
/// restarts (persisted open files). Each test runs against a dedicated `UserDefaults` suite, cleared
/// in `setUp` and `tearDown`, and real temp files, so nothing touches the user's real defaults or
/// disk state.
@MainActor
final class WorkspaceFilesManagerTests: XCTestCase {
    private let suiteName = "steward.tests.workspace-files"
    private var defaults: UserDefaults!
    private var tempDir: URL!
    private var fileA: URL!
    private var fileB: URL!

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated properties below is
    // warning-free — XCTest awaits them on the main actor.
    override func setUp() async throws {
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)

        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-files-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        fileA = tempDir.appendingPathComponent("a.txt")
        fileB = tempDir.appendingPathComponent("b.txt")
        try "a".write(to: fileA, atomically: true, encoding: .utf8)
        try "b".write(to: fileB, atomically: true, encoding: .utf8)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: tempDir)
    }

    /// The same workspace id always resolves to the same session instance — that identity is what
    /// keeps open files and expansion alive across a workspace switch.
    func testSessionForReturnsSameInstance() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let first = manager.session(for: "ws")
        let second = manager.session(for: "ws")
        XCTAssertTrue(first === second)
    }

    /// Different workspace ids get distinct sessions.
    func testDistinctWorkspacesGetDistinctSessions() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        XCTAssertFalse(manager.session(for: "ws1") === manager.session(for: "ws2"))
    }

    /// The retained session vends the *same* `BrowserController` on every call — its identity is what
    /// keeps the browser's state alive across a workspace switch (f-155).
    func testSessionReturnsSameBrowserAcrossCalls() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        XCTAssertTrue(manager.session(for: "ws").browser === manager.session(for: "ws").browser)
    }

    /// The concrete f-155 bug: a User Agent and viewport chosen on a workspace's browser survive a
    /// switch away and back (a later `session(for:)` after the `.id`-keyed viewer was torn down),
    /// because the same controller is handed back rather than a fresh one.
    func testBrowserStateSurvivesWorkspaceSwitchBack() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        // Open the workspace, then pick a non-default User Agent and a device viewport on its browser.
        let opened = manager.session(for: "ws")
        opened.browser.setUserAgent(UserAgentPreset.all[1])
        opened.browser.viewport = DeviceViewport.all[1].size

        // Switching away and back resolves the same retained session — and its browser keeps the choices.
        let reopened = manager.session(for: "ws")
        XCTAssertEqual(reopened.browser.userAgentName, UserAgentPreset.all[1].name)
        XCTAssertEqual(reopened.browser.viewport, DeviceViewport.all[1].size)
    }

    /// `defaultBrowserURL` seeds the browser only when the session is first created (f-138); a later
    /// call returns the existing session and never re-seeds, so the initial address sticks.
    func testDefaultBrowserURLSeedsOnlyOnFirstCreation() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let first = manager.session(for: "ws", defaultBrowserURL: "http://localhost:3000")
        XCTAssertEqual(first.browser.urlString, "http://localhost:3000")

        // A later call with a different URL must not repoint the already-created controller.
        let second = manager.session(for: "ws", defaultBrowserURL: "http://localhost:8080")
        XCTAssertEqual(second.browser.urlString, "http://localhost:3000")
    }

    /// Opening files in one manager persists them; a fresh manager over the same defaults restores
    /// them — the "open files survive app restart" path.
    func testPersistsAndRestoresOpenFiles() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let session = manager.session(for: "ws")
        session.tabs.openInNewTab(fileA)
        session.tabs.open(fileB)

        // A new manager simulates a relaunch: the session is rebuilt and should restore from disk.
        let relaunched = WorkspaceFilesManager(defaults: defaults)
        let restored = relaunched.session(for: "ws")

        XCTAssertEqual(restored.tabs.tabs.map(\.url), [fileA, fileB])
        XCTAssertEqual(restored.tabs.tabs.map(\.isPreview), [false, true])
        XCTAssertEqual(restored.tabs.activeURL, fileB)
    }

    /// A persisted file that no longer exists on disk is dropped on restore rather than reopening as
    /// a phantom tab.
    func testRestoreDropsMissingFiles() throws {
        let manager = WorkspaceFilesManager(defaults: defaults)
        manager.session(for: "ws").tabs.openInNewTab(fileA)
        manager.session(for: "ws").tabs.openInNewTab(fileB)

        // Delete one of the files, then relaunch.
        try FileManager.default.removeItem(at: fileB)

        let restored = WorkspaceFilesManager(defaults: defaults).session(for: "ws")
        XCTAssertEqual(restored.tabs.tabs.map(\.url), [fileA], "the deleted file is not restored")
    }

    /// Eviction forgets the session and clears its persisted open files, so a workspace reusing the
    /// id later starts clean.
    func testEvictClearsPersistedFiles() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        manager.session(for: "ws").tabs.openInNewTab(fileA)
        XCTAssertTrue(manager.hasSession(for: "ws"))

        manager.evict("ws")
        XCTAssertFalse(manager.hasSession(for: "ws"))

        // A fresh manager (relaunch) finds nothing persisted for the evicted id.
        let restored = WorkspaceFilesManager(defaults: defaults).session(for: "ws")
        XCTAssertTrue(restored.tabs.tabs.isEmpty)
    }

    /// Closing every tab persists the empty state, so a relaunch restores no tabs (not the last
    /// non-empty snapshot).
    func testClosingAllTabsPersistsEmpty() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let session = manager.session(for: "ws")
        session.tabs.openInNewTab(fileA)
        session.tabs.close(fileA)

        let restored = WorkspaceFilesManager(defaults: defaults).session(for: "ws")
        XCTAssertTrue(restored.tabs.tabs.isEmpty)
    }

    /// Folder expansion survives a workspace switch: the same manager returns the same session, so
    /// the expanded-folder set is intact when the user comes back (issue requirement #3, the
    /// switch-but-not-restart half).
    func testExpansionSurvivesWorkspaceSwitch() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let dir = tempDir.appendingPathComponent("src", isDirectory: true)
        manager.session(for: "ws").expansion.folder(for: dir).isExpanded = true

        // Switching away and back resolves the same retained session.
        XCTAssertTrue(manager.session(for: "ws").expansion.folder(for: dir).isExpanded)
    }

    /// Folder expansion is *not* persisted across an app restart: a fresh manager builds a new
    /// session whose expansion is empty even though files persist (issue requirement #3, the
    /// not-across-restart half).
    func testExpansionIsNotPersistedAcrossRelaunch() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let session = manager.session(for: "ws")
        let dir = tempDir.appendingPathComponent("src")
        session.expansion.folder(for: dir).isExpanded = true
        session.tabs.openInNewTab(fileA) // a file, which *is* persisted

        let relaunched = WorkspaceFilesManager(defaults: defaults).session(for: "ws")
        XCTAssertFalse(relaunched.expansion.folder(for: dir).isExpanded, "expansion is in-memory only")
        XCTAssertEqual(relaunched.tabs.tabs.map(\.url), [fileA], "open files still persist across the relaunch")
    }

    /// When the active tab is a transient diff, the diff isn't persisted; on relaunch the open file
    /// tabs are restored and the active selection falls back to a file tab, not the gone diff.
    func testActiveDiffTabRestoresToFile() {
        let manager = WorkspaceFilesManager(defaults: defaults)
        let session = manager.session(for: "ws")
        session.tabs.openInNewTab(fileA)
        // A diff over a second file becomes the active tab.
        session.tabs.openDiff(DiffSource(repositoryRoot: tempDir, path: "b.txt", staged: false, untracked: false))

        let restored = WorkspaceFilesManager(defaults: defaults).session(for: "ws")
        XCTAssertEqual(restored.tabs.tabs.map(\.url), [fileA], "only the file tab persists, not the diff")
        XCTAssertEqual(restored.tabs.activeURL, fileA, "active falls back to the file tab")
    }

    /// `dirtyDocuments` aggregates the unsaved buffers across *every* live session — the input the
    /// app-quit guard (#47) reads to decide whether quitting would silently drop edits. Editing a
    /// buffer in two different workspaces surfaces both; clean buffers and never-opened workspaces
    /// contribute nothing.
    func testDirtyDocumentsAggregatesAcrossSessions() async {
        let manager = WorkspaceFilesManager(defaults: defaults)
        XCTAssertTrue(manager.dirtyDocuments.isEmpty, "no sessions ⇒ nothing dirty")

        // Dirty a buffer in workspace one, leave a clean buffer open in workspace two. The reads
        // are off-main (#25), so settle each buffer before editing — a still-`.loading` document
        // isn't `isText` yet and the edit couldn't mark it dirty.
        let docA = manager.session(for: "ws1").documents.document(for: fileA)
        await docA.settle()
        docA.text = "edited A"
        _ = manager.session(for: "ws2").documents.document(for: fileB)
        XCTAssertEqual(manager.dirtyDocuments.map(\.url), [fileA], "only the edited buffer is reported")

        // Dirty the second workspace's buffer too — both now surface, across sessions.
        let docB = manager.session(for: "ws2").documents.document(for: fileB)
        await docB.settle()
        docB.text = "edited B"
        XCTAssertEqual(Set(manager.dirtyDocuments.map(\.url)), [fileA, fileB])
    }

    /// `dirtyDocuments(in:)` scopes the unsaved buffers to a set of workspace ids — the input the
    /// workspace-delete guard (f-82) reads to confirm before evicting a subtree. A dirty buffer in a
    /// workspace outside the set is excluded; ids with no session (never opened) contribute nothing.
    func testDirtyDocumentsInScopesToIDs() async {
        let manager = WorkspaceFilesManager(defaults: defaults)

        let docA = manager.session(for: "ws1").documents.document(for: fileA)
        await docA.settle()
        docA.text = "edited A"
        let docB = manager.session(for: "ws2").documents.document(for: fileB)
        await docB.settle()
        docB.text = "edited B"

        // Only ws1 is in scope: ws2's dirty buffer must not be reported.
        XCTAssertEqual(manager.dirtyDocuments(in: ["ws1"]).map(\.url), [fileA])
        // Both in scope ⇒ both surface; a never-opened id in the set adds nothing and doesn't create a session.
        XCTAssertEqual(Set(manager.dirtyDocuments(in: ["ws1", "ws2", "ws3"]).map(\.url)), [fileA, fileB])
        XCTAssertFalse(manager.hasSession(for: "ws3"), "querying scope must not force a session")
        // Empty scope ⇒ nothing, even with dirty buffers live elsewhere.
        XCTAssertTrue(manager.dirtyDocuments(in: []).isEmpty)
    }

    /// With persistence disabled (nil defaults, as under UI testing), open files are neither saved
    /// nor restored — a fresh manager starts clean even if files were opened.
    func testNilDefaultsDisablesPersistence() {
        let manager = WorkspaceFilesManager(defaults: nil)
        manager.session(for: "ws").tabs.openInNewTab(fileA)

        let restored = WorkspaceFilesManager(defaults: nil).session(for: "ws")
        XCTAssertTrue(restored.tabs.tabs.isEmpty)
    }
}
