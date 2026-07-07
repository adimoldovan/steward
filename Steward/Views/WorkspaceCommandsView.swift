import AppKit
import SwiftUI

/// The custom-commands pane (#29): a compact bar of one-click command buttons with an always-present
/// trailing "+". It sits between the claude and shell terminals in the workspace's vertical split.
///
/// Clicking a command runs it in the shell pane from the workspace root (`onRun`). Managing the
/// commands — add, edit, delete — lives in the workspace settings sheet (f-105), so the "+" opens
/// that sheet via `onOpenSettings` rather than a bar-local add form. When `onOpenSettings` is nil —
/// the config is unparseable, so the store won't mutate — the "+" is disabled, mirroring the sidebar's
/// add/reorder affordances.
struct WorkspaceCommandsView: View {
    /// The commands to render as buttons, in order.
    let commands: [WorkspaceCommand]

    /// Run a command — the button's action. Supplied by `WorkspaceView`, which routes it to the
    /// shell pane's `runInWorkspaceRoot`.
    let onRun: (WorkspaceCommand) -> Void

    /// Open the workspace settings sheet, where commands are added/edited/deleted (f-105). Supplied by
    /// `WorkspaceListView` (which owns the sheet), or nil while the config is unparseable so the "+" is
    /// disabled rather than opening a sheet whose edits the store's `canMutate` guard would drop.
    let onOpenSettings: (() -> Void)?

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
                        ForEach(Array(commands.enumerated()), id: \.offset) { _, command in
                            commandButton(command)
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
    }

    /// One command button. Clicking runs the command; add/edit/delete moved to the settings sheet
    /// (f-105). A right-click context menu offers "Copy command", which puts the shell command text
    /// (not the button label) on the pasteboard so it can be pasted into a terminal or config.
    private func commandButton(_ command: WorkspaceCommand) -> some View {
        Button {
            onRun(command)
        } label: {
            Text(command.name)
                .lineLimit(1)
        }
        .help(helpText(for: command))
        .contextMenu {
            Button("Copy command") { copyCommand(command) }
        }
    }

    /// The "Copy command" context-menu action: write the command's shell text to the general
    /// pasteboard. Delegates to `writeCommand(_:to:)` so the copy mechanism can be unit-tested against
    /// a scratch pasteboard (mirroring `TerminalPaneView.copySelection`).
    private func copyCommand(_ command: WorkspaceCommand) {
        Self.writeCommand(command, to: .general)
    }

    /// Write a command's shell text to `pasteboard`, clear-then-set. Copies `command.command` (the
    /// runnable text), not `command.name` (the label) — the invariant worth locking down in a test.
    /// Static and pasteboard-injectable so tests can pass a throwaway board instead of the shared
    /// system clipboard.
    static func writeCommand(_ command: WorkspaceCommand, to pasteboard: NSPasteboard) {
        pasteboard.clearContents()
        pasteboard.setString(command.command, forType: .string)
    }

    /// The button's tooltip: the shell command it runs, plus its keyboard shortcut (#90) in parentheses
    /// when one is assigned — e.g. `make build (⇧⌘B)`.
    private func helpText(for command: WorkspaceCommand) -> String {
        guard let shortcut = command.parsedShortcut else { return command.command }
        return "\(command.command) (\(shortcut.display))"
    }

    /// The always-present trailing "+", which opens the workspace settings sheet to manage commands
    /// (f-105). Disabled while the config is unparseable (`onOpenSettings` nil) so a click can't open a
    /// sheet whose edits would be silently dropped.
    private var addButton: some View {
        Button {
            onOpenSettings?()
        } label: {
            Image(systemName: "plus")
        }
        .buttonStyle(.borderless)
        .disabled(onOpenSettings == nil)
        .help("Manage commands in workspace settings")
        .accessibilityLabel("Manage commands")
    }
}
