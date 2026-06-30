import AppKit

/// App-lifecycle delegate that guards against silently discarding unsaved edits when the app quits
/// (#47). SwiftUI's `App` has no built-in "save before quit" hook, so we adopt the AppKit one:
/// `applicationShouldTerminate` runs before the process exits and can veto the quit. Wired into the
/// scene via `@NSApplicationDelegateAdaptor` in `StewardApp`.
///
/// This pairs with the dirty-tab-close confirmation (#23): closing a tab already prompts, and open
/// buffers persist across workspace switches (they're retained per-workspace by
/// `WorkspaceFilesManager`, so a switch never tears them down) — quit was the remaining path that
/// dropped edits without asking.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        SaveChangesGuard.confirmTermination(
            dirtyDocuments: WorkspaceFilesManager.shared.dirtyDocuments,
            present: SaveChangesGuard.presentQuitAlert,
            onSaveFailure: SaveChangesGuard.presentSaveFailureAlert
        )
    }
}

/// The quit save-changes decision, factored out of `AppDelegate` so the orchestration (which buffers
/// are dirty → what the user chose → whether to save and quit) is unit-testable without driving a
/// real `NSAlert`. The actual alert presentation is injected, so tests pass a stub.
///
/// `@MainActor` because saving a `FileDocument` and presenting an `NSAlert` are both main-thread
/// work — and the only caller, `applicationShouldTerminate`, already runs there.
@MainActor
enum SaveChangesGuard {
    /// What the user picked in the save-changes alert.
    enum Choice {
        case saveAll
        case discard
        case cancel
    }

    /// Decide whether the app may terminate, given the buffers with unsaved edits and a way to ask
    /// the user. No dirty buffers ⇒ quit immediately (no prompt). Otherwise:
    ///   - **Discard** ⇒ quit, dropping the edits the user explicitly chose to lose.
    ///   - **Cancel** ⇒ stay open.
    ///   - **Save All** ⇒ write every buffer; if all succeed, quit; if any write *fails*, keep the
    ///     app open so those edits aren't lost (mirroring #23's failed-save behavior) and report the
    ///     failures via `onSaveFailure`.
    ///
    /// `present` and `onSaveFailure` are injected so this whole flow can be tested headlessly.
    static func confirmTermination(
        dirtyDocuments: [FileDocument],
        present: ([FileDocument]) -> Choice,
        onSaveFailure: ([URL]) -> Void = { _ in }
    ) -> NSApplication.TerminateReply {
        guard !dirtyDocuments.isEmpty else { return .terminateNow }
        switch present(dirtyDocuments) {
        case .discard:
            return .terminateNow
        case .cancel:
            return .terminateCancel
        case .saveAll:
            let failed = saveAll(dirtyDocuments)
            guard failed.isEmpty else {
                onSaveFailure(failed)
                return .terminateCancel
            }
            return .terminateNow
        }
    }

    /// Attempt to save each document, returning the URLs whose writes failed (empty ⇒ all saved).
    /// Uses the synchronous `saveSynchronously()` because `applicationShouldTerminate` can't await. A
    /// failed save leaves its buffer dirty (the write only clears the flag on success), so the edits
    /// survive for another attempt.
    static func saveAll(_ documents: [FileDocument]) -> [URL] {
        documents.compactMap { document in
            do {
                try document.saveSynchronously()
                return nil
            } catch {
                return document.url
            }
        }
    }

    // MARK: - Alert presentation

    /// Show the native save-changes alert for the dirty buffers and map the clicked button to a
    /// `Choice`. Run modally from `applicationShouldTerminate`, the standard synchronous pattern for
    /// a quit guard (simpler than `.terminateLater` + a sheet, and the app isn't mid-document-edit).
    ///
    /// `fileprivate`, not `static func` exposed to tests: these two methods *are* the AppKit UI shell
    /// and can't run headlessly, so the tested contract is the pure helpers above (`confirmTermination`,
    /// `saveAll`, `messageText`, `saveButtonTitle`). Only `AppDelegate` — in this file — calls them.
    fileprivate static func presentQuitAlert(for documents: [FileDocument]) -> Choice {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = messageText(for: documents)
        alert.informativeText = "Your changes will be lost if you don’t save them."
        // Order matters: the first button is the default (Return) and the last we add is leftmost.
        alert.addButton(withTitle: saveButtonTitle(for: documents))
        alert.addButton(withTitle: "Cancel")
        let discard = alert.addButton(withTitle: "Don’t Save")
        // Tag "Don't Save" as destructive so it reads as the dangerous choice (matches the #23 alert).
        discard.hasDestructiveAction = true

        switch alert.runModal() {
        case .alertFirstButtonReturn: return .saveAll
        case .alertThirdButtonReturn: return .discard
        default: return .cancel
        }
    }

    /// Report files whose save failed during quit, so a vetoed quit isn't silent. The app stays open
    /// with their dirty dots still lit. `fileprivate` for the same reason as `presentQuitAlert`.
    fileprivate static func presentSaveFailureAlert(_ urls: [URL]) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        let names = urls.map(\.lastPathComponent).joined(separator: ", ")
        alert.messageText = urls.count == 1
            ? "Couldn’t save “\(names)”."
            : "Couldn’t save \(urls.count) files."
        alert.informativeText = urls.count == 1
            ? "Quitting was cancelled so your changes aren’t lost. \(names) still has unsaved edits."
            : "Quitting was cancelled so your changes aren’t lost. These files still have unsaved "
                + "edits: \(names)."
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    /// The alert title: name the single file (mirroring #23) or count when several are dirty.
    static func messageText(for documents: [FileDocument]) -> String {
        if documents.count == 1 {
            return "Do you want to save the changes you made to \(documents[0].url.lastPathComponent)?"
        }
        return "You have unsaved changes in \(documents.count) files. Do you want to save them before quitting?"
    }

    /// "Save" for one file, "Save All" for several — matching the message wording.
    static func saveButtonTitle(for documents: [FileDocument]) -> String {
        documents.count == 1 ? "Save" : "Save All"
    }
}
