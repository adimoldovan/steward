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
    /// On first launch, drop a documented default `settings.json` (f-227) so the polling knobs are visible
    /// and editable rather than an invisible defaults-only config. Idempotent — skipped once the file
    /// exists. Skipped entirely when a throwaway config path is set (UI tests, via `STEWARD_CONFIG_PATH`),
    /// so a test run never writes the user's real `~/.config/steward`.
    /// Logs a `warning` whenever the main thread goes unresponsive long enough to drop terminal frames
    /// (f-227) — cheap enough to leave on, and the first thing to check if UI-lag reports recur. See `Diag`.
    private let stallMonitor = MainThreadStallMonitor()

    func applicationDidFinishLaunching(_ notification: Notification) {
        if ProcessInfo.processInfo.environment["STEWARD_CONFIG_PATH"]?.isEmpty ?? true {
            StewardSettings.createFileIfAbsent()
        }
        stallMonitor.start()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let reply = SaveChangesGuard.confirmTermination(
            dirtyDocuments: WorkspaceFilesManager.shared.dirtyDocuments,
            present: SaveChangesGuard.presentQuitAlert,
            resolveConflict: SaveChangesGuard.presentConflictAlert,
            onSaveFailure: SaveChangesGuard.presentSaveFailureAlert
        )
        // A vetoed quit clears any pending restart (card-#115): if the user hit Restart then cancelled
        // the Save-changes prompt, the app stays open and a later plain quit must not relaunch it.
        if reply == .terminateCancel {
            AppRelauncher.relaunchPending = false
        }
        return reply
    }

    /// AppKit calls this only once termination is approved, right before the process exits — the point
    /// at which it's safe to spawn the restart relauncher (card-#115), and the last one at which an
    /// open pane's height can be recorded (f-251). A plain quit leaves `relaunchPending` false, so only
    /// the relaunch no-ops.
    func applicationWillTerminate(_ notification: Notification) {
        // Nothing is torn down on the way out, so a pane left open at quit has to be recorded here or
        // it would reopen at whatever it was last collapsed at (f-251).
        SplitViewController.captureLiveUnpinnedRatios()
        // Likewise the active set (f-257): its save hook is a sidebar modifier, so a session that
        // started, stopped, or was idle-swept while no window was open never reached the file. Skipped
        // mid-restore, where the running set is still filling in and would persist as a prefix.
        if !ActiveWorkspaceRestore.isRestoring {
            ActiveWorkspaceRestore.record(
                running: TerminalSessionManager.shared.runningWorkspaceIDs,
                opened: TerminalSessionManager.shared.openWorkspaceIDs,
                to: ActiveWorkspaceRestore.defaultDefaults)
        }
        AppRelauncher.performRelaunchIfPending()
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

    /// What the user picked in a per-file save-conflict alert during a Save All — the file changed on
    /// disk under its unsaved buffer (Fizzy f-87). Shared by every guard that saves before a
    /// destructive action: quit here, and deleting a workspace (f-82).
    enum ConflictChoice {
        /// Write the buffer over the external change.
        case overwrite
        /// Keep the on-disk version and stop blocking the action on this file. The in-memory buffer
        /// isn't rewritten (a synchronous save can't run the async disk-reload), so it stays dirty —
        /// moot on quit once the process exits, and left for the user to reconcile only if a *later*
        /// file's conflict aborts the action.
        case keepDisk
        /// Stop and abort the action, leaving everything as-is.
        case cancel
    }

    /// The upshot of trying to save every dirty buffer on quit.
    struct SaveAllResult {
        /// The writes that errored (the atomic write threw), each carrying its file and the reason so
        /// the alert can say *why* (Fizzy f-165). Empty ⇒ none failed.
        var failed: [FileDocument.SaveFailure]
        /// The user hit **Cancel** in a conflict prompt (Fizzy f-87), vetoing the quit. `failed` may
        /// still hold writes that errored before the cancel — the caller reports those regardless.
        var cancelled: Bool
    }

    /// Decide whether the app may terminate, given the buffers with unsaved edits and a way to ask the
    /// user. A thin quit-flavored wrapper over `confirmDiscarding` (which owns the Discard/Cancel/Save
    /// All logic): proceed ⇒ `.terminateNow`, abort ⇒ `.terminateCancel`.
    static func confirmTermination(
        dirtyDocuments: [FileDocument],
        present: ([FileDocument]) -> Choice,
        resolveConflict: (FileDocument) -> ConflictChoice = { _ in .cancel },
        onSaveFailure: ([FileDocument.SaveFailure]) -> Void = { _ in }
    ) -> NSApplication.TerminateReply {
        confirmDiscarding(
            dirtyDocuments: dirtyDocuments, present: present,
            resolveConflict: resolveConflict, onSaveFailure: onSaveFailure
        ) ? .terminateNow : .terminateCancel
    }

    /// The save-changes decision, factored out of `confirmTermination` so it can also gate deleting a
    /// workspace (f-82) — the other path that would silently discard open buffers. Given the dirty
    /// buffers a destructive action would drop and a way to ask the user, returns whether the action
    /// may **proceed**. No dirty buffers ⇒ proceed without asking. Otherwise:
    ///   - **Discard** ⇒ proceed, dropping the edits the user chose to lose.
    ///   - **Cancel** ⇒ don't proceed.
    ///   - **Save All** ⇒ write every buffer; proceed only if all succeed. A cancelled conflict (Fizzy
    ///     f-87) or any failed write aborts, so those edits aren't lost; failures are reported via
    ///     `onSaveFailure` (even alongside a conflict-cancel, so an earlier failed save isn't swallowed).
    ///
    /// `present`, `resolveConflict`, and `onSaveFailure` are injected so the flow tests headlessly.
    static func confirmDiscarding(
        dirtyDocuments: [FileDocument],
        present: ([FileDocument]) -> Choice,
        resolveConflict: (FileDocument) -> ConflictChoice = { _ in .cancel },
        onSaveFailure: ([FileDocument.SaveFailure]) -> Void = { _ in }
    ) -> Bool {
        guard !dirtyDocuments.isEmpty else { return true }
        switch present(dirtyDocuments) {
        case .discard:
            return true
        case .cancel:
            return false
        case .saveAll:
            let result = saveAll(dirtyDocuments, resolveConflict: resolveConflict)
            if !result.failed.isEmpty { onSaveFailure(result.failed) }
            return !(result.cancelled || !result.failed.isEmpty)
        }
    }

    /// Attempt to save each document, resolving any external-edit conflict (Fizzy f-87) through
    /// `resolveConflict`. Returns which writes failed and whether the user cancelled the quit.
    ///
    /// Uses the synchronous `saveSynchronously()` because `applicationShouldTerminate` can't await. A
    /// failed save (or a cancelled conflict) leaves its buffer dirty — the write only clears the flag
    /// on success — so the edits survive for another attempt. Per document:
    ///   - `.written` ⇒ saved, nothing to track.
    ///   - `.conflict` ⇒ the file changed on disk; ask `resolveConflict`:
    ///       - **overwrite** ⇒ force-write; a failed force-write is recorded in `failed`.
    ///       - **keepDisk** ⇒ leave the on-disk version as-is and stop blocking the quit on this file.
    ///         The buffer isn't rewritten (a synchronous quit can't run the async disk-reload), so it
    ///         stays dirty in memory — moot once the process exits, and left for the user only if a
    ///         later file's cancel vetoes the quit.
    ///       - **cancel** ⇒ stop and veto the quit (`cancelled = true`).
    ///   - a thrown write ⇒ recorded in `failed`.
    static func saveAll(
        _ documents: [FileDocument],
        resolveConflict: (FileDocument) -> ConflictChoice = { _ in .cancel }
    ) -> SaveAllResult {
        var failed: [FileDocument.SaveFailure] = []
        for document in documents {
            do {
                switch try document.saveSynchronously() {
                case .written:
                    continue
                case .conflict:
                    switch resolveConflict(document) {
                    case .overwrite:
                        do { try document.saveSynchronously(force: true) }
                        catch { failed.append(document.saveFailure(error)) }
                    case .keepDisk:
                        continue
                    case .cancel:
                        return SaveAllResult(failed: failed, cancelled: true)
                    }
                }
            } catch {
                failed.append(document.saveFailure(error))
            }
        }
        return SaveAllResult(failed: failed, cancelled: false)
    }

    // MARK: - Alert presentation

    /// Show the native save-changes alert for the dirty buffers and map the clicked button to a
    /// `Choice`. Run modally from `applicationShouldTerminate`, the standard synchronous pattern for
    /// a quit guard (simpler than `.terminateLater` + a sheet, and the app isn't mid-document-edit).
    ///
    /// `fileprivate`, not `static func` exposed to tests: this method *is* the AppKit UI shell and
    /// can't run headlessly, so the tested contract is the pure helpers (`confirmTermination`,
    /// `saveAll`, `messageText`, `saveButtonTitle`). Only `AppDelegate` — in this file — calls it.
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

    /// Show the native conflict alert for one file that changed on disk during a save (Fizzy f-87) and
    /// map the clicked button to a `ConflictChoice`. Run modally, like `presentQuitAlert`. The wording
    /// is action-neutral, so the workspace-delete guard (f-82) uses it as-is rather than keeping a
    /// byte-identical copy. Not `fileprivate` for that reason; it's still the AppKit UI shell, tested
    /// only through the pure `saveAll`/`confirmTermination` helpers above.
    static func presentConflictAlert(for document: FileDocument) -> ConflictChoice {
        let alert = NSAlert()
        alert.alertStyle = .warning
        let name = document.url.lastPathComponent
        alert.messageText = "“\(name)” changed on disk."
        alert.informativeText = "Its contents changed since you started editing. Overwrite it with "
            + "your version, or keep the version on disk and discard your edits?"
        // Order matters: the first button is the default (Return) and the last we add is leftmost.
        alert.addButton(withTitle: "Overwrite")
        alert.addButton(withTitle: "Cancel")
        let keepDisk = alert.addButton(withTitle: "Keep Disk Version")
        // Tag "Keep Disk Version" as destructive — it drops the buffer's unsaved edits.
        keepDisk.hasDestructiveAction = true

        switch alert.runModal() {
        case .alertFirstButtonReturn: return .overwrite
        case .alertThirdButtonReturn: return .keepDisk
        default: return .cancel
        }
    }

    /// Report files whose save failed during quit, so a vetoed quit isn't silent. The app stays open
    /// with their dirty dots still lit. `fileprivate` for the same reason as `presentQuitAlert`.
    fileprivate static func presentSaveFailureAlert(_ failures: [FileDocument.SaveFailure]) {
        presentSaveFailureAlert(failures, consequence: "Quitting was cancelled so your changes aren’t lost.")
    }

    /// The shared body of the failed-save report, used by the quit guard above and the workspace-delete
    /// guard (f-82) — same title, same reason, only `consequence` (what the failure stopped) differs.
    ///
    /// The wording is pure and `static` (like `messageText(for:)`) so the plural, punctuation, and
    /// shared-reason decisions are unit-tested without a modal; only the `NSAlert` shell lives here.
    static func presentSaveFailureAlert(_ failures: [FileDocument.SaveFailure], consequence: String) {
        guard !failures.isEmpty else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = saveFailureMessageText(for: failures)
        alert.informativeText = saveFailureInformativeText(for: failures, consequence: consequence)
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    /// The failed-save alert title: name the single file, or count several. Takes `SaveFailure.title`
    /// plus a period — these are `NSAlert`s, where every sibling message text in these guards ends in
    /// one, unlike the SwiftUI alert the bare form is written for.
    static func saveFailureMessageText(for failures: [FileDocument.SaveFailure]) -> String {
        guard let first = failures.first else { return "" }
        return failures.count == 1 ? "\(first.title)." : "Couldn’t save \(failures.count) files."
    }

    /// The failed-save alert body: why it failed, what that stopped, and which files still hold edits.
    ///
    /// A single failure says *why* (Fizzy f-165): before that, both guards reported only "Couldn't save
    /// “x”." and dropped the error, leaving the user to guess between a read-only file and a full disk.
    /// Several failures can't just concatenate their reasons — Cocoa names the file in each one, so a
    /// folder that vanished yields "The folder “a.md” doesn't exist." *per file*, a wall of text saying
    /// one thing. What genuinely is shared is the system's **recovery suggestion** ("Remove some files
    /// from the volume, and then try again."), so that leads when every failure agrees on it, and is
    /// dropped when they don't rather than singling one file's out.
    static func saveFailureInformativeText(
        for failures: [FileDocument.SaveFailure],
        consequence: String
    ) -> String {
        guard let first = failures.first else { return "" }
        let names = failures.map(\.url.lastPathComponent).joined(separator: ", ")
        if failures.count == 1 {
            return "\(first.reason) \(consequence) \(names) still has unsaved edits."
        }
        let suggestions = Set(failures.map { $0.recoverySuggestion ?? "" })
        let shared = suggestions.count == 1 ? suggestions.first.flatMap { $0.isEmpty ? nil : $0 } : nil
        let lead = shared.map { "\($0) " } ?? ""
        return "\(lead)\(consequence) These files still have unsaved edits: \(names)."
    }

    /// The alert title: name the single file (mirroring #23) or count when several are dirty. `action`
    /// is the destructive action about to drop the edits — "quitting" here, "deleting" for the
    /// workspace-delete guard (f-82), which is the only thing that differed between the two copies.
    static func messageText(for documents: [FileDocument], action: String = "quitting") -> String {
        if documents.count == 1 {
            return "Do you want to save the changes you made to \(documents[0].url.lastPathComponent)?"
        }
        return "You have unsaved changes in \(documents.count) files. Do you want to save them before \(action)?"
    }

    /// "Save" for one file, "Save All" for several — matching the message wording.
    static func saveButtonTitle(for documents: [FileDocument]) -> String {
        documents.count == 1 ? "Save" : "Save All"
    }
}
