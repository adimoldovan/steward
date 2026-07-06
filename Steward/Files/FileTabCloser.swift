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

    init(tabs: FileTabs, documents: FileDocumentStore) {
        self.tabs = tabs
        self.documents = documents
    }

    /// Close request from a file tab's button. A dirty buffer would be discarded, so route it through
    /// the confirmation alert; a clean tab closes straight away. Ignored while an alert is already
    /// pending, so a second close can't retarget the one on screen.
    func requestClose(_ url: URL) {
        guard pendingClose == nil else { return }
        let document = documents.document(for: url)
        if document.isDirty {
            pendingClose = document
        } else {
            close(url)
        }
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
            case .conflict:
                // The file changed on disk under the unsaved buffer (Fizzy f-87). Don't clobber it and
                // don't close — route to the conflict alert so the user picks overwrite / keep the disk
                // version / cancel.
                pendingSaveConflict = document
            }
        } catch {
            // Keep the tab open on save failure — closing now would lose the unsaved edits.
        }
    }

    /// Overwrite the external on-disk change with the buffer, then close — the conflict alert's
    /// "Overwrite". Like `saveAndClose`, a failed write keeps the tab open so the edits survive.
    func overwriteAndClose(_ document: FileDocument) async {
        pendingSaveConflict = nil
        do {
            try await document.save(force: true)
            close(document.url)
        } catch {
            // Keep the tab open on write failure — the unsaved edits aren't lost.
        }
    }

    /// Discard the buffer's edits — keeping the on-disk version — and close, the conflict alert's
    /// "Keep Disk Version". `close` forgets the document, so the unsaved edits are dropped; the disk
    /// file (with its external change) is left untouched.
    func discardChangesAndClose(_ document: FileDocument) {
        close(document.url)
    }

    /// Dismiss the conflict alert and keep the tab open — the conflict alert's "Cancel".
    func cancelSaveConflict() {
        pendingSaveConflict = nil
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
