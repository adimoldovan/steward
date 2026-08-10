import SwiftUI

/// The "New Group…" sheet (f-249): names a sidebar group and puts the workspace it was opened from in
/// it. There is no group object to create — a group exists exactly as long as some workspace names it —
/// so confirming is simply an assignment, and the caller writes it through `WorkspaceStore.setGroup`.
///
/// Typing the name of a group that already exists is allowed: it joins that group, the same as picking it
/// from the submenu, so there's nothing to validate beyond a non-blank name. Names match exactly, case
/// included — "work" and "Work" are two groups — since the name is also the label, and folding case would
/// mean picking one workspace's spelling as the one everybody sees.
struct NewGroupSheet: View {
    /// The workspace being grouped, named in the sheet so a right-click on the wrong row is obvious
    /// before it's committed.
    let workspaceName: String
    /// Called with the sanitized name when the user confirms.
    let onCreate: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var name = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("New Group").font(.headline)
                Text("\"\(workspaceName)\" moves into this group in the sidebar.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            // No `.onSubmit`: the default-action Create button already fires on Return, and stays
            // disabled for a blank name, so submitting is handled in one place.
            TextField("Group name", text: $name)
                .textFieldStyle(.roundedBorder)
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Create") { commit() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(Self.sanitized(name) == nil)
            }
        }
        .padding(16)
        .frame(width: 380)
    }

    private func commit() {
        guard let sanitized = Self.sanitized(name) else { return }
        onCreate(sanitized)
        dismiss()
    }

    /// The name as it will be stored, or nil when it's blank (the disabled-Create case) — the model's own
    /// normalization, so the field can't produce a name `Workspace.resolvedGroup` reads back differently.
    static func sanitized(_ name: String) -> String? {
        Workspace.normalizedGroup(name)
    }
}
