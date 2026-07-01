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

    /// App-wide code-editor soft-wrap toggle (#68). Backed by the shared `@AppStorage` key the
    /// editors read (`EditorPreferences.wrapLinesKey`), so the toolbar control and every editor
    /// stay in sync through `UserDefaults` without threading the value down the view tree.
    @AppStorage(EditorPreferences.wrapLinesKey) private var wrapLines = EditorPreferences.wrapLinesDefault

    /// Whether the app/window is frontmost. Together with `selection` this defines the
    /// "foreground" workspace the user is actually looking at, so its "needs attention" dot can
    /// be cleared and a bell while watching it suppressed (#33).
    ///
    /// `controlActiveState` (not `scenePhase`): on macOS `scenePhase` is unreliable for plain
    /// app-deactivation (switching to another app), which is exactly the "Claude finished while
    /// I was away" case. `controlActiveState` goes `.inactive` when the app resigns active and
    /// `.key`/`.active` when it's frontmost.
    @Environment(\.controlActiveState) private var controlActiveState

    /// Caches git-repository detection so the sidebar's `GitBadge` doesn't `stat` the filesystem
    /// on the main thread every time a row re-renders. Refreshed at the explicit points below
    /// rather than read live per row (see `GitRepositoryDetector`).
    @StateObject private var gitDetector = GitRepositoryDetector()

    var body: some View {
        NavigationSplitView {
            sidebar
                .navigationTitle("Workspaces")
                .frame(minWidth: 220)
        } detail: {
            detail
                // Editor action buttons for the open workspace, in their own toolbar group (its own
                // pill) after the workspace-name title — currently just the app-wide soft-wrap toggle
                // (#68), with more to follow, so a group keeps them clustered in one pill. Attached to
                // the detail column, off the `.id(workspace.id)`-keyed `WorkspaceView`, so it keeps a
                // stable identity across workspace switches instead of being rebuilt each time; shown
                // only when a workspace is open, where the editor exists.
                //
                // `.principal` places it after the leading title — macOS has no "immediately after
                // the title" slot, and `.navigation` would land *before* it. The wrap toggle is a
                // `.button`-styled `Toggle`: a compact button that tints when active (the default
                // switch style rendered as a stray rounded pill). Its icon is the return-arrow wrap
                // glyph (`arrow.turn.down.left`) — there is no `text.wrap` SF Symbol, and an
                // unresolved name renders it blank. The `Label` text names it for VoiceOver.
                .toolbar {
                    if selection != nil {
                        ToolbarItemGroup(placement: .principal) {
                            Toggle(isOn: $wrapLines) {
                                Label("Wrap Lines", systemImage: "arrow.turn.down.left")
                            }
                            .toggleStyle(.button)
                            .help(wrapLines ? "Disable line wrapping in the editor" : "Enable line wrapping in the editor")
                        }
                    }
                }
        }
        .onAppear {
            syncSelection()
            updateForeground()
            applyIdleEvictionConfig()
            gitDetector.refresh(store.workspaces)
        }
        .onChange(of: store.workspaces) {
            syncSelection()
            gitDetector.refresh(store.workspaces)
        }
        // Tell the session manager which workspace is in the foreground so it can clear that
        // workspace's attention dot and ignore bells the user can already see (#33). Re-run
        // when the selection changes or the app moves between active and inactive.
        .onChange(of: selection) { updateForeground() }
        .onChange(of: controlActiveState) {
            updateForeground()
            // Returning to the app re-checks git status: a folder may have been `git init`-ed
            // (or `.git` removed) while the user was in another app. Skip while going inactive.
            if controlActiveState != .inactive {
                gitDetector.refresh(store.workspaces)
            }
        }
        .onChange(of: store.idleEviction) { applyIdleEvictionConfig() }
    }

    /// The foreground workspace is the selected one while the app is active; nil when the app is
    /// inactive (another app frontmost) or nothing is selected. Pushed to the session manager (#33).
    private func updateForeground() {
        let foreground = controlActiveState == .inactive ? nil : selection
        TerminalSessionManager.shared.setForeground(foreground)
    }

    /// Push the global idle-eviction policy (#17) into the session manager. Re-run when the
    /// store reloads the config (the sidebar "Reload" button republishes `idleEviction`); a
    /// nil block means the policy is disabled.
    private func applyIdleEvictionConfig() {
        TerminalSessionManager.shared.setIdleEvictionConfig(store.idleEviction ?? .disabled)
    }

    // MARK: - Sidebar

    private var sidebar: some View {
        List(selection: $selection) {
            if let loadError = store.loadError {
                loadErrorBanner(loadError)
            }
            ForEach(store.workspaces) { workspace in
                WorkspaceRow(
                    workspace: workspace,
                    isGitRepository: gitDetector.isGitRepository[workspace.id] ?? false
                )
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
    /// directory-only mode; a chosen folder becomes a workspace named after it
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
                // The workspace name as the plain titlebar title (not inside a toolbar pill). Kept on
                // the `.id`-keyed view because the title is per-workspace; setting it also overrides
                // the app-name ("Steward Dev") the titlebar falls back to with no navigation title.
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

    /// Delete the workspaces at `offsets`, first reclaiming each one's persisted state (live
    /// terminal/files sessions and split-layout keys) via `WorkspaceEvictor` — the store mutation
    /// alone would drop the row but leave that state orphaned with no UI to reach. Ids are resolved
    /// before the store mutates, while `offsets` are still valid; the per-workspace cleanup lives in
    /// the testable `WorkspaceEvictor` seam rather than inline here (#53).
    private func deleteWorkspaces(_ offsets: IndexSet) {
        for id in offsets.map({ store.workspaces[$0].id }) {
            WorkspaceEvictor.evictPersistedState(for: id)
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

/// One sidebar row: a running-status dot, the workspace name + path, and — only for git
/// repositories — a trailing git badge. Non-git folders show no trailing marker.
private struct WorkspaceRow: View {
    let workspace: Workspace

    /// Cached git-repository status passed down from `WorkspaceListView` (via
    /// `GitRepositoryDetector`) rather than recomputed here: this row re-renders on every
    /// session change, and a filesystem `stat` per render would be wasteful.
    let isGitRepository: Bool

    /// Observed so the status dot tracks `runningWorkspaceIDs` as panes start and stop. The
    /// manager is a shared singleton this row doesn't own, so `@ObservedObject` (not
    /// `@StateObject`) is correct.
    @ObservedObject private var sessions = TerminalSessionManager.shared

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(statusLabel)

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

            if isGitRepository {
                GitBadge()
            }
        }
        .padding(.vertical, 2)
    }

    /// True while this workspace has at least one running pane (#8). Distinct from "a session is
    /// cached": stopping both panes frees their processes but keeps the session, so this goes
    /// false — and the dot gray — even though the workspace is still open.
    private var isRunning: Bool {
        sessions.runningWorkspaceIDs.contains(workspace.id)
    }

    /// True when the workspace's claude pane has signaled (rang the bell) while the user was
    /// looking elsewhere — it finished a turn or needs an answer (#33). Cleared when the user
    /// returns to the workspace.
    private var needsAttention: Bool {
        sessions.attentionWorkspaceIDs.contains(workspace.id)
    }

    /// Orange when the workspace needs attention (#33) — that takes priority since it's the
    /// state the user must act on; otherwise green while a pane runs in the background, gray
    /// when stopped or never opened.
    private var statusColor: Color {
        if needsAttention { return .orange }
        return isRunning ? .green : Color.secondary.opacity(0.5)
    }

    /// VoiceOver description matching `statusColor`: attention wins, then running/stopped.
    private var statusLabel: String {
        if needsAttention { return "Needs attention" }
        return isRunning ? "Running" : "Stopped"
    }
}

/// Trailing sidebar marker shown only for git repositories: a single branch glyph, with no
/// label or capsule. Rendered `.secondary` (neutral) rather than git's brand orange
/// on purpose — orange is already the row's "needs attention" status-dot color, and reusing
/// it here would blur the two signals.
///
/// `arrow.triangle.branch` is the SF Symbol conventionally used for a git branch; there is no
/// trademarked Git logo in SF Symbols, and it keeps the badge consistent with the app's other
/// symbol-based glyphs (no bundled asset).
private struct GitBadge: View {
    var body: some View {
        Image(systemName: "arrow.triangle.branch")
            .font(.caption)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Git repository")
    }
}
