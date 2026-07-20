import Foundation

/// The Cmd-S half of the file viewer's save flow, factored out of `FileViewerView` (Fizzy f-165) so
/// which alert a save lands on — none, the external-edit conflict (f-87), or the failure (f-165) — is
/// unit-testable without driving the SwiftUI alerts. The same split `FileTabCloser` (#48) already
/// applies to the save-on-close half: the presentation stays in the view, the decision lives here.
///
/// `@MainActor` because it touches `FileDocument`, a main-actor type — and its only production caller
/// is a SwiftUI view already on the main actor.
@MainActor
final class ActiveFileSaver: ObservableObject {
    /// The document whose save found the file changed on disk under the buffer (Fizzy f-87), driving
    /// the resolution alert. `nil` when no conflict is pending. Held as the live `FileDocument` so the
    /// alert's buttons act on the exact buffer that hit the conflict.
    @Published var conflict: FileDocument?

    /// The write that threw (Fizzy f-165), driving the failure alert. `nil` when there's nothing to
    /// report. The buffer is untouched by a failed write, so this only makes the failure visible — a
    /// lit dirty dot alone reads exactly like "you forgot to save".
    @Published var failure: FileDocument.SaveFailure?

    /// Save the buffer — Cmd-S. Only a dirty buffer has anything to write; a clean one is a true no-op
    /// so Cmd-S on an unedited file can't raise a spurious conflict alert (Fizzy f-87) for a change the
    /// user never made — a clean buffer already auto-reloads external edits via the watcher.
    func save(_ document: FileDocument) async {
        guard document.isDirty else { return }
        do {
            if try await document.save() == .conflict {
                conflict = document
            }
        } catch {
            failure = document.saveFailure(error)
        }
    }

    /// Force-write the buffer over the external change — the conflict alert's "Overwrite". A failed
    /// write is reported (Fizzy f-165) just as it is for Cmd-S: having chosen to overwrite, silence
    /// would read as the overwrite having happened while disk still holds the other version.
    func overwrite(_ document: FileDocument) async {
        do {
            try await document.save(force: true)
        } catch {
            failure = document.saveFailure(error)
        }
    }
}
