import AppKit
import SwiftUI

/// The app's root view (PLAN.md "Architecture"): a `NavigationSplitView` whose sidebar lists
/// every workspace from the `WorkspaceStore` and whose detail shows the selected workspace's
/// `WorkspaceView` (two terminals now; file browser/viewer in M3).
///
/// Selection is held as a `Workspace.ID?` rather than a `Workspace` value: ids are stable
/// across reorder and hand-edits, so the selection survives the store replacing workspace
/// values — e.g. a `load()` after an external edit — where holding the value would silently
/// drop the selection. The detail looks the id back up in `store.workspaces`.
struct WorkspaceListView: View {
    @ObservedObject var store: WorkspaceStore

    /// The selected workspace's id. Defaults to the first workspace and is re-synced when the
    /// list changes (see `syncSelection`).
    @State private var selection: Workspace.ID?

    var body: some View {
        NavigationSplitView {
            sidebar
                .navigationTitle("Workspaces")
                .frame(minWidth: 220)
        } detail: {
            detail
        }
        .onAppear(perform: syncSelection)
        .onChange(of: store.workspaces) { syncSelection() }
    }

    // MARK: - Sidebar

    private var sidebar: some View {
        List(selection: $selection) {
            if let loadError = store.loadError {
                loadErrorBanner(loadError)
            }
            ForEach(store.workspaces) { workspace in
                WorkspaceRow(workspace: workspace)
                    .tag(workspace.id)
            }
            // Disabled (passed `nil`) while the config is unparseable: the store's mutations
            // would no-op behind `guard canMutate`, leaving the row to animate and spring
            // back. Honoring the store's documented "disable add/remove/reorder" contract.
            .onMove(perform: moveAction)
            .onDelete(perform: deleteAction)
        }
        .overlay {
            if store.workspaces.isEmpty && store.loadError == nil {
                emptyState
            }
        }
        .toolbar {
            ToolbarItem {
                Button(action: addWorkspace) {
                    Label("Add Workspace", systemImage: "plus")
                }
                // Disabled while the config is unparseable: `store.add` would no-op behind
                // `guard canMutate`, so offering the picker would silently discard the choice.
                .disabled(!store.canMutate)
                .help("Add a workspace by choosing a folder")
            }
            ToolbarItem {
                Button(action: store.load) {
                    Label("Reload", systemImage: "arrow.clockwise")
                }
                .help("Reload workspaces from \(store.configURL.path)")
            }
        }
    }

    /// Prompt for a folder and add it as a workspace (#18). Uses `NSOpenPanel` in
    /// directory-only mode; a chosen folder becomes a `.code` workspace named after it
    /// (`Workspace.forFolder`). Cancelling the panel is a no-op.
    ///
    /// Non-sandboxed app, so the bare path string is enough to reach the folder later. If
    /// the app ever adopts the App Sandbox, an NSOpenPanel grant only survives relaunch via
    /// a security-scoped bookmark — the stored path alone would lose access.
    private func addWorkspace() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Add Workspace"
        panel.message = "Choose a folder to add as a workspace."
        guard panel.runModal() == .OK, let url = panel.url else { return }

        let workspace = Workspace.forFolder(at: url)
        // Skip if this folder is already a workspace: a second row with the same name and
        // path is indistinguishable in the sidebar and would spawn its own terminal session.
        // Compare `expandedPath` so a `~/…` entry and its absolute form count as the same folder.
        guard !store.workspaces.contains(where: { $0.expandedPath == workspace.expandedPath }) else { return }
        store.add(workspace)
    }

    /// Inline banner shown when `workspaces.json` is present but unparseable. The store keeps
    /// the last-known list and refuses to overwrite the file, so the app stays usable while
    /// the user fixes it — this just makes the failure visible (PLAN.md, "Edge cases").
    private func loadErrorBanner(_ message: String) -> some View {
        Label(message, systemImage: "exclamationmark.triangle.fill")
            .font(.caption)
            .foregroundStyle(.orange)
            .listRowSeparator(.hidden)
    }

    /// First-run / no-workspaces guidance. Either use the toolbar "+" to pick a folder, or
    /// hand-edit the JSON5 config (then Reload / relaunch to pick it up).
    private var emptyState: some View {
        ContentUnavailableView {
            Label("No Workspaces", systemImage: "square.stack.3d.up.slash")
        } description: {
            Text("Click + to choose a folder, or edit \(store.configURL.path) and Reload.")
        }
    }

    // MARK: - Detail

    @ViewBuilder
    private var detail: some View {
        if let id = selection, let workspace = store.workspaces.first(where: { $0.id == id }) {
            // `.id(workspace.id)` gives each workspace its own view identity so switching
            // selection tears the old detail down and builds the new one from scratch. That
            // forces each pane's `NSViewRepresentable.makeNSView` to run again and return the
            // *new* session's cached terminal; with a stable identity SwiftUI would only call
            // the (empty) `updateNSView` and keep showing the previous workspace's terminal.
            // The old workspace's terminals stay alive in `TerminalSessionManager`, so coming
            // back re-attaches the same still-running `claude` (PLAN.md, session lifetime).
            WorkspaceView(workspace: workspace)
                .id(workspace.id)
                // Surface the open workspace in the window title bar instead of the app name.
                .navigationTitle(workspace.name)
        } else {
            ContentUnavailableView(
                "No Workspace Selected",
                systemImage: "sidebar.left",
                description: Text("Pick a workspace from the sidebar.")
            )
        }
    }

    // MARK: - Mutations

    /// Reorder/delete handlers, or `nil` while the config is unparseable so SwiftUI hides the
    /// affordance entirely (see the `List` for why). Built as closure literals (not method
    /// references in a ternary, which the type-checker can't coerce into the optional).
    private var moveAction: ((IndexSet, Int) -> Void)? {
        guard store.canMutate else { return nil }
        return { moveWorkspaces(from: $0, to: $1) }
    }

    private var deleteAction: ((IndexSet) -> Void)? {
        guard store.canMutate else { return nil }
        return { deleteWorkspaces($0) }
    }

    private func moveWorkspaces(from source: IndexSet, to destination: Int) {
        store.move(fromOffsets: source, toOffset: destination)
    }

    /// Delete the workspaces at `offsets`, first evicting any live terminal sessions so the
    /// detached `claude`/shell child processes are reclaimed — the store mutation alone would
    /// drop the row but leave the session (and its processes) orphaned in the manager with no
    /// UI to reach. Ids are resolved before the store mutates, while `offsets` are still valid.
    private func deleteWorkspaces(_ offsets: IndexSet) {
        for id in offsets.map({ store.workspaces[$0].id }) {
            TerminalSessionManager.shared.evict(id)
        }
        store.remove(atOffsets: offsets)
    }

    // MARK: - Selection

    /// Keep `selection` pointing at a workspace that still exists: default to the first on
    /// first appearance, and recover when the selected workspace is removed or the list is
    /// reloaded. Leaves a valid selection untouched (so a reorder doesn't jump the user away).
    private func syncSelection() {
        if let selection, store.workspaces.contains(where: { $0.id == selection }) {
            return
        }
        selection = store.workspaces.first?.id
    }
}

/// One sidebar row: a running-status dot, the workspace name + path, and a type badge.
private struct WorkspaceRow: View {
    let workspace: Workspace

    /// Observed so the status dot tracks `runningWorkspaceIDs` as panes start and stop. The
    /// manager is a shared singleton this row doesn't own, so `@ObservedObject` (not
    /// `@StateObject`) is correct.
    @ObservedObject private var sessions = TerminalSessionManager.shared

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(isRunning ? "Running" : "Stopped")

            VStack(alignment: .leading, spacing: 1) {
                Text(workspace.name)
                    .font(.body)
                Text(workspace.path)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 8)

            TypeBadge(type: workspace.type)
        }
        .padding(.vertical, 2)
    }

    /// True while this workspace has at least one running pane (#8). Distinct from "a session is
    /// cached": stopping both panes frees their processes but keeps the session, so this goes
    /// false — and the dot gray — even though the workspace is still open.
    private var isRunning: Bool {
        sessions.runningWorkspaceIDs.contains(workspace.id)
    }

    /// Green while a pane is running in the background, gray when stopped or never opened.
    private var statusColor: Color {
        isRunning ? .green : Color.secondary.opacity(0.5)
    }
}

/// Small capsule showing the workspace's type (PLAN.md: sidebar type badge).
private struct TypeBadge: View {
    let type: WorkspaceType

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: type.badgeSymbol)
            Text(type.badgeLabel)
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .foregroundStyle(type.badgeColor)
        .background(type.badgeColor.opacity(0.18), in: Capsule())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(type.badgeLabel) workspace")
    }
}

/// Presentation for a `WorkspaceType`'s sidebar badge. Kept on the UI side (not the model)
/// because it carries SwiftUI `Color`; the `label`/`symbol` strings are pure and unit-tested.
extension WorkspaceType {
    /// Short uppercase badge text.
    var badgeLabel: String {
        switch self {
        case .code: return "CODE"
        case .vault: return "VAULT"
        case .docs: return "DOCS"
        case .misc: return "MISC"
        }
    }

    /// SF Symbol shown alongside the badge label.
    var badgeSymbol: String {
        switch self {
        case .code: return "chevron.left.forwardslash.chevron.right"
        case .vault: return "book.closed"
        case .docs: return "doc.text"
        case .misc: return "square.grid.2x2"
        }
    }

    /// Accent color for the badge.
    var badgeColor: Color {
        switch self {
        case .code: return .blue
        case .vault: return .purple
        case .docs: return .teal
        case .misc: return .gray
        }
    }
}
