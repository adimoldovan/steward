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

    /// Owns the worktree mutation flows — creation, rename, the dirty-archive state machine, permanent
    /// delete, and the weekly purge — with their in-flight spinner-gate sets and the `worktreeErrors`
    /// alert queue (f-186). Extracted from this view so all of it is unit-testable; the view keeps
    /// selection, sheets, and the alert/rename UI and observes the coordinator's `@Published` state.
    /// Created with `store` in `init` (a `@StateObject` initialized from an init param) and its
    /// view-state callbacks wired in `onAppear`, matching `autoPull`'s `onDidPull`.
    @StateObject private var worktrees: WorktreeCoordinator

    /// The coordinator captures `store` once here via `StateObject(wrappedValue:)`, whose autoclosure
    /// runs only on this view's first construction — so it would bind a *stale* store if `store` were
    /// ever swapped. It isn't: `store` is the app-lifetime `@StateObject` singleton (`StewardApp`), whose
    /// identity never changes, so the one-time capture always matches the observed `store`.
    init(store: WorkspaceStore) {
        self.store = store
        _worktrees = StateObject(wrappedValue: WorktreeCoordinator(store: store))
    }

    /// The selected workspace's id. Defaults to the first workspace and is re-synced when the
    /// list changes (see `syncSelection`).
    @State private var selection: Workspace.ID?

    /// Whether the sidebar is filtered to only *active* workspaces (f-102): those with a running pane
    /// or a pending "needs attention" bell, plus any top-level workspace one of whose worktrees is
    /// active, plus the current selection (so the workspace being viewed is never hidden — see
    /// `sidebarItems`). Session-only (`@State`, not persisted): the restore (f-257) brings the active set
    /// back one workspace per second, so a remembered "active-only" would open onto a near-empty sidebar
    /// that fills in as they spawn — every launch starts showing all.
    /// Toggled from the sidebar toolbar's filter button.
    @State private var showActiveOnly = false

    /// Observed so the active-only filter (f-102) re-evaluates live as panes start/stop and bells fire —
    /// `sidebarItems` reads this manager's `runningWorkspaceIDs`/`attentionWorkspaceIDs`. The rows already
    /// observe it for their status color; the list observes it too so filtered rows appear and disappear
    /// as their activity changes. A shared singleton this view doesn't own, so `@ObservedObject`.
    @ObservedObject private var sessions = TerminalSessionManager.shared

    /// App-wide code-editor soft-wrap toggle (#68). Backed by the shared `@AppStorage` key the
    /// editors read (`EditorPreferences.wrapLinesKey`), so the toolbar control and every editor
    /// stay in sync through `UserDefaults` without threading the value down the view tree.
    @AppStorage(EditorPreferences.wrapLinesKey) private var wrapLines = EditorPreferences.wrapLinesDefault

    /// App-wide toggle hiding the workspace's left column (file tree + changed files). Shared with
    /// `WorkspaceView`, which is what actually collapses the pane, through the one `@AppStorage` key.
    @AppStorage(LayoutPreferences.leftColumnCollapsedKey) private var leftColumnCollapsed = false

    /// Whether the app/window is frontmost. Together with `selection` this defines the
    /// "foreground" workspace the user is actually looking at, so its "needs attention" state can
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

    /// Caches each worktree's live branch name (#72) so a worktree row can label itself by its current
    /// branch — read from git, since a rename leaves the directory name behind — without a
    /// `git symbolic-ref` per render. Refreshed at the same points as `gitDetector`, plus after a
    /// rename completes and whenever `branchWatcher` sees a `.git` branch-ref change.
    @StateObject private var branchDetector = WorktreeBranchDetector()

    /// Caches each worktree's open PR (f-116) so a worktree row can show a `#NNN <title>` line without
    /// shelling out to `gh` per render. Refreshed at the same coarse points as the branch labels — the
    /// list loading/changing, the app returning to the foreground, and after a real branch change — but
    /// never on the noisy `.git` watcher (a `gh` call is network-heavy) and never on a timer. Matched by
    /// branch, so it's fed `branchDetector.branchByID`.
    @StateObject private var pullRequestDetector = WorktreePullRequestDetector(
        freshnessThreshold: StewardSettings.current.worktreeScanFreshnessSeconds)

    /// Polls the GitHub Actions CI status of each worktree whose branch has an *open* PR (f-118) so its
    /// row can show a green/yellow/red dot leading the PR line. Unlike the PR detector this one runs
    /// a timer (CI changes during a run); it's fed the branch map and the PR map so it only polls open-PR
    /// worktrees, and it's paused while the app is inactive.
    @StateObject private var ciStatusDetector = WorktreeCIStatusDetector(
        baseTick: StewardSettings.current.ciPollBaseTickSeconds,
        settledSweepEveryTicks: StewardSettings.current.ciSettledSweepEveryTicks,
        freshnessThreshold: StewardSettings.current.worktreeScanFreshnessSeconds)

    /// Watches each top-level repo's `.git` so a branch renamed/switched in a terminal *inside the
    /// app* refreshes the sidebar labels — the lifecycle refresh points above miss it because the
    /// app never leaves the foreground and the change never touches the working tree. Its
    /// `changeCount` drives `branchDetector.refresh` below.
    @StateObject private var branchWatcher = WorktreeBranchWatcher()

    /// Fast-forward-pulls a workspace's branch from origin when it becomes active (f-103). Driven from
    /// the same `onAppear`/selection/foreground hooks that refresh git status; it throttles and runs the
    /// pull off-main itself, so calling `activate` on every tick is cheap.
    @StateObject private var autoPull = AutoPullCoordinator(
        minInterval: StewardSettings.current.autoPullMinIntervalSeconds)

    /// The sidebar groups that are folded shut (f-249), stored newline-separated in `UserDefaults` so a
    /// collapsed group stays collapsed across launches (like a folder in a file browser). A set of *names*
    /// rather than the expanded ones, so a group created later starts open, and a name that stops existing
    /// simply never matches. Group names are single-line (the naming sheet strips newlines), so the
    /// separator can't be part of one. Read through `collapsedGroups`.
    @AppStorage("sidebar.collapsedGroups") private var collapsedGroupsRaw = ""

    /// The workspace whose "New Group…" naming sheet (f-249) is open, or nil when closed. Set from a
    /// row's Group submenu; drives a `.sheet(item:)` so it survives the row re-rendering underneath it.
    @State private var newGroupWorkspace: Workspace?

    /// The worktree whose branch the rename sheet is editing (#72), or nil when the sheet is closed.
    /// Drives the `.sheet(item:)` presentation; `RenameBranchSheet` owns the field's live text itself.
    @State private var renamingWorktree: Workspace?

    /// Ids of worktrees whose "Check PR State" re-poll is in flight (f-184) so the row shows a spinner —
    /// otherwise the manual recheck is fire-and-forget with no visible effect when nothing changed.
    @State private var recheckingPullRequestIDs: Set<Workspace.ID> = []

    /// Whether the archive modal (#89) is open. Opened from the sidebar toolbar's archivebox button;
    /// lists every archived worktree with unarchive / permanent-delete actions.
    @State private var showingArchive = false

    /// The workspace whose per-workspace settings sheet (#94) is open, or nil when closed. Opened from a
    /// top-level workspace row's right-click "Workspace Settings…" menu; drives a `.sheet(item:)` so it
    /// survives the row re-rendering underneath it.
    @State private var settingsWorkspace: Workspace?

    /// The top-level repo whose "New Worktree" sheet (f-104) is open, or nil when closed. Set by the
    /// row's "+" button; drives a `.sheet(item:)` so it survives the row re-rendering underneath it.
    @State private var newWorktreeParent: Workspace?

    /// Message for the external-app bridges' failure alert (#12) — e.g. the `code` CLI or iTerm2 not
    /// being installed. Nil when there's nothing to show. A single value (not a list like the
    /// worktree errors): these are one-shot toolbar clicks, not concurrent background operations.
    @State private var externalAppError: String?

    /// Whether a global default layout has been saved (#77), gating the "reset layout to default"
    /// toolbar button. Mirrored into `@State` because it's backed by `UserDefaults` (which SwiftUI
    /// doesn't observe): seeded when this view's storage is created, refreshed in `.onAppear` (so a
    /// second window picks up a default saved elsewhere), and flipped true the moment a default is saved.
    @State private var hasLayoutDefault = WorkspaceLayoutStore.hasDefault()

    /// A short-lived confirmation shown over the detail after a fire-and-forget toolbar action (f-184) —
    /// e.g. "Save Layout as Default", which otherwise gives no sign it worked or why it didn't.
    /// `transientFeedbackToken` lets a newer message cancel an older message's auto-dismiss timer.
    @State private var transientFeedback: String?
    @State private var transientFeedbackToken = 0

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
                // the title" slot, and `.navigation` would land *before* it. The wrap control's icon is
                // the return-arrow wrap glyph (`arrow.turn.down.left`) — there is no `text.wrap` SF
                // Symbol, and an unresolved name renders it blank. The `Label` text names it for
                // VoiceOver. (See the wrap `Button` below for why it's a plain icon button, not a
                // `.button`-styled `Toggle` — #101.)
                // One centered (`.principal`) pill for the open workspace: the command palette (#87),
                // then the editor soft-wrap toggle button (#68), then the external-app bridges (#12) —
                // jump the workspace folder out to VS Code, Finder, or a fresh external iTerm2 — and the
                // layout defaults (#77), each cluster set off by a divider. Gated on the *resolved* workspace
                // (not just `selection != nil`) so the whole group appears and disappears as one; a
                // selected-but-unresolved id shows nothing rather than a half-populated pill.
                .toolbar {
                    if let workspace = selectedWorkspace {
                        // A single centered item holding an `HStack` (not a `ToolbarItemGroup`) so the
                        // separator renders as a *vertical* pipe: `Divider()` takes the orientation of
                        // its container, and a horizontal `HStack` gives it the vertical rule we want —
                        // a group lays each child out independently and renders the divider horizontal.
                        ToolbarItem(placement: .principal) {
                            HStack(spacing: 8) {
                                // The command palette (#87), leading the centered toolbar group and set
                                // off by a divider so it reads as its own cluster. It shares this
                                // `.principal` item rather than getting its own `ToolbarItem` because
                                // `.principal` is the one detail placement that renders here (`.navigation`
                                // and a second `.toolbar` on the `.id`-keyed `WorkspaceView` both drop
                                // silently). It reaches the workspace's shell and file tabs through the
                                // shared session managers. The `.labelStyle(.iconOnly)` below doesn't
                                // touch its raw `Image`+`Text` search box (that modifier only restyles
                                // `Label`s), so the placeholder text stays visible.
                                CommandPaletteView(
                                    commands: workspace.commandList,
                                    root: rootURL(of: workspace),
                                    onRun: { runInShell($0, for: workspace) },
                                    onOpenFile: { openAndPinFile($0, for: workspace) }
                                )

                                Divider().frame(height: 16)

                                // Hide/show the left column — the file tree and changed-files pane.
                                // On a narrow screen that column is the one nobody needs while typing
                                // in the terminal, and it's the only column with a fixed job, so it
                                // gets the toggle rather than a general pane-hiding scheme. Same plain
                                // icon `Button` idiom as the soft-wrap toggle below, accent tint and all.
                                Button {
                                    leftColumnCollapsed.toggle()
                                } label: {
                                    Label("File Browser", systemImage: "sidebar.left")
                                }
                                .foregroundStyle(leftColumnCollapsed ? Color.primary : Color.accentColor)
                                .accessibilityAddTraits(leftColumnCollapsed ? [] : .isSelected)
                                .help(leftColumnCollapsed ? "Show the file browser and changes" : "Hide the file browser and changes")

                                Divider().frame(height: 16)

                                // Soft-wrap toggle (#68). A plain icon `Button` — matching the
                                // external-app bridges beside it — rather than a `.toggleStyle(.button)`
                                // Toggle, whose on-state draws an accent-filled prominent capsule that
                                // balloons past the toolbar's height and dwarfs the sibling icons (#101).
                                // Active state instead reads as an accent *tint* on the glyph, staying
                                // the same size as the rest of the row. `.isSelected` keeps the on/off
                                // state that the Toggle used to convey to VoiceOver.
                                Button {
                                    wrapLines.toggle()
                                } label: {
                                    Label("Wrap Lines", systemImage: "arrow.turn.down.left")
                                }
                                .foregroundStyle(wrapLines ? Color.accentColor : Color.primary)
                                .accessibilityAddTraits(wrapLines ? .isSelected : [])
                                .help(wrapLines ? "Disable line wrapping in the editor" : "Enable line wrapping in the editor")

                                Divider().frame(height: 16)

                                Button {
                                    openInVSCode(workspace)
                                } label: {
                                    Label("Open in VS Code", systemImage: "chevron.left.forwardslash.chevron.right")
                                }
                                .help("Open this workspace folder in VS Code")

                                Button {
                                    ExternalApps.revealInFinder(rootURL(of: workspace))
                                } label: {
                                    Label("Reveal in Finder", systemImage: "folder")
                                }
                                .help("Reveal this workspace folder in Finder")

                                Button {
                                    openInITerm(workspace)
                                } label: {
                                    Label("Open in iTerm2", systemImage: "terminal")
                                }
                                .help("Open this workspace folder in a new external iTerm2 window")

                                Divider().frame(height: 16)

                                // Layout defaults (#77): capture this workspace's pane arrangement as
                                // the global default (also inherited by new workspaces), or reset this
                                // workspace back to it. Reset is disabled until a default exists.
                                Button {
                                    saveLayoutAsDefault(workspace)
                                } label: {
                                    Label("Save Layout as Default", systemImage: "square.and.arrow.down")
                                }
                                .help("Save this workspace's pane layout as the default for all workspaces")

                                Button {
                                    WorkspaceLayoutStore.applyDefault(to: workspace.id)
                                } label: {
                                    Label("Reset Layout to Default", systemImage: "arrow.counterclockwise")
                                }
                                .disabled(!hasLayoutDefault)
                                .help("Reset this workspace's pane layout to the saved default")
                            }
                            .labelStyle(.iconOnly)
                            // Flat icon buttons (#101): the default toolbar button style draws a
                            // prominent glass hover/press capsule per button under macOS Tahoe, which
                            // balloons on hover and clashes with the flat row. `.plain` keeps them flat
                            // and monochrome, so the only tinted glyph is the active wrap toggle. The
                            // palette sets its own `.plain` internally, so it's unaffected.
                            .buttonStyle(.plain)
                            // Breathing room inside the OS toolbar capsule so neither the search box's
                            // border (leading) nor the last icon (trailing) butts against its edge (#101).
                            .padding(.horizontal, 10)
                        }
                    }
                }
        }
        // Surface external-app bridge failures (#12) — e.g. the `code` CLI or iTerm2 not installed.
        .alert(
            "Couldn't Open External App",
            isPresented: $externalAppError.isPresent()
        ) {
            Button("OK", role: .cancel) { externalAppError = nil }
        } message: {
            Text(externalAppError ?? "")
        }
        .onAppear {
            // Wire the coordinator's callbacks to this view's selection and detectors (f-186) — set here,
            // not at init, since they touch view-owned `@State`/`@StateObject`s, matching `autoPull` below.
            worktrees.onSelect = { selection = $0 }
            worktrees.onBranchRenamed = { branchDetector.refresh(store.workspaces) }
            syncSelection()
            updateForeground()
            pruneCollapsedGroups()
            applyIdleEvictionConfig()
            restoreActiveWorkspaces()
            worktrees.purgeExpiredArchives()
            gitDetector.refresh(store.workspaces)
            branchDetector.refresh(store.workspaces)
            pullRequestDetector.refresh(store.workspaces, branches: branchDetector.branchByID)
            // Match CI polling to the current foreground state and pick up any already-known open PRs
            // (a second window/relaunch); the PR-map hook covers the first-load case once PRs land.
            ciStatusDetector.setActive(controlActiveState != .inactive)
            ciStatusDetector.refresh(
                store.workspaces,
                pullRequests: pullRequestDetector.pullRequestByID)
            branchWatcher.sync(watchedRepoGitDirs)
            // A successful auto-pull moves HEAD; nudge the branch labels/badges without waiting for the
            // `.git` watcher to tick. Set here (not at init) so it captures the current detector.
            autoPull.onDidPull = { branchDetector.refresh(store.workspaces) }
            if controlActiveState != .inactive { autoPull.activate(selectedWorkspace) }
            // Re-read on appear so a second window (or a relaunch) picks up a default saved elsewhere:
            // the value lives in shared UserDefaults, which SwiftUI doesn't observe. It only ever goes
            // false→true in practice, so a refresh on appear is enough to close the multi-window gap.
            hasLayoutDefault = WorkspaceLayoutStore.hasDefault()
        }
        .onChange(of: store.workspaces) {
            syncSelection()
            pruneDetectors()
            pruneCollapsedGroups()
            gitDetector.refresh(store.workspaces)
            branchDetector.refresh(store.workspaces)
            // No PR *refresh* here (the prune above is not one): `branchDetector.branchByID` hasn't
            // updated yet (its read is async), and any worktree the store added/removed lands in that map,
            // so the branch-map hook below re-matches PRs once — without spawning a network `gh` call on
            // every reorder/edit.
            branchWatcher.sync(watchedRepoGitDirs)
        }
        // A branch renamed/switched in a terminal bumps the `.git` watcher's token; reread the
        // worktree branch labels so the sidebar catches up without the user tabbing away and back.
        .onChange(of: branchWatcher.changeCount) {
            branchDetector.refresh(store.workspaces)
        }
        // Once branches land (or a branch actually changes) rematch PRs to worktrees (f-116): the PR
        // detector keys off the branch map, so it refreshes when that map changes — not on the raw
        // `.git` watcher, which fires far more often than a network `gh` call should.
        .onChange(of: branchDetector.branchByID) {
            pullRequestDetector.refresh(store.workspaces, branches: branchDetector.branchByID)
        }
        // Once the open-PR set is known (or changes), (re)poll CI for those worktrees (f-118). Keyed off
        // the PR map — not the branch map — because CI status is scoped to worktrees that have an open PR,
        // and the PR map already folds in any branch change (the PR detector refreshes on branchByID).
        .onChange(of: pullRequestDetector.pullRequestByID) {
            ciStatusDetector.refresh(
                store.workspaces,
                pullRequests: pullRequestDetector.pullRequestByID)
        }
        // When a poll reports that I've approved a worktree's PR (f-198), clear any manual work-status pinned
        // to it: my sign-off supersedes the "waiting on…" reminder, so the approved glyph replaces it on the
        // model, not just visually. Keyed off the poll map so it fires as soon as approval detection lands.
        .onChange(of: ciStatusDetector.pollByID) { clearWorkStatusForApprovedWorktrees() }
        // Tell the session manager which workspace is in the foreground so it can clear that
        // workspace's attention state and ignore bells the user can already see (#33). Re-run
        // when the selection changes or the app moves between active and inactive.
        .onChange(of: selection) {
            updateForeground()
            // Selecting a workspace makes it active — auto-pull it (f-103), but only while the app is
            // frontmost, matching the "foreground workspace" notion `updateForeground` computes.
            if controlActiveState != .inactive { autoPull.activate(selectedWorkspace) }
        }
        .onChange(of: controlActiveState) {
            updateForeground()
            // Pause the CI poll timer while inactive so a backgrounded app runs no periodic `gh` reads
            // (f-118); resume on return, where `setActive(true)` also reads once immediately in case a run
            // finished while away.
            ciStatusDetector.setActive(controlActiveState != .inactive)
            // Returning to the app re-checks git status: a folder may have been `git init`-ed
            // (or `.git` removed) while the user was in another app. Skip while going inactive.
            if controlActiveState != .inactive {
                worktrees.purgeExpiredArchives()
                gitDetector.refresh(store.workspaces)
                branchDetector.refresh(store.workspaces)
                // Catch a PR opened, merged, or closed while the user was in another app (f-116, f-119),
                // even when the branch is unchanged — the branch-map hook alone wouldn't fire then.
                pullRequestDetector.refresh(store.workspaces, branches: branchDetector.branchByID)
                autoPull.activate(selectedWorkspace)
            }
        }
        .onChange(of: store.idleEviction) { applyIdleEvictionConfig() }
        // Remember the active set as it changes (f-257) rather than only at quit: a crash or a force-quit
        // would otherwise lose it, and the writes are one small array per pane start/stop.
        .onChange(of: sessions.runningWorkspaceIDs) {
            // Suppressed while a restore is walking its list: this rewrites the *whole* remembered set
            // from what is running right now, so mid-restore it would leave a strict prefix on disk and
            // a quit three seconds into a ten-workspace restore would come back with three. The restore
            // writes once itself when it finishes.
            guard !ActiveWorkspaceRestore.isRestoring else { return }
            ActiveWorkspaceRestore.save(
                sessions.runningWorkspaceIDs, to: ActiveWorkspaceRestore.defaultDefaults)
        }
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

    /// Re-spawn the sessions of the workspaces that were active when the app last ran (f-257), so the
    /// user comes back to the ones they were working in instead of hunting for them in the sidebar.
    ///
    /// Spawned one at a time with a gap between: each session starts a `claude` and a login shell, and
    /// a dozen of those at once would stall the launch. Nothing here touches the selection — a restored
    /// workspace runs in the background exactly as one left behind by a workspace switch does, which is
    /// what makes it reachable through the active-only filter.
    ///
    /// Under test — unit or UI — `defaultDefaults` is nil, so this claims the process's one restore and
    /// then walks an empty list: a test run must not launch the real workspaces' shells (the same reason
    /// `WorkspaceView` skips its own spawn).
    private func restoreActiveWorkspaces() {
        guard ActiveWorkspaceRestore.beginRestore() else { return }
        let ids = ActiveWorkspaceRestore.restorableIDs(
            from: ActiveWorkspaceRestore.defaultDefaults, in: store.workspaces)
        // Hold the two stores the loop needs directly, rather than the view they hang off — whose window
        // it is allowed to outlive (below).
        let store = store
        let sessions = sessions
        // Unstructured on purpose: the sessions it spawns are process-wide and outlive any view, so the
        // loop must survive the window closing under it — the same lifetime the manager already gives a
        // session started from a workspace the user then navigates away from.
        Task {
            await ActiveWorkspaceRestore.restore(ids: ids, workspaces: { store.workspaces }) {
                _ = sessions.session(for: $0)
            }
            ActiveWorkspaceRestore.endRestore()
            // Everything that happened while the loop ran was suppressed, so without this write the file
            // still holds the *previous* run's set: a workspace sent to idle during the restore, or one
            // whose spawn failed, would be restored again next launch.
            ActiveWorkspaceRestore.record(
                running: sessions.runningWorkspaceIDs,
                opened: sessions.openWorkspaceIDs,
                to: ActiveWorkspaceRestore.defaultDefaults)
        }
    }

    // MARK: - Sidebar rows

    /// The flat, ordered list the sidebar renders: each top-level workspace immediately followed by
    /// its worktrees. Rebuilt from the store on each access; cheap for the handful of workspaces this
    /// app holds.
    ///
    /// Runs through `ActiveWorkspaceFilter` so the "active only" toggle (f-102) and the unfiltered
    /// default share one code path: off passes an always-true predicate (every root, all worktrees);
    /// on passes `active = running ∪ needs-attention`, keeping a root whose worktree is active and, under
    /// it, only the active worktrees. `onMove`/`onDelete` offsets index this exact array — the handlers
    /// recompute it — so filtering the rendered list and the handler list from one property keeps them
    /// in lockstep (reordering is separately disabled while filtered; see `moveAction`).
    ///
    /// The current `selection` counts as active while filtering so the workspace the user is looking at
    /// never drops out from under them: toggling the filter on with an inactive workspace selected keeps
    /// its row (so `List` can't null the selection and collapse the detail), and clicking an
    /// attention-only workspace — whose selection *clears* its attention — keeps its row instead of
    /// vanishing under the click.
    private var sidebarItems: [SidebarItem] {
        let isActive: (Workspace.ID) -> Bool
        if showActiveOnly {
            let active = sessions.runningWorkspaceIDs.union(sessions.attentionWorkspaceIDs)
            isActive = { active.contains($0) || $0 == selection }
        } else {
            isActive = { _ in true }
        }
        let entries = ActiveWorkspaceFilter.visible(
            roots: store.rootWorkspaces,
            worktrees: { store.worktrees(of: $0) },
            isActive: isActive
        )
        // `uniquingKeysWith` rather than `uniqueKeysWithValues`, which *traps* on a duplicate key: this
        // runs in `body`, and duplicate ids are rejected at load rather than being impossible, so a path
        // that ever let one through should glitch a row, not crash the app.
        let worktreesByRoot = Dictionary(
            entries.map { ($0.root.id, $0.worktrees) }, uniquingKeysWith: { first, _ in first })
        func rows(under root: Workspace) -> [SidebarItem] {
            [.workspace(root)] + (worktreesByRoot[root.id] ?? []).map(SidebarItem.worktree)
        }
        // Grouping runs on the *filtered* roots so a group's header counts only what's on screen, and a
        // group left with no visible member disappears with its rows rather than heading an empty block.
        return WorkspaceGrouping.sections(roots: entries.map(\.root)).flatMap { section in
            guard let name = section.name, let firstRoot = section.roots.first else {
                return section.roots.flatMap(rows(under:))
            }
            let memberIDs = section.roots.flatMap {
                [$0.id] + (worktreesByRoot[$0.id] ?? []).map(\.id)
            }
            let header = SidebarItem.group(
                name: name,
                count: section.roots.count,
                needsAttention: memberIDs.contains(where: sessions.attentionWorkspaceIDs.contains),
                firstRootID: firstRoot.id)
            // A collapsed group folds its workspaces *and* their worktrees away — except the row holding
            // the current selection, which stays for the same reason the active-only filter keeps it: a
            // `List` whose selected row disappears can null the selection binding, collapsing the detail
            // out from under the user, and the workspace-stepping shortcuts (f-160) would lose their
            // place in the list.
            guard !collapsedGroups.contains(name) else {
                return [header] + section.roots.filter(holdsSelection(worktreesByRoot)).flatMap(rows(under:))
            }
            return [header] + section.roots.flatMap(rows(under:))
        }
    }

    /// Whether the current selection is `root` itself or one of the worktrees drawn under it — the row a
    /// collapsed group keeps visible (see `sidebarItems`).
    private func holdsSelection(
        _ worktreesByRoot: [Workspace.ID: [Workspace]]
    ) -> (Workspace) -> Bool {
        { root in
            root.id == selection || (worktreesByRoot[root.id] ?? []).contains { $0.id == selection }
        }
    }

    /// The names of the groups currently folded shut (f-249), decoded from the stored string and dropped
    /// to the groups that still exist — so a stale name can never fold a row shut. `pruneCollapsedGroups`
    /// writes the same filtering back, so it's forgotten rather than only filtered.
    private var collapsedGroups: Set<String> {
        WorkspaceGrouping.collapsedNames(
            stored: collapsedGroupsRaw, existing: WorkspaceGrouping.names(roots: store.rootWorkspaces))
    }

    /// Write the pruned set back, so a group that stopped existing is *forgotten* rather than merely
    /// filtered out on read — otherwise the name comes back the moment a new group takes it, folding the
    /// workspace just filed into it out of sight. Run whenever the workspace list changes (which is when
    /// a group can lose its last member) and on appear, for a set left stale by an earlier build or a
    /// hand-edited config. A no-op when nothing was dropped, so it doesn't write on every list change.
    private func pruneCollapsedGroups() {
        let pruned = collapsedGroups.sorted().joined(separator: "\n")
        if pruned != collapsedGroupsRaw { collapsedGroupsRaw = pruned }
    }

    /// Fold `name` open or shut and persist, animating the rows in and out like the changed-files pane's
    /// sections (#112).
    private func toggleGroup(_ name: String) {
        withAnimation(.snappy(duration: 0.15)) {
            collapsedGroupsRaw = WorkspaceGrouping.togglingCollapse(
                of: name, stored: collapsedGroupsRaw,
                existing: WorkspaceGrouping.names(roots: store.rootWorkspaces))
        }
    }

    /// The rows a selection can land on — every row but the group headers (f-249). Backs the keyboard
    /// workspace-stepping (f-160), which would otherwise step onto a header that can't be selected and
    /// leave the detail showing the previous workspace.
    private var selectableRowIDs: [Workspace.ID] {
        sidebarItems.filter { !$0.isGroupHeader }.map(\.id)
    }

    @ViewBuilder
    private func sidebarRow(for item: SidebarItem) -> some View {
        switch item {
        case .group(let name, let count, let needsAttention, _):
            WorkspaceGroupRow(
                name: name,
                count: count,
                needsAttention: needsAttention,
                isExpanded: !collapsedGroups.contains(name),
                onToggle: { toggleGroup(name) }
            )
        case .workspace(let workspace):
            let isRepo = isGitRepository(workspace)
            WorkspaceRow(
                workspace: workspace,
                isGitRepository: isRepo,
                // The "+" adds a worktree to any top-level workspace while the config is mutable
                // (otherwise `addWorktree` would no-op behind `canMutate`). A plain click opens the New
                // Worktree sheet (f-104) — for a *non-git* workspace too (f-252), so its worktree can be
                // named and seeded from the same sources. ⇧-click skips the sheet and quick-creates with
                // a generator-suggested name (f-122): a branched worktree for a repo, a "plain" one
                // (f-189) — a parallel session sharing the folder, no branch — for a non-git workspace.
                onAddWorktree: store.canMutate && canAddWorktree(workspace)
                    ? { shiftHeld in
                        if !shiftHeld {
                            addWorktree(for: workspace)
                        } else if workspace.isGitRepository {
                            worktrees.createBlankWorktree(
                                named: suggestedWorktreeName(for: workspace), for: workspace)
                        } else {
                            worktrees.quickCreatePlainWorktree(for: workspace)
                        }
                    } : nil,
                isCreatingWorktree: worktrees.creatingWorktreeParentIDs.contains(workspace.id),
                // Right-click "Open on GitHub" (f-248) — offered on any git repo, since whether the
                // origin is a GitHub remote is only known after resolving it, which happens on click.
                onOpenOnGitHub: isRepo ? { openOnGitHub(workspace) } : nil,
                // Right-click "Workspace Settings…" (#94), or nil (no menu) while the config is
                // unparseable — `setWorkspaceSettings` would no-op behind `canMutate`, so offering the sheet
                // would silently discard the change.
                onOpenSettings: store.canMutate ? { settingsWorkspace = workspace } : nil,
                // Right-click "Remove from Steward…" (f-247): the same confirmed, disk-preserving delete
                // the Delete key runs through `.onDelete` — which the sidebar never surfaced, so in
                // practice a hand-edit of `workspaces.json` was the only way to drop one. Nil (item
                // omitted) while the config is unparseable, like the settings item above; the row itself
                // disables it while a worktree creation is in flight.
                onRemove: store.canMutate ? { deleteRoots([workspace]) } : nil,
                autoPullStatus: autoPull.statusByID[workspace.id],
                // The "Group" submenu (f-249): the groups that already exist, plus assigning this
                // workspace to one (or to none). Nil — submenu omitted — while the config is
                // unparseable, like the settings and remove items above. "New Group…" opens the naming
                // sheet, whose Create routes back through `store.setGroup`.
                groupNames: WorkspaceGrouping.names(roots: store.rootWorkspaces),
                onSetGroup: store.canMutate
                    ? { store.setGroup($0, for: workspace.id) } : nil,
                onNewGroup: { newGroupWorkspace = workspace }
            )
            // A member of a group sits slightly in from the ungrouped rows, so the block a header opens
            // is visible all the way to where it ends (f-249) — which is what decides whether a drop
            // joins the group. Smaller than the worktree indent, which stays at 16 and so still reads as
            // nested under its parent here.
            .padding(.leading, workspace.resolvedGroup == nil ? 0 : 8)
        case .worktree(let worktree):
            let branch = branchDetector.branchByID[worktree.id]
            // Prefer the polled snapshot for the PR line/badge and the CI dot when present (it carries the
            // fresher state — a merge/close caught under the poll), falling back to the unpolled discovered
            // PR before the first poll lands.
            let poll = ciStatusDetector.pollByID[worktree.id]
            WorktreeRow(
                worktree: worktree,
                branch: branch,
                pullRequest: poll?.pullRequest ?? pullRequestDetector.pullRequestByID[worktree.id],
                ciStatus: poll?.ciStatus,
                // Right-click "Open on GitHub" (f-248): a git-backed worktree resolves the same origin as
                // its parent. A plain worktree (f-189) shares a non-git folder, so it has none — nil.
                onOpenOnGitHub: worktree.isGitBackedWorktree ? { openOnGitHub(worktree) } : nil,
                // "Check PR State" manual override: re-discover the PR number/state and re-poll its actions
                // on demand. Needs the branch to discover the PR, so nil (menu item hidden) until it's read.
                onRecheckPullRequest: branch != nil ? { recheckPullRequest(worktree) } : nil,
                isRecheckingPullRequest: recheckingPullRequestIDs.contains(worktree.id),
                // The row archives (#89) rather than deleting: a soft, recoverable, app-only move to the
                // archive modal. Permanent `git worktree remove` happens only from that modal or the
                // 1-week auto-purge. Nil (button disabled) while the config is unparseable.
                onArchive: store.canMutate ? { worktrees.archiveWorktree(worktree) } : nil,
                isArchiving: worktrees.archivingWorktreeIDs.contains(worktree.id),
                // Rename edits the branch ref, so it needs a mutable config and a resolvable branch to
                // rename from — nil (hiding the menu item) while the config is unparseable or the
                // branch hasn't been read yet (or is detached, where there's no branch to move).
                onRename: store.canMutate && branch != nil ? { beginRename(worktree) } : nil,
                isRenaming: worktrees.renamingBranchIDs.contains(worktree.id),
                autoPullStatus: autoPull.statusByID[worktree.id],
                // Manual work-status (f-199): set/cleared straight on the model. Nil (submenu hidden) while
                // the config is unparseable, matching the other mutating menu items.
                onSetWorkStatus: store.canMutate
                    ? { store.setWorkStatus($0, for: worktree.id) } : nil,
                // The PR's approval (f-198, f-236), from the same poll as the CI dot/badge — drives the
                // approved glyph that replaces the manual status glyph.
                approval: poll?.approval,
                // My login on this worktree's GitHub host, so the row can drop the PR author when the PR
                // is my own (f-237). Nil until the host's `gh api user` lands (primed by the CI detector's
                // refresh for every host with a PR-carrying worktree), which withholds the author meanwhile.
                viewerLogin: ciStatusDetector.viewerLoginByHost[.init(worktree)]
            )
        }
    }

    // MARK: - Sidebar

    /// The sidebar column, wrapped so a *programmatic* selection change scrolls its row into view.
    /// `List` doesn't do that on its own, and ⌃⌘[ / ⌃⌘] (f-160) can step onto — or wrap around to —
    /// a row that's scrolled off, which would otherwise move an invisible highlight while the detail
    /// changed under the user. A click-driven selection lands on a row already in view, so the scroll
    /// is a no-op there — bar a half-clipped row, which it pulls fully into sight.
    private var sidebar: some View {
        ScrollViewReader { proxy in
            sidebarList
                // Only for a row that's actually rendered — an id that resolves to nothing on screen (an
                // archived worktree, a hand-edit that dropped the workspace) has nothing to scroll to.
                .onChange(of: selection) {
                    guard let selection, sidebarItems.contains(where: { $0.id == selection }) else {
                        return
                    }
                    proxy.scrollTo(selection)
                }
        }
    }

    /// The sidebar's `List` itself, split out only so `sidebar` can wrap it in the `ScrollViewReader`
    /// above without re-indenting this whole chain.
    private var sidebarList: some View {
        List(selection: $selection) {
            if let loadError = store.loadError {
                errorBanner(loadError, systemImage: "exclamationmark.triangle.fill")
            }
            if let saveError = store.saveError {
                // Its own symbol: both banners can be up at once, and "can't read the file" and
                // "can't write the file" call for opposite fixes, so they mustn't read as one
                // duplicated warning.
                errorBanner(saveError, systemImage: "externaldrive.badge.exclamationmark")
            }
            // A single flat row per item — top-level workspaces each immediately followed by their
            // git worktrees as indented sub-rows (#55). One row per `ForEach` element (never a
            // nested `ForEach`) is what keeps `onMove`/`onDelete` well-defined: their offsets index
            // this exact `sidebarItems` array, and the handlers translate them (worktrees aren't
            // reorderable; deleting a worktree row archives it instead, #89).
            ForEach(sidebarItems) { item in
                sidebarRow(for: item)
                    .tag(item.id)
                    // Only workspace rows reorder (`SidebarDrop` rejects the rest anyway) — without this
                    // a worktree or a group header still picks up under the cursor and springs back,
                    // advertising a drag that can't happen.
                    .moveDisabled(item.isWorktree || item.isGroupHeader)
                    // A group header stands for its group, not a workspace: selecting it would leave the
                    // detail with a synthetic id to resolve, i.e. blank. Applied to the row the `List`
                    // sees, rather than inside the header view, so it doesn't rest on the trait
                    // propagating out through a custom `View`.
                    .selectionDisabled(item.isGroupHeader)
            }
            // Disabled (passed `nil`) while the config is unparseable: the store's mutations
            // would no-op behind `guard canMutate`, leaving the row to animate and spring
            // back. Honoring the store's documented "disable add/remove/reorder" contract.
            .onMove(perform: moveAction)
            .onDelete(perform: deleteAction)
        }
        // Kill the List's built-in type-select (#100): with no terminal/editor focused, a bare
        // letter or number key would otherwise jump the selection to a workspace whose name starts
        // with it. Swallow exactly those keys; ⌘/⌃ shortcuts and navigation keys fall through.
        .onKeyPress(phases: .down) { keyPress in
            SidebarTypeSelect.shouldSwallow(characters: keyPress.characters, modifiers: keyPress.modifiers)
                ? .handled : .ignored
        }
        .overlay {
            // Both states stay out of the way of a banner that explains the sidebar better than they
            // would. The empty state also yields to a save error (card-#166) — removing the last
            // workspace and failing to write lands on exactly that combination, and "add a workspace"
            // is bad advice while writes are failing. `noActiveState` still shows in that case: the
            // list under it isn't empty, so the filter really is why nothing is visible.
            if store.workspaces.isEmpty {
                if store.loadError == nil, store.saveError == nil {
                    emptyState
                }
            } else if store.loadError == nil, showActiveOnly, sidebarItems.isEmpty {
                // The filter is on but nothing is active (f-102): show why the sidebar is blank rather
                // than an empty list, and point at the toggle. Distinct from the no-workspaces state.
                noActiveState
            }
        }
        // Surface worktree add/remove failures (e.g. git refusing to remove a dirty worktree #55).
        // Messages accumulate so two operations failing close together don't clobber each other.
        .alert(
            "Worktree Error",
            isPresented: Binding(
                get: { !worktrees.worktreeErrors.isEmpty },
                set: { if !$0 { worktrees.worktreeErrors = [] } }
            )
        ) {
            // An alert's message is `NSAlert.informativeText`, which isn't selectable — and some of
            // these messages exist to hand over a command to run (the remote bridge's `ln -s`, f-244,
            // and git's own `git worktree remove` line). Unconditional rather than sniffing the text
            // for something command-shaped.
            Button("Copy") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(worktreeErrorText, forType: .string)
            }
            Button("OK", role: .cancel) { worktrees.worktreeErrors = [] }
        } message: {
            Text(worktreeErrorText)
        }
        // Rename a worktree's branch (#72), promoted from a text-field alert to a sheet (f-182) so the
        // name is validated inline — a malformed or already-taken name is caught at the disabled Rename
        // button rather than as a deferred "Worktree Error" alert. The target is held in `renamingWorktree`.
        .sheet(item: $renamingWorktree) { worktree in
            RenameBranchSheet(
                currentBranch: branchDetector.branchByID[worktree.id] ?? worktree.name,
                usedNames: usedBranchNames(excluding: worktree),
                onRename: { worktrees.renameBranch(worktree, to: $0) }
            )
        }
        // Only the active-only filter stays in the sidebar toolbar (card-#109); Add Workspace,
        // Archived Worktrees, and Reload moved to the menu bar (see `WorkspaceMenuCommands`), driven
        // through the `.focusedSceneValue` published below.
        .toolbar {
            ToolbarItem {
                // Toggle the active-only sidebar filter (f-102). A filled funnel + accent tint while on,
                // an empty funnel while off, so the state reads at a glance. `.isSelected` conveys the
                // on/off state to VoiceOver.
                Button {
                    showActiveOnly.toggle()
                } label: {
                    Label(
                        "Show Only Active Workspaces",
                        systemImage: showActiveOnly ? "line.3.horizontal.decrease.circle.fill"
                            : "line.3.horizontal.decrease.circle")
                }
                .foregroundStyle(showActiveOnly ? Color.accentColor : Color.primary)
                .accessibilityAddTraits(showActiveOnly ? .isSelected : [])
                .help(showActiveOnly
                    ? "Showing only active workspaces — click to show all"
                    : "Show only active workspaces (running or needing attention)")
            }
        }
        // Publish the workspace-management actions to the menu bar (card-#109). `canAdd` mirrors the
        // old ＋ button's `store.canMutate` gate; the archive action opens the same sheet the toolbar
        // button did. Scene-scoped so the key window's actions back the menu regardless of which
        // subview holds keyboard focus.
        .focusedSceneValue(\.workspaceMenuActions, menuActions)
        // The archive modal (#89): every archived worktree with unarchive / permanent-delete actions.
        .sheet(isPresented: $showingArchive) {
            ArchivedWorktreesView(
                store: store,
                deletingIDs: worktrees.removingWorktreeIDs,
                onDelete: { worktrees.permanentlyDeleteWorktree($0, force: false) }
            )
        }
        // The per-workspace settings sheet (#94, #95): the issues/PR toggles, issue source, Fizzy board
        // id, gh-command override, and the custom commands (f-105) for the right-clicked workspace (or
        // the workspace whose commands "+" was clicked). Edits are committed together on Done: the
        // settings fields through `store.setWorkspaceSettings` and the commands through `store.setCommands`
        // — two focused writes that the store publishes, so the detail's panes react immediately.
        .sheet(item: $settingsWorkspace) { workspace in
            WorkspaceSettingsView(workspace: workspace) { settings, commands in
                let remoteChanged = store.setWorkspaceSettings(settings, for: workspace.id)
                // Only rewrite commands when they actually changed, so a settings-only Done doesn't
                // trigger a second file write and detail re-publish for an untouched command list.
                if commands != workspace.commandList {
                    store.setCommands(commands, for: workspace.id)
                }
                // A changed remote command needs the session rebuilt, since the prefix is baked in at
                // init, and only the *selected* workspace is ever looked up again — this sheet is
                // routinely opened for another one (a right-clicked row, or the File menu, which
                // resolves a selected worktree up to its parent). So evict every id the store reports,
                // rather than leaving any to `session(for:)`: an unselected workspace would otherwise
                // keep its Mac-side claude and shell running for as long as the app is up. Evicting the
                // selected one is safe — its resolved command changed, so the detail view's `.task`
                // re-keys, spawns the replacement, and remounts the panes onto it.
                for id in remoteChanged { TerminalSessionManager.shared.evict(id) }
                // The discovered PR and its CI dot came from the *old* machine's GitHub account
                // (f-243), so drop them for every id that switched rather than letting the freshness
                // window show another account's PR number on the row. The CI poller re-scopes off the
                // published `pullRequestByID`, so pruning the one map settles both.
                if !remoteChanged.isEmpty {
                    let changed = Set(remoteChanged)
                    pullRequestDetector.prune(
                        keeping: WorktreePullRequestDetector.liveWorktreeIDs(store.workspaces)
                            .subtracting(changed))
                    // Re-discover straight away, under the new prefix. Nothing else would: a prefix edit
                    // moves no branch, so the `branchByID` hook that normally drives discovery never
                    // fires, and the rows would sit blank until the next foreground return. It also
                    // supersedes a batch still in flight from the old machine — `prune` ticks the
                    // generational clock only when it actually drops something, so a worktree whose PR
                    // hadn't landed yet would otherwise take the old account's result and mark it fresh.
                    pullRequestDetector.refresh(store.workspaces, branches: branchDetector.branchByID)
                }
            }
        }
        // The New Worktree sheet (f-104): pick a source — blank, a worktree already on disk, an issue
        // (the workspace's configured GitHub/Fizzy source), a pull request, or a prompt file — for the
        // "+"-clicked workspace. On
        // Create the chosen `NewWorktreeSource` is dispatched to the matching handler (the same issue/PR/
        // blank paths the context menus already use, plus the prompt path).
        //
        // A non-git workspace gets the same sheet (f-252), minus the tabs that need a repo — pull
        // requests, and GitHub issues (a Fizzy board or Linear is repo-independent, so those stay) — and
        // its Create makes a named plain worktree (f-189) instead.
        .sheet(item: $newWorktreeParent) { parent in
            NewWorktreeSheet(
                parentName: parent.name,
                parentPath: parent.expandedPath,
                suggestedName: suggestedWorktreeName(for: parent),
                // A live `.git` stat, not the cached detector (which reads as non-git until its first
                // off-main refresh lands): a sheet built from that window would offer a real repo the
                // plain wording, no PR tab, and names validated against no branch — while Create, which
                // stats for itself, went and made a branch.
                isPlainWorktree: !parent.isGitRepository,
                issueSource: issueSource(for: parent),
                // GitHub issues are discovered from the repo's remote, so without one the tab could only
                // ever show `gh`'s failure — the same reason the PR tab goes. A Fizzy board is configured
                // per workspace and needs no repo, so it stays. (The workspace's own issues pane hides on
                // any non-git workspace, #84, Fizzy included — a blunter rule than this one.) Composed
                // here rather than inside the sheet, which sees the source only as presentation.
                showsIssues: parent.showsIssues
                    && (parent.isGitRepository || parent.resolvedIssueSource == .fizzy),
                showsPullRequests: parent.showsPullRequests,
                fetchPullRequests: {
                    await GitHubPullRequestsReader.read(
                        workspaceRoot: URL(fileURLWithPath: parent.expandedPath, isDirectory: true),
                        filter: parent.resolvedPullRequestsFilter,
                        gh: parent.resolvedGhCommand,
                        remote: parent.resolvedRemoteCommand)
                },
                // Server-side PR search (f-196): unlike the default list, it ignores the workspace filter
                // so a PR by any author can be found and checked out.
                searchPullRequests: { query in
                    await GitHubPullRequestsReader.search(
                        query: query,
                        workspaceRoot: URL(fileURLWithPath: parent.expandedPath, isDirectory: true),
                        gh: parent.resolvedGhCommand,
                        remote: parent.resolvedRemoteCommand)
                },
                loadUsedNames: { await usedWorktreeNames(for: parent) },
                loadExistingWorktrees: { await unaddedWorktrees(of: parent) },
                // Linear worktree source (f-117): the personal API key lives in the Keychain (global, not
                // per-workspace), and a looked-up issue resolves to a source-agnostic `Issue`, so Create
                // flows through the same `createWorktree(from:)` → `.issue` path as GitHub/Fizzy.
                linearKeyStatus: { LinearKeychain.status },
                saveLinearKey: { LinearKeychain.save($0) },
                fetchLinearIssue: { identifier in
                    switch LinearKeychain.read() {
                    case .key(let apiKey):
                        return await LinearIssueReader.read(identifier: identifier, apiKey: apiKey)
                    case .notConfigured:
                        return .unavailable("No Linear API key set.")
                    case .denied:
                        return .unavailable("macOS denied access to the stored Linear key.")
                    }
                },
                onCreate: { source, folder in
                    worktrees.createWorktree(from: source, folder: folder, for: parent)
                }
            )
        }
        // The "New Group…" sheet (f-249): names a new sidebar group and moves the workspace it was
        // opened from into it. Creating a group *is* assigning one — there's no group object to store —
        // so Create writes straight through the same `setGroup` the submenu's existing names use.
        .sheet(item: $newGroupWorkspace) { workspace in
            NewGroupSheet(workspaceName: workspace.name) { name in
                store.setGroup(name, for: workspace.id)
            }
        }
        // Confirm before archiving a *dirty* worktree (#89): archiving keeps it on disk now, but the
        // 1-week auto-purge force-removes it, discarding the uncommitted work — so warn first. Hosted
        // on its own zero-size background layer, matching the rename alert, to avoid two
        // `.alert(isPresented:)` on one view suppressing each other.
        .background {
            Color.clear
                .alert(
                    "Archive worktree with uncommitted changes?",
                    // Driven by a single optional with an idempotent dismissal: SwiftUI writes `false`
                    // through this binding on a button tap *and* the button clears `confirmingDirtyArchive`
                    // — both set it to nil, so the duplication is harmless (unlike a `removeFirst()`).
                    // Escape maps to the `.cancel` button, which advances the queue too.
                    isPresented: Binding(
                        get: { worktrees.confirmingDirtyArchive != nil },
                        set: { if !$0 { worktrees.advanceDirtyArchiveQueue() } }
                    ),
                    presenting: worktrees.confirmingDirtyArchive
                ) { worktree in
                    Button("Cancel", role: .cancel) { worktrees.advanceDirtyArchiveQueue() }
                    Button("Archive", role: .destructive) {
                        worktrees.commitArchive(worktree)
                        worktrees.advanceDirtyArchiveQueue()
                    }
                } message: { worktree in
                    Text(
                        "\"\(worktree.name)\" has uncommitted changes. It stays on disk while archived, "
                        + "but archived worktrees are permanently deleted after 1 week — discarding "
                        + "those changes. Commit first if you want to keep them.\n\n"
                        + "Archiving also discards its terminal history. The pane layout, open files, "
                        + "and the Claude conversation come back on unarchive.")
                }
        }
    }

    /// Prompt for a folder and add it as a workspace (#18). Uses `NSOpenPanel` in
    /// directory-only mode; a chosen folder becomes a workspace named after it
    /// (`Workspace.forFolder`). Picking a folder that's already added selects its existing row
    /// instead (f-169). Cancelling the panel is a no-op.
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
        // Don't add this folder twice: a second row with the same name and path is indistinguishable
        // in the sidebar and would spawn its own terminal session. Select the row it's already on
        // instead of closing the panel with nothing visibly happening (f-169), unarchiving the match
        // first so an archived (#89) one is back in the sidebar to select.
        if let existing = store.workspace(atExpandedPath: workspace.expandedPath) {
            store.unarchive(id: existing.id)
            selection = existing.id
            return
        }
        store.add(workspace)
    }

    /// Inline banner for a `workspaces.json` load or save failure (card-#166).
    ///
    /// A load failure means the file is present but unparseable: the store keeps the last-known
    /// list and refuses to overwrite it, so the app stays usable while the user fixes it (PLAN.md,
    /// "Edge cases"). A save failure means memory and disk have diverged — adds, reorders and
    /// settings edits would silently vanish on the next launch — so it needs to be just as visible.
    private func errorBanner(_ message: String, systemImage: String) -> some View {
        Label(message, systemImage: systemImage)
            .font(.caption)
            .foregroundStyle(.orange)
            // The message embeds a full path, which doesn't fit a narrow sidebar — cap the row and
            // keep the whole text reachable from the tooltip.
            .lineLimit(3)
            .help(message)
            .listRowSeparator(.hidden)
            .selectionDisabled()
    }

    /// First-run / no-workspaces guidance. Either use File ▸ Add Workspace to pick a folder, or
    /// hand-edit the JSON5 config (then File ▸ Reload Workspaces / relaunch to pick it up) — both
    /// moved to the menu bar in card-#109.
    private var emptyState: some View {
        ContentUnavailableView {
            Label("No Workspaces", systemImage: "square.stack.3d.up.slash")
        } description: {
            Text("Choose File ▸ Add Workspace to pick a folder, or edit \(store.configURL.path) and reload it from the File menu.")
        }
    }

    /// Shown when the active-only filter (f-102) is on but no workspace is currently active, so the
    /// sidebar would otherwise be blank. Names the filter as the reason and points back at the toolbar
    /// toggle rather than leaving the user staring at an empty list.
    private var noActiveState: some View {
        ContentUnavailableView {
            Label("No Active Workspaces", systemImage: "line.3.horizontal.decrease.circle")
        } description: {
            Text("No workspace is running or needs attention. Turn off the filter to show all.")
        } actions: {
            // The overlay named the fix but didn't offer it (f-184); this turns off the active-only
            // filter directly so the user doesn't have to hunt for the toolbar toggle.
            Button("Show All Workspaces") { showActiveOnly = false }
        }
    }

    // MARK: - Detail

    /// The currently selected workspace, or nil when nothing is selected (or the selected id no longer
    /// resolves). Shared by `detail` and the external-app toolbar bridges (#12). An archived worktree
    /// (#89) is treated as unresolved: it has no sidebar row, so the detail must not keep displaying it
    /// (which would also re-request and respawn the session `commitArchive` just evicted).
    private var selectedWorkspace: Workspace? {
        guard let selection else { return nil }
        return store.workspaces.first { $0.id == selection && !$0.isArchived }
    }

    /// The selected sidebar item resolved to its top-level workspace (card-#164): the selection itself
    /// when it's a top-level workspace, or the parent repo when a worktree row is selected. Nil when
    /// nothing is selected or the parent has gone missing. The File menu's "Workspace Settings…" and
    /// "New Worktree…" act on this — worktree rows offer neither of their own, and a worktree "belongs
    /// to" its workspace, so both operate on the repo even when a worktree row holds the selection.
    private var selectedTopLevelWorkspace: Workspace? {
        guard let selected = selectedWorkspace else { return nil }
        guard let parentID = selected.parentID else { return selected }
        return store.workspaces.first { $0.id == parentID && !$0.isArchived }
    }

    /// Create a worktree for `workspace` the way a plain (no-modifier) click on its sidebar "+" does:
    /// open the New Worktree sheet (f-104), which a non-git workspace gets too (f-252) — its Create
    /// makes a shared "plain" worktree (f-189) under the chosen name. The row's "+" and the File menu's
    /// "New Worktree…" both route through here.
    private func addWorktree(for workspace: Workspace) {
        // A live `.git` stat, not the cached flag, for the one case that can't proceed: a remote
        // workspace has no plain-worktree fallback (f-244), so a "+" drawn for a repo that isn't one any
        // more (the VM stopped, the bridge went unreadable, the repo was re-cloned) would open a sheet
        // whose every source needs git. Say so rather than letting the click go nowhere useful.
        guard workspace.isGitRepository || !workspace.isRemote else {
            worktrees.worktreeErrors.append(WorktreeCoordinator.noRepositoryMessage(for: workspace))
            return
        }
        newWorktreeParent = workspace
    }

    /// The queued worktree failures as one block of text — what the alert shows and what its Copy
    /// button puts on the pasteboard, so the two can't drift.
    private var worktreeErrorText: String {
        worktrees.worktreeErrors.joined(separator: "\n\n")
    }

    /// Whether `workspace` can host a new worktree — the gate behind the row's "+" and the File menu's
    /// "New Worktree…", so both answer the question the same way.
    ///
    /// A remote workspace can host a *git* worktree (f-244): `git worktree add` is purely local, and the
    /// paths it records reach into the VM through the bridge symlink `WorktreeCoordinator` checks before
    /// creating one. It can't host a *plain* worktree (f-189), which shares its parent's folder and
    /// relies on Claude session pinning — dropped behind a remote prefix, so the two panes would
    /// cross-load each other's conversation. Reads the cached detection (safe from `body`), so a remote
    /// repo's "+" appears once the first off-main refresh lands rather than at the first render; the
    /// dispatch behind it re-stats live and `quickCreatePlainWorktree` re-checks `isRemote`, so no
    /// disagreement between the two can produce a plain worktree of a remote workspace.
    private func canAddWorktree(_ workspace: Workspace) -> Bool {
        !workspace.isRemote || isGitRepository(workspace)
    }

    /// The workspace-management actions published to the menu bar (card-#109, card-#164). "Workspace
    /// Settings…" / "New Worktree…" act on the selected workspace (a worktree resolves to its parent
    /// repo), and are nil — item disabled — when nothing is selected or the config is unparseable, the
    /// same `canMutate` gate the sidebar row's affordances use. Resolved once here so a single render
    /// evaluates `selectedTopLevelWorkspace` one time.
    private var menuActions: WorkspaceMenuActions {
        let target = store.canMutate ? selectedTopLevelWorkspace : nil
        // Step over the rendered row order (so ⌃⌘[ / ⌃⌘] follow what's on screen, filter and collapsed
        // groups and all), resolved once here rather than per item — `sidebarItems` rebuilds the list on
        // each access.
        let rowIDs = selectableRowIDs
        return WorkspaceMenuActions(
            canAdd: store.canMutate,
            addWorkspace: addWorkspace,
            showArchived: { showingArchive = true },
            reload: store.load,
            openSettings: target.map { workspace in { settingsWorkspace = workspace } },
            // Gated exactly like the sidebar "+" — built from the selection rather than `repoParent`,
            // so without this the item would stay enabled where the row offers nothing.
            newWorktree: target.flatMap { workspace in
                canAddWorktree(workspace) ? { addWorktree(for: workspace) } : nil
            },
            selectWorkspace: WorkspaceSidebarNavigation.Direction.allCases.reduce(into: [:]) {
                actions, direction in
                actions[direction] = selectAction(moving: direction, through: rowIDs)
            }
        )
    }

    /// The closure that moves `selection` one row in `direction` (f-160), or nil — disabling the menu
    /// item — when there's no row to move to.
    ///
    /// The gate is decided from the rows as rendered, but the closure resolves the destination again
    /// when it fires, reading `selection` (a `@State`, so live even through this render's captured
    /// `self`) and the rows as they are then. Otherwise a shortcut held down would step off a
    /// destination baked in at the last render — and repeat presses arrive faster than the focused
    /// value is republished.
    private func selectAction(
        moving direction: WorkspaceSidebarNavigation.Direction,
        through rowIDs: [Workspace.ID]
    ) -> (() -> Void)? {
        // Also off while a modal is up. A *menu* key equivalent fires straight through one (unlike the
        // window-scoped ⌘1/⌘2/⌘3 buttons, which a key sheet never forwards to), so without this ⌃⌘]
        // would swap the sidebar selection and the whole detail column behind the open sheet or alert.
        guard !isPresentingModal else { return nil }
        guard WorkspaceSidebarNavigation.neighbor(
            of: selection, in: rowIDs, moving: direction
        ) != nil else { return nil }
        return {
            // Re-checked at fire time like the destination, and for a sharper reason: an alert can be
            // raised by an async git completion rather than a user action, so the menu item can still
            // be stale-enabled the moment one goes up.
            guard !isPresentingModal else { return }
            if let next = WorkspaceSidebarNavigation.neighbor(
                of: selection, in: selectableRowIDs, moving: direction
            ) {
                selection = next
            }
        }
    }

    /// Whether any of the sidebar's own modals is up — its five sheets (archive, settings, New
    /// Worktree, New Group, rename) *and* its alerts. Alerts count: a macOS SwiftUI `.alert` is a
    /// window-modal sheet, not a modal run loop, so the main menu stays live and a key equivalent fires
    /// straight through one. Each of these names or acts on a particular workspace, so the workspace-stepping
    /// shortcuts stand down while one is open rather than swapping the view out from behind it.
    private var isPresentingModal: Bool {
        showingArchive || settingsWorkspace != nil || newWorktreeParent != nil
            || newGroupWorkspace != nil || renamingWorktree != nil || externalAppError != nil
            || !worktrees.worktreeErrors.isEmpty || worktrees.confirmingDirtyArchive != nil
    }

    /// A workspace's root as a file URL, with any leading `~` expanded — the form the external-app
    /// bridges (#12) hand to Finder / the launch commands.
    private func rootURL(of workspace: Workspace) -> URL {
        URL(fileURLWithPath: workspace.expandedPath, isDirectory: true)
    }

    /// Open the workspace folder in VS Code (#12), surfacing any launch failure (e.g. the `code` CLI
    /// missing) in the alert. Fire-and-forget from the main actor; the `await` resumes here so setting
    /// `externalAppError` stays on the main actor.
    private func openInVSCode(_ workspace: Workspace) {
        let url = rootURL(of: workspace)
        Task { externalAppError = await ExternalApps.openInVSCode(url) }
    }

    /// Open the workspace folder in a new external iTerm2 window (#12), surfacing any launch failure.
    private func openInITerm(_ workspace: Workspace) {
        let url = rootURL(of: workspace)
        Task { externalAppError = await ExternalApps.openInITerm(url) }
    }

    /// Open the workspace's repository page on GitHub (f-248), resolved from its `origin` remote on
    /// click — not precomputed per row, since that would spawn a `git` per workspace on every refresh
    /// for a menu item that's rarely used. A worktree resolves through the same call, from its own root:
    /// it shares its parent's origin. The rows only offer this on a git repo, so the one way to land
    /// here empty is an origin that's missing or not `owner/repo`-shaped; that reuses the
    /// external-app alert rather than failing silently. The host comes from origin (see
    /// `GitHubRemoteURL`), so a non-GitHub origin opens its own forge.
    private func openOnGitHub(_ workspace: Workspace) {
        let root = rootURL(of: workspace)
        Task {
            guard let url = await GitHubRemoteURL.repoURL(workspaceRoot: root) else {
                externalAppError =
                    "No repository URL could be resolved from \(workspace.name)'s origin remote."
                return
            }
            ExternalApps.openWebURL(url)
        }
    }

    /// Run a palette-selected command (#87) in `workspace`'s shell pane, from the workspace root —
    /// the same effect as clicking it in the commands bar. Reaches the shell through the shared
    /// `TerminalSessionManager` (which returns the already-spawned session for the open workspace),
    /// so the palette doesn't need the session threaded down from `WorkspaceView`.
    private func runInShell(_ command: WorkspaceCommand, for workspace: Workspace) {
        TerminalSessionManager.shared.session(for: workspace).shell.runInWorkspaceRoot(command.command)
    }

    /// Open and pin a palette-selected file (#87) in `workspace`'s file viewer — the same pin path as
    /// the browser's double-click. Goes through the shared `WorkspaceFilesManager`, whose session is
    /// the very `FileTabs` the open viewer observes, so the new tab appears immediately.
    private func openAndPinFile(_ url: URL, for workspace: Workspace) {
        WorkspaceFilesManager.shared.session(
            for: workspace.id, defaultBrowserURL: workspace.resolvedBrowserURL
        ).tabs.openInNewTab(url)
    }

    /// Save `workspace`'s current pane layout as the global default (#77) and enable the reset button.
    /// `saveDefault` reports whether it captured anything (it can't before the splits have a size), so
    /// the button doesn't falsely light up "reset" when nothing was stored.
    private func saveLayoutAsDefault(_ workspace: Workspace) {
        if WorkspaceLayoutStore.saveDefault(for: workspace.id) {
            hasLayoutDefault = true
            showTransientFeedback("Saved this layout as the default for all workspaces.")
        } else {
            // `saveDefault` returns false before the splits have a measured size — tell the user why
            // nothing was stored rather than leaving the click silent (f-184).
            showTransientFeedback("Couldn't capture the layout yet — resize a pane, then try again.")
        }
    }

    /// Flash a transient confirmation over the detail and auto-dismiss it. A per-message token guards the
    /// dismiss so a rapid second message isn't cleared early by the first message's timer.
    private func showTransientFeedback(_ message: String) {
        transientFeedbackToken += 1
        let token = transientFeedbackToken
        transientFeedback = message
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            if transientFeedbackToken == token { transientFeedback = nil }
        }
    }

    private var detail: some View {
        detailContent
            // The transient action confirmation (f-184) floats over the bottom of the detail so a
            // fire-and-forget toolbar action reads as having done something.
            .overlay(alignment: .bottom) {
                if let transientFeedback {
                    Text(transientFeedback)
                        .font(.callout)
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .background(.regularMaterial, in: Capsule())
                        .overlay(Capsule().strokeBorder(.separator))
                        .padding(.bottom, 18)
                        .shadow(radius: 8, y: 2)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.easeInOut(duration: 0.2), value: transientFeedback)
    }

    @ViewBuilder
    private var detailContent: some View {
        if let workspace = selectedWorkspace {
            // `.id(workspace.id)` gives each workspace its own view identity so switching
            // selection tears the old detail down and builds the new one from scratch. That
            // forces each pane's `NSViewRepresentable.makeNSView` to run again and return the
            // *new* session's cached terminal; with a stable identity SwiftUI would only call
            // the (empty) `updateNSView` and keep showing the previous workspace's terminal.
            // The old workspace's terminals stay alive in `TerminalSessionManager`, so coming
            // back re-attaches the same still-running `claude` (PLAN.md, session lifetime).
            WorkspaceView(
                workspace: workspace,
                // Show the repository-wide issues/PR pane only on the main worktree (#78); a linked
                // worktree is scoped to one issue/PR, so the list is hidden there. `isWorktree` mirrors
                // the store's root/child classification, so a workspace surfaced as a root row (even a
                // hand-edited orphan) still gets the pane.
                showsIssuesPane: !store.isWorktree(workspace),
                // Hide the git changed-files pane for a non-repo workspace (#79), reusing the sidebar's
                // cached detection (a missing id reads as "not yet a repo" until the first refresh lands,
                // matching the badge). A linked worktree has a `.git` file, so it reads as a repo.
                isGitRepository: isGitRepository(workspace),
                // Per-workspace GitHub pane toggles (#94) from the settings sheet, defaulting to on for a
                // workspace that never touched them. Both off hides the bottom pane; one off lets the on
                // pane fill the whole row and hides the off one outright (#66).
                showsIssues: workspace.showsIssues,
                pullRequestsFilter: workspace.resolvedPullRequestsFilter,
                // Which service backs the issues pane and, for Fizzy, which board (#95). Defaults to
                // GitHub for a workspace that never chose a source; `fizzyBoard` is nil-collapsed so the
                // Fizzy pane can prompt to configure a board when it's blank.
                issueSource: workspace.resolvedIssueSource,
                fizzyBoardID: workspace.fizzyBoard,
                // Offer the issues-pane "open in a new worktree" action (#80) only when this
                // workspace resolves to a top-level git repo we can branch from; otherwise nil hides
                // the context menu item. The closure captures this specific workspace so the worktree
                // is created under the right repo even if the selection changes mid-creation.
                onOpenIssueInWorktree: repoParent(of: workspace) != nil
                    ? { issue in
                        // Re-resolve the repo parent at click time (the gate above only decides whether to
                        // offer the action) and hand the coordinator the resolved top-level repo (f-186).
                        guard let parent = repoParent(of: workspace) else { return }
                        worktrees.openIssueInWorktree(issue, under: parent)
                    } : nil,
                // Same gate for the PRs-pane "open in a new worktree" (#82).
                onOpenPullRequestInWorktree: repoParent(of: workspace) != nil
                    ? { pullRequest in
                        guard let parent = repoParent(of: workspace) else { return }
                        worktrees.openPullRequestInWorktree(pullRequest, under: parent)
                    } : nil,
                // Open this workspace's settings sheet from the commands pane's "+" (f-105), where
                // commands are managed. Gated on `canMutate` like the row's "Workspace Settings…"
                // menu: nil while the config is unparseable disables the pane's "+" rather than
                // opening a sheet whose edits the store's guard would drop.
                onOpenSettings: store.canMutate
                    ? { settingsWorkspace = workspace } : nil,
                // The PR on this worktree's branch (f-197), from the same detector the sidebar rows use.
                // Drives the file viewer's pinned "Pull Request" tab; nil (no PR, or not yet detected)
                // hides it. The `pullRequestByID` `onChange` above re-evaluates this view, so the tab
                // appears once detection lands.
                pullRequestURL: pullRequestDetector.pullRequestByID[workspace.id]?.url
            )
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
        // Also disabled while the active-only filter hides rows (f-102). The move is anchored to a
        // *visible* row (f-249), so it can't scramble the order — but with roots hidden, an ungrouped
        // drop anchors to the next visible root and lands past the hidden ones rather than where the
        // line was. Show-all is the only state where a drag means exactly what it looks like.
        guard store.canMutate, !showActiveOnly else { return nil }
        return { moveWorkspaces(from: $0, to: $1) }
    }

    private var deleteAction: ((IndexSet) -> Void)? {
        guard store.canMutate else { return nil }
        return { deleteWorkspaces($0) }
    }

    /// Reorder the top-level workspaces via a sidebar drag. Resolving the drop — which rows move, where
    /// they land, and which group they join — is `SidebarDrop`'s job (a pure transform over the rendered
    /// rows, so it's unit-tested); this only hands the result to the store, which keeps each root's
    /// worktrees grouped beneath it (#55). A nil resolution means there's nothing to apply: an
    /// undraggable row, or a drop that lands where it started.
    private func moveWorkspaces(from source: IndexSet, to destination: Int) {
        guard let move = SidebarDrop.resolve(rows: sidebarItems, from: source, to: destination) else {
            return
        }
        store.moveRoots(ids: move.ids, before: move.before, group: move.group)
    }

    /// Delete rows at `offsets` (into `sidebarItems`). Workspace rows are removed through `deleteRoots`;
    /// a worktree row instead *archives* (#89) — the same soft, recoverable move as its archive button —
    /// so the Delete key never runs an irreversible `git worktree remove`.
    private func deleteWorkspaces(_ offsets: IndexSet) {
        let items = sidebarItems
        var roots: [Workspace] = []
        for offset in offsets where offset < items.count {
            switch items[offset] {
            case .workspace(let root):
                roots.append(root)
            case .worktree(let worktree):
                worktrees.archiveWorktree(worktree)
            // A group header owns nothing of its own — deleting one would have to mean deleting its
            // workspaces, which the rows themselves already offer one by one. It isn't selectable, so
            // this is unreachable in practice; ignoring it keeps the switch honest.
            case .group:
                continue
            }
        }
        deleteRoots(roots)
    }

    /// Remove top-level workspaces from Steward, cascading to their worktrees (#55): each parent and its
    /// worktree children go together, every one's persisted state (live terminal/files sessions and
    /// split-layout keys) reclaimed via `WorkspaceEvictor` first — the store mutation alone would drop the
    /// rows but leave that state orphaned with no UI to reach (#53). The git worktrees themselves are left
    /// on disk: deleting a whole workspace shouldn't run a destructive `git worktree remove` that could
    /// fail on (or discard) uncommitted work.
    ///
    /// Reached from the Delete key (`deleteWorkspaces`) and from the row's right-click "Remove from
    /// Steward…" (f-247) — the latter being the only *discoverable* way to drop a top-level workspace.
    private func deleteRoots(_ roots: [Workspace]) {
        var idsToRemove = Set<Workspace.ID>()
        var worktreeCount = 0
        for root in roots {
            idsToRemove.insert(root.id)
            // Cascade over *all* children including archived (#89): an archived worktree stays in
            // the store, so if it isn't reclaimed here it's stranded with a parentID that no longer
            // resolves — its state leaked and its archive-modal Delete/purge dead (both need the
            // parent).
            let children = store.allWorktrees(of: root.id)
            for child in children { idsToRemove.insert(child.id) }
            worktreeCount += children.count
        }
        guard !idsToRemove.isEmpty else { return }
        // Confirm-then-evict the subtree (root + its worktree children). Deleting evicts each files
        // session (dropping every open editor buffer) and tears down live sessions/tabs/layout with no
        // undo, so — like quit (#47) and dirty-tab-close (#23) — the delete is confirmed first: the
        // discard alert when buffers are dirty (f-82), the plain removal prompt (naming the workspace and
        // its worktree count) when clean (f-172). A Cancel / failed-save aborts before anything is
        // evicted, and returns false so the rows stay in the store.
        let summary = WorkspaceDeletionGuard.DeletionSummary(
            rootNames: roots.map(\.name), worktreeCount: worktreeCount)
        guard WorkspaceEvictor.confirmAndEvict(ids: idsToRemove, summary: summary) else { return }
        // Drop any Claude live-session sidecars in the deleted subtree (f-189) — the parent's and its
        // plain children's; a no-op for ids that never had one. Transcripts are left untouched.
        for id in idsToRemove { ClaudeSpaceStore.shared.removeSpace(id) }
        store.remove(ids: idsToRemove)
    }

    /// Reclaim the per-workspace bookkeeping the detectors cache, for every id that just left the store —
    /// or, for the PR map, left the *sidebar*. Driven off `store.workspaces` rather than the delete paths
    /// so it covers all of them at once — this view's delete, the coordinator's permanent worktree delete,
    /// and a hand-edited `workspaces.json` reloaded from the sidebar. Both prunes are filtered
    /// dictionaries, so a change that removed nothing (a reorder, a rename) is a no-op.
    ///
    /// The PR map needs this because a refresh alone no longer clears it: a PR now outlives an unknown
    /// branch, so deleting a worktree that was mid-rebase changes neither the branch map nor this one, and
    /// its PR — plus the CI poll scoped to it — would otherwise survive until the next foreground return.
    ///
    /// Archiving (#89) is the same shape and pruned the same way (f-239): the archived worktree keeps its
    /// id in the store, so only the `isArchived` scope drops it. Going through `prune` rather than relying
    /// on the branch map to change is what makes it *unconditional* — an archived worktree whose branch
    /// read `absent` (detached HEAD, mid-rebase) has no branch entry to lose, so the
    /// `branchByID` → PR → CI chain would never fire for it and its 5-minute `gh pr view` would run on
    /// until the next foreground return. `prune` republishes, which re-scopes the CI poll through this
    /// view's `pullRequestByID` hook, with no `gh` call of its own. An unarchive is not the mirror of this
    /// — nothing to prune — and re-enters through the branch map, which restores the id.
    private func pruneDetectors() {
        autoPull.prune(keeping: Set(store.workspaces.map(\.id)))
        // Reuse the detector's own retention scope rather than re-spelling it, so the prune can't drift
        // from what `merge` would have kept.
        pullRequestDetector.prune(keeping: WorktreePullRequestDetector.liveWorktreeIDs(store.workspaces))
    }

    // MARK: - Worktrees (#55)

    /// The row's "Check PR State" manual override (f-118/f-119): re-discover this worktree's PR
    /// number/state, then re-poll that PR's Actions status by number — so a PR opened, merged, closed, or
    /// re-opened since the last refresh, or CI that finished since the last poll, is picked up on demand
    /// without waiting for a foreground pass or the next poll tick. Discovery runs first (it finds the
    /// number the poll needs); the CI recheck re-arms periodic polling if the PR came back open.
    private func recheckPullRequest(_ worktree: Workspace) {
        guard let branch = branchDetector.branchByID[worktree.id] else { return }
        guard !recheckingPullRequestIDs.contains(worktree.id) else { return }
        recheckingPullRequestIDs.insert(worktree.id)
        Task {
            defer { recheckingPullRequestIDs.remove(worktree.id) }
            await pullRequestDetector.recheck(worktree, branch: branch)
            // The explicit CI recheck below covers the case where the PR's *state* didn't change (so the
            // `pullRequestByID` `onChange` hook that would otherwise re-poll never fires). When the state
            // *did* change, that hook also fires a bulk poll — so this PR may be viewed twice. That's a
            // tolerated, bounded waste: both are per-PR `gh pr view`s of the same PR, and each `recheck`
            // bumps `generation`, so the later result wins and the earlier one is dropped, not clobbered.
            if let number = pullRequestDetector.pullRequestByID[worktree.id]?.number {
                await ciStatusDetector.recheck(worktree, number: number)
            }
        }
    }

    /// Clear the manual work-status (f-199) on every worktree whose PR *I've* now approved (f-198): once I've
    /// signed off, the "waiting on…" reminder is moot, so the card asks the approved glyph to *replace* it and
    /// clear the stored status. Only `.byViewer` — an approval of a PR I opened (f-236) discharges nothing of
    /// mine: "waiting for CI" is exactly the reminder to keep while the approval lands, so clearing it there
    /// would destroy a status I still want. Runs whenever the poll map changes. Guarded on `canMutate` (the
    /// same gate `setWorkStatus` enforces); idempotent — clearing makes `workStatus` nil, so the next change
    /// won't re-fire for the same worktree. Iterates a value-semantics snapshot of `store.workspaces`, so the
    /// per-worktree `setWorkStatus` writes don't disturb the loop.
    private func clearWorkStatusForApprovedWorktrees() {
        guard store.canMutate else { return }
        for workspace in store.workspaces
        where workspace.workStatus != nil
            && ciStatusDetector.pollByID[workspace.id]?.approval == .byViewer {
            store.setWorkStatus(nil, for: workspace.id)
        }
    }

    /// A generator-suggested, currently-unused worktree name for `parent`, used to prefill the sheet's
    /// Blank tab (f-104). Excludes existing worktree children and sibling-container folders — both read
    /// synchronously so the sheet opens without waiting. Local branches aren't consulted here (that
    /// needs a git call); the sheet's async `usedWorktreeNames` covers them for live validation, and a
    /// rare branch collision is caught at creation. A non-git workspace has neither to exclude (f-252) —
    /// see `plainWorktreeNames`.
    private func suggestedWorktreeName(for parent: Workspace) -> String {
        guard parent.isGitRepository else {
            return WorktreeNameGenerator.generate(excluding: plainWorktreeNames(of: parent))
        }
        let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        let container = WorktreeCoordinator.container(for: repoURL)
        var used = Set(store.worktrees(of: parent.id).map(\.name))
        used.formUnion((try? FileManager.default.contentsOfDirectory(atPath: container.path)) ?? [])
        return WorktreeNameGenerator.generate(excluding: used)
    }

    /// The full set of names already taken under `parent` (f-104): existing worktree children, local
    /// branches, and sibling-container folders — the same exclusion `createBlankWorktree`'s branch
    /// creation would collide with. Async for the git branch read; the sheet uses it to validate the
    /// editable blank/prompt names for collisions. A non-git workspace has only its children to avoid
    /// (f-252) and skips the git call entirely — both keyed off a live `.git` stat, so the names the
    /// sheet validates against always match what its Create will actually do.
    private func usedWorktreeNames(for parent: Workspace) async -> Set<String> {
        guard parent.isGitRepository else { return plainWorktreeNames(of: parent) }
        let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        let container = WorktreeCoordinator.container(for: repoURL)
        var used = Set(store.worktrees(of: parent.id).map(\.name))
        used.formUnion(await GitWorktreeService.existingBranchNames(in: repoURL))
        used.formUnion((try? FileManager.default.contentsOfDirectory(atPath: container.path)) ?? [])
        return used
    }

    /// `parent`'s linked worktrees that exist on disk but have no row in the sidebar — the New Worktree
    /// sheet's Existing tab. Rows that *are* already there (archived ones included, which the archive
    /// modal restores) are dropped by path, so the tab never offers a worktree that's already open. A
    /// non-git workspace has no worktrees to list.
    private func unaddedWorktrees(of parent: Workspace) async -> ExistingWorktreesResult {
        guard parent.isGitRepository else { return .worktrees([]) }
        let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        let addedPaths = store.workspaces.map(\.expandedPath)
        return NewWorktreeSheet.unaddedWorktrees(
            in: await GitWorktreeService.existingWorktrees(in: repoURL), addedPaths: addedPaths)
    }

    /// The names taken under a *non-git* `parent` (f-252): its worktree children and nothing else — a
    /// plain worktree (f-189) has no branch and makes nothing on disk, so a distinct sidebar label is
    /// the only collision to avoid. Archived children count, so a name can't collide with one sitting in
    /// the archive and reappear once it's unarchived — matching `quickCreatePlainWorktree`.
    private func plainWorktreeNames(of parent: Workspace) -> Set<String> {
        Set(store.allWorktrees(of: parent.id).map(\.name))
    }

    /// The `IssuesView.Source` for `parent`'s configured issue source (f-104), mirroring
    /// `WorkspaceView.issuesViewSource`: GitHub issues or the Fizzy board's cards. Supplies the New
    /// Worktree sheet's Issue tab with its label, fetch, and (Fizzy-with-no-board) "not configured" state.
    private func issueSource(for parent: Workspace) -> IssuesView.Source {
        let root = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        switch parent.resolvedIssueSource {
        case .github:
            return .github(
                root: root, gh: parent.resolvedGhCommand, remote: parent.resolvedRemoteCommand)
        case .fizzy:
            return .fizzy(
                root: root, boardID: parent.fizzyBoard, remote: parent.resolvedRemoteCommand)
        }
    }

    /// Whether `workspace` is a git repository per the cached `GitRepositoryDetector`. A missing id
    /// reads as "not (yet) a repo" until the first refresh lands — the same default the sidebar badge,
    /// the changes pane (#79), and the worktree action all key off, so it lives in one place.
    private func isGitRepository(_ workspace: Workspace) -> Bool {
        gitDetector.isGitRepository[workspace.id] ?? false
    }

    /// The `.git` directory to watch per top-level repo so a terminal branch rename refreshes the
    /// sidebar (see `branchWatcher`). One entry per root workspace with a real `.git` *directory* —
    /// every worktree's HEAD/refs live under its parent repo's `.git`, so watching the roots covers
    /// all worktree rows. Reads the filesystem directly (not `gitDetector`'s async cache) so it's
    /// correct on first appear before that cache lands; it's computed only at the sync points, not per
    /// render, so the `stat` is cheap. A linked-worktree-as-root orphan (whose `.git` is a *file*) is
    /// skipped — FSEvents watches directories, and that edge case has no worktree rows anyway.
    private var watchedRepoGitDirs: [(id: Workspace.ID, gitDir: URL)] {
        store.rootWorkspaces.compactMap { root in
            let gitDir = URL(fileURLWithPath: root.expandedPath, isDirectory: true)
                .appendingPathComponent(".git", isDirectory: true)
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: gitDir.path, isDirectory: &isDirectory),
                  isDirectory.boolValue else { return nil }
            return (root.id, gitDir)
        }
    }

    /// The top-level git repo a worktree is created under for `workspace`: the workspace itself when
    /// it's a top-level repo, or its parent when `workspace` is already a worktree (nesting is one
    /// level deep). Returns nil — meaning "no worktree action" — while the config is unparseable, when
    /// the resolved parent isn't a git repository, or when it isn't a genuine top-level workspace (a
    /// missing/orphaned parent, or a hand-edited deeper nesting — a worktree can't host a worktree).
    /// Read-only (safe to call from `body`): it only consults the store and the cached git-repo
    /// detection.
    private func repoParent(of workspace: Workspace) -> Workspace? {
        guard store.canMutate else { return nil }
        let parent: Workspace
        if let parentID = workspace.parentID {
            guard let resolved = store.workspaces.first(where: { $0.id == parentID }) else { return nil }
            parent = resolved
        } else {
            parent = workspace
        }
        guard parent.parentID == nil, isGitRepository(parent) else { return nil }
        return parent
    }

    /// Open the rename sheet for `worktree` (#72). The sheet seeds its own field from the branch passed
    /// in — see the `.sheet(item:)` above — so this just sets the target.
    private func beginRename(_ worktree: Workspace) {
        renamingWorktree = worktree
    }

    /// Branch names taken by *other* known worktrees, for the rename sheet's best-effort collision hint
    /// (f-182). Drawn from the detector cache — cheap, no git call — so it flags a rename onto a sibling
    /// worktree's branch inline; git still catches any local branch the cache doesn't track.
    private func usedBranchNames(excluding worktree: Workspace) -> Set<String> {
        Set(branchDetector.branchByID.filter { $0.key != worktree.id }.map(\.value))
    }

    // MARK: - Selection

    /// Keep `selection` pointing at a *visible* workspace: default to the first on first appearance,
    /// and recover when the selected workspace is removed, the list is reloaded, or the selected
    /// worktree is archived (#89) — an archived worktree has no sidebar row, so it's not a valid
    /// selection even though it's still in `store.workspaces`. Leaves a valid selection untouched (so a
    /// reorder doesn't jump the user away).
    private func syncSelection() {
        if let selection, store.workspaces.contains(where: { $0.id == selection && !$0.isArchived }) {
            return
        }
        selection = store.workspaces.first { !$0.isArchived }?.id
    }
}

/// A passive marker for a workspace's auto-pull state (f-171), shown next to the branch header: a small
/// spinner while a pull runs, a yellow warning triangle (git's failure message in its tooltip) after one
/// fails, and nothing when idle. Never an alert — a persistently failing pull is surfaced here instead of
/// leaving the user believing the branch is current.
private struct AutoPullStatusIndicator: View {
    let status: AutoPullStatus?

    var body: some View {
        switch status {
        case .inProgress:
            ProgressView()
                .controlSize(.mini)
                .help("Auto-pulling this branch from origin…")
                .accessibilityLabel("Auto-pull in progress")
        case .failed(let message):
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.yellow)
                .help(message)
                .accessibilityLabel("Auto-pull failed: \(message)")
        case nil:
            EmptyView()
        }
    }
}

/// A collapsible group's header row (f-249): a disclosure chevron, the group name, and how many
/// workspaces are in it — "Work (3)". The whole row is the toggle's tap target, and the rows beneath it
/// are the group's members (the list omits them while it's collapsed).
///
/// Hand-rolled rather than a native collapsible `Section(isExpanded:)`, for the reasons the changed-files
/// pane documents (#112): a sidebar section's chevron only appears on hover and only toggles from itself,
/// and a `.badge` — the natural place for the count — forces such a section to render collapsed and
/// breaks its disclosure outright. Building the header as an ordinary row also keeps the sidebar on a
/// single `ForEach`, which is what keeps `onMove`/`onDelete` well-defined.
private struct WorkspaceGroupRow: View {
    let name: String
    let count: Int

    /// Whether any workspace in this group (or one of their worktrees) needs attention (#33) — Claude
    /// finished while the user was elsewhere. Only shown while the group is *folded*: expanded, the
    /// member's own orange row already says so, but collapsed the header is the only thing left to say
    /// it, and a signal the user must act on can't be what folding hides.
    let needsAttention: Bool

    let isExpanded: Bool
    let onToggle: () -> Void

    /// Whether the header itself has to carry the attention signal: only while folded, where the orange
    /// member row that would carry it (f-204) isn't rendered.
    private var showsAttention: Bool { !isExpanded && needsAttention }

    /// Drawn through the rows' own status styles (`WorkspaceStatus.NameStyle`) rather than naming colors
    /// here, so a header summarizing its members can't drift from how they paint themselves: the name
    /// takes the ordinary running style, the chevron the muted idle one, and attention turns both orange.
    private func style(_ ordinary: WorkspaceStatus.NameStyle) -> AnyShapeStyle {
        (showsAttention ? .attention : ordinary).shapeStyle
    }

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(style(.idle))
                .rotationEffect(.degrees(isExpanded ? 90 : 0))
            Text("\(name) (\(count))")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(style(.running))
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        // `.contentShape` + `.onTapGesture` rather than a `Button`, matching the changed-files pane: a
        // full-width target, and no button chrome inside a list row.
        .contentShape(Rectangle())
        .onTapGesture(perform: onToggle)
        .help(isExpanded ? "Collapse \(name)" : "Expand \(name)")
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("workspace-group-\(name)")
        .accessibilityLabel(
            "\(name), \(count) \(count == 1 ? "workspace" : "workspaces")"
            + (showsAttention ? ", needs attention" : ""))
        .accessibilityValue(isExpanded ? "expanded" : "collapsed")
        .accessibilityHint(isExpanded ? "Collapse group" : "Expand group")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { onToggle() }
    }
}

/// One sidebar row: the workspace name (colored by its running status, f-204) + path, and — only for git
/// repositories — a trailing git badge. Non-git folders show no trailing marker.
private struct WorkspaceRow: View {
    let workspace: Workspace

    /// Cached git-repository status passed down from `WorkspaceListView` (via
    /// `GitRepositoryDetector`) rather than recomputed here: this row re-renders on every
    /// session change, and a filesystem `stat` per render would be wasteful.
    let isGitRepository: Bool

    /// Action for the trailing "+" that adds a worktree (#55), or nil to hide it while the config is
    /// unparseable. When set, the button is shown after the git badge. The `Bool` is whether ⇧ was held
    /// at click time (f-122): false opens the New Worktree sheet — which a non-git workspace gets too
    /// (f-252) — and true skips it, quick-creating a randomly named worktree: a blank branched one for a
    /// repo, a plain one (f-189) for a non-git workspace.
    let onAddWorktree: ((_ shiftHeld: Bool) -> Void)?

    /// True while this workspace's worktree creation is in flight (#55): the "+" becomes a spinner
    /// and is disabled so a second click can't spawn a duplicate.
    let isCreatingWorktree: Bool

    /// Right-click "Open on GitHub" action (f-248), or nil to omit the item — nil for a workspace that
    /// isn't a git repo, since there'd be no remote to resolve.
    let onOpenOnGitHub: (() -> Void)?

    /// Right-click "Workspace Settings…" action (#94) opening the per-workspace settings sheet, or nil to
    /// omit that item — nil while the config is unparseable, where committing an edit would silently
    /// discard it.
    let onOpenSettings: (() -> Void)?

    /// Right-click "Remove from Steward…" action (f-247) — the confirmed, app-only delete that leaves the
    /// folder on disk. Named *remove*, not delete, because the distinction is the whole feature: the
    /// archive modal's Delete really does erase a worktree from disk, this never touches it. Nil to omit
    /// the item, while the config is unparseable.
    let onRemove: (() -> Void)?

    /// This workspace's auto-pull state (f-171) for the branch-header glyph — nil when there's nothing to
    /// show. A top-level git repo is auto-pulled on its own branch, so it carries the marker too.
    let autoPullStatus: AutoPullStatus?

    /// The sidebar groups that already exist (f-249), in display order — what the "Group" submenu offers
    /// to move this workspace into, alongside "None".
    let groupNames: [String]

    /// Put this workspace in a group, or ungroup it with nil (f-249). Nil — the submenu is omitted —
    /// while the config is unparseable, matching the other mutating menu items.
    let onSetGroup: ((String?) -> Void)?

    /// Open the "New Group…" naming sheet for this workspace (f-249). Only ever reached from the same
    /// submenu `onSetGroup` gates, so it needs no gate of its own.
    let onNewGroup: () -> Void

    /// Observed so the row's status color tracks `runningWorkspaceIDs` as panes start and stop. The
    /// manager is a shared singleton this row doesn't own, so `@ObservedObject` (not
    /// `@StateObject`) is correct.
    @ObservedObject private var sessions = TerminalSessionManager.shared

    var body: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Text(workspace.name)
                        .font(.body)
                        .foregroundStyle(status.nameStyle.shapeStyle)
                        .accessibilityLabel(status.accessibilityLabel(for: workspace.name))
                    AutoPullStatusIndicator(status: autoPullStatus)
                }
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

            if let onAddWorktree {
                addWorktreeButton(onAddWorktree)
            }
        }
        .padding(.vertical, 2)
        // Always-present "Set to Idle" (f-72), "Copy Path" (f-245) and "Reveal in Finder" (f-246) mean
        // the menu is never empty, so it's attached unconditionally; "Open on GitHub" (f-248), "Group"
        // (f-249), "Workspace Settings…" (#94) and "Remove from Steward…" (f-247) each get their own
        // divider and appear only when their action exists (all but the first are nil while the config
        // is unparseable, where the mutation would be silently discarded).
        .contextMenu {
            Button("Set to Idle", action: sendToIdle)
                .disabled(!status.isRunning)
            if let onOpenOnGitHub {
                Divider()
                Button("Open on GitHub", action: onOpenOnGitHub)
            }
            // Copy the workspace root (f-245) or reveal it in Finder (f-246). Both take the expanded
            // path — the subtitle above shows it as configured, which may still be the `~/…` form. It's
            // the Mac-side path: for a remote workspace that's the OrbStack bridge path, not the path
            // the VM's own shell would take — and the bridge path is the only one of the two Finder can
            // open.
            Divider()
            Button("Copy Path") { Clipboard.write(workspace.expandedPath) }
            Button("Reveal in Finder") {
                ExternalApps.revealInFinder(URL(fileURLWithPath: workspace.expandedPath, isDirectory: true))
            }
            if let onSetGroup {
                Divider()
                Menu("Group") {
                    // An inline Picker renders the groups as a radio list, so the one this workspace is
                    // in carries a checkmark — the same shape the worktree row's "Set Status" uses
                    // (f-199). "None" is the nil tag, so ungrouping is a selection like any other.
                    Picker("Group", selection: Binding(
                        get: { workspace.resolvedGroup }, set: { onSetGroup($0) }
                    )) {
                        Text("None").tag(String?.none)
                        ForEach(groupNames, id: \.self) { name in
                            Text(name).tag(String?.some(name))
                        }
                    }
                    .pickerStyle(.inline)
                    Divider()
                    Button("New Group…", action: onNewGroup)
                }
            }
            if let onOpenSettings {
                Divider()
                Button("Workspace Settings…", action: onOpenSettings)
            }
            // Last, past its own divider, and marked `.destructive`: it tears down this workspace's
            // sessions, tabs, and layout with no undo (f-247). It confirms first, and nothing leaves the
            // disk — hence the ellipsis and "Remove", not "Delete". Disabled (not hidden, matching the
            // worktree row's rename/archive items) while a worktree creation is in flight: removing the
            // parent mid-`git worktree add` leaves the new worktree on disk with no row to reach it from —
            // recoverable (the coordinator reports the path and the `git worktree remove` to run) but
            // pointless to walk into.
            if let onRemove {
                Divider()
                Button("Remove from Steward…", role: .destructive, action: onRemove)
                    .disabled(isCreatingWorktree)
            }
        }
    }

    /// Reclaim this workspace's running session on demand (f-72) — stop its panes, freeing their
    /// processes, while the session stays cached (scrollback preserved). Disabled in the menu when
    /// the workspace isn't running, since there's nothing to reclaim.
    private func sendToIdle() {
        sessions.sendToIdle(workspace.id)
    }

    /// The trailing "+" that creates a worktree, or a spinner while one is being created (#55).
    /// `.borderless` so a click hits only the button, not the enclosing selectable row. The action is
    /// handed whether ⇧ was held (f-122), read from `NSEvent.modifierFlags` at click time — the plain
    /// click opens the sheet, ⇧-click quick-creates a blank worktree.
    @ViewBuilder
    private func addWorktreeButton(_ action: @escaping (Bool) -> Void) -> some View {
        if isCreatingWorktree {
            ProgressView()
                .controlSize(.small)
        } else {
            Button {
                action(NSEvent.modifierFlags.contains(.shift))
            } label: {
                Image(systemName: "plus")
            }
            .buttonStyle(.borderless)
            .help(isGitRepository
                ? "Create a git worktree of this repository (hold ⇧ to skip the picker and make a blank one)"
                : "Create a parallel worktree that shares this folder — its own terminal, files, and "
                  + "browser (hold ⇧ to skip the picker and make a randomly named one)")
            .accessibilityLabel("Add worktree")
        }
    }

    /// The running status driving the row name's color and VoiceOver label (#8, #33, f-204), from the
    /// shared session manager — see `WorkspaceStatus`. Distinct from "a session is cached": stopping both
    /// panes frees their processes but keeps the session, so the name mutes even though it's still open.
    private var status: WorkspaceStatus {
        WorkspaceStatus(id: workspace.id, sessions: sessions)
    }
}

/// One indented sub-row for a git worktree (#55), shown beneath its parent workspace. Like
/// `WorkspaceRow` its branch name is colored by its running status (a worktree runs its own
/// claude/shell), plus a trailing archive button that moves the worktree to the archive (#89).
/// Selecting the row opens the worktree in the detail view — it's a full `Workspace` rooted at the
/// worktree path.
private struct WorktreeRow: View {
    let worktree: Workspace

    /// The worktree's live git branch (#72), read from git by `WorktreeBranchDetector` — nil until the
    /// first read lands, or on a detached HEAD. The row's primary label; falls back to the directory
    /// name (`worktree.name`) when nil.
    let branch: String?

    /// The PR on this worktree's branch (f-116), detected by `WorktreePullRequestDetector` — nil when
    /// the branch has no PR. Adds a `#NNN <title>` line above the branch (f-191, led by a `Merged`/
    /// `Closed` badge once it's no longer open, f-119) and an "Open Pull Request" context-menu item.
    let pullRequest: WorktreePullRequest?

    /// The GitHub Actions CI status of this worktree's open PR (f-118), polled by number by
    /// `WorktreeCIStatusDetector` — nil when there's no open PR or it has no Actions checks. Drives a
    /// green/yellow/red dot leading the PR line.
    let ciStatus: WorktreeCIStatus?

    /// Right-click "Open on GitHub" action (f-248) — the repository page, alongside the PR item's single
    /// pull request. Nil (item omitted) for a plain worktree (f-189), which has no git repo behind it.
    let onOpenOnGitHub: (() -> Void)?

    /// The row's "Check PR State" manual override (f-118/f-119): re-discover the PR number/state and
    /// re-poll its Actions status on demand. Nil (menu item hidden) until the branch is known, since
    /// discovery matches by branch.
    let onRecheckPullRequest: (() -> Void)?

    /// True while "Check PR State" is re-polling this worktree's PR/CI (f-184) — the row shows a small
    /// spinner beside the archive button so the manual recheck reads as in progress even when the
    /// PR/CI state ends up unchanged.
    let isRecheckingPullRequest: Bool

    /// Action for the trailing archive button (#89) that soft-deletes this worktree into the archive,
    /// or nil to disable it while the config is unparseable.
    let onArchive: (() -> Void)?

    /// True while this worktree's archive is in flight (#89) — the dirty-check before archiving — so
    /// the archive button becomes a spinner and is disabled.
    let isArchiving: Bool

    /// Action opening the rename-branch sheet (#72), or nil to hide the context-menu item — nil while
    /// the config is unparseable or the branch isn't known yet (nothing to rename from).
    let onRename: (() -> Void)?

    /// True while this worktree's branch rename is in flight (#72): the row shows a spinner and the
    /// rename item is disabled so a second invocation can't race the first.
    let isRenaming: Bool

    /// This worktree's auto-pull state (f-171) for the branch-header glyph — nil when there's nothing to
    /// show (idle, or cleared by the last successful pull).
    let autoPullStatus: AutoPullStatus?

    /// Sets (or, with `nil`, clears) this worktree's manual work-status (f-199). Invoked from three
    /// surfaces: the "Set Status" submenu's Picker (set), the top-level "Clear Status" menu item, and a
    /// click on the row glyph (both clear). Itself nil while the config is unparseable — which disables all
    /// three at once (submenu hidden, clear item hidden, glyph display-only) — since the mutation would
    /// no-op behind `canMutate`, so offering it would silently discard the choice.
    let onSetWorkStatus: ((WorkStatus?) -> Void)?

    /// This worktree's (open) PR approval (f-198, f-236), from the same CI poll the dot/badge come from, or
    /// nil for none. When set the row shows a green "approved" glyph in the trailing slot. `.byViewer`
    /// *replaces* the manual work-status glyph there (that status is auto-cleared once my sign-off lands, so
    /// in steady state only the approved glyph shows); an approval of my own PR supersedes no reminder of
    /// mine, so it sits beside the work-status glyph instead.
    let approval: PullRequestApproval?

    /// The authenticated GitHub login on this worktree's host, or nil while it's unresolved — used only to
    /// keep my *own* login off the caption (f-237), since almost every worktree carries my own PR.
    let viewerLogin: String?

    /// Observed so the row's status color tracks this worktree's own session, like `WorkspaceRow`.
    @ObservedObject private var sessions = TerminalSessionManager.shared

    /// The row's PR/branch/directory lines — a `#NNN <title>` line when the branch has a PR (f-116,
    /// f-191), the branch, plus the directory name only when it differs (#72) and the PR's author when
    /// it isn't me (f-237).
    private var labels: WorktreeLabels {
        WorktreeLabels(
            pullRequestNumber: pullRequest?.number, pullRequestTitle: pullRequest?.title,
            pullRequestAuthor: pullRequest?.author?.login, viewerLogin: viewerLogin,
            branch: branch, directory: worktree.name)
    }

    var body: some View {
        HStack(spacing: 8) {
            // A glyph marks the row as a worktree at a glance: a branch for a git worktree, next to its
            // branch name; stacked squares for a plain worktree (f-189), which has no branch and just
            // shares its parent's folder.
            Image(systemName: worktree.isPlainWorktree ? "square.on.square" : "arrow.triangle.branch")
                .font(.caption)
                .foregroundStyle(.secondary)

            VStack(alignment: .leading, spacing: 1) {
                // The PR line (f-116) sits above the branch and shares its style — same font, and the
                // same running-status color (f-204), so the two read as one identity block that mutes
                // or lights up together; only the caption line below (directory, author) is smaller.
                // A merged/closed PR keeps the line and gains a tinted state badge (f-119) rather than
                // vanishing. `labels.pullRequest` is non-nil exactly when `pullRequest` is, so the badge's
                // inner `if let` on the state always resolves alongside it.
                if let pullRequestText = labels.pullRequest {
                    HStack(spacing: 4) {
                        // The indicator leads the line (f-191): the state badge for a merged/closed PR,
                        // else the CI dot (f-118) — green passed, yellow running, red failed. The two never
                        // co-occur (a non-open PR's rollup isn't reduced, so `ciStatus` is nil); the badge
                        // still wins if they ever did, being the terminal fact about the PR. It keeps the
                        // number's layout priority so a long title compresses instead of clipping it to
                        // `Merg…` — the dot needs none, having a fixed frame.
                        if let state = pullRequest?.state, let badge = state.badgeLabel {
                            PullRequestBadge(text: badge, tint: badgeTint(for: state))
                                .layoutPriority(1)
                        } else if let ciStatus {
                            Circle()
                                .fill(ciColor(for: ciStatus))
                                .frame(width: 7, height: 7)
                                .accessibilityLabel(ciLabel(for: ciStatus))
                                .help(ciLabel(for: ciStatus))
                        }
                        Text(pullRequestText)
                            .font(.callout)
                            .foregroundStyle(status.nameStyle.shapeStyle)
                            .lineLimit(1)
                            .layoutPriority(1)
                            // The state leads the row for VoiceOver too (f-204): with a PR this is the
                            // first line read, so it carries the label the branch line carries otherwise.
                            .accessibilityLabel(status.accessibilityLabel(for: pullRequestText))
                        // The title (f-191) says what the PR is *for*. It's the line's flexible part:
                        // tertiary and tail-truncated, so a long title gives way rather than squeezing
                        // the number and indicator that identify the row. Tertiary, not secondary, so
                        // it stays subordinate to the number even when an idle row mutes the number to
                        // secondary (f-204).
                        if let title = labels.pullRequestTitle {
                            Text(title)
                                .font(.callout)
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                }
                HStack(spacing: 4) {
                    Text(labels.primary)
                        .font(.callout)
                        .foregroundStyle(status.nameStyle.shapeStyle)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        // Only when there's no PR line above to carry it — otherwise VoiceOver would
                        // announce the state twice, and later than the row's first line.
                        .accessibilityLabel(labels.pullRequest == nil
                            ? status.accessibilityLabel(for: labels.primary) : labels.primary)
                    AutoPullStatusIndicator(status: autoPullStatus)
                }
                // The caption: the directory name when it differs from the branch (#72), and the PR's
                // author when the PR isn't mine (f-237) — either can stand alone. Two `Text`s rather than
                // one joined string so the folder name keeps its middle truncation without the login being
                // cut through the middle too. The author holds layout priority: it's the less guessable of
                // the two (the folder is also on the row's "Copy Path"), so a narrow sidebar should eat the
                // folder name first — even in the rare case of a login long enough (`github-actions[bot]`)
                // to leave it an ellipsis.
                if labels.secondary != nil || labels.pullRequestAuthor != nil {
                    HStack(spacing: 4) {
                        if let secondary = labels.secondary {
                            Text(secondary)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        if let author = labels.pullRequestAuthor {
                            if labels.secondary != nil {
                                Text("·")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                                    // Priority with the author it introduces, so compression eats the
                                    // folder name rather than ellipsizing the separator itself.
                                    .layoutPriority(1)
                                    .accessibilityHidden(true)
                            }
                            Text(author)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .layoutPriority(1)
                                // A bare login reads as a second folder name otherwise — to VoiceOver
                                // always, and to the eye when the directory line collapsed.
                                .accessibilityLabel("Opened by \(author)")
                                .help("Pull request opened by \(author)")
                        }
                    }
                }
            }

            Spacer(minLength: 8)

            // The trailing status slot: the detected approved glyph (f-198, f-236) and the manual
            // work-status (f-199). My *own* sign-off replaces the manual glyph — the "waiting on…" reminder
            // is moot once I've approved, and that status is auto-cleared off-model, so in steady state only
            // one of the two is ever set. An approval of my own PR (f-236) moots nothing: "waiting for CI" is
            // exactly the reminder to keep while the approval lands, so both are shown. The approved glyph is
            // display-only — it reflects GitHub, not a choice to clear here — while the manual glyph doubles
            // as a one-click "clear" when the config is mutable.
            if let approval {
                Image(systemName: "checkmark.seal.fill")
                    .font(.caption)
                    .foregroundStyle(.green)
                    .help(approvalDescription(for: approval))
                    .accessibilityLabel(approvalDescription(for: approval))
            }
            if let workStatus = worktree.workStatus, approval != .byViewer {
                if let onSetWorkStatus {
                    Button { onSetWorkStatus(nil) } label: {
                        workStatusGlyph(for: workStatus)
                    }
                    .buttonStyle(.borderless)
                    .help("\(workStatus.displayName) — click to clear")
                    .accessibilityLabel("Clear status: \(workStatus.displayName)")
                } else {
                    workStatusGlyph(for: workStatus)
                        .help(workStatus.displayName)
                        .accessibilityLabel("Status: \(workStatus.displayName)")
                }
            }

            if isRenaming {
                ProgressView()
                    .controlSize(.small)
            } else {
                HStack(spacing: 6) {
                    if isRecheckingPullRequest {
                        ProgressView()
                            .controlSize(.small)
                            .help("Checking pull request state…")
                    }
                    archiveButton
                }
            }
        }
        .padding(.vertical, 2)
        // Indent so the worktree reads as nested under its parent workspace.
        .padding(.leading, 16)
        // Always-present "Set to Idle" (f-72) means the menu is never empty, so it's attached
        // unconditionally; "Rename Branch…" (#72) is added below a divider only when its action exists
        // (nil for a detached-HEAD worktree or an unparseable config, where there's nothing to rename).
        .contextMenu {
            Button("Set to Idle", action: sendToIdle)
                .disabled(!status.isRunning)
            // Manual work-status (f-199): a "what am I waiting on" reminder pinned to the worktree — a
            // submenu of the fixed statuses, with "Clear Status" hoisted to the top level (next to it, not
            // buried in the submenu) so clearing is one click away, and shown only when a status is set.
            // Present only while the config is mutable (`setWorkStatus` no-ops behind `canMutate`, so a
            // hidden save would silently drop the choice). *Setting* is suppressed while I've approved the PR
            // (f-198): the approved glyph replaces the manual status there, so offering a "Set Status" that
            // the approval supersedes (and the auto-clear would drop) would only let a hidden, doomed status
            // be stored. An approval of my own PR (f-236) supersedes nothing, so the submenu stays. Clearing
            // is offered whenever a status is set, approval or not — a status that outlived its auto-clear
            // (set while the config was unparseable, say) would otherwise be stuck with no way to remove it.
            if let onSetWorkStatus {
                let canSetWorkStatus = approval != .byViewer
                if canSetWorkStatus || worktree.workStatus != nil {
                    Divider()
                }
                if canSetWorkStatus {
                    Menu {
                        // An inline Picker renders the statuses as a radio group, so the active one carries a
                        // checkmark — the menu shows *which* status is set, not just the row glyph. Selecting
                        // a status sets it; the top-level "Clear Status" maps to nil, which the Picker
                        // reflects by leaving every row unchecked (no tag matches a nil selection).
                        Picker("Status", selection: Binding(
                            get: { worktree.workStatus },
                            set: { onSetWorkStatus($0) }
                        )) {
                            ForEach(WorkStatus.allCases, id: \.self) { workStatus in
                                Label(workStatus.displayName, systemImage: workStatus.systemImage)
                                    .tag(Optional(workStatus))
                            }
                        }
                        .pickerStyle(.inline)
                    } label: {
                        Label("Set Status", systemImage: "flag")
                    }
                }
                if worktree.workStatus != nil {
                    Button("Clear Status") { onSetWorkStatus(nil) }
                }
            }
            // The GitHub items, sharing one divider: the PR "link" (f-116) — a menu item rather than a
            // clickable label, which keeps the PR line's style identical to the branch's and out of the
            // way of row selection, present only when the branch has an open PR — the same PR as a
            // `[repo#N](url)` markdown link on the clipboard (f-256), for pasting the reference into a
            // card or notes, and the repository page (f-248), which a worktree reaches through the
            // origin it shares with its parent.
            if pullRequest != nil || onOpenOnGitHub != nil {
                Divider()
            }
            if let pullRequest {
                Button("Open Pull Request #\(pullRequest.number)") {
                    ExternalApps.openWebURL(pullRequest.url)
                }
                Button("Copy Pull Request Link") { Clipboard.write(pullRequest.markdownLink) }
            }
            if let onOpenOnGitHub {
                Button("Open on GitHub", action: onOpenOnGitHub)
            }
            // Manual override (f-118/f-119): re-check the PR number/state and its CI status now, for a
            // settled PR that stopped polling, a just-opened PR, or CI that finished since the last tick.
            // Placed on its own so it's reachable whether or not a PR is currently detected.
            if let onRecheckPullRequest {
                Divider()
                Button("Check PR State", action: onRecheckPullRequest)
            }
            // Copy the worktree root (f-203) or reveal it in Finder (f-246). Both take the expanded
            // path, so the copy pastes straight into a shell. The row shows the branch, not the path —
            // unlike a parent workspace row, which renders its path as the subtitle — so the menu is
            // the only place it's reachable. For a plain worktree (f-189) that's the folder it shares
            // with its parent.
            Divider()
            Button("Copy Path") { Clipboard.write(worktree.expandedPath) }
            Button("Reveal in Finder") {
                ExternalApps.revealInFinder(URL(fileURLWithPath: worktree.expandedPath, isDirectory: true))
            }
            if let onRename {
                Divider()
                Button("Rename Branch…", action: onRename)
                    .disabled(isRenaming)
            }
            // Archive from the menu (f-98): the same soft-delete as the trailing archive button, for
            // users who reach for a right-click. Present only when `onArchive` exists (hidden while the
            // config is unparseable, matching the button). Disabled while an archive OR a rename is in
            // flight — the trailing button vanishes during a rename (replaced by a spinner), so gating on
            // `isRenaming` too keeps the menu from firing `onArchive` on a path the button closes off.
            // Not `.destructive` — archiving is recoverable — so it matches the button's plain styling.
            if let onArchive {
                Divider()
                Button("Archive Worktree", action: onArchive)
                    .disabled(isArchiving || isRenaming)
            }
        }
    }

    /// Reclaim this worktree's running session on demand (f-72) — stop its panes, freeing their
    /// processes, while the session stays cached (scrollback preserved). Disabled in the menu when
    /// the worktree isn't running, since there's nothing to reclaim.
    private func sendToIdle() {
        sessions.sendToIdle(worktree.id)
    }

    /// The trailing archive button (#89), or a spinner while the dirty-check runs. Hidden when
    /// `onArchive` is nil (config unparseable). Not `.destructive` — archiving is recoverable — so it
    /// reads as an ordinary action, not a delete. `.borderless` so the click hits only the button.
    ///
    /// A clean worktree archives with no prompt (only a *dirty* one gets the confirmation), so the
    /// tooltip is where its consequences get stated: the 1-week auto-purge (f-95), otherwise invisible
    /// until the archive modal — a surprise if the worktree is silently deleted a week later — and the
    /// discarded terminal history (f-201). The context-menu item archives just the same but has nowhere
    /// to say so; macOS doesn't surface `.help` on a menu item.
    @ViewBuilder
    private var archiveButton: some View {
        if isArchiving {
            ProgressView()
                .controlSize(.small)
        } else if let onArchive {
            Button(action: onArchive) {
                Image(systemName: "archivebox")
            }
            .buttonStyle(.borderless)
            .help(
                "Archive this worktree. Its terminal history is discarded. "
                + "Archived worktrees are permanently deleted after 1 week.")
            .accessibilityLabel("Archive worktree \(worktree.name)")
        }
    }

    /// The running status coloring the row's branch/name line — a worktree runs its own claude/shell, so
    /// it tracks its own id in the session manager exactly like `WorkspaceRow` (see `WorkspaceStatus`).
    private var status: WorkspaceStatus {
        WorkspaceStatus(id: worktree.id, sessions: sessions)
    }

    /// The state badge's tint, matching GitHub's own colors: purple for merged, red for closed. Kept an
    /// exhaustive `switch` (not a ternary) so adding a `WorktreePullRequestState` case is a compile error
    /// here — the tint can't silently fall through to the wrong color. `.open` never reaches this (it has
    /// no `badgeLabel`, so the badge isn't rendered); it returns `.clear` only to satisfy exhaustiveness.
    private func badgeTint(for state: WorktreePullRequestState) -> Color {
        switch state {
        case .open: return .clear
        case .merged: return .purple
        case .closed: return .red
        }
    }

    /// The CI dot's color (f-118): green passed, yellow running, red failed. Exhaustive `switch` so a new
    /// `WorktreeCIStatus` case is a compile error here rather than a silently-uncolored dot.
    private func ciColor(for status: WorktreeCIStatus) -> Color {
        switch status {
        case .passed: return .green
        case .running: return .yellow
        case .failed: return .red
        }
    }

    /// The dot's VoiceOver label — the color alone carries the meaning visually, so the state is spelled
    /// out for assistive tech.
    private func ciLabel(for status: WorktreeCIStatus) -> String {
        switch status {
        case .passed: return "CI passed"
        case .running: return "CI running"
        case .failed: return "CI failed"
        }
    }

    /// The approved glyph's tooltip and VoiceOver label. One glyph, two readings: I signed off on someone
    /// else's PR (f-198), or mine came back approved (f-236) — which is what tells the two apart, since the
    /// mark itself is identical. Exhaustive `switch`, like the helpers above, so a new
    /// `PullRequestApproval` case is a compile error here rather than a silently-unlabeled glyph.
    private func approvalDescription(for approval: PullRequestApproval) -> String {
        switch approval {
        case .byViewer: return "You approved this pull request"
        case .ofViewersPullRequest: return "Your pull request is approved"
        }
    }

    /// The work-status glyph's tint (f-199): orange for the author wait (blocked on someone else), blue for
    /// the CI wait (blocked on automation), gray for the parked-for-later status (deferred, not urgent).
    /// Exhaustive `switch` — matching the PR/CI helpers above — so a new `WorkStatus` case is a compile
    /// error here rather than a silently-untinted glyph.
    private func workStatusTint(for status: WorkStatus) -> Color {
        switch status {
        case .waitingForAuthorReply: return .orange
        case .waitingForCI: return .blue
        case .workOnItLater: return .gray
        }
    }

    /// The tinted work-status glyph (f-199), shared by the clickable clear-button and the display-only
    /// fallback so both render identically — only the interaction and labels around it differ.
    private func workStatusGlyph(for status: WorkStatus) -> some View {
        Image(systemName: status.systemImage)
            .font(.caption)
            .foregroundStyle(workStatusTint(for: status))
    }
}

/// Trailing sidebar marker shown only for git repositories: a single branch glyph, with no
/// label or capsule. Rendered `.secondary` (neutral) rather than git's brand orange
/// on purpose — orange is already the row's "needs attention" status color, and reusing
/// it here would blur the two signals.
///
/// SF Symbols has no Git mark, so the glyph is a bundled template SVG (`GitLogo` in
/// `Assets.xcassets`) — a redraw of the Git diamond, not the trademarked artwork. It's sized
/// against the caption text style so it tracks the row's other glyphs.
private struct GitBadge: View {
    var body: some View {
        Image("GitLogo")
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: 13, height: 13)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Git repository")
    }
}
