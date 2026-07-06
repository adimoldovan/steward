import XCTest
@testable import Steward

/// Unit tests for `FileTabCloser` — the dirty-tab close/confirm state machine extracted from
/// `FileTabBar` (#48). The SwiftUI alert is the view's job; the decision logic lives here and is
/// exercised headlessly against real files in a throwaway temp dir: a clean tab closes immediately,
/// a dirty tab routes to confirmation, a second close can't retarget the pending alert, and a failed
/// save keeps the tab open so the edits survive.
///
/// `@MainActor` to match `FileTabCloser`'s (and `FileDocument`'s) main-actor isolation.
@MainActor
final class FileTabCloserTests: XCTestCase {
    private var tempDir: URL!
    private var tabs: FileTabs!
    private var documents: FileDocumentStore!
    private var closer: FileTabCloser!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-tabcloser-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        tabs = FileTabs()
        documents = FileDocumentStore()
        closer = FileTabCloser(tabs: tabs, documents: documents)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    /// Open `name` as a tab and edit its (settled) buffer so it's dirty — the setup every
    /// confirmation path needs. Returns the URL and the exact live `FileDocument` the store cached,
    /// which is the same instance the closer re-resolves by URL.
    @discardableResult
    private func dirtyOpenTab(_ name: String, contents: String, edited: String) async throws -> (URL, FileDocument) {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        tabs.open(url)
        let document = documents.document(for: url)
        await document.settle()
        document.text = edited
        XCTAssertTrue(document.isDirty, "the edited buffer should be dirty before a close is requested")
        return (url, document)
    }

    private func tabIsOpen(_ url: URL) -> Bool {
        tabs.tabs.contains { $0.content == .file(url) }
    }

    /// A clean tab closes straight away — no confirmation, no lingering alert state.
    func testCleanTabClosesImmediately() async throws {
        let url = tempDir.appendingPathComponent("clean.txt")
        try "x".write(to: url, atomically: true, encoding: .utf8)
        tabs.open(url)
        let document = documents.document(for: url)
        await document.settle()
        XCTAssertFalse(document.isDirty)

        closer.requestClose(url)

        XCTAssertNil(closer.pendingClose, "a clean tab needs no save-changes prompt")
        XCTAssertFalse(tabIsOpen(url), "the tab is closed immediately")
    }

    /// A dirty tab routes to the confirmation alert: the exact dirty buffer becomes `pendingClose`
    /// and the tab stays open until the user decides.
    func testDirtyTabRoutesToConfirmation() async throws {
        let (url, document) = try await dirtyOpenTab("notes.md", contents: "a", edited: "a+")

        closer.requestClose(url)

        XCTAssertTrue(closer.pendingClose === document, "the exact dirty buffer awaits confirmation")
        XCTAssertTrue(tabIsOpen(url), "a dirty tab stays open until the user confirms")
    }

    /// The re-entrancy guard: while a confirmation alert is up, a second close request is ignored —
    /// it can't retarget the pending alert or close another tab behind it.
    func testSecondCloseIsIgnoredWhileConfirmationPending() async throws {
        let (urlA, documentA) = try await dirtyOpenTab("a.md", contents: "a", edited: "a+")
        let (urlB, _) = try await dirtyOpenTab("b.md", contents: "b", edited: "b+")

        closer.requestClose(urlA)
        XCTAssertTrue(closer.pendingClose === documentA)

        closer.requestClose(urlB)

        XCTAssertTrue(closer.pendingClose === documentA, "a second close can't retarget the pending alert")
        XCTAssertTrue(tabIsOpen(urlB), "the second tab stays open")
    }

    /// "Save" with a failing write keeps the tab open and leaves the buffer dirty, so the edits
    /// aren't lost — the contract `FileDocument.save()`'s throw-on-failure underwrites.
    func testSaveFailureKeepsTabOpen() async throws {
        let (url, document) = try await dirtyOpenTab("doomed.md", contents: "a", edited: "a+")
        closer.requestClose(url)
        XCTAssertTrue(closer.pendingClose === document)

        // Removing the dir makes the atomic write fail, exercising the save-failure path.
        try FileManager.default.removeItem(at: tempDir)

        await closer.saveAndClose(document)

        XCTAssertTrue(tabIsOpen(url), "a failed save keeps the tab open")
        XCTAssertTrue(document.isDirty, "the unsaved edits survive a failed save")
        XCTAssertNil(closer.pendingClose, "the alert is dismissed on the Save tap regardless of outcome")
    }

    /// "Save" with a successful write persists the edits, closes the tab, and clears the alert.
    func testSaveAndCloseSuccessPersistsAndCloses() async throws {
        let (url, document) = try await dirtyOpenTab("save.md", contents: "a", edited: "a+")
        closer.requestClose(url)

        await closer.saveAndClose(document)

        XCTAssertNil(closer.pendingClose)
        XCTAssertFalse(tabIsOpen(url), "a successful save closes the tab")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "a+", "the buffer was written to disk")
    }

    /// "Don't Save" closes a dirty tab without writing, dropping the edits the user chose to discard
    /// and clearing the pending alert.
    func testCloseDiscardsDirtyTabWithoutSaving() async throws {
        let (url, _) = try await dirtyOpenTab("discard.md", contents: "a", edited: "a+")
        closer.requestClose(url)
        XCTAssertNotNil(closer.pendingClose)

        closer.close(url)

        XCTAssertNil(closer.pendingClose, "the alert clears once the tab is closed")
        XCTAssertFalse(tabIsOpen(url), "the tab is discarded")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "a", "Don't Save never writes")
    }

    // MARK: - External-edit conflict on close (Fizzy f-87)

    /// "Save" on a dirty tab whose file changed on disk since load routes to the conflict alert
    /// instead of clobbering it: the tab stays open, nothing is written, and the buffer that hit the
    /// conflict becomes `pendingSaveConflict`.
    func testSaveAndCloseConflictRoutesToConflictAlert() async throws {
        let (url, document) = try await dirtyOpenTab("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)   // external change

        await closer.saveAndClose(document)

        XCTAssertTrue(closer.pendingSaveConflict === document, "the conflicting buffer awaits resolution")
        XCTAssertNil(closer.pendingClose, "the close alert is dismissed as the conflict alert takes over")
        XCTAssertTrue(tabIsOpen(url), "the tab stays open until the conflict is resolved")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "agent edit", "nothing was written")
    }

    /// The conflict alert's "Overwrite" force-writes the buffer over the external change and closes.
    func testOverwriteAndCloseWritesBufferAndCloses() async throws {
        let (url, document) = try await dirtyOpenTab("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        await closer.saveAndClose(document)
        XCTAssertNotNil(closer.pendingSaveConflict)

        await closer.overwriteAndClose(document)

        XCTAssertNil(closer.pendingSaveConflict, "the conflict alert clears")
        XCTAssertFalse(tabIsOpen(url), "the tab closes after the forced write")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "my edits", "the buffer overwrote the disk")
    }

    /// The conflict alert's "Keep Disk Version" closes the tab without writing, dropping the buffer's
    /// edits and leaving the external change on disk.
    func testDiscardChangesAndCloseKeepsDiskVersion() async throws {
        let (url, document) = try await dirtyOpenTab("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        await closer.saveAndClose(document)
        XCTAssertNotNil(closer.pendingSaveConflict)

        closer.discardChangesAndClose(document)

        XCTAssertNil(closer.pendingSaveConflict)
        XCTAssertFalse(tabIsOpen(url), "the tab closes")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "agent edit", "the disk version is kept")
    }

    /// The conflict alert's "Cancel" keeps the tab open with its buffer intact and clears the alert.
    func testCancelSaveConflictKeepsTabOpen() async throws {
        let (url, document) = try await dirtyOpenTab("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        await closer.saveAndClose(document)
        XCTAssertNotNil(closer.pendingSaveConflict)

        closer.cancelSaveConflict()

        XCTAssertNil(closer.pendingSaveConflict)
        XCTAssertTrue(tabIsOpen(url), "Cancel keeps the tab open")
        XCTAssertTrue(document.isDirty, "the buffer's edits are untouched")
    }
}
