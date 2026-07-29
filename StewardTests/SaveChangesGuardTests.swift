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

        var failures: [FileDocument.SaveFailure]?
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

        var reported: [FileDocument.SaveFailure]?
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [ok, doomed],
            present: { _ in .saveAll },
            onSaveFailure: { reported = $0 }
        )

        XCTAssertEqual(reply, .terminateCancel, "a failed save must keep the app open")
        XCTAssertEqual(Set((reported ?? []).map(\.url)), [ok.url, doomed.url])
        XCTAssertTrue(ok.isDirty)
        XCTAssertTrue(doomed.isDirty, "a failed save leaves the buffer dirty so edits survive")
    }

    /// `saveAll` reports the writes that failed — empty when every save succeeds — and never flags a
    /// cancel when no conflict arose. Each failure carries its file *and* the error behind it (f-165),
    /// so the alert can say why rather than just which.
    func testSaveAllReturnsFailedWrites() async throws {
        let good = try await dirtyDocument("x", edited: "x+", name: "good.txt")
        let okResult = SaveChangesGuard.saveAll([good])
        XCTAssertTrue(okResult.failed.isEmpty)
        XCTAssertFalse(okResult.cancelled)

        let bad = try await dirtyDocument("y", edited: "y+", name: "bad.txt")
        try FileManager.default.removeItem(at: tempDir)
        let failures = SaveChangesGuard.saveAll([bad]).failed
        XCTAssertEqual(failures.map(\.url), [bad.url])
        XCTAssertEqual(failures.first?.title, "Couldn’t save “bad.txt”")
        XCTAssertFalse(failures.first?.reason.isEmpty ?? true, "the write's own error is carried through")
    }

    // MARK: - External-edit conflict on quit (Fizzy f-87)

    /// A dirty buffer whose file changed on disk since load raises a conflict on "Save All"; choosing
    /// **Cancel** vetoes the quit and writes nothing — the external edit survives, and so do the buffer's
    /// edits.
    func testSaveAllConflictCancelVetoesAndPreservesBoth() async throws {
        let doc = try await dirtyDocument("v1", edited: "my edits", name: "conflict.txt")
        try "agent edit".write(to: doc.url, atomically: true, encoding: .utf8)   // external change

        var resolved = false
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [doc],
            present: { _ in .saveAll },
            resolveConflict: { _ in resolved = true; return .cancel }
        )

        XCTAssertTrue(resolved, "the conflict must be surfaced, not silently overwritten")
        XCTAssertEqual(reply, .terminateCancel)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "agent edit", "Cancel writes nothing")
        XCTAssertTrue(doc.isDirty)
    }

    /// Resolving a quit-save conflict with **Overwrite** force-writes the buffer over the external
    /// change and lets the quit proceed.
    func testSaveAllConflictOverwriteWritesAndTerminates() async throws {
        let doc = try await dirtyDocument("v1", edited: "my edits", name: "conflict.txt")
        try "agent edit".write(to: doc.url, atomically: true, encoding: .utf8)

        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [doc],
            present: { _ in .saveAll },
            resolveConflict: { _ in .overwrite }
        )

        XCTAssertEqual(reply, .terminateNow)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "my edits", "Overwrite wins")
        XCTAssertFalse(doc.isDirty)
    }

    /// Resolving with **Keep Disk Version** drops the buffer's edits (the external change stays on
    /// disk) and stops that file from blocking the quit.
    func testSaveAllConflictKeepDiskLeavesFileAndTerminates() async throws {
        let doc = try await dirtyDocument("v1", edited: "my edits", name: "conflict.txt")
        try "agent edit".write(to: doc.url, atomically: true, encoding: .utf8)

        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [doc],
            present: { _ in .saveAll },
            resolveConflict: { _ in .keepDisk }
        )

        XCTAssertEqual(reply, .terminateNow)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "agent edit", "the disk version is kept")
        XCTAssertTrue(doc.isDirty, "keepDisk doesn't rewrite the buffer, so it stays dirty in memory")
    }

    /// A write that fails before a *later* file's conflict-cancel is still reported — the cancel vetoes
    /// the quit but doesn't swallow the earlier failure.
    func testSaveAllReportsFailureEvenWhenALaterConflictIsCancelled() async throws {
        // `doomed` lives in a subdirectory we delete, so its write throws; `conflicted` lives in tempDir
        // and is changed on disk, so it reaches the conflict branch after `doomed` has already failed.
        let subdir = tempDir.appendingPathComponent("sub", isDirectory: true)
        try FileManager.default.createDirectory(at: subdir, withIntermediateDirectories: true)
        let doomedURL = subdir.appendingPathComponent("doomed.txt")
        try "d1".write(to: doomedURL, atomically: true, encoding: .utf8)
        let doomed = FileDocument(url: doomedURL)
        await doomed.settle()
        doomed.text = "d2"

        let conflicted = try await dirtyDocument("v1", edited: "my edits", name: "conflict.txt")
        try "agent edit".write(to: conflicted.url, atomically: true, encoding: .utf8)

        try FileManager.default.removeItem(at: subdir)   // doomed's write will now throw

        var reported: [FileDocument.SaveFailure]?
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: [doomed, conflicted],
            present: { _ in .saveAll },
            resolveConflict: { _ in .cancel },
            onSaveFailure: { reported = $0 }
        )

        XCTAssertEqual(reply, .terminateCancel)
        XCTAssertEqual(reported?.map(\.url), [doomedURL], "the earlier write failure is reported despite the cancel")
    }

    /// The alert wording adapts to the dirty-file count: a single file is named (mirroring #23),
    /// several are counted, and the save button label matches.
    func testAlertWordingAdaptsToCount() async throws {
        let one = try await dirtyDocument("a", edited: "a+", name: "Notes.md")
        XCTAssertTrue(SaveChangesGuard.messageText(for: [one]).contains("Notes.md"))
        XCTAssertEqual(SaveChangesGuard.saveButtonTitle(for: [one]), "Save")

        let two = try await dirtyDocument("b", edited: "b+", name: "Other.md")
        let message = SaveChangesGuard.messageText(for: [one, two])
        XCTAssertTrue(message.contains("2 files"))
        XCTAssertTrue(message.contains("before quitting?"), "the default action is quit-specific")
        XCTAssertEqual(SaveChangesGuard.saveButtonTitle(for: [one, two]), "Save All")
    }

    // MARK: - Failed-save report wording (Fizzy f-165)

    private func failure(_ name: String, error: Error) -> FileDocument.SaveFailure {
        FileDocument.SaveFailure(url: tempDir.appendingPathComponent(name), error: error)
    }

    /// One failed write names the file and says why, so the user isn't left guessing between a
    /// read-only file and a full disk — the whole point of f-165.
    func testSingleSaveFailureReportNamesTheFileAndTheReason() {
        let failed = failure("Notes.md", error: CocoaError(.fileWriteOutOfSpace))

        let title = SaveChangesGuard.saveFailureMessageText(for: [failed])
        let body = SaveChangesGuard.saveFailureInformativeText(for: [failed], consequence: "Quitting was cancelled.")

        XCTAssertEqual(title, "Couldn’t save “Notes.md”.")
        XCTAssertTrue(body.hasPrefix(failed.reason), "the reason leads")
        XCTAssertTrue(body.contains("Quitting was cancelled."), "then what it stopped")
        XCTAssertTrue(body.contains("Notes.md still has unsaved edits"), "then what's left unsaved")
    }

    /// Several failures are counted, and lead with the system's recovery suggestion when they share one
    /// — the descriptions can't be shared, since Cocoa names each file inside its own.
    func testMultipleSaveFailuresLeadWithTheSharedSuggestion() {
        let outOfSpace = CocoaError(.fileWriteOutOfSpace)
        let failures = [failure("a.md", error: outOfSpace), failure("b.md", error: outOfSpace)]
        guard let suggestion = (outOfSpace as NSError).localizedRecoverySuggestion, !suggestion.isEmpty else {
            return XCTFail("expected a recovery suggestion on a Cocoa out-of-space error")
        }

        let title = SaveChangesGuard.saveFailureMessageText(for: failures)
        let body = SaveChangesGuard.saveFailureInformativeText(for: failures, consequence: "Quitting was cancelled.")

        XCTAssertEqual(title, "Couldn’t save 2 files.")
        XCTAssertTrue(body.hasPrefix(suggestion), "the shared suggestion leads")
        XCTAssertTrue(body.hasSuffix("These files still have unsaved edits: a.md, b.md."))
    }

    /// Failures that *disagree* on the suggestion report none rather than singling one file's out.
    func testMultipleSaveFailuresWithDifferentSuggestionsReportNone() {
        let failures = [
            failure("a.md", error: CocoaError(.fileWriteOutOfSpace)),
            failure("b.md", error: NSError(domain: "Foo", code: 1))
        ]

        let body = SaveChangesGuard.saveFailureInformativeText(for: failures, consequence: "Quitting was cancelled.")

        XCTAssertTrue(body.hasPrefix("Quitting was cancelled."), "no shared reason to lead with")
        XCTAssertTrue(body.contains("a.md, b.md"))
    }
}
