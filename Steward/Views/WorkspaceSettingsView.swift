import SwiftUI

/// The per-workspace settings sheet (#94), opened from a workspace row's right-click menu in the
/// sidebar. For now it hosts the two GitHub-pane toggles — Issues and Pull Requests — that decide
/// whether those panes fetch and show for this workspace. More per-workspace settings can join the
/// same `Form` later without reshaping the caller.
///
/// The toggles edit local `@State` seeded from the workspace and are committed together on Done (a
/// single persisted change), or discarded on Cancel. The sheet is hosted at `WorkspaceListView`
/// level via `.sheet(item:)`, so it survives the row re-rendering underneath it.
struct WorkspaceSettingsView: View {
    /// The workspace being edited — its name titles the sheet and seeds the toggle state.
    let workspace: Workspace

    /// Persist the edited toggles (#94). Supplied by `WorkspaceListView` (which owns the store); it
    /// captures the workspace id so a change writes to the right entry. Called only on Done.
    let onSave: (_ issuesEnabled: Bool, _ pullRequestsEnabled: Bool) -> Void

    @Environment(\.dismiss) private var dismiss

    /// Live toggle values, seeded from the workspace's nil-collapsed defaults (`showsIssues` /
    /// `showsPullRequests`, both defaulting to on for an untouched workspace).
    @State private var issuesEnabled: Bool
    @State private var pullRequestsEnabled: Bool

    init(
        workspace: Workspace,
        onSave: @escaping (_ issuesEnabled: Bool, _ pullRequestsEnabled: Bool) -> Void
    ) {
        self.workspace = workspace
        self.onSave = onSave
        _issuesEnabled = State(initialValue: workspace.showsIssues)
        _pullRequestsEnabled = State(initialValue: workspace.showsPullRequests)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("\(workspace.name) Settings")
                .font(.headline)
                .padding()

            Divider()

            Form {
                Section {
                    Toggle("Issues", isOn: $issuesEnabled)
                    Toggle("Pull Requests", isOn: $pullRequestsEnabled)
                } header: {
                    Text("GitHub")
                } footer: {
                    // Spell out the side effect the toggles have — a bare pair of switches doesn't
                    // convey that off stops fetching, or that turning both off hides the pane entirely.
                    // A grouped-form footer already renders caption-sized and secondary, so no styling.
                    Text("Off stops fetching from GitHub. With both off the pane is hidden; with one off both panes still show, the off one displaying a turned-off message.")
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Done") {
                    onSave(issuesEnabled, pullRequestsEnabled)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 360)
    }
}
