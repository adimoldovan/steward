import SwiftUI

/// The per-workspace settings sheet (#94), opened from a workspace row's right-click menu in the
/// sidebar. It hosts the issues/pull-requests pane settings: the two enable toggles (#94), plus the
/// issue *source* choice — GitHub issues or a Fizzy board — and, for Fizzy, the board id (#95). More
/// per-workspace settings can join the same `Form` later without reshaping the caller.
///
/// The controls edit local `@State` seeded from the workspace and are committed together on Done (a
/// single persisted change), or discarded on Cancel. The sheet is hosted at `WorkspaceListView` level
/// via `.sheet(item:)`, so it survives the row re-rendering underneath it.
struct WorkspaceSettingsView: View {
    /// The workspace being edited — its name titles the sheet and seeds the control state.
    let workspace: Workspace

    /// Persist the edited settings (#94, #95). Supplied by `WorkspaceListView` (which owns the store); it
    /// captures the workspace id so a change writes to the right entry. Called only on Done.
    let onSave: (
        _ issuesEnabled: Bool,
        _ pullRequestsEnabled: Bool,
        _ issueSource: IssueSource,
        _ fizzyBoardID: String
    ) -> Void

    @Environment(\.dismiss) private var dismiss

    /// Live toggle values, seeded from the workspace's nil-collapsed defaults (`showsIssues` /
    /// `showsPullRequests`, both defaulting to on for an untouched workspace).
    @State private var issuesEnabled: Bool
    @State private var pullRequestsEnabled: Bool

    /// The issue source (#95), seeded from `resolvedIssueSource` (GitHub for an untouched workspace).
    @State private var issueSource: IssueSource

    /// The Fizzy board id field (#95), seeded from the stored value. Only meaningful while `issueSource`
    /// is `.fizzy`, but kept across a source flip so toggling GitHub→Fizzy→GitHub doesn't lose a typed id
    /// until Done.
    @State private var fizzyBoardID: String

    init(
        workspace: Workspace,
        onSave: @escaping (
            _ issuesEnabled: Bool,
            _ pullRequestsEnabled: Bool,
            _ issueSource: IssueSource,
            _ fizzyBoardID: String
        ) -> Void
    ) {
        self.workspace = workspace
        self.onSave = onSave
        _issuesEnabled = State(initialValue: workspace.showsIssues)
        _pullRequestsEnabled = State(initialValue: workspace.showsPullRequests)
        _issueSource = State(initialValue: workspace.resolvedIssueSource)
        _fizzyBoardID = State(initialValue: workspace.fizzyBoardID ?? "")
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
                    // The source picker and (for Fizzy) the board field sit under the Issues toggle since
                    // they scope what that pane shows. A segmented picker reads as a compact either/or.
                    Picker("Source", selection: $issueSource) {
                        ForEach(IssueSource.allCases, id: \.self) { source in
                            Text(source.displayName).tag(source)
                        }
                    }
                    .pickerStyle(.segmented)
                    .disabled(!issuesEnabled)
                    if issueSource == .fizzy {
                        TextField("Board ID", text: $fizzyBoardID, prompt: Text("Fizzy board ID"))
                            .disabled(!issuesEnabled)
                    }
                    Toggle("Pull Requests", isOn: $pullRequestsEnabled)
                } header: {
                    Text("Issues & Pull Requests")
                } footer: {
                    // Spell out the side effects — a bare set of controls doesn't convey that off stops
                    // fetching, that Fizzy needs a board id, or that only issues (not PRs) switch source.
                    // A grouped-form footer already renders caption-sized and secondary, so no styling.
                    Text(footerText)
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Done") {
                    onSave(issuesEnabled, pullRequestsEnabled, issueSource, trimmedBoardID)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 360)
    }

    /// The board id trimmed of surrounding whitespace before it's persisted — so a stray space typed
    /// around a pasted id doesn't defeat the reader or the "no board configured" check.
    private var trimmedBoardID: String {
        fizzyBoardID.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The footer copy, tailored to the chosen source so the Fizzy-specific note (needs a board id) only
    /// appears when it applies.
    private var footerText: String {
        let base = "Off stops fetching. With both off the pane is hidden; with one off both panes still show, the off one displaying a turned-off message."
        switch issueSource {
        case .github:
            return "The issues pane lists this repo's GitHub issues. \(base)"
        case .fizzy:
            return "The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. \(base)"
        }
    }
}
