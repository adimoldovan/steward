import SwiftUI

/// The per-workspace settings sheet (#94), opened from a workspace row's right-click menu in the
/// sidebar. It hosts the issues/pull-requests pane settings: the two enable toggles (#94), plus the
/// issue *source* choice — GitHub issues or a Fizzy board — and, for Fizzy, the board id (#95). It also
/// owns the workspace's custom-commands management (f-105): add, edit, and delete the command buttons
/// that were previously only addable from the commands bar and otherwise only changeable by hand-editing
/// the JSON. More per-workspace settings can join the same `Form` later without reshaping the caller.
///
/// The controls edit local `@State` seeded from the workspace and are committed together on Done (a
/// single persisted change), or discarded on Cancel. The sheet is hosted at `WorkspaceListView` level
/// via `.sheet(item:)`, so it survives the row re-rendering underneath it.
struct WorkspaceSettingsView: View {
    /// The workspace being edited — its name titles the sheet and seeds the control state.
    let workspace: Workspace

    /// Persist the edited settings (#94, #95) and command list (f-105). Supplied by `WorkspaceListView`
    /// (which owns the store); it captures the workspace id so a change writes to the right entry. Called
    /// only on Done.
    let onSave: (_ settings: WorkspaceSettings, _ commands: [WorkspaceCommand]) -> Void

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

    /// The remote-command field (remote workspaces): the prefix that runs this workspace's terminals
    /// on a remote machine, e.g. `orb -m dev-vm`. Seeded from the stored value; empty means local.
    @State private var remoteCommand: String

    /// Live auto-pull toggle (f-103), seeded from `autoPullsOnActivate` (on for an untouched
    /// workspace). When on, the workspace fast-forward-pulls its branch from origin on activation.
    @State private var autoPullOnActivate: Bool

    /// The browser default-URL field (f-138): the address the in-workspace browser opens at. Seeded from
    /// the stored value; empty means "use the default `about:blank`".
    @State private var browserURL: String

    /// The workspace's custom commands (f-105), seeded from `commandList` and edited in place by the
    /// Commands section's add/edit/delete. Like the other fields, changes stay local until Done, so
    /// Cancel discards them. Commands are keyed by position (no id), matching how the bar renders them.
    @State private var commands: [WorkspaceCommand]

    /// The command editor sheet's target: a command being edited (by index) or a new one, or nil when
    /// the editor is closed. Drives a nested `.sheet(item:)`.
    @State private var editingCommand: CommandEdit?

    init(
        workspace: Workspace,
        onSave: @escaping (_ settings: WorkspaceSettings, _ commands: [WorkspaceCommand]) -> Void
    ) {
        self.workspace = workspace
        self.onSave = onSave
        _issuesEnabled = State(initialValue: workspace.showsIssues)
        _pullRequestsFilter = State(initialValue: workspace.resolvedPullRequestsFilter)
        _issueSource = State(initialValue: workspace.resolvedIssueSource)
        _fizzyBoardID = State(initialValue: workspace.fizzyBoardID ?? "")
        _ghCommand = State(initialValue: workspace.ghCommand ?? "")
        _remoteCommand = State(initialValue: workspace.remoteCommand ?? "")
        _autoPullOnActivate = State(initialValue: workspace.autoPullsOnActivate)
        _browserURL = State(initialValue: workspace.browserURL ?? "")
        _commands = State(initialValue: workspace.commandList)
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

                // The remote prefix (remote workspaces): its own section — it changes where everything
                // *executes*, terminals and CLIs alike (f-243), orthogonal to the GitHub/git behavior above.
                Section {
                    TextField("Remote command", text: $remoteCommand, prompt: Text("orb -m dev-vm"))
                } header: {
                    Text("Remote")
                } footer: {
                    Text("Prefix that runs this workspace's terminals on a remote machine, e.g. orb -m dev-vm for an OrbStack VM (with the workspace path on the ~/OrbStack bridge). Leave blank for a local workspace. gh and fizzy run on that machine too, so both must be installed and signed in there as real executables on PATH — a shell alias defined in the machine's rc file won't resolve. Worktrees need the machine to carry /Users/<you>/OrbStack/<machine> as a symlink to /, so the paths git records here also resolve there — Steward checks for it before creating one and tells you the command if it's missing. Auto-pull is disabled while set, and the branch menu's Fetch/Pull/Push still run Mac-side git — push and pull from the VM shell instead.")
                }

                // Auto-pull (f-103): its own section, not scoped to the GitHub/issues controls — it acts
                // on the local git repo regardless of the issue source or PR settings.
                Section {
                    Toggle("Auto-pull from origin on activate", isOn: $autoPullOnActivate)
                } header: {
                    Text("Git")
                } footer: {
                    Text("When this workspace becomes active, fast-forward its current branch from origin if that branch tracks an upstream. Only ever fast-forwards (never merges) and does nothing on a diverged or untracked branch; failures are silent.")
                }

                // The in-workspace browser's opening address (f-138): its own section, since it drives the
                // Browser tab rather than any GitHub/git behaviour above.
                Section {
                    TextField("Default URL", text: $browserURL, prompt: Text("about:blank"))
                    // Inline hint when the typed address can't be turned into a loadable URL (f-141), so a
                    // malformed entry is caught here (Done stays disabled) rather than saved and then
                    // silently opening a blank Browser tab. Mirrors the command-shortcut hint above.
                    if let message = browserURLErrorMessage {
                        Label(message, systemImage: "exclamationmark.triangle")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                } header: {
                    Text("Browser")
                } footer: {
                    Text("The address the Browser tab opens at when this workspace opens, e.g. http://localhost:3000 for a local dev server. Leave blank for about:blank.")
                }

                // The commands the bar shows between the two terminals (f-105). This is the one place to
                // add/edit/remove them — the bar's "+" opens this sheet — so a mistyped command no longer
                // needs a hand-edit of the JSON.
                Section {
                    if commands.isEmpty {
                        Text("No commands yet.")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(Array(commands.enumerated()), id: \.offset) { index, command in
                            commandRow(command, at: index)
                        }
                    }
                    Button {
                        editingCommand = CommandEdit(index: nil)
                    } label: {
                        Label("Add Command", systemImage: "plus")
                    }
                } header: {
                    Text("Commands")
                } footer: {
                    Text("Buttons shown between the claude and shell terminals; each runs its command in the shell pane. Add an optional keyboard shortcut (must include ⌘) to run one without opening the palette.")
                }
            }
            .formStyle(.grouped)

            Divider()

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Done") {
                    onSave(
                        WorkspaceSettings(
                            issuesEnabled: issuesEnabled,
                            pullRequestsFilter: pullRequestsFilter,
                            issueSource: issueSource,
                            fizzyBoardID: trimmedBoardID,
                            ghCommand: trimmedGhCommand,
                            autoPullOnActivate: autoPullOnActivate,
                            browserURL: trimmedBrowserURL,
                            remoteCommand: trimmedRemoteCommand),
                        commands)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                // Block saving a browser Default URL that can't be loaded (f-141) — the field is the only
                // validated one, so its bad state gates Done rather than persisting a silent-blank address.
                .disabled(browserURLErrorMessage != nil)
            }
            .padding()
        }
        .frame(width: 360)
        // Cap the height so a workspace with many commands scrolls its Form rather than growing the
        // sheet off-screen; a small config still sizes to its content below this bound.
        .frame(maxHeight: 560)
        // The add/edit command editor (f-105), nested over this sheet. Seeded from the target command
        // when editing; writes the result back into the local `commands`, committed on Done.
        .sheet(item: $editingCommand) { edit in
            CommandEditorSheet(
                existingShortcuts: commands.shortcutDisplays(excluding: edit.index),
                // Index-guarded: the modal editor blocks the row buttons from shrinking `commands` while
                // it's open, but SwiftUI re-evaluates this closure on any parent re-render, so a stale
                // index becomes a no-op edit rather than an out-of-bounds crash.
                initial: edit.index.flatMap { commands.indices.contains($0) ? commands[$0] : nil }
            ) { updated in
                if let index = edit.index {
                    guard commands.indices.contains(index) else { return }
                    commands[index] = updated
                } else {
                    commands.append(updated)
                }
            }
        }
    }

    /// One command row in the Commands section: its name and command (plus any shortcut), with Edit and
    /// Delete affordances. Edit reopens the editor seeded from this command; Delete drops it from the
    /// local list (persisted on Done).
    private func commandRow(_ command: WorkspaceCommand, at index: Int) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(command.name)
                Text(command.command)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if let shortcut = command.parsedShortcut {
                Text(shortcut.display)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Button {
                editingCommand = CommandEdit(index: index)
            } label: {
                Image(systemName: "pencil")
            }
            .buttonStyle(.borderless)
            .help("Edit command")
            .accessibilityLabel("Edit \(command.name)")
            Button(role: .destructive) {
                commands.remove(at: index)
            } label: {
                Image(systemName: "trash")
            }
            .buttonStyle(.borderless)
            .help("Delete command")
            .accessibilityLabel("Delete \(command.name)")
        }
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

    /// The remote command trimmed and collapsed to nil when blank — so an emptied field drops the
    /// `remoteCommand` key (back to a local workspace) rather than persisting `""` or a stray space.
    private var trimmedRemoteCommand: String? {
        let trimmed = remoteCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// The browser URL trimmed and collapsed to nil when blank (f-138) — so an emptied field drops the
    /// `browserURL` key (reverting to the default `about:blank`) rather than persisting `""` or a stray space.
    private var trimmedBrowserURL: String? {
        let trimmed = browserURL.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// An inline warning when the typed browser Default URL can't be turned into a loadable address
    /// (f-141), or nil for a blank or usable one. Blank falls back to about:blank, so only a non-empty
    /// field that `normalizedURL` rejects warns — and the same condition gates Done.
    private var browserURLErrorMessage: String? {
        BrowserController.isValidDefaultURLSetting(browserURL)
            ? nil
            : "Not a valid address. Try something like http://localhost:3000, or leave blank for about:blank."
    }

    /// The footer copy, tailored to the chosen source so the Fizzy-specific note (needs a board id) only
    /// appears when it applies.
    private var footerText: String {
        let base = "Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR, None hides the pane. Turning Issues off or Pull Requests to None stops that fetch; with both hidden the whole pane disappears, and with just one hidden the other fills the row."
        switch issueSource {
        case .github:
            return "The issues pane lists this repo's GitHub issues. \(base)"
        case .fizzy:
            return "The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. \(base)"
        }
    }
}

/// Identifies the command editor's target for `.sheet(item:)` (f-105): the index of the command being
/// edited, or nil to add a new one. Commands have no id, so the index is the handle; a nil index maps to
/// a fixed sentinel so the single "Add" case has a stable identity.
private struct CommandEdit: Identifiable {
    /// The command's position in the list when editing, or nil when adding.
    let index: Int?
    var id: Int { index ?? -1 }
}

/// The add/edit command editor (f-105), generalized from the commands bar's old add-only sheet: name and
/// command fields plus an optional keyboard shortcut, with Cancel / confirm. The confirm button is
/// enabled only once both required fields have non-whitespace content and any shortcut typed is usable
/// (parses, includes ⌘, isn't reserved, and doesn't duplicate another command's), and the values are
/// trimmed before being handed back so a stray space can't produce a blank-labelled button or a no-op
/// command. Seeded from `initial` when editing; nil `initial` is the Add case.
private struct CommandEditorSheet: View {
    /// The display strings of shortcuts already taken by *other* commands in this workspace (#90), used
    /// to reject a duplicate that would render identically but only ever fire one command. The command
    /// being edited is excluded by the caller so its own unchanged shortcut isn't flagged.
    let existingShortcuts: Set<String>

    /// The command being edited, or nil to add a new one. Seeds the fields and picks the title/verb.
    let initial: WorkspaceCommand?

    /// Called with the finished command when the user confirms. The parent appends (add) or replaces
    /// (edit) it in the local list, persisted on the settings sheet's Done.
    let onCommit: (WorkspaceCommand) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var command: String
    @State private var shortcut: String

    init(
        existingShortcuts: Set<String>,
        initial: WorkspaceCommand?,
        onCommit: @escaping (WorkspaceCommand) -> Void
    ) {
        self.existingShortcuts = existingShortcuts
        self.initial = initial
        self.onCommit = onCommit
        _name = State(initialValue: initial?.name ?? "")
        _command = State(initialValue: initial?.command ?? "")
        _shortcut = State(initialValue: initial?.shortcut ?? "")
    }

    /// Whether this is an edit of an existing command (vs adding a new one) — picks the title and the
    /// confirm-button verb.
    private var isEditing: Bool { initial != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(isEditing ? "Edit Command" : "Add Command")
                .font(.headline)

            Form {
                TextField("Name", text: $name)
                    .help("The button label, e.g. build")
                TextField("Command", text: $command)
                    .help("The shell command to run in the shell pane, e.g. make build")
                TextField("Shortcut (optional)", text: $shortcut)
                    .help("A keyboard shortcut to run this command, e.g. cmd+shift+b. Must include ⌘.")
            }
            .textFieldStyle(.roundedBorder)

            // Inline hint when a shortcut was typed but can't be used, so a bad value is caught here
            // (confirm stays disabled) rather than silently dropped on save or shadowing another command (#90).
            if let message = shortcutErrorMessage {
                Label(message, systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(isEditing ? "Save" : "Add") { commit() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!canCommit)
            }
        }
        .padding(20)
        .frame(width: 380)
    }

    /// A trimmed name and command, computed once so `canCommit` and `commit` agree on the values.
    private var trimmed: (name: String, command: String) {
        (name.trimmingCharacters(in: .whitespacesAndNewlines),
         command.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The trimmed shortcut string, or "" when the field is blank (no shortcut).
    private var trimmedShortcut: String {
        shortcut.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The state of the shortcut field, so `canCommit` and the inline hint agree on one classification.
    private enum ShortcutState {
        /// Blank field — the shortcut is optional, so this is fine.
        case empty
        /// A parseable, not-already-taken combo.
        case valid(CommandShortcut)
        /// Non-empty but not a valid combo, with the reason so the hint can be specific (a reserved
        /// key needs a different fix than a missing ⌘ or a typo).
        case invalid(CommandShortcut.ParseFailure)
        /// A valid combo already assigned to another command in this workspace.
        case duplicate
    }

    /// Classify `trimmedShortcut` once. A blank field is `.empty`; otherwise it must parse *and* not
    /// collide with another command's shortcut display to be `.valid`.
    private var shortcutState: ShortcutState {
        guard !trimmedShortcut.isEmpty else { return .empty }
        switch CommandShortcut.parse(trimmedShortcut) {
        case .failure(let reason):
            return .invalid(reason)
        case .success(let parsed):
            return existingShortcuts.contains(parsed.display) ? .duplicate : .valid(parsed)
        }
    }

    /// The inline hint for a shortcut that can't be used, or nil for a blank or usable one. Each
    /// invalid reason gets its own message — the old catch-all named only ⌘K, so a user typing a
    /// reserved combo like cmd+s assumed they'd mistyped (#94).
    private var shortcutErrorMessage: String? {
        switch shortcutState {
        case .empty, .valid:
            return nil
        case .invalid(.reservedKey):
            return "That shortcut is reserved by the system or app. Try another key or modifiers, e.g. cmd+shift+s."
        case .invalid(.missingCommand):
            return "A shortcut must include ⌘, e.g. cmd+shift+b."
        case .invalid(.malformed):
            return "Not a valid shortcut. Use ⌘ plus one key, e.g. cmd+shift+b."
        case .duplicate:
            return "That shortcut is already used by another command."
        }
    }

    /// Enabled only when both required fields have real content and any shortcut typed is usable — a
    /// blank name or command is never a useful button, and a bad or duplicate shortcut would either be
    /// dropped on save or shadow another command.
    private var canCommit: Bool {
        guard !trimmed.name.isEmpty, !trimmed.command.isEmpty else { return false }
        switch shortcutState {
        case .empty, .valid: return true
        case .invalid, .duplicate: return false
        }
    }

    /// Hand the trimmed command back and close. Guarded by `canCommit` so the keyboard `defaultAction`
    /// can't confirm an empty command or an invalid shortcut. A blank shortcut is stored as nil.
    private func commit() {
        guard canCommit else { return }
        onCommit(WorkspaceCommand(
            name: trimmed.name,
            command: trimmed.command,
            shortcut: trimmedShortcut.isEmpty ? nil : trimmedShortcut))
        dismiss()
    }
}
