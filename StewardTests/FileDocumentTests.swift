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

    /// A UTF-8 file loads as editable text, content intact, and starts clean.
    func testTextFileLoadsAsEditableAndClean() throws {
        let url = try write("let x = 1\n", to: "main.swift")
        let doc = FileDocument(url: url)

        XCTAssertTrue(doc.isText)
        XCTAssertEqual(doc.text, "let x = 1\n")
        XCTAssertFalse(doc.isDirty)
    }

    /// Editing the buffer marks it dirty; saving writes to disk and clears the dirty flag.
    func testEditThenSaveClearsDirtyAndPersists() throws {
        let url = try write("a", to: "notes.md")
        let doc = FileDocument(url: url)

        doc.text = "a and b"
        XCTAssertTrue(doc.isDirty)

        try doc.save()
        XCTAssertFalse(doc.isDirty)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "a and b")
    }

    /// A failed save throws and leaves the buffer dirty — never silently clearing the dirty flag.
    /// This is the invariant the close-confirmation's "Save" relies on (#23): when the write fails
    /// the tab is kept open *because* `save()` threw and the document is still dirty, so the edits
    /// aren't lost. Saving into a now-missing directory makes the atomic write fail.
    func testFailedSaveThrowsAndKeepsDirty() throws {
        let url = try write("a", to: "notes.md")
        let doc = FileDocument(url: url)
        doc.text = "a and b"

        try FileManager.default.removeItem(at: tempDir)   // the parent dir vanishes ⇒ write fails

        XCTAssertThrowsError(try doc.save())
        XCTAssertTrue(doc.isDirty, "a failed save must leave the buffer dirty so edits aren't lost")
        XCTAssertEqual(doc.text, "a and b", "the unsaved edits remain in the buffer")
    }

    /// A file with a NUL byte is treated as binary, not editable text (the viewer uses QuickLook).
    func testBinaryFileIsNotText() throws {
        let url = tempDir.appendingPathComponent("blob.bin")
        try Data([0x89, 0x50, 0x00, 0x4E, 0x47]).write(to: url)

        let doc = FileDocument(url: url)

        XCTAssertFalse(doc.isText)
        XCTAssertFalse(doc.isDirty, "non-text files are never dirty")
    }

    /// A directory isn't editable text — reading it as a document fails, so `isText` is false. This
    /// is the model's half of "the browser must not open a folder as a file"; the viewer guards the
    /// selection too, but a stray directory URL must still degrade safely here.
    func testDirectoryIsNotText() throws {
        let dir = tempDir.appendingPathComponent("subdir", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        let doc = FileDocument(url: dir)

        XCTAssertFalse(doc.isText)
        XCTAssertFalse(doc.isDirty)
    }

    /// A clean buffer reloads to pick up an external change on disk.
    func testReloadWhenCleanPicksUpExternalChange() throws {
        let url = try write("v1", to: "config.yml")
        let doc = FileDocument(url: url)

        try "v2".write(to: url, atomically: true, encoding: .utf8)
        doc.reloadFromDisk()

        XCTAssertEqual(doc.text, "v2")
        XCTAssertFalse(doc.isDirty)
    }

    /// A dirty buffer is NOT reloaded — unsaved edits must survive a disk change (the editor's
    /// half of the conflict rule that pairs with the watcher).
    func testReloadWhenDirtyKeepsUnsavedEdits() throws {
        let url = try write("v1", to: "config.yml")
        let doc = FileDocument(url: url)

        doc.text = "my edits"            // dirty
        try "v2".write(to: url, atomically: true, encoding: .utf8)
        doc.reloadFromDisk()

        XCTAssertEqual(doc.text, "my edits", "reload must not clobber unsaved edits")
        XCTAssertTrue(doc.isDirty)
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

    /// The store returns the same document instance per URL, so a tab keeps one live buffer.
    func testStoreCachesOneDocumentPerURL() throws {
        let url = try write("x", to: "a.txt")
        let store = FileDocumentStore()

        let first = store.document(for: url)
        first.text = "edited"
        let second = store.document(for: url)

        XCTAssertTrue(first === second)
        XCTAssertEqual(second.text, "edited", "the cached buffer (with edits) is returned")
    }

    /// `forget` drops the cached buffer; the next request loads a fresh one from disk.
    func testForgetDropsCachedBuffer() throws {
        let url = try write("x", to: "a.txt")
        let store = FileDocumentStore()

        store.document(for: url).text = "edited"
        store.forget(url)
        let fresh = store.document(for: url)

        XCTAssertEqual(fresh.text, "x", "after forget, a fresh document reloads from disk")
    }

    /// `reconcile` reloads only the cached documents whose resolved path changed (and that are
    /// clean), leaving others — and dirty ones — untouched.
    func testReconcileReloadsOnlyMatchingCleanDocuments() throws {
        let changed = try write("old", to: "changed.txt")
        let untouched = try write("keep", to: "untouched.txt")
        let store = FileDocumentStore()

        let changedDoc = store.document(for: changed)
        let untouchedDoc = store.document(for: untouched)

        try "new".write(to: changed, atomically: true, encoding: .utf8)
        try "modified".write(to: untouched, atomically: true, encoding: .utf8)

        store.reconcile(changedPaths: [changed.resolvingSymlinksInPath().path])

        XCTAssertEqual(changedDoc.text, "new", "the named file reloads")
        XCTAssertEqual(untouchedDoc.text, "keep", "an unnamed file is left alone")
    }
}
