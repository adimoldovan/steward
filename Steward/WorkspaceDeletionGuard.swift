import AppKit

/// The save-changes decision when *deleting* a workspace (f-82). Deleting a workspace evicts its
/// files session, dropping every open editor buffer — so, like app quit (#47) and dirty-tab-close
/// (#23), it must not silently discard unsaved edits. This reuses `SaveChangesGuard`'s decision core
/// (`confirmDiscarding`) and its save-all (external-edit conflict handling included); only the alert
/// wording differs — "delete" rather than "quit".
///
/// Deleting a workspace removes it from Steward but leaves its folder and files on disk, so **Save**
/// here writes the buffers to those files (which survive) before the workspace is dropped — a real,
/// non-destructive save, not a throwaway.
///
/// The alert presentation is injected so the orchestration is unit-testable without a real `NSAlert`,
/// exactly as `SaveChangesGuard` is. `@MainActor` because saving a `FileDocument` and presenting an
/// `NSAlert` are both main-thread work, and the only caller (`WorkspaceListView.deleteWorkspaces`)
/// already runs there.
@MainActor
enum WorkspaceDeletionGuard {
    /// What a workspace delete removes, for the clean-confirm wording: the names of the root
    /// workspaces being removed (one, in the single-selection sidebar) and how many worktree children
    /// the removal cascades to across them. Deleting a workspace only removes it from Steward — the
    /// folder, its files, and any git worktrees stay on disk — so the count is only for wording.
    struct DeletionSummary: Equatable {
        var rootNames: [String]
        var worktreeCount: Int
    }

    /// Whether deleting the workspace(s) may proceed. Even with **no** dirty buffers this now confirms
    /// (f-172): a workspace delete tears down running claude/shell sessions, scrollback, persisted tabs,
    /// and split layout for the root and all its worktrees with no undo, so a stray Delete keypress must
    /// not fire it silently — mirroring the archived-worktree delete, which already always confirms
    /// (`confirmPermanentWorktreeDelete`). So:
    ///   - **No dirty buffers** ⇒ the plain removal prompt (`confirmClean`), naming the workspace and its
    ///     worktree count; proceed only when confirmed.
    ///   - **Dirty buffers** ⇒ the Save All / Don't Save / Cancel discard alert (`confirmDiscarding`),
    ///     which is itself a confirmation; a failed save or cancelled conflict aborts so nothing is lost.
    ///
    /// Production wires the real `NSAlert` presenters; tests inject stubs.
    static func confirm(
        dirtyDocuments: [FileDocument],
        summary: DeletionSummary,
        present: @MainActor ([FileDocument]) -> SaveChangesGuard.Choice = presentDeleteAlert,
        resolveConflict: @MainActor (FileDocument) -> SaveChangesGuard.ConflictChoice = presentConflictAlert,
        onSaveFailure: @MainActor ([URL]) -> Void = presentSaveFailureAlert,
        confirmClean: @MainActor (DeletionSummary) -> Bool = presentDeleteCleanAlert
    ) -> Bool {
        guard !dirtyDocuments.isEmpty else { return confirmClean(summary) }
        return SaveChangesGuard.confirmDiscarding(
            dirtyDocuments: dirtyDocuments,
            present: present,
            resolveConflict: resolveConflict,
            onSaveFailure: onSaveFailure
        )
    }

    /// The confirmation for **permanently deleting an archived worktree** (f-108, f-84). The delete runs
    /// `git worktree remove`, which *removes the worktree folder from disk* — irreversible — and its
    /// eviction also drops any open editor buffers. So this **always** confirms (f-84: never a one-click
    /// permanent delete), with wording that adapts to what's at stake:
    ///
    /// - **Unsaved buffers present** → the discard-only alert (`present`, i.e. `presentPermanentDeleteAlert`).
    ///   **Save** doesn't apply
    ///   here: it would write to files that are about to be deleted, and the uncommitted change it creates
    ///   would make the non-force removal refuse — turning the delete into a git error. So the prompt
    ///   offers only **Delete Anyway** (discard the buffers) and **Cancel**; a user who wants to keep the
    ///   work cancels and saves/commits it first. Reuses `confirmDiscarding`'s decision core — the
    ///   presenter only ever returns `.discard` or `.cancel`, never `.saveAll`.
    /// - **Nothing dirty** (the common case, since archiving tears the session down) → a plain permanence
    ///   alert (`confirmClean`): the worktree is still removed from disk irreversibly, so it's confirmed
    ///   rather than deleted outright. A single guard covers both, so the button never stacks two dialogs.
    ///
    /// Both presenters are injectable so tests drive the decision without a modal.
    static func confirmPermanentWorktreeDelete(
        dirtyDocuments: [FileDocument],
        present: @MainActor ([FileDocument]) -> SaveChangesGuard.Choice = presentPermanentDeleteAlert,
        confirmClean: @MainActor () -> Bool = presentPermanentDeleteCleanAlert
    ) -> Bool {
        guard !dirtyDocuments.isEmpty else { return confirmClean() }
        return SaveChangesGuard.confirmDiscarding(dirtyDocuments: dirtyDocuments, present: present)
    }

    // MARK: - Wording

    /// The alert title: name the single file (mirroring #23 and the quit alert) or count when several
    /// dirty buffers belong to the workspace being deleted. Pure/`static` so it's testable headlessly.
    static func messageText(for documents: [FileDocument]) -> String {
        if documents.count == 1 {
            return "Do you want to save the changes you made to \(documents[0].url.lastPathComponent)?"
        }
        // No "the workspace" here: a root delete cascades to its worktree children (each its own
        // workspace with its own buffers), so the dirty set can span several workspaces.
        return "You have unsaved changes in \(documents.count) files. Do you want to save them before "
            + "deleting?"
    }

    /// "Save" for one file, "Save All" for several — matching the message wording.
    static func saveButtonTitle(for documents: [FileDocument]) -> String {
        documents.count == 1 ? "Save" : "Save All"
    }

    /// The clean-removal prompt title (f-172): name the single workspace and its worktree count, or count
    /// the workspaces when several roots are removed at once (not reachable from the single-selection
    /// sidebar today, but `deleteWorkspaces` loops over offsets). Pure/`static` so it's testable headlessly.
    static func cleanDeleteMessageText(for summary: DeletionSummary) -> String {
        if summary.rootNames.count == 1 {
            let name = summary.rootNames[0]
            switch summary.worktreeCount {
            case 0: return "Remove workspace “\(name)” from Steward?"
            case 1: return "Remove workspace “\(name)” and its worktree from Steward?"
            default: return "Remove workspace “\(name)” and its \(summary.worktreeCount) worktrees from Steward?"
            }
        }
        let count = summary.rootNames.count
        switch summary.worktreeCount {
        case 0: return "Remove \(count) workspaces from Steward?"
        case 1: return "Remove \(count) workspaces and their worktree from Steward?"
        default: return "Remove \(count) workspaces and their \(summary.worktreeCount) worktrees from Steward?"
        }
    }

    /// The permanent-delete alert title (f-108): name the single unsaved file (as #23 and the quit
    /// alert do) or count several, then state the worktree-scoped action. Pure/`static` so it's testable
    /// headlessly. A single worktree can hold several dirty buffers (several open files), so the plural
    /// arises even though only one worktree is ever deleted at a time.
    static func permanentDeleteMessageText(for documents: [FileDocument]) -> String {
        if documents.count == 1 {
            return "“\(documents[0].url.lastPathComponent)” has unsaved changes. Delete this worktree anyway?"
        }
        return "This worktree has unsaved changes in \(documents.count) files. Delete it anyway?"
    }

    // MARK: - Alert presentation

    /// Show the native save-changes alert for the workspace's dirty buffers and map the clicked button
    /// to a `Choice`. Run modally from `deleteWorkspaces`, the standard synchronous pattern for a
    /// destructive-action guard (as with the quit alert). `fileprivate`: this is the AppKit UI shell,
    /// tested only through `WorkspaceDeletionGuard.confirm` / `SaveChangesGuard`'s pure helpers.
    fileprivate static func presentDeleteAlert(for documents: [FileDocument]) -> SaveChangesGuard.Choice {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = messageText(for: documents)
        alert.informativeText = "Deleting the workspace will discard your changes if you don’t save them."
        // Order matters: the first button is the default (Return) and the last we add is leftmost.
        alert.addButton(withTitle: saveButtonTitle(for: documents))
        alert.addButton(withTitle: "Cancel")
        let discard = alert.addButton(withTitle: "Don’t Save")
        // Tag "Don't Save" as destructive so it reads as the dangerous choice (matches #23 / the quit alert).
        discard.hasDestructiveAction = true

        switch alert.runModal() {
        case .alertFirstButtonReturn: return .saveAll
        case .alertThirdButtonReturn: return .discard
        default: return .cancel
        }
    }

    /// Show the discard-only alert for permanently deleting an archived worktree (f-108) and map the
    /// clicked button to a `Choice`. Two buttons — **Delete Anyway** (destructive) and **Cancel** —
    /// because Save doesn't apply here (see `confirmPermanentWorktreeDelete`). Cancel is added first, so
    /// it's the *default* (Return) button — the inverse of the save alert's default Save. **Delete
    /// Anyway** carries no key equivalent, so no stray Return (and no Escape) can ever trigger the
    /// discard; only an explicit click proceeds. `fileprivate` like the other presenters; tested through
    /// the pure decision core and wording helpers.
    fileprivate static func presentPermanentDeleteAlert(for documents: [FileDocument]) -> SaveChangesGuard.Choice {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = permanentDeleteMessageText(for: documents)
        alert.informativeText = "Deleting the worktree removes it from disk and discards these unsaved "
            + "changes. Cancel and save them first if you want to keep them."
        // Order matters: the first button is the default (Return) and the last we add is leftmost. Cancel
        // goes first so it's the default — nothing is discarded unless the user explicitly picks Delete.
        alert.addButton(withTitle: "Cancel")
        let discard = alert.addButton(withTitle: "Delete Anyway")
        // Tag "Delete Anyway" as destructive so it reads as the dangerous choice (matches #23 / the quit alert).
        discard.hasDestructiveAction = true

        switch alert.runModal() {
        case .alertSecondButtonReturn: return .discard
        default: return .cancel
        }
    }

    /// Show the plain permanence alert for permanently deleting an archived worktree with **no** unsaved
    /// buffers (f-84) and return whether to proceed. Two buttons — **Delete** (destructive) and **Cancel**
    /// — mirroring `presentPermanentDeleteAlert`'s layout: Cancel added first so it's the default (Return),
    /// and **Delete** carries no key equivalent so no stray Return/Escape can trigger the irreversible
    /// removal; only an explicit click proceeds. `fileprivate`; tested through `confirmPermanentWorktreeDelete`.
    fileprivate static func presentPermanentDeleteCleanAlert() -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Permanently delete this worktree?"
        alert.informativeText = "This removes the worktree from disk with git worktree remove. It can’t be undone."
        alert.addButton(withTitle: "Cancel")
        let delete = alert.addButton(withTitle: "Delete")
        delete.hasDestructiveAction = true

        switch alert.runModal() {
        case .alertSecondButtonReturn: return true
        default: return false
        }
    }

    /// Show the plain removal prompt for deleting a workspace with **no** unsaved buffers (f-172) and
    /// return whether to proceed. Unlike the permanent-worktree delete, this doesn't touch disk — it only
    /// removes the workspace from Steward and tears down its live sessions/tabs/layout — so the copy says
    /// the folder, files, and git worktrees survive. Two buttons — **Remove** (destructive) and **Cancel**,
    /// with Cancel added first so it's the default (Return); **Remove** carries no key equivalent, so no
    /// stray Return/Escape can fire the teardown — only an explicit click proceeds (mirroring
    /// `presentPermanentDeleteCleanAlert`). `fileprivate`; tested through `confirm` and the pure
    /// `cleanDeleteMessageText` helper.
    fileprivate static func presentDeleteCleanAlert(for summary: DeletionSummary) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = cleanDeleteMessageText(for: summary)
        alert.informativeText = "This closes the running sessions and open tabs. The folders, files, and "
            + "any git worktrees stay on disk."
        alert.addButton(withTitle: "Cancel")
        let remove = alert.addButton(withTitle: "Remove")
        remove.hasDestructiveAction = true

        switch alert.runModal() {
        case .alertSecondButtonReturn: return true
        default: return false
        }
    }

    /// Show the native conflict alert for one file that changed on disk during a delete save (Fizzy
    /// f-87) and map the clicked button to a `ConflictChoice`. Action-neutral wording, so it reads the
    /// same as the quit conflict alert. `fileprivate` for the same reason as `presentDeleteAlert`.
    fileprivate static func presentConflictAlert(for document: FileDocument) -> SaveChangesGuard.ConflictChoice {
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

    /// Report files whose save failed during a delete, so the aborted delete isn't silent. The
    /// workspace stays in place with its dirty dots still lit. `fileprivate` like the other presenters.
    fileprivate static func presentSaveFailureAlert(_ urls: [URL]) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        let names = urls.map(\.lastPathComponent).joined(separator: ", ")
        alert.messageText = urls.count == 1
            ? "Couldn’t save “\(names)”."
            : "Couldn’t save \(urls.count) files."
        alert.informativeText = urls.count == 1
            ? "Deleting was cancelled so your changes aren’t lost. \(names) still has unsaved edits."
            : "Deleting was cancelled so your changes aren’t lost. These files still have unsaved "
                + "edits: \(names)."
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }
}
