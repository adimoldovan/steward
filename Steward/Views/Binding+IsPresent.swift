import SwiftUI

extension Binding {
    /// A `Bool` binding that reports whether an optional value is present, and clears the value when set
    /// to `false`. It's the presentation gate for a `confirmationDialog`/`alert` driven by optional state:
    /// the dialog shows while the source is non-`nil`, and any dismissal (Cancel, a button, or the
    /// backdrop) sets the flag `false`, which nils the source. Extracted so the pattern isn't re-declared
    /// per view — it replaces a private copy that lived in `FileBrowserView`, `ChangedFilesView`, and here.
    func isPresent<Wrapped>() -> Binding<Bool> where Value == Wrapped? {
        Binding<Bool>(
            get: { wrappedValue != nil },
            set: { if !$0 { wrappedValue = nil } }
        )
    }
}
