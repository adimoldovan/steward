import XCTest
import AppKit
@testable import Steward

/// Unit tests for `SaveChangesGuard` — the app-quit save-changes flow (#47). The alert presentation
/// is injected, so the orchestration (no-dirty ⇒ quit, the three user choices, and the save-all
/// failure veto) is exercised headlessly against real files in a throwaway temp dir.
///
/// `@MainActor` to match `FileDocument`'s isolation.
@MainActor
final class SaveChangesGuardTests: XCTestCase {
    private var tempDir: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-quitguard-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func dirtyDocument(_ contents: String, edited: String, name: String) async throws -> FileDocument {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        let doc = FileDocument(url: url)
        // The read is off-main (#25), so wait for the buffer to load before editing it — otherwise
        // the still-`.loading` document isn't `isText` yet and the edit can't make it dirty.
        await doc.settle()
        doc.text = edited
        XCTAssertTrue(doc.isDirty)
        return doc
    }

    /// No unsaved edits ⇒ terminate immediately, and the user is never prompted.
    func testNoDirtyDocumentsTerminatesWithoutPrompting() {
        var presented = false
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [],
            present: { _ in presented = true; return .cancel }
        )

        XCTAssertEqual(reply, .terminateNow)
        XCTAssertFalse(presented, "with nothing dirty there's no reason to ask")
    }

    /// "Cancel" vetoes the quit and leaves the edits untouched on disk.
    func testCancelVetoesTermination() async throws {
        let doc = try await dirtyDocument("v1", edited: "v2", name: "a.txt")

        let reply = SaveChangesGuard.confirmTermination(dirtyDocuments: [doc], present: { _ in .cancel })

        XCTAssertEqual(reply, .terminateCancel)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "v1", "Cancel writes nothing")
        XCTAssertTrue(doc.isDirty)
    }

    /// "Don't Save" quits, dropping the edits the user chose to discard (disk keeps the old contents).
    func testDiscardTerminatesWithoutSaving() async throws {
        let doc = try await dirtyDocument("v1", edited: "v2", name: "a.txt")

        let reply = SaveChangesGuard.confirmTermination(dirtyDocuments: [doc], present: { _ in .discard })

        XCTAssertEqual(reply, .terminateNow)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "v1", "Discard never writes")
    }

    /// "Save All" writes every dirty buffer and then quits; the failure callback isn't invoked.
    func testSaveAllPersistsThenTerminates() async throws {
        let first = try await dirtyDocument("a", edited: "a+", name: "first.txt")
        let second = try await dirtyDocument("b", edited: "b+", name: "second.txt")

        var failures: [URL]?
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [first, second],
            present: { _ in .saveAll },
            onSaveFailure: { failures = $0 }
        )

        XCTAssertEqual(reply, .terminateNow)
        XCTAssertNil(failures, "all saves succeeded ⇒ no failure report")
        XCTAssertEqual(try String(contentsOf: first.url, encoding: .utf8), "a+")
        XCTAssertEqual(try String(contentsOf: second.url, encoding: .utf8), "b+")
        XCTAssertFalse(first.isDirty)
        XCTAssertFalse(second.isDirty)
    }

    /// "Save All" with a failing write vetoes the quit, reports the failed file, and leaves it dirty
    /// so the edits aren't lost — the quit analogue of #23's failed-save keeps-tab-open rule.
    func testSaveAllVetoesAndReportsOnFailure() async throws {
        let ok = try await dirtyDocument("a", edited: "a+", name: "ok.txt")
        let doomed = try await dirtyDocument("b", edited: "b+", name: "doomed.txt")

        // Removing the dir makes the atomic write fail for both files; assert the failure path.
        try FileManager.default.removeItem(at: tempDir)

        var reported: [URL]?
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [ok, doomed],
            present: { _ in .saveAll },
            onSaveFailure: { reported = $0 }
        )

        XCTAssertEqual(reply, .terminateCancel, "a failed save must keep the app open")
        XCTAssertEqual(Set(reported ?? []), [ok.url, doomed.url])
        XCTAssertTrue(ok.isDirty)
        XCTAssertTrue(doomed.isDirty, "a failed save leaves the buffer dirty so edits survive")
    }

    /// `saveAll` returns the URLs whose writes failed — empty when every save succeeds.
    func testSaveAllReturnsFailedURLs() async throws {
        let good = try await dirtyDocument("x", edited: "x+", name: "good.txt")
        XCTAssertTrue(SaveChangesGuard.saveAll([good]).isEmpty)

        let bad = try await dirtyDocument("y", edited: "y+", name: "bad.txt")
        try FileManager.default.removeItem(at: tempDir)
        XCTAssertEqual(SaveChangesGuard.saveAll([bad]), [bad.url])
    }

    /// The alert wording adapts to the dirty-file count: a single file is named (mirroring #23),
    /// several are counted, and the save button label matches.
    func testAlertWordingAdaptsToCount() async throws {
        let one = try await dirtyDocument("a", edited: "a+", name: "Notes.md")
        XCTAssertTrue(SaveChangesGuard.messageText(for: [one]).contains("Notes.md"))
        XCTAssertEqual(SaveChangesGuard.saveButtonTitle(for: [one]), "Save")

        let two = try await dirtyDocument("b", edited: "b+", name: "Other.md")
        XCTAssertTrue(SaveChangesGuard.messageText(for: [one, two]).contains("2 files"))
        XCTAssertEqual(SaveChangesGuard.saveButtonTitle(for: [one, two]), "Save All")
    }
}
