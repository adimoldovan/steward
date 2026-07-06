import SwiftUI

/// The custom-commands pane (#29): a compact bar of one-click command buttons with an always-present
/// trailing "+". It sits between the claude and shell terminals in the workspace's vertical split.
///
/// Clicking a command runs it in the shell pane from the workspace root (`onRun`). The "+" opens a
/// sheet to add a command; right-clicking a button offers to delete it. Both edits go through
/// `onUpdateCommands`, which the owner (`WorkspaceListView`, via `WorkspaceView`) uses to rewrite the
/// workspace's stored `commands` and persist. When `onUpdateCommands` is nil — the config is
/// unparseable, so the store won't mutate — the "+" is disabled and delete is hidden, mirroring the
/// sidebar's add/reorder affordances.
struct WorkspaceCommandsView: View {
    /// The commands to render as buttons, in order.
    let commands: [WorkspaceCommand]

    /// Run a command — the button's action. Supplied by `WorkspaceView`, which routes it to the
    /// shell pane's `runInWorkspaceRoot`.
    let onRun: (WorkspaceCommand) -> Void

    /// Persist a new command list (after an add or delete), or nil while the config is unparseable so
    /// edits are disabled rather than silently dropped by the store's `canMutate` guard.
    let onUpdateCommands: (([WorkspaceCommand]) -> Void)?

    /// Whether the add sheet is open.
    @State private var isAdding = false

    var body: some View {
        HStack(spacing: 8) {
            // The buttons scroll horizontally when they outgrow the pane, so the trailing "+" stays
            // reachable no matter how many commands there are.
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if commands.isEmpty {
                        Text("No commands — add one with +")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(Array(commands.enumerated()), id: \.offset) { index, command in
                            commandButton(command, at: index)
                        }
                    }
                }
                .padding(.vertical, 6)
            }

            addButton
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(.bar)
        .sheet(isPresented: $isAdding) {
            AddCommandSheet(existingShortcuts: existingShortcutDisplays) { command in
                onUpdateCommands?(commands + [command])
            }
        }
    }

    /// One command button. Right-click offers deletion (only while edits are enabled) — a small,
    /// non-destructive convenience so a mistyped command needn't be removed by hand-editing the JSON.
    private func commandButton(_ command: WorkspaceCommand, at index: Int) -> some View {
        Button {
            onRun(command)
        } label: {
            Text(command.name)
                .lineLimit(1)
        }
        .help(helpText(for: command))
        .contextMenu {
            if let onUpdateCommands {
                Button("Delete", role: .destructive) {
                    var remaining = commands
                    remaining.remove(at: index)
                    onUpdateCommands(remaining)
                }
            }
        }
    }

    /// The display strings of shortcuts already assigned to this workspace's commands (#90), so the add
    /// sheet can reject a duplicate that would render identically but only fire one command. Keyed by
    /// the canonical `display` so `cmd+b` and `CMD+B` count as the same shortcut.
    private var existingShortcutDisplays: Set<String> {
        Set(commands.compactMap { $0.parsedShortcut?.display })
    }

    /// The button's tooltip: the shell command it runs, plus its keyboard shortcut (#90) in parentheses
    /// when one is assigned — e.g. `make build (⇧⌘B)`.
    private func helpText(for command: WorkspaceCommand) -> String {
        guard let shortcut = command.parsedShortcut else { return command.command }
        return "\(command.command) (\(shortcut.display))"
    }

    /// The always-present trailing "+", disabled while the config is unparseable (`onUpdateCommands`
    /// nil) so a click can't silently no-op.
    private var addButton: some View {
        Button {
            isAdding = true
        } label: {
            Image(systemName: "plus")
        }
        .buttonStyle(.borderless)
        .disabled(onUpdateCommands == nil)
        .help("Add a custom command")
        .accessibilityLabel("Add command")
    }
}

/// The "+" sheet (#29): name and command fields plus Cancel / Add. Add is enabled only once both
/// fields have non-whitespace content, and the values are trimmed before being handed back so a
/// stray space can't produce a blank-labelled button or a no-op command.
private struct AddCommandSheet: View {
    /// The display strings of shortcuts already taken by other commands in this workspace (#90), used
    /// to reject a duplicate that would render identically but only ever fire one command.
    let existingShortcuts: Set<String>

    /// Called with the finished command when the user confirms. The parent appends and persists it.
    let onAdd: (WorkspaceCommand) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var command = ""
    @State private var shortcut = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Add Command")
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
            // (Add stays disabled) rather than silently dropped on save or shadowing another command (#90).
            if let message = shortcutErrorMessage {
                Label(message, systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Add") { commit() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!canAdd)
            }
        }
        .padding(20)
        .frame(width: 380)
    }

    /// A trimmed name and command, computed once so `canAdd` and `commit` agree on the values.
    private var trimmed: (name: String, command: String) {
        (name.trimmingCharacters(in: .whitespacesAndNewlines),
         command.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The trimmed shortcut string, or "" when the field is blank (no shortcut).
    private var trimmedShortcut: String {
        shortcut.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The state of the shortcut field, so `canAdd` and the inline hint agree on one classification.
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
    /// collide with an existing command's shortcut display to be `.valid`.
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
            return "That key is reserved by the system or app. Add another modifier, e.g. cmd+shift+s."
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
    private var canAdd: Bool {
        guard !trimmed.name.isEmpty, !trimmed.command.isEmpty else { return false }
        switch shortcutState {
        case .empty, .valid: return true
        case .invalid, .duplicate: return false
        }
    }

    /// Hand the trimmed command back and close. Guarded by `canAdd` so the keyboard `defaultAction`
    /// can't confirm an empty command or an invalid shortcut. A blank shortcut is stored as nil.
    private func commit() {
        guard canAdd else { return }
        onAdd(WorkspaceCommand(
            name: trimmed.name,
            command: trimmed.command,
            shortcut: trimmedShortcut.isEmpty ? nil : trimmedShortcut))
        dismiss()
    }
}
