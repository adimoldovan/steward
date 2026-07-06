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
        _ pullRequestsFilter: PullRequestFilter,
        _ issueSource: IssueSource,
        _ fizzyBoardID: String,
        _ ghCommand: String?
    ) -> Void

    @Environment(\.dismiss) private var dismiss

    /// Live issues-toggle value, seeded from the workspace's nil-collapsed default (`showsIssues`,
    /// defaulting to on for an untouched workspace).
    @State private var issuesEnabled: Bool

    /// Live pull-requests filter (#99), seeded from `resolvedPullRequestsFilter` (`.mine` for an
    /// untouched workspace). `.noPullRequests` is the picker's "None" — the old off state.
    @State private var pullRequestsFilter: PullRequestFilter

    /// The issue source (#95), seeded from `resolvedIssueSource` (GitHub for an untouched workspace).
    @State private var issueSource: IssueSource

    /// The Fizzy board id field (#95), seeded from the stored value. Only meaningful while `issueSource`
    /// is `.fizzy`, but kept across a source flip so toggling GitHub→Fizzy→GitHub doesn't lose a typed id
    /// until Done.
    @State private var fizzyBoardID: String

    /// The gh-command field: the CLI run in place of `gh` for this workspace (e.g. `ghe` for an
    /// enterprise instance). Seeded from the stored value; empty means "use the default `gh`".
    @State private var ghCommand: String

    init(
        workspace: Workspace,
        onSave: @escaping (
            _ issuesEnabled: Bool,
            _ pullRequestsFilter: PullRequestFilter,
            _ issueSource: IssueSource,
            _ fizzyBoardID: String,
            _ ghCommand: String?
        ) -> Void
    ) {
        self.workspace = workspace
        self.onSave = onSave
        _issuesEnabled = State(initialValue: workspace.showsIssues)
        _pullRequestsFilter = State(initialValue: workspace.resolvedPullRequestsFilter)
        _issueSource = State(initialValue: workspace.resolvedIssueSource)
        _fizzyBoardID = State(initialValue: workspace.fizzyBoardID ?? "")
        _ghCommand = State(initialValue: workspace.ghCommand ?? "")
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
                    // A 3-way filter (#99) rather than a plain on/off: "Mine" (the default) shows only PRs
                    // I'm involved in, "All" every open PR on the repo, "None" hides the pane and skips
                    // the fetch. A segmented picker mirrors the issue Source control above.
                    Picker("Pull Requests", selection: $pullRequestsFilter) {
                        ForEach(PullRequestFilter.allCases, id: \.self) { filter in
                            Text(filter.displayName).tag(filter)
                        }
                    }
                    .pickerStyle(.segmented)
                } header: {
                    Text("Issues & Pull Requests")
                } footer: {
                    // Spell out the side effects — a bare set of controls doesn't convey that off stops
                    // fetching, that Fizzy needs a board id, or that only issues (not PRs) switch source.
                    // A grouped-form footer already renders caption-sized and secondary, so no styling.
                    Text(footerText)
                }

                // A separate section, not nested under the Issues toggle: the gh command drives the PRs
                // pane and PR checkout too — which run even when the issue *source* is Fizzy — so it isn't
                // scoped to the issues controls above.
                Section {
                    TextField("gh command", text: $ghCommand, prompt: Text("gh"))
                } header: {
                    Text("GitHub CLI")
                } footer: {
                    Text("Command run for this workspace's GitHub issues, pull requests, and PR checkout. Leave blank for the default gh; set an alias like ghe to reach an enterprise GitHub instance.")
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Done") {
                    onSave(issuesEnabled, pullRequestsFilter, issueSource, trimmedBoardID, trimmedGhCommand)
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

    /// The gh command trimmed and collapsed to nil when blank — so an emptied field drops the
    /// `ghCommand` key (reverting to the default `gh`) rather than persisting `""` or a stray space.
    private var trimmedGhCommand: String? {
        let trimmed = ghCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// The footer copy, tailored to the chosen source so the Fizzy-specific note (needs a board id) only
    /// appears when it applies.
    private var footerText: String {
        let base = "Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR, None hides the pane. Turning Issues off or Pull Requests to None stops that fetch; with both hidden the whole pane disappears."
        switch issueSource {
        case .github:
            return "The issues pane lists this repo's GitHub issues. \(base)"
        case .fizzy:
            return "The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. \(base)"
        }
    }
}
