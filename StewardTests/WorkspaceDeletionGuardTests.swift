import XCTest
import AppKit
@testable import Steward

/// Unit tests for `WorkspaceDeletionGuard` — the save-changes flow that gates deleting a workspace
/// (f-82), so evicting its files session can't silently discard open editor buffers. The alert
/// presentation is injected, so the proceed/abort decision (no-dirty ⇒ proceed, the three user
/// choices, the failed-save veto) is exercised headlessly against real files in a throwaway temp dir.
///
/// The Discard/Cancel/Save-All *core* is shared with the quit guard (`SaveChangesGuard`) and tested
/// exhaustively there; these tests focus on the delete guard's Bool contract and its wording.
///
/// `@MainActor` to match `FileDocument`'s isolation.
@MainActor
final class WorkspaceDeletionGuardTests: XCTestCase {
    private var tempDir: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-deleteguard-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func dirtyDocument(_ contents: String, edited: String, name: String) async throws -> FileDocument {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        let doc = FileDocument(url: url)
        // The read is off-main (#25), so wait for the buffer to load before editing it — otherwise the
        // still-`.loading` document isn't `isText` yet and the edit can't make it dirty.
        await doc.settle()
        doc.text = edited
        XCTAssertTrue(doc.isDirty)
        return doc
    }

    private let summary = WorkspaceDeletionGuard.DeletionSummary(rootNames: ["Steward"], worktreeCount: 0)

    /// No unsaved edits still confirms (f-172): a workspace delete tears down live sessions/tabs/layout
    /// with no undo, so the clean case now asks the plain removal prompt — not the discard one — and
    /// proceeds only when that's confirmed.
    func testNoDirtyDocumentsConfirmsCleanRemovalAndProceeds() {
        var discardPresented = false
        var cleanAsked = false
        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [],
            summary: summary,
            present: { _ in discardPresented = true; return .cancel },
            confirmClean: { _ in cleanAsked = true; return true }
        )

        XCTAssertTrue(proceed)
        XCTAssertTrue(cleanAsked, "a no-undo delete must confirm even with nothing dirty")
        XCTAssertFalse(discardPresented, "the clean case uses the removal prompt, not the discard one")
    }

    /// No unsaved edits and the removal prompt is cancelled ⇒ the delete aborts (f-172).
    func testNoDirtyDocumentsCleanCancelAborts() {
        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [], summary: summary,
            present: { _ in .discard }, confirmClean: { _ in false })

        XCTAssertFalse(proceed, "cancelling the removal prompt must abort the delete")
    }

    /// The clean-removal prompt is handed the delete's summary, so its wording can name the workspace.
    func testCleanConfirmReceivesSummary() {
        let summary = WorkspaceDeletionGuard.DeletionSummary(rootNames: ["Repo"], worktreeCount: 3)
        var received: WorkspaceDeletionGuard.DeletionSummary?
        _ = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [], summary: summary, confirmClean: { received = $0; return true })

        XCTAssertEqual(received, summary)
    }

    /// "Cancel" aborts the delete and leaves the edits untouched on disk.
    func testCancelAbortsDeletion() async throws {
        let doc = try await dirtyDocument("v1", edited: "v2", name: "a.txt")

        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [doc], summary: summary, present: { _ in .cancel })

        XCTAssertFalse(proceed, "Cancel must abort the delete so the buffer isn't evicted")
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "v1", "Cancel writes nothing")
        XCTAssertTrue(doc.isDirty)
    }

    /// "Don't Save" proceeds with the delete, dropping the edits the user chose to discard (disk keeps
    /// the old contents — deleting a workspace never touches the file itself).
    func testDiscardProceedsWithoutSaving() async throws {
        let doc = try await dirtyDocument("v1", edited: "v2", name: "a.txt")

        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [doc], summary: summary, present: { _ in .discard })

        XCTAssertTrue(proceed)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "v1", "Discard never writes")
    }

    /// "Save All" writes every dirty buffer to its (still-on-disk) file and then proceeds; the failure
    /// callback isn't invoked.
    func testSaveAllPersistsThenProceeds() async throws {
        let first = try await dirtyDocument("a", edited: "a+", name: "first.txt")
        let second = try await dirtyDocument("b", edited: "b+", name: "second.txt")

        var failures: [FileDocument.SaveFailure]?
        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [first, second],
            summary: summary,
            present: { _ in .saveAll },
            onSaveFailure: { failures = $0 }
        )

        XCTAssertTrue(proceed)
        XCTAssertNil(failures, "all saves succeeded ⇒ no failure report")
        XCTAssertEqual(try String(contentsOf: first.url, encoding: .utf8), "a+")
        XCTAssertEqual(try String(contentsOf: second.url, encoding: .utf8), "b+")
        XCTAssertFalse(first.isDirty)
        XCTAssertFalse(second.isDirty)
    }

    /// "Save All" with a failing write aborts the delete, reports the failed file, and leaves it dirty
    /// so the edits aren't lost — mirroring the quit guard's failed-save veto.
    func testSaveAllAbortsAndReportsOnFailure() async throws {
        let doomed = try await dirtyDocument("b", edited: "b+", name: "doomed.txt")

        // Removing the dir makes the atomic write fail; assert the failure path aborts the delete.
        try FileManager.default.removeItem(at: tempDir)

        var reported: [FileDocument.SaveFailure]?
        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [doomed],
            summary: summary,
            present: { _ in .saveAll },
            onSaveFailure: { reported = $0 }
        )

        XCTAssertFalse(proceed, "a failed save must abort the delete so the buffer isn't evicted")
        XCTAssertEqual(reported?.map(\.url), [doomed.url])
        XCTAssertEqual(reported?.first?.title, "Couldn’t save “doomed.txt”", "the report names the file (f-165)")
        XCTAssertTrue(doomed.isDirty, "a failed save leaves the buffer dirty so edits survive")
    }

    /// A save-conflict (Fizzy f-87) the user cancels aborts the delete without writing — both the
    /// external change and the buffer's edits survive.
    func testSaveAllConflictCancelAborts() async throws {
        let doc = try await dirtyDocument("v1", edited: "my edits", name: "conflict.txt")
        try "agent edit".write(to: doc.url, atomically: true, encoding: .utf8)   // external change

        var resolved = false
        let proceed = WorkspaceDeletionGuard.confirm(
            dirtyDocuments: [doc],
            summary: summary,
            present: { _ in .saveAll },
            resolveConflict: { _ in resolved = true; return .cancel }
        )

        XCTAssertTrue(resolved, "the conflict must be surfaced, not silently overwritten")
        XCTAssertFalse(proceed)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "agent edit", "Cancel writes nothing")
        XCTAssertTrue(doc.isDirty)
    }

    /// The alert wording adapts to the dirty-file count: a single file is named, several are counted,
    /// the copy speaks of *deleting* (not quitting), and the save button label matches.
    func testAlertWordingAdaptsToCount() async throws {
        let one = try await dirtyDocument("a", edited: "a+", name: "Notes.md")
        XCTAssertTrue(WorkspaceDeletionGuard.messageText(for: [one]).contains("Notes.md"))
        XCTAssertEqual(WorkspaceDeletionGuard.saveButtonTitle(for: [one]), "Save")

        let two = try await dirtyDocument("b", edited: "b+", name: "Other.md")
        let message = WorkspaceDeletionGuard.messageText(for: [one, two])
        XCTAssertTrue(message.contains("2 files"))
        XCTAssertTrue(message.contains("before deleting?"), "wording is delete-specific, not quit")
        XCTAssertEqual(WorkspaceDeletionGuard.saveButtonTitle(for: [one, two]), "Save All")
    }

    /// The clean-removal wording (f-172) names the single workspace, pluralizes its worktree count, and
    /// counts the roots when several are removed at once — always speaking of removing *from Steward*.
    func testCleanDeleteWordingAdaptsToCount() {
        typealias Summary = WorkspaceDeletionGuard.DeletionSummary

        let none = WorkspaceDeletionGuard.cleanDeleteMessageText(
            for: Summary(rootNames: ["Steward"], worktreeCount: 0))
        XCTAssertTrue(none.contains("“Steward”"), "the single workspace is named")
        XCTAssertTrue(none.contains("from Steward?"))
        XCTAssertFalse(none.contains("worktree"), "no worktree clause when there are none")

        let one = WorkspaceDeletionGuard.cleanDeleteMessageText(
            for: Summary(rootNames: ["Steward"], worktreeCount: 1))
        XCTAssertTrue(one.contains("its worktree"), "singular for one worktree")

        let many = WorkspaceDeletionGuard.cleanDeleteMessageText(
            for: Summary(rootNames: ["Steward"], worktreeCount: 3))
        XCTAssertTrue(many.contains("its 3 worktrees"), "plural with a count for several")

        let roots = WorkspaceDeletionGuard.cleanDeleteMessageText(
            for: Summary(rootNames: ["A", "B"], worktreeCount: 2))
        XCTAssertTrue(roots.contains("2 workspaces"), "several roots are counted, not named")
        XCTAssertTrue(roots.contains("their 2 worktrees"))

        let rootsNoWorktrees = WorkspaceDeletionGuard.cleanDeleteMessageText(
            for: Summary(rootNames: ["A", "B"], worktreeCount: 0))
        XCTAssertTrue(rootsNoWorktrees.contains("2 workspaces"))
        XCTAssertFalse(rootsNoWorktrees.contains("worktree"), "no worktree clause across roots when there are none")

        let rootsOneWorktree = WorkspaceDeletionGuard.cleanDeleteMessageText(
            for: Summary(rootNames: ["A", "B"], worktreeCount: 1))
        XCTAssertTrue(rootsOneWorktree.contains("their worktree"), "singular clause for one worktree across roots")
    }

    // MARK: - confirmPermanentWorktreeDelete (f-108)

    /// No unsaved edits still confirms (f-84): the delete is an irreversible `git worktree remove`, so it
    /// asks the plain permanence prompt — not the discard one — and proceeds only when that's confirmed.
    func testPermanentWorktreeDeleteNoDirtyConfirmsPermanenceAndProceeds() {
        var discardPresented = false
        var cleanAsked = false
        let proceed = WorkspaceDeletionGuard.confirmPermanentWorktreeDelete(
            dirtyDocuments: [],
            present: { _ in discardPresented = true; return .cancel },
            confirmClean: { cleanAsked = true; return true })

        XCTAssertTrue(proceed)
        XCTAssertTrue(cleanAsked, "an irreversible delete must confirm even with nothing dirty")
        XCTAssertFalse(discardPresented, "the clean case uses the permanence prompt, not the discard one")
    }

    /// No unsaved edits and the permanence prompt is cancelled ⇒ the delete aborts (f-84).
    func testPermanentWorktreeDeleteNoDirtyCancelAborts() {
        let proceed = WorkspaceDeletionGuard.confirmPermanentWorktreeDelete(
            dirtyDocuments: [], present: { _ in .discard }, confirmClean: { false })

        XCTAssertFalse(proceed, "cancelling the permanence prompt must abort the delete")
    }

    /// "Cancel" aborts the permanent delete and leaves the edits untouched — on disk and in the buffer.
    func testPermanentWorktreeDeleteCancelAborts() async throws {
        let doc = try await dirtyDocument("v1", edited: "v2", name: "a.txt")

        let proceed = WorkspaceDeletionGuard.confirmPermanentWorktreeDelete(
            dirtyDocuments: [doc], present: { _ in .cancel })

        XCTAssertFalse(proceed, "Cancel must abort so the buffer isn't evicted")
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "v1")
        XCTAssertTrue(doc.isDirty)
    }

    /// "Delete Anyway" proceeds, discarding the buffer without ever writing it — Save isn't offered on
    /// this path (it would only be removed with the worktree, or block the delete via git's refusal).
    func testPermanentWorktreeDeleteDiscardProceedsWithoutSaving() async throws {
        let doc = try await dirtyDocument("v1", edited: "v2", name: "a.txt")

        let proceed = WorkspaceDeletionGuard.confirmPermanentWorktreeDelete(
            dirtyDocuments: [doc], present: { _ in .discard })

        XCTAssertTrue(proceed)
        XCTAssertEqual(try String(contentsOf: doc.url, encoding: .utf8), "v1", "discard never writes")
    }

    /// The permanent-delete wording names one unsaved file, counts several, and speaks of deleting the
    /// *worktree* — distinct from the workspace-delete alert's copy.
    func testPermanentDeleteWordingAdaptsToCount() async throws {
        let one = try await dirtyDocument("a", edited: "a+", name: "Notes.md")
        let single = WorkspaceDeletionGuard.permanentDeleteMessageText(for: [one])
        XCTAssertTrue(single.contains("Notes.md"), "the single unsaved file is named")
        XCTAssertTrue(single.contains("worktree"), "wording is worktree-specific")

        let two = try await dirtyDocument("b", edited: "b+", name: "Other.md")
        let message = WorkspaceDeletionGuard.permanentDeleteMessageText(for: [one, two])
        XCTAssertTrue(message.contains("2 files"))
        XCTAssertTrue(message.contains("worktree"))
    }
}
