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
            AddCommandSheet { command in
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
        .help(command.command)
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
    /// Called with the finished command when the user confirms. The parent appends and persists it.
    let onAdd: (WorkspaceCommand) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var command = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Add Command")
                .font(.headline)

            Form {
                TextField("Name", text: $name)
                    .help("The button label, e.g. build")
                TextField("Command", text: $command)
                    .help("The shell command to run in the shell pane, e.g. make build")
            }
            .textFieldStyle(.roundedBorder)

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

    /// Enabled only when both fields have real content — a blank name or command is never a useful
    /// button.
    private var canAdd: Bool {
        !trimmed.name.isEmpty && !trimmed.command.isEmpty
    }

    /// Hand the trimmed command back and close. Guarded by `canAdd` so the keyboard `defaultAction`
    /// can't confirm an empty command.
    private func commit() {
        guard canAdd else { return }
        onAdd(WorkspaceCommand(name: trimmed.name, command: trimmed.command))
        dismiss()
    }
}
