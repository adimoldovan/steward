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

    /// The save failures the closer reported (Fizzy f-165). It no longer publishes them itself — they go
    /// to whoever owns the window's one failure alert (`ActiveFileSaver` in production) — so the tests
    /// capture them here through the same seam.
    private var reportedFailures: [FileDocument.SaveFailure] = []

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-tabcloser-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        tabs = FileTabs()
        documents = FileDocumentStore()
        reportedFailures = []
        closer = FileTabCloser(tabs: tabs, documents: documents) { [weak self] failure in
            self?.reportedFailures.append(failure)
        }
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

    /// Open `name` as a *pinned* clean tab, its buffer settled, and return its URL. Pinned (not the
    /// reusable preview slot) so several tabs stay open at once — a bulk close acts on the genuinely
    /// co-open tabs, which single-click preview semantics would otherwise collapse to just the last one.
    @discardableResult
    private func pinnedCleanTab(_ name: String, contents: String = "x") async throws -> URL {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        tabs.openInNewTab(url)
        await documents.document(for: url).settle()
        return url
    }

    /// Open `name` as a *pinned* tab and dirty its (settled) buffer — the pinned counterpart to
    /// `dirtyOpenTab`, so a bulk close can face several dirty tabs open at once.
    @discardableResult
    private func pinnedDirtyTab(_ name: String, contents: String, edited: String) async throws -> (URL, FileDocument) {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        tabs.openInNewTab(url)
        let document = documents.document(for: url)
        await document.settle()
        document.text = edited
        XCTAssertTrue(document.isDirty, "the edited buffer should be dirty before a close is requested")
        return (url, document)
    }

    private func tabIsOpen(_ url: URL) -> Bool {
        tabs.tabs.contains { $0.content == .file(url) }
    }

    /// Let the closer's deferred bulk-advance run. `dontSaveAndClose` / `discardChangesAndClose` hop the
    /// next dirty file's prompt onto the next main-loop turn (`scheduleAdvanceBulk`, so it can't race
    /// SwiftUI's alert dismissal); enqueuing a continuation *behind* that block and awaiting it drains
    /// it deterministically (main-queue FIFO), so a test sees the next prompt.
    private func drainMainQueue() async {
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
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
    /// aren't lost — the contract `FileDocument.save()`'s throw-on-failure underwrites — and reports
    /// the failure (f-165) rather than leaving the still-lit dirty dot as the only sign.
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
        XCTAssertEqual(reportedFailures.map(\.url), [url], "the failed write is surfaced for an alert (f-165)")
    }

    /// A successful "Save" reports no failure — the alert must not fire on the happy path.
    func testSuccessfulSaveReportsNoFailure() async throws {
        let (url, document) = try await dirtyOpenTab("fine.md", contents: "a", edited: "a+")
        closer.requestClose(url)

        await closer.saveAndClose(document)

        XCTAssertTrue(reportedFailures.isEmpty, "a write that landed has nothing to report")
    }

    /// The conflict alert's "Overwrite" with a failing force-write also reports (f-165): the user
    /// resolved the conflict expecting the write to land, so silence would read as a completed overwrite.
    func testOverwriteFailureIsReported() async throws {
        let (url, document) = try await dirtyOpenTab("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        await closer.saveAndClose(document)
        XCTAssertTrue(closer.pendingSaveConflict === document)
        XCTAssertTrue(reportedFailures.isEmpty, "nothing has failed yet — the conflict skipped the write")

        try FileManager.default.removeItem(at: tempDir)
        await closer.overwriteAndClose(document)

        XCTAssertEqual(reportedFailures.map(\.url), [url], "the failed overwrite is surfaced for an alert")
        XCTAssertTrue(tabIsOpen(url), "a failed overwrite keeps the tab open")
        XCTAssertTrue(document.isDirty, "the unsaved edits survive")
    }

    /// A save failure mid-bulk both reports and abandons the rest of the queue — the report must not
    /// come at the cost of the f-179 rule that a bulk close stops at a file that wouldn't save.
    func testSaveFailureDuringBulkReportsAndAbandonsTheRest() async throws {
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let (dirtyB, _) = try await pinnedDirtyTab("b.md", contents: "b", edited: "b+")

        closer.requestCloseMany(files: [dirtyA, dirtyB])
        XCTAssertTrue(closer.pendingClose === documentA)

        try FileManager.default.removeItem(at: tempDir)
        await closer.saveAndClose(documentA)
        // The failure path aborts rather than scheduling an advance, so draining here isn't needed to see
        // the result — it's here to prove nothing surfaces the next dirty file's prompt a turn later.
        await drainMainQueue()

        XCTAssertEqual(reportedFailures.map(\.url), [dirtyA])
        XCTAssertNil(closer.pendingClose, "the bulk close stops at the file that wouldn't save")
        XCTAssertTrue(tabIsOpen(dirtyA))
        XCTAssertTrue(tabIsOpen(dirtyB), "the rest of the bulk close is abandoned")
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

    /// A close request raised *while the conflict alert is up* is ignored, like one raised during the
    /// save-changes alert. Load-bearing since ⌘W (f-161) can fire a close from the keyboard, so this
    /// can't lean on the alert's presentation swallowing the input.
    func testCloseIsIgnoredWhileConflictPending() async throws {
        let (url, document) = try await dirtyOpenTab("shared.swift", contents: "v1", edited: "my edits")
        let (other, _) = try await dirtyOpenTab("other.md", contents: "b", edited: "b+")
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        await closer.saveAndClose(document)
        XCTAssertNotNil(closer.pendingSaveConflict)

        closer.requestClose(other)

        XCTAssertNil(closer.pendingClose, "no second alert is raised behind the conflict")
        XCTAssertTrue(tabIsOpen(other), "the other tab stays open")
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

    // MARK: - Bulk close: Close Others / Close All (f-179)

    /// A bulk close over only clean files closes them all at once, with no confirmation left pending.
    func testRequestCloseManyClosesCleanFilesImmediately() async throws {
        let a = try await pinnedCleanTab("a.txt")
        let b = try await pinnedCleanTab("b.txt")
        let c = try await pinnedCleanTab("c.txt")

        closer.requestCloseMany(files: [a, b, c])

        XCTAssertNil(closer.pendingClose, "no dirty file, so nothing to confirm")
        XCTAssertFalse(tabIsOpen(a))
        XCTAssertFalse(tabIsOpen(b))
        XCTAssertFalse(tabIsOpen(c))
    }

    /// A bulk close closes the clean files right away but stops at the first dirty one, raising its
    /// save-changes alert — the dirty tabs aren't dropped without a choice.
    func testRequestCloseManyStopsAtFirstDirtyFile() async throws {
        let clean = try await pinnedCleanTab("clean.txt")
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let (dirtyB, _) = try await pinnedDirtyTab("b.md", contents: "b", edited: "b+")

        closer.requestCloseMany(files: [clean, dirtyA, dirtyB])

        XCTAssertFalse(tabIsOpen(clean), "the clean file closes immediately")
        XCTAssertTrue(closer.pendingClose === documentA, "the first dirty file awaits confirmation")
        XCTAssertTrue(tabIsOpen(dirtyA))
        XCTAssertTrue(tabIsOpen(dirtyB), "the queue hasn't reached the second dirty file yet")
    }

    /// Resolving one dirty file's prompt advances the bulk queue to the next dirty file — the prompts
    /// come one at a time until the queue drains.
    func testResolvingOneDirtyFileAdvancesToTheNext() async throws {
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let (dirtyB, documentB) = try await pinnedDirtyTab("b.md", contents: "b", edited: "b+")

        closer.requestCloseMany(files: [dirtyA, dirtyB])
        XCTAssertTrue(closer.pendingClose === documentA)

        // "Don't Save" the first — the queue should surface the second on the next main-loop turn.
        closer.dontSaveAndClose(dirtyA)
        XCTAssertFalse(tabIsOpen(dirtyA), "the first dirty tab closed")
        await drainMainQueue()

        XCTAssertTrue(closer.pendingClose === documentB, "the next dirty file's prompt is up")
        XCTAssertTrue(tabIsOpen(dirtyB))
    }

    /// A dirty file that hits an on-disk conflict mid-bulk (Fizzy f-87) still continues the queue once
    /// resolved: "Keep Disk Version" closes it and the next dirty file's prompt comes up. (The view's
    /// conflict-alert `isPresented` setter must stay bulk-safe for this to hold through the real UI —
    /// see `FileViewerView`; a unit test can only cover the model continuation here.)
    func testConflictResolutionDuringBulkAdvancesToNextDirtyFile() async throws {
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let (dirtyB, documentB) = try await pinnedDirtyTab("b.md", contents: "b", edited: "b+")

        closer.requestCloseMany(files: [dirtyA, dirtyB])
        XCTAssertTrue(closer.pendingClose === documentA)

        // A changed on disk under its buffer; "Save" surfaces the conflict alert instead of closing.
        try "external".write(to: dirtyA, atomically: true, encoding: .utf8)
        await closer.saveAndClose(documentA)
        XCTAssertTrue(closer.pendingSaveConflict === documentA, "the bulk's first file hit a conflict")
        XCTAssertTrue(tabIsOpen(dirtyB), "the queue still holds the second dirty file")

        // "Keep Disk Version" resolves the conflict; the bulk continues on the next main-loop turn.
        closer.discardChangesAndClose(documentA)
        XCTAssertFalse(tabIsOpen(dirtyA), "the conflicted file closed")
        await drainMainQueue()

        XCTAssertTrue(closer.pendingClose === documentB, "the next dirty file's prompt is up")
    }

    /// A clean tab queued *behind* a dirty one still closes up front — the queue prompts only for the
    /// dirty files (VS Code's Close All), it doesn't hold clean tabs open waiting on an earlier prompt.
    func testRequestCloseManyClosesCleanFilesEvenAfterADirtyOne() async throws {
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let cleanB = try await pinnedCleanTab("b.txt")

        closer.requestCloseMany(files: [dirtyA, cleanB])

        XCTAssertFalse(tabIsOpen(cleanB), "the clean tab closes even though it's behind a dirty one")
        XCTAssertTrue(closer.pendingClose === documentA, "the dirty tab awaits its prompt")
        XCTAssertTrue(tabIsOpen(dirtyA))
    }

    /// Cancelling one file's save-changes prompt abandons the rest of the bulk close: that tab and any
    /// remaining dirty tabs stay open.
    func testCancelDuringBulkCloseAbandonsTheRest() async throws {
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let (dirtyB, _) = try await pinnedDirtyTab("b.md", contents: "b", edited: "b+")

        closer.requestCloseMany(files: [dirtyA, dirtyB])
        XCTAssertTrue(closer.pendingClose === documentA)

        closer.cancelClose()

        XCTAssertNil(closer.pendingClose, "the alert is dismissed")
        XCTAssertTrue(tabIsOpen(dirtyA), "Cancel keeps the file it prompted for")
        XCTAssertTrue(tabIsOpen(dirtyB), "and abandons the rest of the bulk close")
    }

    /// A bulk close is ignored while a single close's confirmation is already up — it can't jump an
    /// in-flight prompt (matching `requestClose`'s re-entrancy guard).
    func testRequestCloseManyIgnoredWhileConfirmationPending() async throws {
        let (dirtyA, documentA) = try await pinnedDirtyTab("a.md", contents: "a", edited: "a+")
        let b = try await pinnedCleanTab("b.txt")

        closer.requestClose(dirtyA)
        XCTAssertTrue(closer.pendingClose === documentA)

        closer.requestCloseMany(files: [b])

        XCTAssertTrue(closer.pendingClose === documentA, "the pending prompt is untouched")
        XCTAssertTrue(tabIsOpen(b), "the bulk close didn't run behind the alert")
    }
}
