import SwiftUI

/// Inline validity feedback for an editable worktree/branch name (f-182), shared by the New Worktree
/// sheet's blank/prompt tabs and the branch-rename sheet. Mirrors the states the name can be in: empty,
/// format-invalid (fails `WorktreeName.isValid`), unchanged (equal to `currentName`, a no-op the caller's
/// gate also blocks), already taken (a best-effort collision check against `usedNames`), or available.
/// Purely presentational — the caller gates its confirm button on the same rules (this only shows *why*).
struct WorktreeNameValidationLabel: View {
    let name: String
    let usedNames: Set<String>
    /// The name being edited *from*, when there is one (the branch-rename sheet). A field still equal to
    /// it is a no-op: shown as a neutral hint rather than a green "Available." the disabled button would
    /// contradict. The New Worktree sheet creates fresh names, so it leaves this nil.
    var currentName: String?

    var body: some View {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            Text("Enter a name.").font(.caption).foregroundStyle(.secondary)
        } else if !WorktreeName.isValid(trimmed) {
            Label("Not a valid branch/folder name.", systemImage: "exclamationmark.triangle")
                .font(.caption).foregroundStyle(.orange)
        } else if trimmed == currentName {
            Text("Enter a new name.").font(.caption).foregroundStyle(.secondary)
        } else if usedNames.contains(trimmed) {
            Label("That name is already taken.", systemImage: "exclamationmark.triangle")
                .font(.caption).foregroundStyle(.orange)
        } else {
            Label("Available.", systemImage: "checkmark.circle").font(.caption).foregroundStyle(.green)
        }
    }
}

/// The branch-rename sheet (#72, f-182): renames a worktree's git branch. Replaces the old text-field
/// alert, which only blocked an empty/unchanged name and left git ref-format problems to surface as a
/// deferred "Worktree Error" alert after the rename failed. This validates the name inline — same rules
/// and feedback as the New Worktree sheet (`WorktreeName.isValid` + `WorktreeNameValidationLabel`) — so
/// a malformed name (spaces, `~^:?*`, a leading `-`, …) or one already used by a sibling worktree is
/// caught at the disabled Rename button. Only the branch is renamed; the worktree folder is unchanged.
struct RenameBranchSheet: View {
    /// The branch the worktree is currently on, seeded into the field and used to detect a no-op rename.
    let currentBranch: String
    /// Names already taken by *other* worktrees' branches — a best-effort collision hint from the branch
    /// cache (git still catches anything the cache misses at rename time), matching how the New Worktree
    /// sheet treats `usedNames`.
    let usedNames: Set<String>
    /// Called with the trimmed new name when the user confirms. The caller runs the git rename.
    let onRename: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var name: String

    init(currentBranch: String, usedNames: Set<String>, onRename: @escaping (String) -> Void) {
        self.currentBranch = currentBranch
        self.usedNames = usedNames
        self.onRename = onRename
        _name = State(initialValue: currentBranch)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Rename Branch").font(.headline)
                Text("The worktree folder is unchanged.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 8) {
                // No `.onSubmit`: the default-action Rename button already fires on Return (and stays
                // disabled for an empty/invalid/unchanged name), so submitting is handled in one place.
                TextField("Branch name", text: $name)
                    .textFieldStyle(.roundedBorder)
                WorktreeNameValidationLabel(name: name, usedNames: usedNames, currentName: currentBranch)
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Rename") { commit() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!Self.canRename(name: name, current: currentBranch, usedNames: usedNames))
            }
        }
        .padding(16)
        .frame(width: 420)
    }

    private func commit() {
        guard Self.canRename(name: name, current: currentBranch, usedNames: usedNames) else { return }
        onRename(name.trimmingCharacters(in: .whitespaces))
        dismiss()
    }

    /// Whether the Rename button is enabled: a format-valid name that differs from the current branch and
    /// isn't already taken by a sibling. Pure/static so the gate is unit-testable without a view — matches
    /// `NewWorktreeSheet`'s testable-helper style.
    static func canRename(name: String, current: String, usedNames: Set<String>) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        return WorktreeName.isValid(trimmed) && trimmed != current && !usedNames.contains(trimmed)
    }
}
