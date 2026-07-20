import SwiftUI

/// The workspace-management actions the menu bar drives (card-#109), published by the focused
/// `WorkspaceListView` and read by `WorkspaceMenuCommands`. These used to be sidebar-toolbar buttons;
/// only the active-only filter stayed in the toolbar. They live on a `@FocusedValue` because the
/// menu bar is defined at the `App`/`Scene` level and can't reach the view's local state directly —
/// the archive sheet (`showingArchive`) and the Add-Workspace `NSOpenPanel` are both view-owned, and
/// `canAdd` mirrors the sidebar's `store.canMutate` gate so the menu item disables in lockstep.
///
/// Carried as closures (not an `ObservableObject`) and republished on each render: cheap for three
/// buttons, and it keeps the actions bound to whichever window is currently key.
struct WorkspaceMenuActions {
    /// Whether "Add Workspace" is enabled — false while the config is unparseable, matching the ＋
    /// button's old `.disabled(!store.canMutate)` (a `store.add` would no-op behind the store's guard,
    /// so offering the folder picker would silently discard the choice).
    var canAdd: Bool
    /// Prompt for a folder and add it as a workspace (the old ＋ button).
    var addWorkspace: () -> Void
    /// Open the archived-worktrees sheet (the old archivebox button).
    var showArchived: () -> Void
    /// Reload workspaces from the config file (the old ⟳ button).
    var reload: () -> Void
    /// Open the selected workspace's settings sheet (card-#164), or nil to disable the menu item —
    /// nothing selected, or the config is unparseable (matching the row's right-click gate). A
    /// worktree selection resolves to its parent repo.
    var openSettings: (() -> Void)?
    /// Create a worktree for the selected workspace the way its sidebar "+" does (card-#164), or nil
    /// to disable the menu item under the same conditions as `openSettings`.
    var newWorktree: (() -> Void)?
    /// Move the sidebar selection one row through the rendered list, wrapping (f-160), keyed by
    /// direction. A missing entry disables that menu item — there's nowhere to go (no rows, or a
    /// single row already selected).
    var selectWorkspace: [WorkspaceSidebarNavigation.Direction: () -> Void]
}

private struct WorkspaceMenuActionsKey: FocusedValueKey {
    typealias Value = WorkspaceMenuActions
}

extension FocusedValues {
    /// The key-window workspace list's menu actions, or nil when no workspace window is focused —
    /// in which case the menu items disable rather than firing into a dead closure.
    var workspaceMenuActions: WorkspaceMenuActions? {
        get { self[WorkspaceMenuActionsKey.self] }
        set { self[WorkspaceMenuActionsKey.self] = newValue }
    }
}

/// The menu-bar home for the workspace actions moved off the sidebar toolbar (card-#109). Add
/// Workspace, New Worktree…, Workspace Settings… (the last two acting on the selected workspace,
/// card-#164), and Reload Workspaces slot into the standard **File** menu (after its New/Open group);
/// Show Archived Worktrees and Previous/Next Workspace slot into the standard **View** menu (by the
/// sidebar group). Every item disables when no workspace window is focused.
///
/// The management items carry no key equivalents: this is a terminal-heavy app, and a menu shortcut
/// is captured app-wide before the focused terminal program ever sees it — not worth spending on
/// actions reachable from the sidebar. That's a rule about *those* actions, not an app-wide ban: the
/// pane-focus ⌘1/⌘2/⌘3 (f-159), the ⌘K palette, and the editor's ⌘S deliberately *want* to be
/// captured ahead of the terminal. They're carried by hidden window-scoped buttons (`WorkspaceView`,
/// `FileViewerView`) rather than menu items, so they stay tied to the focused workspace window.
///
/// Previous/Next Workspace (f-160) are the exception here — the sidebar had *no* keyboard route at
/// all (its type-select is swallowed, card-#100), so app-wide capture is the point. They're safe to
/// take: a terminal program never receives a ⌘ key, so ⌃⌘[ / ⌃⌘] can't shadow anything claude or the
/// shell would have seen, and being real menu items is what makes them discoverable.
///
/// Named `…MenuCommands` (not `WorkspaceCommands`) to stay distinct from the unrelated
/// `WorkspaceCommandsView` / `WorkspaceCommand` model — those are the user's shell-command button
/// bar, not menu-bar commands.
struct WorkspaceMenuCommands: Commands {
    @FocusedValue(\.workspaceMenuActions) private var actions

    var body: some Commands {
        CommandGroup(after: .newItem) {
            Button("Add Workspace") { actions?.addWorkspace() }
                .disabled(actions?.canAdd != true)
            // Workspace-scoped counterparts of the sidebar's right-click "Workspace Settings…" and
            // hover "+" (card-#164), acting on the selected workspace. Each disables when its closure
            // is nil — no selection, or the config is unparseable.
            Button("New Worktree…") { actions?.newWorktree?() }
                .disabled(actions?.newWorktree == nil)
            Button("Workspace Settings…") { actions?.openSettings?() }
                .disabled(actions?.openSettings == nil)
            Button("Reload Workspaces") { actions?.reload() }
                .disabled(actions == nil)
            Divider()
            // Restart Steward (card-#115). App-global, not workspace-scoped, so it never disables —
            // it routes through the normal quit path, keeping the unsaved-edits guard (#47) in force.
            // No key equivalent, for the same reason the items above have none.
            Button("Restart Steward") { AppRelauncher.requestRestart() }
        }
        CommandGroup(after: .sidebar) {
            Button("Show Archived Worktrees") { actions?.showArchived() }
                .disabled(actions == nil)
            Divider()
            // Keyboard workspace switching (f-160), both wrapping. Titles and keys come from
            // `WorkspaceSidebarNavigation.Direction`, the one table `CommandShortcut` also reserves
            // against. Default (`.automatic`) shortcut localization, unlike the pane-focus ⌘1/⌘2/⌘3:
            // these are punctuation, which sits somewhere different on every layout, so following the
            // user's layout is what keeps them typeable at all.
            ForEach(WorkspaceSidebarNavigation.Direction.allCases, id: \.self) { direction in
                let select = actions?.selectWorkspace[direction]
                Button(direction.menuTitle) { select?() }
                    .keyboardShortcut(KeyEquivalent(direction.key), modifiers: direction.modifiers)
                    .disabled(select == nil)
            }
        }
    }
}
