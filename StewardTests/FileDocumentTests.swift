import Combine
import XCTest
import CodeEditLanguages
@testable import Steward

/// Unit tests for `FileDocument` / `FileDocumentStore` — load/dirty/save and the "don't clobber
/// unsaved edits on disk change" rule that keeps the editor safe alongside the file watcher. Each
/// test works against real files in a throwaway temp dir.
///
/// `@MainActor` to match the document model's main-actor isolation.
@MainActor
final class FileDocumentTests: XCTestCase {
    private var tempDir: URL!

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated `tempDir` below is
    // warning-free — XCTest awaits them on the main actor.
    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-filedoc-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func write(_ contents: String, to name: String) throws -> URL {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        return url
    }

    /// A UTF-8 file loads as editable text, content intact, and starts clean — after the off-main
    /// read settles.
    func testTextFileLoadsAsEditableAndClean() async throws {
        let url = try write("let x = 1\n", to: "main.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        XCTAssertTrue(doc.isText)
        XCTAssertEqual(doc.text, "let x = 1\n")
        XCTAssertFalse(doc.isDirty)
    }

    /// The read is deferred off the synchronous `init` path: immediately after construction (before
    /// any suspension) the document is still `.loading` with an empty buffer; it resolves only once
    /// awaited. This is the core of #25 — `init` no longer does file I/O on the main thread.
    func testLoadIsDeferredOffTheSynchronousInitPath() async throws {
        let url = try write("hello", to: "deferred.txt")
        let doc = FileDocument(url: url)

        XCTAssertEqual(doc.loadState, .loading, "init must not read synchronously")
        XCTAssertEqual(doc.text, "")

        await doc.settle()
        XCTAssertEqual(doc.loadState, .text)
        XCTAssertEqual(doc.text, "hello")
    }

    /// Editing the buffer marks it dirty; saving writes to disk and clears the dirty flag.
    func testEditThenSaveClearsDirtyAndPersists() async throws {
        let url = try write("a", to: "notes.md")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "a and b"
        XCTAssertTrue(doc.isDirty)

        try await doc.save()
        XCTAssertFalse(doc.isDirty)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "a and b")
    }

    /// A failed save throws and leaves the buffer dirty — never silently clearing the dirty flag.
    /// This is the invariant the close-confirmation's "Save" relies on (#23): when the write fails
    /// the tab is kept open *because* `save()` threw and the document is still dirty, so the edits
    /// aren't lost. Saving into a now-missing directory makes the atomic write fail.
    func testFailedSaveThrowsAndKeepsDirty() async throws {
        let url = try write("a", to: "notes.md")
        let doc = FileDocument(url: url)
        await doc.settle()
        doc.text = "a and b"

        try FileManager.default.removeItem(at: tempDir)   // the parent dir vanishes ⇒ write fails

        do {
            try await doc.save()
            XCTFail("saving into a now-missing directory should throw")
        } catch {
            // expected — the atomic write fails
        }
        XCTAssertTrue(doc.isDirty, "a failed save must leave the buffer dirty so edits aren't lost")
        XCTAssertEqual(doc.text, "a and b", "the unsaved edits remain in the buffer")
    }

    // MARK: - External-edit conflict on save (Fizzy f-87)

    /// Saving a dirty buffer whose file changed on disk since load reports `.conflict` and writes
    /// nothing — the external edit isn't silently clobbered. This is the reverse of the reload guard:
    /// `reloadFromDisk` protects the buffer from disk; `save` now protects disk from the buffer.
    func testSaveDetectsExternalChangeAndDoesNotClobber() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "my edits"                                          // dirty buffer
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)  // external change

        let outcome = try await doc.save()

        XCTAssertEqual(outcome, .conflict)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "agent edit", "the external edit survives")
        XCTAssertTrue(doc.isDirty, "the buffer keeps its edits — nothing was written")
    }

    /// `save(force: true)` overrides the conflict guard: it writes the buffer over the external change
    /// (what the user chooses via the conflict alert's "Overwrite").
    func testForcedSaveOverwritesExternalChange() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "my edits"
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)

        let outcome = try await doc.save(force: true)

        XCTAssertEqual(outcome, .written)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "my edits")
        XCTAssertFalse(doc.isDirty)
    }

    /// The normal case: no external change since load, so a save writes and reports `.written`.
    func testSaveWithNoExternalChangeWrites() async throws {
        let url = try write("v1", to: "notes.md")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "v1 plus mine"
        let outcome = try await doc.save()

        XCTAssertEqual(outcome, .written)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "v1 plus mine")
        XCTAssertFalse(doc.isDirty)
    }

    /// An external write that happens to equal what we're about to save is **not** a conflict — the
    /// write would reproduce the on-disk bytes, so there's nothing to lose and no prompt is warranted.
    func testSaveIsNotAConflictWhenDiskMatchesBuffer() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "converged"
        try "converged".write(to: url, atomically: true, encoding: .utf8)  // disk == buffer

        let outcome = try await doc.save()

        XCTAssertEqual(outcome, .written, "writing identical bytes loses nothing, so it's no conflict")
        XCTAssertFalse(doc.isDirty)
    }

    /// A file deleted out from under a dirty buffer is not a conflict — the save recreates it with the
    /// buffer's edits (there's no external *text* to lose).
    func testSaveRecreatesDeletedFileWithoutConflict() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "my edits"
        try FileManager.default.removeItem(at: url)

        let outcome = try await doc.save()

        XCTAssertEqual(outcome, .written)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "my edits", "the file is recreated")
        XCTAssertFalse(doc.isDirty)
    }

    /// The synchronous quit-save path enforces the same conflict guard as the async `save()`.
    func testSynchronousSaveDetectsExternalChange() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "my edits"
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)

        XCTAssertEqual(try doc.saveSynchronously(), .conflict)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "agent edit")
        XCTAssertTrue(doc.isDirty)

        XCTAssertEqual(try doc.saveSynchronously(force: true), .written)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "my edits")
    }

    /// After a normal save, a *further* external edit is again detected on the next save — the baseline
    /// advances to what was written, so the guard keeps working across successive saves.
    func testConflictBaselineAdvancesAfterSave() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "v2"
        let firstOutcome = try await doc.save()          // baseline now "v2"
        XCTAssertEqual(firstOutcome, .written)

        doc.text = "v3"
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        let secondOutcome = try await doc.save()
        XCTAssertEqual(secondOutcome, .conflict, "a change after the last save is still caught")
    }

    /// `discardEditsAndReloadFromDisk` drops the buffer's unsaved edits and loads the on-disk version —
    /// the conflict alert's "Reload from Disk" / "Keep Disk Version". Unlike `reloadFromDisk` it does
    /// **not** honor the dirty guard.
    func testDiscardEditsAndReloadTakesDiskVersion() async throws {
        let url = try write("v1", to: "shared.swift")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "my edits"
        try "agent edit".write(to: url, atomically: true, encoding: .utf8)
        XCTAssertTrue(doc.isDirty)

        doc.discardEditsAndReloadFromDisk()
        await doc.settle()

        XCTAssertEqual(doc.text, "agent edit", "the on-disk version replaces the buffer's edits")
        XCTAssertFalse(doc.isDirty)
    }

    /// The pure conflict rule, exercised directly: a divergent disk is a conflict; a disk equal to the
    /// baseline or to the pending write isn't; and unreadable disk (`nil`) never is.
    func testIsConflictDecisionTable() {
        XCTAssertTrue(FileDocument.isConflict(onDisk: "agent", baseline: "v1", pending: "mine"))
        XCTAssertFalse(FileDocument.isConflict(onDisk: "v1", baseline: "v1", pending: "mine"), "disk == baseline")
        XCTAssertFalse(FileDocument.isConflict(onDisk: "mine", baseline: "v1", pending: "mine"), "disk == pending")
        XCTAssertFalse(FileDocument.isConflict(onDisk: nil, baseline: "v1", pending: "mine"), "unreadable disk")
    }

    /// A file with a NUL byte is treated as binary, not editable text (the viewer uses QuickLook).
    func testBinaryFileIsNotText() async throws {
        let url = tempDir.appendingPathComponent("blob.bin")
        try Data([0x89, 0x50, 0x00, 0x4E, 0x47]).write(to: url)

        let doc = FileDocument(url: url)
        await doc.settle()

        XCTAssertEqual(doc.loadState, .nonText)
        XCTAssertFalse(doc.isText)
        XCTAssertFalse(doc.isDirty, "non-text files are never dirty")
    }

    /// A directory isn't editable text — reading it as a document fails, so it resolves `.nonText`.
    func testDirectoryIsNotText() async throws {
        let dir = tempDir.appendingPathComponent("subdir", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        let doc = FileDocument(url: dir)
        await doc.settle()

        XCTAssertFalse(doc.isText)
        XCTAssertFalse(doc.isDirty)
    }

    /// A file over the size cap resolves `.tooLarge` and is never decoded — the guard against opening a
    /// multi-GB file straight into a Swift `String` and OOMing (Fizzy f-86). Uses a *sparse* file: a
    /// truncate extends the logical size past the cap without occupying disk, so the stat check trips
    /// cheaply. That the sparse bytes are all NUL also pins the precedence: the size check runs *before*
    /// the binary/NUL scan, so this is `.tooLarge`, not `.nonText`. It's not editable and never dirty.
    func testFileOverSizeCapIsTooLarge() async throws {
        let url = tempDir.appendingPathComponent("huge.log")
        let overCap = FileDocument.maxEditableByteCount + 1
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(overCap))
        try handle.close()

        let doc = FileDocument(url: url)
        await doc.settle()

        XCTAssertEqual(doc.loadState, .tooLarge(byteCount: overCap))
        XCTAssertFalse(doc.isText)
        XCTAssertFalse(doc.isDirty, "too-large files are never dirty")
    }

    /// A clean buffer reloads to pick up an external change on disk.
    func testReloadWhenCleanPicksUpExternalChange() async throws {
        let url = try write("v1", to: "config.yml")
        let doc = FileDocument(url: url)
        await doc.settle()

        try "v2".write(to: url, atomically: true, encoding: .utf8)
        doc.reloadFromDisk()
        await doc.settle()

        XCTAssertEqual(doc.text, "v2")
        XCTAssertFalse(doc.isDirty)
    }

    /// A dirty buffer is NOT reloaded — unsaved edits must survive a disk change (the editor's half
    /// of the conflict rule that pairs with the watcher). `reloadFromDisk` early-returns on the
    /// dirty pre-check, so nothing is read.
    func testReloadWhenDirtyKeepsUnsavedEdits() async throws {
        let url = try write("v1", to: "config.yml")
        let doc = FileDocument(url: url)
        await doc.settle()

        doc.text = "my edits"            // dirty
        try "v2".write(to: url, atomically: true, encoding: .utf8)
        doc.reloadFromDisk()
        await doc.settle()

        XCTAssertEqual(doc.text, "my edits", "reload must not clobber unsaved edits")
        XCTAssertTrue(doc.isDirty)
    }

    /// Issuing a second reload before the first settles converges to the latest on-disk content
    /// (the cancel-and-replace path doesn't drop the final read).
    func testReloadIssuedTwiceConvergesToLatest() async throws {
        let url = try write("v1", to: "race.txt")
        let doc = FileDocument(url: url)
        await doc.settle()

        try "v2".write(to: url, atomically: true, encoding: .utf8)
        doc.reloadFromDisk()
        try "v3".write(to: url, atomically: true, encoding: .utf8)
        doc.reloadFromDisk()
        await doc.settle()

        XCTAssertEqual(doc.text, "v3")
        XCTAssertFalse(doc.isDirty)
    }

    /// `.xhtml` files highlight as HTML even though CodeEditLanguages omits the extension from its
    /// own HTML definition — Steward fills that gap (#41).
    func testXHTMLDetectsAsHTML() {
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/page.xhtml")).id, .html)
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/page.xht")).id, .html)
    }

    /// `.opf` (EPUB package document) is XML; with no XML grammar in the package it highlights via
    /// the HTML grammar — Steward fills that gap (#45).
    func testOPFDetectsAsHTML() {
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/content.opf")).id, .html)
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/CONTENT.OPF")).id, .html)
    }

    /// `.xml` is XML; with no XML grammar in the package it highlights via the HTML grammar, whose
    /// shared tags/attributes/text shape covers markup — Steward fills that gap.
    func testXMLDetectsAsHTML() {
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/pom.xml")).id, .html)
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/POM.XML")).id, .html)
    }

    /// The gap-filling override is case-insensitive on the extension, matching path-extension
    /// detection elsewhere.
    func testXHTMLDetectionIsCaseInsensitive() {
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/PAGE.XHTML")).id, .html)
    }

    /// Extensions CodeEditLanguages already handles still route through it (no regression from the
    /// override), and unknown extensions still fall back to plain text. The override is a fallback
    /// only — it must not shadow the package for extensions the package already resolves.
    func testKnownAndUnknownExtensionsStillDetectNormally() {
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/index.html")).id, .html)
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/app.swift")).id, .swift)
        XCTAssertEqual(FileDocument.detectLanguage(for: URL(fileURLWithPath: "/tmp/notes.zzz")).id, .plainText)
    }

    // MARK: - Per-file markdown preview (Fizzy f-69)

    /// The markdown-preview flag starts off — the toggle is opt-in per file, never inherited from a
    /// shared app-wide default (the f-69 regression).
    func testMarkdownPreviewDefaultsOff() async throws {
        let url = try write("# Title", to: "readme.md")
        let doc = FileDocument(url: url)
        await doc.settle()

        XCTAssertFalse(doc.isMarkdownPreviewEnabled)
    }

    /// The flag is **per document**: enabling preview on one file leaves every other file untouched.
    /// This is the core of f-69 — turning preview on for one markdown file must not switch it on for
    /// the rest. Two documents from one store stand in for two open tabs (and, since each workspace
    /// owns its own store, for two workspaces just as well).
    func testMarkdownPreviewIsIndependentPerFile() async throws {
        let store = FileDocumentStore()
        let one = store.document(for: try write("# One", to: "one.md"))
        let two = store.document(for: try write("# Two", to: "two.md"))

        one.isMarkdownPreviewEnabled = true

        XCTAssertTrue(one.isMarkdownPreviewEnabled)
        XCTAssertFalse(two.isMarkdownPreviewEnabled, "enabling preview on one file must not affect another")
    }

    /// The flag doesn't outlive the tab: `forget` drops the document, so reopening the file starts a
    /// fresh document with preview off again. f-69 is a complaint about the preview being *too* sticky,
    /// so a clean reset on close is the intended behavior, not a bug.
    func testMarkdownPreviewResetsAfterForget() async throws {
        let url = try write("# Title", to: "readme.md")
        let store = FileDocumentStore()

        store.document(for: url).isMarkdownPreviewEnabled = true
        store.forget(url)

        XCTAssertFalse(store.document(for: url).isMarkdownPreviewEnabled, "a reopened file starts with preview off")
    }

    /// The store returns the same document instance per URL, so a tab keeps one live buffer.
    func testStoreCachesOneDocumentPerURL() async throws {
        let url = try write("x", to: "a.txt")
        let store = FileDocumentStore()

        let first = store.document(for: url)
        await first.settle()
        first.text = "edited"
        let second = store.document(for: url)

        XCTAssertTrue(first === second)
        XCTAssertEqual(second.text, "edited", "the cached buffer (with edits) is returned")
    }

    /// `forget` drops the cached buffer; the next request loads a fresh one from disk.
    func testForgetDropsCachedBuffer() async throws {
        let url = try write("x", to: "a.txt")
        let store = FileDocumentStore()

        let first = store.document(for: url)
        await first.settle()
        first.text = "edited"
        store.forget(url)
        let fresh = store.document(for: url)
        await fresh.settle()

        XCTAssertEqual(fresh.text, "x", "after forget, a fresh document reloads from disk")
    }

    /// `dirtyDocuments` reports exactly the cached buffers with unsaved edits — the input to the
    /// app-quit guard (#47). A clean store reports none; editing one buffer surfaces just that one.
    func testDirtyDocumentsReportsOnlyEditedBuffers() async throws {
        let clean = try write("x", to: "clean.txt")
        let edited = try write("y", to: "edited.txt")
        let store = FileDocumentStore()

        let cleanDoc = store.document(for: clean)
        let editedDoc = store.document(for: edited)
        // The reads are off-main (#25); settle both before editing so the buffer is loaded and an
        // edit can actually mark it dirty.
        await cleanDoc.settle()
        await editedDoc.settle()

        XCTAssertTrue(store.dirtyDocuments.isEmpty, "no edits ⇒ nothing dirty")

        editedDoc.text = "y and more"
        let dirty = store.dirtyDocuments
        XCTAssertEqual(dirty.count, 1)
        XCTAssertTrue(dirty.first === editedDoc, "only the edited buffer is reported")
    }

    /// `reconcile` reloads only the cached documents whose resolved path changed (and that are
    /// clean), leaving others — and dirty ones — untouched.
    func testReconcileReloadsOnlyMatchingCleanDocuments() async throws {
        let changed = try write("old", to: "changed.txt")
        let untouched = try write("keep", to: "untouched.txt")
        let store = FileDocumentStore()

        let changedDoc = store.document(for: changed)
        let untouchedDoc = store.document(for: untouched)
        await changedDoc.settle()
        await untouchedDoc.settle()

        try "new".write(to: changed, atomically: true, encoding: .utf8)
        try "modified".write(to: untouched, atomically: true, encoding: .utf8)

        store.reconcile(changedPaths: [changed.resolvingSymlinksInPath().path])
        await changedDoc.settle()
        await untouchedDoc.settle()

        XCTAssertEqual(changedDoc.text, "new", "the named file reloads")
        XCTAssertEqual(untouchedDoc.text, "keep", "an unnamed file is left alone")
    }

    /// Fizzy f-127: FSEvents can report only an *ancestor directory* of an edited file (event
    /// coalescing / queue overflow / sleep-wake), never naming the file itself. `reconcile` must
    /// still reload the open buffer from a batch that names an ancestor directory — otherwise the
    /// editor goes stale until the tab is closed and reopened.
    func testReconcileReloadsWhenOnlyAncestorDirectoryIsReported() async throws {
        let subdir = tempDir.appendingPathComponent("nested", isDirectory: true)
        try FileManager.default.createDirectory(at: subdir, withIntermediateDirectories: true)
        let file = subdir.appendingPathComponent("deep.txt")
        try "old".write(to: file, atomically: true, encoding: .utf8)
        let store = FileDocumentStore()

        let doc = store.document(for: file)
        await doc.settle()

        try "new".write(to: file, atomically: true, encoding: .utf8)
        // The batch names the parent directory, not the file — the coalesced case.
        store.reconcile(changedPaths: [subdir.resolvingSymlinksInPath().path])
        await doc.settle()

        XCTAssertEqual(doc.text, "new", "an ancestor-directory event still reloads the open file")
    }

    /// Widening the match to ancestor directories (f-127) must not clobber a *dirty* buffer: an
    /// ancestor-directory event for a file with unsaved edits leaves those edits intact, because
    /// `reloadFromDisk` still bails on the dirty guard.
    func testReconcileLeavesDirtyBufferUntouchedOnAncestorDirectoryEvent() async throws {
        let subdir = tempDir.appendingPathComponent("nested", isDirectory: true)
        try FileManager.default.createDirectory(at: subdir, withIntermediateDirectories: true)
        let file = subdir.appendingPathComponent("deep.txt")
        try "old".write(to: file, atomically: true, encoding: .utf8)
        let store = FileDocumentStore()

        let doc = store.document(for: file)
        await doc.settle()
        doc.text = "my unsaved edits"        // dirty

        try "external".write(to: file, atomically: true, encoding: .utf8)
        store.reconcile(changedPaths: [subdir.resolvingSymlinksInPath().path])
        await doc.settle()

        XCTAssertEqual(doc.text, "my unsaved edits", "a dirty buffer keeps its edits")
        XCTAssertTrue(doc.isDirty)
    }

    /// A sibling's change surfaces as an ancestor-directory event that re-reads this clean, unchanged
    /// file (f-127). The `result != savedText` guard collapses that to a no-op — no `revision` bump
    /// (and so no redundant editor re-render). Asserted by counting `$revision` emissions rather than
    /// the final value, since the value is identical with or without the guard.
    func testReconcileOnUnchangedFileViaAncestorFiresNoPublish() async throws {
        let subdir = tempDir.appendingPathComponent("nested", isDirectory: true)
        try FileManager.default.createDirectory(at: subdir, withIntermediateDirectories: true)
        let file = subdir.appendingPathComponent("deep.txt")
        try "stable".write(to: file, atomically: true, encoding: .utf8)
        let store = FileDocumentStore()

        let doc = store.document(for: file)
        await doc.settle()

        var emissions = 0
        let cancellable = doc.$revision.dropFirst().sink { _ in emissions += 1 }
        defer { cancellable.cancel() }

        // The file itself is untouched; only a sibling changed, reported as the parent directory.
        store.reconcile(changedPaths: [subdir.resolvingSymlinksInPath().path])
        await doc.settle()

        XCTAssertEqual(emissions, 0, "an unchanged re-read must not bump revision")
        XCTAssertEqual(doc.text, "stable")
        XCTAssertFalse(doc.isDirty)
    }

    /// Reopened Fizzy f-127: while a workspace is deselected its `FileSystemWatcher` is torn down, so
    /// an out-of-band edit fires no `reconcile` batch. `reconcileAll` — run when the viewer reappears —
    /// re-reads every clean cached buffer wholesale, picking up a change no watcher event named.
    func testReconcileAllReloadsCleanBuffersWithoutAnEvent() async throws {
        let one = try write("one-old", to: "one.txt")
        let two = try write("two-old", to: "two.txt")
        let store = FileDocumentStore()

        let docOne = store.document(for: one)
        let docTwo = store.document(for: two)
        await docOne.settle()
        await docTwo.settle()

        // Both files change on disk with no watcher batch delivered — the watcher-was-dead gap.
        try "one-new".write(to: one, atomically: true, encoding: .utf8)
        try "two-new".write(to: two, atomically: true, encoding: .utf8)

        store.reconcileAll()
        await docOne.settle()
        await docTwo.settle()

        XCTAssertEqual(docOne.text, "one-new", "reconcileAll re-reads every open buffer")
        XCTAssertEqual(docTwo.text, "two-new", "reconcileAll re-reads every open buffer")
    }

    /// `reconcileAll` must honor the same dirty guard as `reconcile`: a buffer with unsaved edits keeps
    /// them even when the file changed on disk, so a workspace switch never silently discards work.
    func testReconcileAllLeavesDirtyBufferUntouched() async throws {
        let file = try write("old", to: "doc.txt")
        let store = FileDocumentStore()

        let doc = store.document(for: file)
        await doc.settle()
        doc.text = "my unsaved edits"        // dirty

        try "external".write(to: file, atomically: true, encoding: .utf8)
        store.reconcileAll()
        await doc.settle()

        XCTAssertEqual(doc.text, "my unsaved edits", "a dirty buffer keeps its edits")
        XCTAssertTrue(doc.isDirty)
    }

    /// `reconcileAll` re-reads every buffer, but an unchanged file must still collapse to a no-op —
    /// no `revision` bump (and so no redundant editor re-render) — via `reloadFromDisk`'s
    /// `result != savedText` guard. Asserted by counting `$revision` emissions, matching the
    /// `reconcile` no-op test, since the final value is identical with or without the guard.
    func testReconcileAllOnUnchangedFileFiresNoPublish() async throws {
        let file = try write("stable", to: "doc.txt")
        let store = FileDocumentStore()

        let doc = store.document(for: file)
        await doc.settle()

        var emissions = 0
        let cancellable = doc.$revision.dropFirst().sink { _ in emissions += 1 }
        defer { cancellable.cancel() }

        // Nothing changed on disk; reconcileAll re-reads anyway.
        store.reconcileAll()
        await doc.settle()

        XCTAssertEqual(emissions, 0, "an unchanged re-read must not bump revision")
        XCTAssertEqual(doc.text, "stable")
        XCTAssertFalse(doc.isDirty)
    }

    /// A `SaveFailure` names the file in its title and reports the system's reason in its message,
    /// alongside the reassurance that the edits survived (Fizzy f-165). Built from the document, so the
    /// URL it reports is always the file whose save threw.
    func testSaveFailureWording() async throws {
        let url = try write("v1", to: "notes.md")
        let doc = FileDocument(url: url)
        await doc.settle()
        let error = CocoaError(.fileWriteNoPermission)

        let failure = doc.saveFailure(error)

        XCTAssertEqual(failure.url, url, "the failure names the document's own file")
        XCTAssertEqual(failure.title, "Couldn’t save “notes.md”")
        XCTAssertTrue(failure.message.hasPrefix(error.localizedDescription), "the system's reason leads")
        XCTAssertTrue(failure.message.contains("still here"), "and the edits are reported as safe")
    }

    /// The message joins the system's reason to the reassurance with a sentence break, whether or not
    /// that reason ends in a period — "Operation failed Your changes…" would read as one broken sentence.
    func testSaveFailureMessagePunctuatesEitherReason() {
        struct Stated: LocalizedError { let errorDescription: String? }
        let url = URL(fileURLWithPath: "/a/x.md")

        let punctuated = FileDocument.SaveFailure(url: url, error: Stated(errorDescription: "Disk full."))
        let question = FileDocument.SaveFailure(url: url, error: Stated(errorDescription: "Is the disk full?"))
        let bare = FileDocument.SaveFailure(url: url, error: Stated(errorDescription: "Operation failed"))

        XCTAssertTrue(punctuated.message.hasPrefix("Disk full. Your changes"), "an ended sentence isn't doubled")
        XCTAssertTrue(question.message.hasPrefix("Is the disk full? Your changes"), "nor is a question")
        XCTAssertTrue(bare.message.hasPrefix("Operation failed. Your changes"), "an unpunctuated one gains a period")
    }

    /// Cocoa's write errors describe only *what* failed ("The file couldn't be saved…") and put the
    /// actionable why in the recovery suggestion, so the reason carries that too when there is one.
    /// Driven with a **real** `CocoaError` — the suggestion reaches us through the `NSError` bridge, not
    /// through `LocalizedError`, so a custom-error stand-in would exercise a path production never takes.
    func testSaveFailureReasonIncludesRecoverySuggestion() {
        let url = URL(fileURLWithPath: "/a/x.md")
        let outOfSpace = CocoaError(.fileWriteOutOfSpace)
        guard let suggestion = (outOfSpace as NSError).localizedRecoverySuggestion, !suggestion.isEmpty else {
            return XCTFail("expected a recovery suggestion on a Cocoa out-of-space error")
        }

        let failure = FileDocument.SaveFailure(url: url, error: outOfSpace)

        XCTAssertEqual(failure.recoverySuggestion, suggestion)
        XCTAssertTrue(failure.reason.contains(outOfSpace.localizedDescription), "the description leads")
        XCTAssertTrue(failure.reason.contains(suggestion), "and the actionable suggestion follows it")
    }

    /// An error with no recovery suggestion reports just its description, and a description that's
    /// already a finished sentence — including `NSError`'s "…(Domain error 1.)" form — gains no period.
    func testSaveFailureReasonWithoutSuggestion() {
        struct Plain: LocalizedError { var errorDescription: String? { "The file couldn’t be saved." } }
        let url = URL(fileURLWithPath: "/a/x.md")

        let plain = FileDocument.SaveFailure(url: url, error: Plain())
        let generic = FileDocument.SaveFailure(url: url, error: NSError(domain: "Foo", code: 1))

        XCTAssertNil(plain.recoverySuggestion)
        XCTAssertEqual(plain.reason, "The file couldn’t be saved.", "no suggestion ⇒ just the description")
        XCTAssertFalse(generic.reason.hasSuffix(")."), "a bracketed sentence isn't re-punctuated")
    }

    /// `isAffected` matches a file against its own path and any ancestor directory, but not an
    /// unrelated sibling path that merely shares a textual prefix (`/a/foo` vs `/a/foobar`).
    func testIsAffectedMatchesSelfAndAncestorsOnly() {
        let file = URL(fileURLWithPath: "/a/foo/bar/baz.txt")
        XCTAssertTrue(FileDocumentStore.isAffected(file, by: ["/a/foo/bar/baz.txt"]), "exact path")
        XCTAssertTrue(FileDocumentStore.isAffected(file, by: ["/a/foo/bar"]), "parent directory")
        XCTAssertTrue(FileDocumentStore.isAffected(file, by: ["/a/foo"]), "grandparent directory")
        XCTAssertTrue(FileDocumentStore.isAffected(file, by: ["/a"]), "root directory")
        XCTAssertFalse(FileDocumentStore.isAffected(file, by: ["/a/foo/bar/other.txt"]), "sibling file")
        XCTAssertFalse(FileDocumentStore.isAffected(file, by: ["/a/foo/ba"]), "prefix that isn't a path component")
        XCTAssertFalse(FileDocumentStore.isAffected(file, by: []), "empty batch")
        XCTAssertFalse(FileDocumentStore.isAffected(file, by: [""]), "empty string must not prefix-match every path")
    }
}
