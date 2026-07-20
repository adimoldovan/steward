import XCTest
@testable import Steward

/// Unit tests for `ActiveFileSaver` — the Cmd-S decision logic extracted from `FileViewerView`
/// (Fizzy f-165) so which alert a save lands on is checkable without driving SwiftUI. Exercised
/// headlessly against real files in a throwaway temp dir: a clean buffer writes nothing, a good
/// write reports nothing, an external edit routes to the conflict alert (f-87), and a failed write
/// routes to the failure alert (f-165) with the edits intact.
///
/// `@MainActor` to match `ActiveFileSaver`'s (and `FileDocument`'s) main-actor isolation.
@MainActor
final class ActiveFileSaverTests: XCTestCase {
    private var tempDir: URL!
    private var saver: ActiveFileSaver!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-saver-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        saver = ActiveFileSaver()
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    /// A settled document for `name`, optionally edited so it's dirty.
    private func document(_ name: String, contents: String, edited: String? = nil) async throws -> FileDocument {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        let document = FileDocument(url: url)
        await document.settle()
        if let edited {
            document.text = edited
            XCTAssertTrue(document.isDirty, "the edited buffer should be dirty before the save")
        }
        return document
    }

    /// A dirty buffer writes to disk and raises neither alert.
    func testSaveWritesDirtyBufferAndReportsNothing() async throws {
        let document = try await document("notes.md", contents: "a", edited: "a+")

        await saver.save(document)

        XCTAssertEqual(try String(contentsOf: document.url, encoding: .utf8), "a+")
        XCTAssertFalse(document.isDirty)
        XCTAssertNil(saver.conflict)
        XCTAssertNil(saver.failure)
    }

    /// Cmd-S on an unedited file is a true no-op — no write, and above all no spurious conflict alert
    /// for a change the user never made (Fizzy f-87).
    func testSaveOnCleanBufferIsANoOp() async throws {
        let document = try await document("clean.md", contents: "a")
        // An external edit that a *clean* buffer would happily reload — it must not read as a conflict.
        try "agent edit".write(to: document.url, atomically: true, encoding: .utf8)

        await saver.save(document)

        XCTAssertNil(saver.conflict, "a clean buffer has nothing to write, so nothing to conflict over")
        XCTAssertNil(saver.failure)
        XCTAssertEqual(try String(contentsOf: document.url, encoding: .utf8), "agent edit", "nothing was written")
    }

    /// A file changed on disk under the unsaved buffer routes to the conflict alert instead of
    /// clobbering the external change (Fizzy f-87).
    func testSaveWithExternalEditRoutesToConflict() async throws {
        let document = try await document("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: document.url, atomically: true, encoding: .utf8)

        await saver.save(document)

        XCTAssertTrue(saver.conflict === document, "the conflicting buffer awaits resolution")
        XCTAssertNil(saver.failure, "a conflict isn't a failure — nothing threw")
        XCTAssertEqual(try String(contentsOf: document.url, encoding: .utf8), "agent edit", "nothing was written")
    }

    /// A failed write reports the failure — and *not* a conflict — leaving the edits in the buffer to
    /// retry (Fizzy f-165). Before this, the throw was swallowed and the lit dirty dot was the only sign.
    func testSaveFailureIsReportedAndKeepsEdits() async throws {
        let document = try await document("doomed.md", contents: "a", edited: "a+")
        // Removing the dir makes the atomic write fail, exercising the save-failure path.
        try FileManager.default.removeItem(at: tempDir)

        await saver.save(document)

        XCTAssertEqual(saver.failure?.url, document.url)
        XCTAssertNil(saver.conflict, "a failed write is not an external-edit conflict")
        XCTAssertTrue(document.isDirty, "the unsaved edits survive a failed save")
    }

    /// The conflict alert's "Overwrite" force-writes the buffer over the external change.
    func testOverwriteWritesBufferOverExternalChange() async throws {
        let document = try await document("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: document.url, atomically: true, encoding: .utf8)
        await saver.save(document)
        XCTAssertNotNil(saver.conflict)

        await saver.overwrite(document)

        XCTAssertEqual(try String(contentsOf: document.url, encoding: .utf8), "my edits")
        XCTAssertNil(saver.failure, "the forced write landed")
    }

    /// A failed "Overwrite" is reported too (Fizzy f-165): having resolved the conflict, silence would
    /// read as the overwrite having happened while disk still holds the other version.
    func testOverwriteFailureIsReported() async throws {
        let document = try await document("shared.swift", contents: "v1", edited: "my edits")
        try "agent edit".write(to: document.url, atomically: true, encoding: .utf8)
        await saver.save(document)
        XCTAssertNil(saver.failure, "no failure before the overwrite is attempted")

        try FileManager.default.removeItem(at: tempDir)
        await saver.overwrite(document)

        XCTAssertEqual(saver.failure?.url, document.url)
        XCTAssertTrue(document.isDirty, "the unsaved edits survive")
    }
}
