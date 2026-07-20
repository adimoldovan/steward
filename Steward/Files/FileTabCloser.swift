import Foundation

/// The close/confirm decision for a file tab, factored out of `FileTabBar` (#48) so the state
/// machine — clean tab ⇒ close now, dirty tab ⇒ confirm, the re-entrancy guard, and the
/// save-failure-keeps-tab rule — is unit-testable without driving the SwiftUI alert. The view
/// observes `pendingClose` to present the alert and forwards its button actions here; this model
/// owns the tab/buffer mutations.
///
/// Mirrors how `SaveChangesGuard` (#47) factored the app-quit flow out of `AppDelegate`: the
/// presentation stays in the view, the decision logic lives here behind a headless surface.
///
/// `@MainActor` because it mutates `FileTabs` and `FileDocument`, both main-actor types — and its
/// only production caller, `FileTabBar`, is a SwiftUI view already on the main actor.
@MainActor
final class FileTabCloser: ObservableObject {
    /// The shared tab set and buffer cache the close operates on. Held for the model's lifetime;
    /// `FileTabBar` creates one closer per workspace (its subtree is keyed by workspace via `.id`),
    /// so these never need re-pointing.
    private let tabs: FileTabs
    private let documents: FileDocumentStore

    /// The dirty file's document the user asked to close, awaiting the save-changes alert. `nil`
    /// when no alert is up — its presence both drives the alert and gates re-entrancy. Held as the
    /// live `FileDocument` (not just its URL) so the alert's Save acts on the exact buffer being
    /// closed: re-resolving by URL through the store could hand back a freshly-reloaded, *clean*
    /// document if the cache changed while the alert was up, and saving that would write the wrong
    /// contents.
    @Published var pendingClose: FileDocument?

    /// The dirty file's document whose save-on-close hit an external-edit conflict (Fizzy f-87),
    /// awaiting the conflict alert. `nil` when no such alert is up. Set when the close's `save()`
    /// reports `.conflict` — the file changed on disk under the buffer — so the user resolves it
    /// (overwrite / keep the disk version / cancel) rather than silently clobbering the external
    /// change. Held as the live `FileDocument` for the same reason as `pendingClose`.
    @Published var pendingSaveConflict: FileDocument?

    /// Where a save-on-close write that threw is reported (Fizzy f-165). Handed out rather than held
    /// here so the whole file column has **one** place a save failure surfaces (`ActiveFileSaver`, which
    /// also owns Cmd-S's): two independently-published failures would be two alerts racing to present in
    /// one window, and only one of them could win. The tab stays open and its buffer stays dirty either
    /// way — this only makes the failure visible, since a lit dirty dot alone reads exactly like "you
    /// forgot to save".
    private let reportSaveFailure: @MainActor (FileDocument.SaveFailure) -> Void

    /// Dirty files still awaiting their save-changes prompt during a bulk close — Close Others / Close
    /// All (f-179). Walked one prompt at a time: each resolved close pops the next off the front, so the
    /// user answers "save?" per file exactly as with a single close. Empty outside a bulk close, which is
    /// why the single-close paths can call `advanceBulk()` unconditionally — it's a no-op then.
    private var pendingBulk: [URL] = []

    init(
        tabs: FileTabs,
        documents: FileDocumentStore,
        reportSaveFailure: @escaping @MainActor (FileDocument.SaveFailure) -> Void
    ) {
        self.tabs = tabs
        self.documents = documents
        self.reportSaveFailure = reportSaveFailure
    }

    /// Close request from a file tab's button, or ⌘W (f-161). A dirty buffer would be discarded, so
    /// route it through the confirmation alert; a clean tab closes straight away. Ignored while
    /// *either* alert is already pending — matching `requestCloseMany` — so a second close can't
    /// retarget the one on screen. Both guards matter now that a keystroke, not just a hover ×, can
    /// get here: it can't be assumed that an alert being up makes the request unreachable.
    func requestClose(_ url: URL) {
        guard pendingClose == nil, pendingSaveConflict == nil else { return }
        let document = documents.document(for: url)
        if document.isDirty {
            pendingClose = document
        } else {
            close(url)
        }
    }

    /// Bulk close request — Close Others / Close All (f-179). Every clean file closes at once; the dirty
    /// ones queue up and are confirmed one save-changes prompt at a time, so no unsaved edit is dropped
    /// without a choice (VS Code's Close All). Ignored while any alert is already up (matching
    /// `requestClose`), so it can't jump an in-flight confirmation. Diff tabs carry no buffer, so the
    /// caller closes those directly — this handles only files.
    func requestCloseMany(files: [URL]) {
        guard pendingClose == nil, pendingSaveConflict == nil else { return }
        var dirty: [URL] = []
        for url in files {
            if documents.document(for: url).isDirty {
                dirty.append(url)
            } else {
                close(url)
            }
        }
        pendingBulk = dirty
        advanceBulk()
    }

    /// Raise the save-changes prompt for the next queued dirty file, or finish the bulk close when the
    /// queue drains. Re-checks dirtiness — a file saved while its turn waited (or already closed) needs
    /// no prompt, so it's dropped silently. A no-op when the queue is empty, i.e. outside a bulk close.
    ///
    /// Only reached with dirty files (`requestCloseMany` closes the clean ones up front), but the
    /// re-check keeps it correct if that ever changes.
    private func advanceBulk() {
        while !pendingBulk.isEmpty {
            let url = pendingBulk.removeFirst()
            let document = documents.document(for: url)
            if document.isDirty {
                pendingClose = document
                return
            }
            close(url)
        }
    }

    /// Continue the bulk close on the *next* main-loop turn rather than inline. A synchronous
    /// confirmation — "Don't Save", or the conflict alert's "Keep Disk Version" — resolves inside
    /// SwiftUI's alert-button action, and SwiftUI writes `isPresented = false` for the dismissing alert
    /// *after* that action returns. Advancing inline would set the next dirty file's `pendingClose`
    /// first, only for that dismissal write to clobber it back to nil and strand the queue. Deferring a
    /// turn lets the alert finish dismissing, then re-present cleanly for the next file (f-179). The
    /// async Save/Overwrite paths already cross a run-loop turn via `await`, so they advance directly.
    private func scheduleAdvanceBulk() {
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated { self?.advanceBulk() }
        }
    }

    /// Abandon the rest of a bulk close — the user cancelled a save-changes/conflict prompt, or a save
    /// failed. Already-closed tabs stay closed; the remaining ones are left open. Note the save-changes
    /// alert's `isPresented` setter must *not* call this: an ordinary "Don't Save" dismissal fires it,
    /// and aborting there would kill the very queue the deferred advance is about to continue.
    private func abortBulk() {
        pendingBulk.removeAll()
    }

    /// Save the buffer, then close — the alert's "Save". If the write *fails*, the tab stays open so
    /// the edits aren't lost (the dirty dot stays lit, as with a failed Cmd-S), rather than closing
    /// and discarding them. Clears `pendingClose` up front: the alert is dismissing on the Save tap,
    /// and the outcome (closed, or kept open on failure) no longer needs it.
    func saveAndClose(_ document: FileDocument) async {
        pendingClose = nil
        do {
            // `save()` writes off the main actor (#25); `close` runs only after a successful `await`,
            // back on the main actor — same control flow as a synchronous save without blocking it.
            switch try await document.save() {
            case .written:
                close(document.url)
                advanceBulk()
            case .conflict:
                // The file changed on disk under the unsaved buffer (Fizzy f-87). Don't clobber it and
                // don't close — route to the conflict alert so the user picks overwrite / keep the disk
                // version / cancel.
                pendingSaveConflict = document
            }
        } catch {
            // Keep the tab open on save failure — closing now would lose the unsaved edits — and stop
            // any bulk close here rather than pressing on past a file that wouldn't save (f-179). Report
            // it (f-165): the user asked for this save explicitly, so a silent no-op that leaves the tab
            // open is indistinguishable from the app ignoring the button.
            abortBulk()
            reportSaveFailure(document.saveFailure(error))
        }
    }

    /// "Don't Save": discard the dirty buffer and close, then continue any bulk close (f-179). The lone
    /// close is `close(_:)`; this wrapper adds the queue hand-off so a Close Others / Close All moves on
    /// to the next dirty file. The advance is deferred a run-loop turn (`scheduleAdvanceBulk`) so it
    /// doesn't race SwiftUI's dismissal of this alert.
    func dontSaveAndClose(_ url: URL) {
        close(url)
        scheduleAdvanceBulk()
    }

    /// "Cancel" on the save-changes alert: keep this tab open and abandon any remaining bulk close
    /// (f-179), so cancelling one file's prompt stops the whole Close Others / Close All.
    func cancelClose() {
        pendingClose = nil
        abortBulk()
    }

    /// Overwrite the external on-disk change with the buffer, then close — the conflict alert's
    /// "Overwrite". Like `saveAndClose`, a failed write keeps the tab open so the edits survive.
    func overwriteAndClose(_ document: FileDocument) async {
        pendingSaveConflict = nil
        do {
            try await document.save(force: true)
            close(document.url)
            advanceBulk()
        } catch {
            // Keep the tab open on write failure — the unsaved edits aren't lost — and stop the bulk
            // close here rather than pressing past a file that wouldn't save (f-179). Reported like the
            // plain save above (f-165), all the more so here: the user resolved a conflict expecting the
            // overwrite to land.
            abortBulk()
            reportSaveFailure(document.saveFailure(error))
        }
    }

    /// Discard the buffer's edits — keeping the on-disk version — and close, the conflict alert's
    /// "Keep Disk Version". `close` forgets the document, so the unsaved edits are dropped; the disk
    /// file (with its external change) is left untouched.
    func discardChangesAndClose(_ document: FileDocument) {
        close(document.url)
        // Deferred (`scheduleAdvanceBulk`) like `dontSaveAndClose`: this resolves synchronously from the
        // conflict alert's button, so let it finish dismissing before the next file's prompt appears.
        scheduleAdvanceBulk()
    }

    /// Dismiss the conflict alert and keep the tab open — the conflict alert's "Cancel". Also abandons
    /// any remaining bulk close (f-179), matching `cancelClose`.
    func cancelSaveConflict() {
        pendingSaveConflict = nil
        abortBulk()
    }

    /// Remove the file tab and drop its buffer — the unconditional close used once the dirty buffer
    /// is dealt with (saved, explicitly discarded, or never dirty). Also clears any pending alert
    /// (close or save-conflict) so the model's state stays consistent (e.g. the alert's "Don't Save"
    /// closes through here).
    func close(_ url: URL) {
        pendingClose = nil
        pendingSaveConflict = nil
        tabs.close(.file(url))
        documents.forget(url)
    }
}
