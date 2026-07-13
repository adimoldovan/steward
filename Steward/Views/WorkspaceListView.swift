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

    /// Whether the sidebar is filtered to only *active* workspaces (f-102): those with a running pane
    /// or a pending "needs attention" bell, plus any top-level workspace one of whose worktrees is
    /// active, plus the current selection (so the workspace being viewed is never hidden — see
    /// `sidebarItems`). Session-only (`@State`, not persisted): nothing is running right after launch, so
    /// a remembered "active-only" would open onto a near-empty sidebar — every launch starts showing all.
    /// Toggled from the sidebar toolbar's filter button.
    @State private var showActiveOnly = false

    /// Observed so the active-only filter (f-102) re-evaluates live as panes start/stop and bells fire —
    /// `sidebarItems` reads this manager's `runningWorkspaceIDs`/`attentionWorkspaceIDs`. The rows already
    /// observe it for their status dots; the list observes it too so filtered rows appear and disappear
    /// as their activity changes. A shared singleton this view doesn't own, so `@ObservedObject`.
    @ObservedObject private var sessions = TerminalSessionManager.shared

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

    /// Caches each worktree's live branch name (#72) so a worktree row can label itself by its current
    /// branch — read from git, since a rename leaves the directory name behind — without a
    /// `git symbolic-ref` per render. Refreshed at the same points as `gitDetector`, plus after a
    /// rename completes and whenever `branchWatcher` sees a `.git` branch-ref change.
    @StateObject private var branchDetector = WorktreeBranchDetector()

    /// Caches each worktree's open PR (f-116) so a worktree row can show a `PR #NNN` line without
    /// shelling out to `gh` per render. Refreshed at the same coarse points as the branch labels — the
    /// list loading/changing, the app returning to the foreground, and after a real branch change — but
    /// never on the noisy `.git` watcher (a `gh` call is network-heavy) and never on a timer. Matched by
    /// branch, so it's fed `branchDetector.branchByID`.
    @StateObject private var pullRequestDetector = WorktreePullRequestDetector()

    /// Polls the GitHub Actions CI status of each worktree whose branch has an *open* PR (f-118) so its
    /// row can show a green/yellow/red dot after the `PR #NNN` line. Unlike the PR detector this one runs
    /// a timer (CI changes during a run); it's fed the branch map and the PR map so it only polls open-PR
    /// worktrees, and it's paused while the app is inactive.
    @StateObject private var ciStatusDetector = WorktreeCIStatusDetector()

    /// Watches each top-level repo's `.git` so a branch renamed/switched in a terminal *inside the
    /// app* refreshes the sidebar labels — the lifecycle refresh points above miss it because the
    /// app never leaves the foreground and the change never touches the working tree. Its
    /// `changeCount` drives `branchDetector.refresh` below.
    @StateObject private var branchWatcher = WorktreeBranchWatcher()

    /// Fast-forward-pulls a workspace's branch from origin when it becomes active (f-103). Driven from
    /// the same `onAppear`/selection/foreground hooks that refresh git status; it throttles and runs the
    /// pull off-main itself, so calling `activate` on every tick is cheap.
    @StateObject private var autoPull = AutoPullCoordinator()

    /// The worktree whose branch the rename sheet is editing (#72), or nil when the sheet is closed.
    /// Held alongside `renameText` (the field's live value) so the alert — attached once to the whole
    /// list — knows which worktree to act on when confirmed.
    @State private var renamingWorktree: Workspace?

    /// The live text of the rename field (#72), seeded with the worktree's current branch when the
    /// sheet opens.
    @State private var renameText = ""

    /// Ids of worktrees whose branch rename is in flight (#72), so the row shows a spinner and the
    /// action is disabled until `git branch -m` finishes.
    @State private var renamingBranchIDs: Set<Workspace.ID> = []

    /// Ids of git workspaces whose worktree creation is in flight (#55), so their "+" shows a spinner
    /// and is disabled until `git worktree add` finishes — a second click can't spawn a duplicate.
    @State private var creatingWorktreeParentIDs: Set<Workspace.ID> = []

    /// Ids of worktrees whose removal is in flight (#55), disabling their delete button until
    /// `git worktree remove` finishes.
    @State private var removingWorktreeIDs: Set<Workspace.ID> = []

    /// Ids of worktrees whose archive is in flight (#89) — while the "is it dirty?" git check runs
    /// before the actual archive — so the row's archive button shows a spinner and can't double-fire.
    @State private var archivingWorktreeIDs: Set<Workspace.ID> = []

    /// Ids of worktrees whose "Check PR State" re-poll is in flight (f-184) so the row shows a spinner —
    /// otherwise the manual recheck is fire-and-forget with no visible effect when nothing changed.
    @State private var recheckingPullRequestIDs: Set<Workspace.ID> = []

    /// The dirty worktree whose archive confirmation is currently shown (#89), or nil when none is up.
    /// Archiving a worktree with uncommitted changes needs a prompt because it starts a 1-week clock
    /// that force-removes it, discarding that work. Split from `queuedDirtyArchives` so the alert is
    /// driven by a single optional with an *idempotent* dismissal (`= nil`) — matching the sibling
    /// alerts — instead of a fragile non-idempotent `removeFirst()`.
    @State private var confirmingDirtyArchive: Workspace?

    /// Dirty worktrees waiting behind `confirmingDirtyArchive` for their own confirmation (#89). Two
    /// dirty worktrees archived with near-simultaneous clicks (before either alert renders) both land
    /// here, and each is presented in turn — so neither is silently dropped. The next is promoted on
    /// the runloop tick after the current alert dismisses (see `advanceDirtyArchiveQueue`).
    @State private var queuedDirtyArchives: [Workspace] = []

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

    /// Worktree add/remove failure messages to show in an alert (#55) — most often git refusing to
    /// remove a worktree with uncommitted changes. A list (not a single value) so two operations
    /// failing close together don't overwrite each other. Empty when there's nothing to show.
    @State private var worktreeErrors: [String] = []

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
            isPresented: Binding(
                get: { externalAppError != nil },
                set: { if !$0 { externalAppError = nil } }
            )
        ) {
            Button("OK", role: .cancel) { externalAppError = nil }
        } message: {
            Text(externalAppError ?? "")
        }
        .onAppear {
            syncSelection()
            updateForeground()
            applyIdleEvictionConfig()
            purgeExpiredArchives()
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
            gitDetector.refresh(store.workspaces)
            branchDetector.refresh(store.workspaces)
            // No PR refresh here: `branchDetector.branchByID` above hasn't updated yet (its read is
            // async), and any worktree the store added/removed lands in that map, so the branch-map hook
            // below re-matches PRs once — without spawning a network `gh` call on every reorder/edit.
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
        // Tell the session manager which workspace is in the foreground so it can clear that
        // workspace's attention dot and ignore bells the user can already see (#33). Re-run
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
                purgeExpiredArchives()
                gitDetector.refresh(store.workspaces)
                branchDetector.refresh(store.workspaces)
                // Catch a PR opened, merged, or closed while the user was in another app (f-116, f-119),
                // even when the branch is unchanged — the branch-map hook alone wouldn't fire then.
                pullRequestDetector.refresh(store.workspaces, branches: branchDetector.branchByID)
                autoPull.activate(selectedWorkspace)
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

    // MARK: - Sidebar rows

    /// One rendered sidebar row: a top-level workspace or one of its worktrees (#55). Flattening the
    /// two-level tree into a single sequence of these — one row each — is what lets the sidebar use a
    /// single `ForEach` with well-defined `onMove`/`onDelete`.
    private enum SidebarItem: Identifiable {
        case workspace(Workspace)
        case worktree(Workspace)

        /// The row's id is its workspace id (worktrees are `Workspace`s too), so `List` selection and
        /// `.tag` line up with the ids the rest of the view uses.
        var id: Workspace.ID {
            switch self {
            case .workspace(let workspace), .worktree(let workspace): return workspace.id
            }
        }

        var isWorktree: Bool {
            if case .worktree = self { return true }
            return false
        }
    }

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
        return ActiveWorkspaceFilter.visible(
            roots: store.rootWorkspaces,
            worktrees: { store.worktrees(of: $0) },
            isActive: isActive
        ).flatMap { entry in
            [SidebarItem.workspace(entry.root)] + entry.worktrees.map(SidebarItem.worktree)
        }
    }

    @ViewBuilder
    private func sidebarRow(for item: SidebarItem) -> some View {
        switch item {
        case .workspace(let workspace):
            let isRepo = isGitRepository(workspace)
            WorkspaceRow(
                workspace: workspace,
                isGitRepository: isRepo,
                // The "+" adds a worktree to any top-level workspace while the config is mutable
                // (otherwise `addWorktree` would no-op behind `canMutate`). A *git repo* branches a real
                // worktree: a plain click opens the New Worktree sheet (f-104), ⇧-click skips it and
                // quick-creates a blank, random-named worktree (f-122) — the pre-sheet fast path. A
                // *non-git* workspace instead quick-creates a "plain" worktree (f-189) — a parallel
                // session sharing its folder, with no branch and no sheet — on any click.
                onAddWorktree: store.canMutate
                    ? { shiftHeld in
                        // Decide git-vs-plain from a live `.git` stat at click time, not the cached
                        // `isRepo` above: the detector cache defaults to non-git until its first off-main
                        // refresh lands, so during that brief pre-detection window a real repo would read
                        // as non-git and a click would wrongly create a plain worktree in the repo's own
                        // folder. A one-shot click can afford the synchronous stat (f-189).
                        if !workspace.isGitRepository {
                            quickCreatePlainWorktree(for: workspace)
                        } else if shiftHeld {
                            quickCreateBlankWorktree(for: workspace)
                        } else {
                            newWorktreeParent = workspace
                        }
                    } : nil,
                isCreatingWorktree: creatingWorktreeParentIDs.contains(workspace.id),
                // Right-click "Workspace Settings…" (#94), or nil (no menu) while the config is
                // unparseable — `setWorkspaceSettings` would no-op behind `canMutate`, so offering the sheet
                // would silently discard the change.
                onOpenSettings: store.canMutate ? { settingsWorkspace = workspace } : nil
            )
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
                // "Check PR State" manual override: re-discover the PR number/state and re-poll its actions
                // on demand. Needs the branch to discover the PR, so nil (menu item hidden) until it's read.
                onRecheckPullRequest: branch != nil ? { recheckPullRequest(worktree) } : nil,
                isRecheckingPullRequest: recheckingPullRequestIDs.contains(worktree.id),
                // The row archives (#89) rather than deleting: a soft, recoverable, app-only move to the
                // archive modal. Permanent `git worktree remove` happens only from that modal or the
                // 1-week auto-purge. Nil (button disabled) while the config is unparseable.
                onArchive: store.canMutate ? { archiveWorktree(worktree) } : nil,
                isArchiving: archivingWorktreeIDs.contains(worktree.id),
                // Rename edits the branch ref, so it needs a mutable config and a resolvable branch to
                // rename from — nil (hiding the menu item) while the config is unparseable or the
                // branch hasn't been read yet (or is detached, where there's no branch to move).
                onRename: store.canMutate && branch != nil ? { beginRename(worktree) } : nil,
                isRenaming: renamingBranchIDs.contains(worktree.id)
            )
        }
    }

    // MARK: - Sidebar

    private var sidebar: some View {
        List(selection: $selection) {
            if let loadError = store.loadError {
                loadErrorBanner(loadError)
            }
            // A single flat row per item — top-level workspaces each immediately followed by their
            // git worktrees as indented sub-rows (#55). One row per `ForEach` element (never a
            // nested `ForEach`) is what keeps `onMove`/`onDelete` well-defined: their offsets index
            // this exact `sidebarItems` array, and the handlers translate them (worktrees aren't
            // reorderable; deleting a worktree row routes through `git worktree remove`).
            ForEach(sidebarItems) { item in
                sidebarRow(for: item)
                    .tag(item.id)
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
            if store.loadError == nil {
                if store.workspaces.isEmpty {
                    emptyState
                } else if showActiveOnly && sidebarItems.isEmpty {
                    // The filter is on but nothing is active (f-102): show why the sidebar is blank rather
                    // than an empty list, and point at the toggle. Distinct from the no-workspaces state.
                    noActiveState
                }
            }
        }
        // Surface worktree add/remove failures (e.g. git refusing to remove a dirty worktree #55).
        // Messages accumulate so two operations failing close together don't clobber each other.
        .alert(
            "Worktree Error",
            isPresented: Binding(
                get: { !worktreeErrors.isEmpty },
                set: { if !$0 { worktreeErrors = [] } }
            )
        ) {
            Button("OK", role: .cancel) { worktreeErrors = [] }
        } message: {
            Text(worktreeErrors.joined(separator: "\n\n"))
        }
        // Rename a worktree's branch (#72). Hosted on its own zero-size background view rather than
        // stacked as a second `.alert` on the List: two `.alert(isPresented:)` on one view can
        // suppress each other in SwiftUI, so the error alert above and this one get separate hosts.
        // The target is held in `renamingWorktree`; the field is seeded with the current branch when
        // opened.
        .background {
            Color.clear
                .alert(
                    "Rename Branch",
                    isPresented: Binding(
                        get: { renamingWorktree != nil },
                        set: { if !$0 { renamingWorktree = nil } }
                    )
                ) {
                    TextField("Branch name", text: $renameText)
                    Button("Cancel", role: .cancel) { renamingWorktree = nil }
                    Button("Rename") { commitRename() }
                        .disabled(!canCommitRename)
                } message: {
                    Text("Rename this worktree's git branch. The worktree folder is unchanged.")
                }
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
        .focusedSceneValue(\.workspaceMenuActions, WorkspaceMenuActions(
            canAdd: store.canMutate,
            addWorkspace: addWorkspace,
            showArchived: { showingArchive = true },
            reload: store.load
        ))
        // The archive modal (#89): every archived worktree with unarchive / permanent-delete actions.
        .sheet(isPresented: $showingArchive) {
            ArchivedWorktreesView(
                store: store,
                deletingIDs: removingWorktreeIDs,
                onDelete: { permanentlyDeleteWorktree($0, force: false) }
            )
        }
        // The per-workspace settings sheet (#94, #95): the issues/PR toggles, issue source, Fizzy board
        // id, gh-command override, and the custom commands (f-105) for the right-clicked workspace (or
        // the workspace whose commands "+" was clicked). Edits are committed together on Done: the
        // settings fields through `store.setWorkspaceSettings` and the commands through `store.setCommands`
        // — two focused writes that the store publishes, so the detail's panes react immediately.
        .sheet(item: $settingsWorkspace) { workspace in
            WorkspaceSettingsView(workspace: workspace) { settings, commands in
                store.setWorkspaceSettings(settings, for: workspace.id)
                // Only rewrite commands when they actually changed, so a settings-only Done doesn't
                // trigger a second file write and detail re-publish for an untouched command list.
                if commands != workspace.commandList {
                    store.setCommands(commands, for: workspace.id)
                }
            }
        }
        // The New Worktree sheet (f-104): pick a source — blank, an issue (the workspace's configured
        // GitHub/Fizzy source), a pull request, or a prompt file — for the "+"-clicked repo. On Create
        // the chosen `NewWorktreeSource` is dispatched to the matching handler (the same issue/PR/blank
        // paths the context menus already use, plus the prompt path).
        .sheet(item: $newWorktreeParent) { parent in
            NewWorktreeSheet(
                parentName: parent.name,
                suggestedName: suggestedWorktreeName(for: parent),
                issueSource: issueSource(for: parent),
                showsIssues: parent.showsIssues,
                showsPullRequests: parent.showsPullRequests,
                fetchPullRequests: {
                    await GitHubPullRequestsReader.read(
                        workspaceRoot: URL(fileURLWithPath: parent.expandedPath, isDirectory: true),
                        filter: parent.resolvedPullRequestsFilter,
                        gh: parent.resolvedGhCommand)
                },
                loadUsedNames: { await usedWorktreeNames(for: parent) },
                // Linear worktree source (f-117): the personal API key lives in the Keychain (global, not
                // per-workspace), and a looked-up issue resolves to a source-agnostic `Issue`, so Create
                // flows through the same `createWorktree(from:)` → `.issue` path as GitHub/Fizzy.
                isLinearConfigured: { LinearKeychain.isConfigured },
                saveLinearKey: { LinearKeychain.save($0) },
                fetchLinearIssue: { identifier in
                    guard let apiKey = LinearKeychain.read() else {
                        return .unavailable("No Linear API key set.")
                    }
                    return await LinearIssueReader.read(identifier: identifier, apiKey: apiKey)
                },
                onCreate: { source in createWorktree(from: source, for: parent) }
            )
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
                        get: { confirmingDirtyArchive != nil },
                        set: { if !$0 { advanceDirtyArchiveQueue() } }
                    ),
                    presenting: confirmingDirtyArchive
                ) { worktree in
                    Button("Cancel", role: .cancel) { advanceDirtyArchiveQueue() }
                    Button("Archive", role: .destructive) {
                        commitArchive(worktree)
                        advanceDirtyArchiveQueue()
                    }
                } message: { worktree in
                    Text(
                        "\"\(worktree.name)\" has uncommitted changes. It stays on disk while archived, "
                        + "but archived worktrees are permanently deleted after 1 week — discarding "
                        + "those changes. Commit first if you want to keep them.")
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
                    ? { openIssueInWorktree($0, on: workspace) } : nil,
                // Same gate for the PRs-pane "open in a new worktree" (#82).
                onOpenPullRequestInWorktree: repoParent(of: workspace) != nil
                    ? { openPullRequestInWorktree($0, on: workspace) } : nil,
                // Open this workspace's settings sheet from the commands pane's "+" (f-105), where
                // commands are managed. Gated on `canMutate` like the row's "Workspace Settings…"
                // menu: nil while the config is unparseable disables the pane's "+" rather than
                // opening a sheet whose edits the store's guard would drop.
                onOpenSettings: store.canMutate
                    ? { settingsWorkspace = workspace } : nil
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
        // Also disabled while the active-only filter hides rows (f-102): a drag's offsets index the
        // filtered list, but `store.moveRoots` reorders the *full* root list — with roots missing, the
        // translated ordinals wouldn't line up and a reorder could scramble the persisted order. Show-all
        // is the only state where a drag is unambiguous.
        guard store.canMutate, !showActiveOnly else { return nil }
        return { moveWorkspaces(from: $0, to: $1) }
    }

    private var deleteAction: ((IndexSet) -> Void)? {
        guard store.canMutate else { return nil }
        return { deleteWorkspaces($0) }
    }

    /// Reorder the top-level workspaces via a sidebar drag. `source`/`destination` index into
    /// `sidebarItems` (the flat list of rows); worktree sub-rows aren't reorderable, so a drag that
    /// touches one is ignored, and the remaining workspace offsets are translated to their ordinals
    /// among the roots before handing them to `store.moveRoots`, which keeps each root's worktrees
    /// grouped beneath it (#55).
    private func moveWorkspaces(from source: IndexSet, to destination: Int) {
        let items = sidebarItems
        guard source.allSatisfy({ $0 < items.count && !items[$0].isWorktree }) else { return }

        let workspaceOffsets = items.indices.filter { !items[$0].isWorktree }
        let ordinalByOffset = Dictionary(
            uniqueKeysWithValues: workspaceOffsets.enumerated().map { ($1, $0) })
        let sourceOrdinals = source.compactMap { ordinalByOffset[$0] }
        guard sourceOrdinals.count == source.count else { return }
        // Insertion point among the roots = how many workspace rows sit before the drop index.
        let destinationOrdinal = workspaceOffsets.filter { $0 < destination }.count

        store.moveRoots(fromOffsets: IndexSet(sourceOrdinals), toOffset: destinationOrdinal)
    }

    /// Delete rows at `offsets` (into `sidebarItems`). A workspace row cascades to its worktrees
    /// (#55): the parent and its worktree children are removed together, each one's persisted state
    /// (live terminal/files sessions and split-layout keys) reclaimed via `WorkspaceEvictor` first —
    /// the store mutation alone would drop the rows but leave that state orphaned with no UI to reach
    /// (#53). The git worktrees themselves are left on disk here: deleting a whole workspace
    /// shouldn't run a destructive `git worktree remove` that could fail on (or discard) uncommitted
    /// work. A worktree row instead *archives* (#89) — the same soft, recoverable move as its archive
    /// button — so the Delete key never runs an irreversible `git worktree remove` either.
    private func deleteWorkspaces(_ offsets: IndexSet) {
        let items = sidebarItems
        var idsToRemove = Set<Workspace.ID>()
        for offset in offsets where offset < items.count {
            switch items[offset] {
            case .workspace(let root):
                idsToRemove.insert(root.id)
                // Cascade over *all* children including archived (#89): an archived worktree stays in
                // the store, so if it isn't reclaimed here it's stranded with a parentID that no longer
                // resolves — its state leaked and its archive-modal Delete/purge dead (both need the
                // parent).
                for child in store.allWorktrees(of: root.id) { idsToRemove.insert(child.id) }
            case .worktree(let worktree):
                archiveWorktree(worktree)
            }
        }
        guard !idsToRemove.isEmpty else { return }
        // Confirm-then-evict the subtree (root + its worktree children). Deleting evicts each files
        // session, dropping every open editor buffer, so — like quit (#47) and dirty-tab-close (#23) —
        // the discard is confirmed first (f-82). A Cancel / failed-save aborts before anything is
        // evicted, and returns false so the rows stay in the store.
        guard WorkspaceEvictor.confirmAndEvict(ids: idsToRemove) else { return }
        // Drop any Claude live-session sidecars in the deleted subtree (f-189) — the parent's and its
        // plain children's; a no-op for ids that never had one. Transcripts are left untouched.
        for id in idsToRemove { ClaudeSpaceStore.shared.removeSpace(id) }
        store.remove(ids: idsToRemove)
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

    /// Dispatch a `NewWorktreeSource` chosen in the sheet (f-104) to the matching creation handler for
    /// `parent` (a top-level git repo). Blank and prompt create a fresh branch + worktree; issue and PR
    /// reuse the existing context-menu handlers, so their dedup/attach/checkout behaviour is unchanged.
    private func createWorktree(from source: NewWorktreeSource, for parent: Workspace) {
        switch source {
        case .blank(let name):
            createBlankWorktree(named: name, for: parent)
        case .issue(let issue):
            openIssueInWorktree(issue, on: parent)
        case .pullRequest(let pullRequest):
            openPullRequestInWorktree(pullRequest, on: parent)
        case .prompt(let name, let contents):
            openPromptInWorktree(named: name, contents: contents, on: parent)
        }
    }

    /// Quick-create a blank worktree with a generator-suggested random name (f-122) — the ⇧-click of the
    /// "+" button, which skips the New Worktree sheet to restore the pre-sheet fast path. The name comes
    /// from `suggestedWorktreeName` (the same source that prefills the sheet's Blank tab), so it's already
    /// known-unused; a rare branch collision is caught at creation like any other blank worktree.
    private func quickCreateBlankWorktree(for parent: Workspace) {
        createBlankWorktree(named: suggestedWorktreeName(for: parent), for: parent)
    }

    /// Quick-create a "plain" worktree of a non-git workspace (f-189) and select it — the "+" on a
    /// non-git top-level row. There's no branch or `git worktree` to make: it's a second, independent
    /// terminal/files/browser session sharing `parent`'s folder, so this just builds the child via
    /// `Workspace.forPlainWorktree` and adds it (synchronously — no git to await, so no spinner gate).
    /// The name is a generator pick that avoids the parent's existing worktree children; a plain
    /// worktree touches nothing on disk, so a distinct sidebar label is the only collision to avoid.
    /// Guarded to top-level non-git parents so it can't be reached for a repo or a nested worktree.
    private func quickCreatePlainWorktree(for parent: Workspace) {
        // Live `.git` stat, not the cached detector, so this can't be fooled by the pre-detection window
        // into creating a plain worktree inside a real repo's folder (matches the dispatch above, f-189).
        guard store.canMutate, parent.parentID == nil, !parent.isGitRepository else { return }
        let spaces = ClaudeSpaceStore.shared
        // Register the parent as a Claude "space" before it starts sharing its cwd (f-189): once plain
        // children live in the same folder, the parent's default `--continue` would resume whichever of
        // them ran most recently instead of the parent's own chat. Adopt the parent's *current* most-
        // recent conversation (what `--continue` resolves to now, unambiguously the parent's since no
        // child has run yet) so its pane keeps resuming that exact session; fall back to a fresh id when
        // it has never run claude here. `ensureSpace` is a one-time seed — it won't clobber a live id the
        // SessionStart hook has since recorded.
        spaces.ensureSpace(
            parent.id,
            sessionID: ClaudeSessionStore.mostRecentSessionID(forWorkspacePath: parent.expandedPath)
                ?? UUID().uuidString)

        // Exclude archived children too (`allWorktrees`), so a fresh label can't collide with one sitting
        // in the archive and reappear once it's unarchived.
        let used = Set(store.allWorktrees(of: parent.id).map(\.name))
        let name = WorktreeNameGenerator.generate(excluding: used)
        let child = Workspace.forPlainWorktree(
            name: name, parentPath: parent.path, parentID: parent.id,
            commands: parent.commands, browserURL: parent.browserURL)
        // Register the child as its own space with a fresh session, so its pane launches isolated from
        // the first spawn rather than racing `ensureSpace` in the session provider.
        spaces.seedSpace(child.id, sessionID: UUID().uuidString)
        if store.addWorktree(child) {
            selection = child.id
        } else {
            spaces.removeSpace(child.id)  // creation lost the race — don't strand the sidecar
        }
    }

    /// Create a blank git worktree named `name` under `parent` and select it (f-104) — the sheet's
    /// Blank tab. `git worktree add -b <name>` creates the branch and the worktree at
    /// `<repo>-worktrees/<name>`; on success a nested `Workspace` is added and selected so the user
    /// drops straight into it, on failure the git message is shown in an alert. The name is validated
    /// in the sheet (format + collision), so this always creates a fresh branch.
    private func createBlankWorktree(named name: String, for parent: Workspace) {
        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            await addWorktree(
                named: name, for: parent, repoURL: repoURL,
                container: worktreeContainer(for: repoURL), newBranch: true)
        }
    }

    /// Create a blank worktree named `name`, then seed it from a prompt (f-104) — the sheet's Prompt
    /// tab. After the worktree lands and its nested `Workspace` is inserted+selected, the prompt is
    /// pre-typed — unsubmitted — into that worktree's Claude pane, so the user reviews it and presses
    /// Enter to run it. That pre-typed seed is the sole delivery: no file is written into the worktree
    /// (f-128 dropped the `PROMPT.md` staging f-104 added). The session is created eagerly here (rather
    /// than waiting for the detail view) so the seed is armed on the claude pane regardless of when the
    /// view mounts; `session(for:)` is idempotent, so the view reuses it.
    private func openPromptInWorktree(named name: String, contents: String, on parent: Workspace) {
        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let container = worktreeContainer(for: repoURL)
            guard let child = await addWorktree(
                named: name, for: parent, repoURL: repoURL, container: container, newBranch: true)
            else { return }
            TerminalSessionManager.shared.session(for: child).claude.seedInput(contents)
        }
    }

    /// A generator-suggested, currently-unused worktree name for `parent`, used to prefill the sheet's
    /// Blank tab (f-104). Excludes existing worktree children and sibling-container folders — both read
    /// synchronously so the sheet opens without waiting. Local branches aren't consulted here (that
    /// needs a git call); the sheet's async `usedWorktreeNames` covers them for live validation, and a
    /// rare branch collision is caught at creation.
    private func suggestedWorktreeName(for parent: Workspace) -> String {
        let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        let container = worktreeContainer(for: repoURL)
        var used = Set(store.worktrees(of: parent.id).map(\.name))
        used.formUnion((try? FileManager.default.contentsOfDirectory(atPath: container.path)) ?? [])
        return WorktreeNameGenerator.generate(excluding: used)
    }

    /// The full set of names already taken under `parent` (f-104): existing worktree children, local
    /// branches, and sibling-container folders — the same exclusion `createBlankWorktree`'s branch
    /// creation would collide with. Async for the git branch read; the sheet uses it to validate the
    /// editable blank/prompt names for collisions.
    private func usedWorktreeNames(for parent: Workspace) async -> Set<String> {
        let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        let container = worktreeContainer(for: repoURL)
        var used = Set(store.worktrees(of: parent.id).map(\.name))
        used.formUnion(await GitWorktreeService.existingBranchNames(in: repoURL))
        used.formUnion((try? FileManager.default.contentsOfDirectory(atPath: container.path)) ?? [])
        return used
    }

    /// The `IssuesView.Source` for `parent`'s configured issue source (f-104), mirroring
    /// `WorkspaceView.issuesViewSource`: GitHub issues or the Fizzy board's cards. Supplies the New
    /// Worktree sheet's Issue tab with its label, fetch, and (Fizzy-with-no-board) "not configured" state.
    private func issueSource(for parent: Workspace) -> IssuesView.Source {
        let root = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
        switch parent.resolvedIssueSource {
        case .github: return .github(root: root, gh: parent.resolvedGhCommand)
        case .fizzy: return .fizzy(root: root, boardID: parent.fizzyBoard)
        }
    }

    /// Create a worktree named after an issue (#80, #96) — the issues-pane context menu action, shared by
    /// GitHub issues and Fizzy cards since both are `Issue`s. The branch and folder are the issue's
    /// `worktreeName` (`issue-gh-<number>` for GitHub, `card-fz-<number>` for Fizzy). `workspace` is whichever
    /// workspace's issues are shown; the worktree is created under its top-level repo (`repoParent`), so
    /// right-clicking from an already-nested worktree still branches off the parent repo.
    ///
    /// The name is fixed (unlike the random "+"), so it can already be taken. Handled in order: an
    /// existing worktree child for it is simply selected; an existing *branch* with no worktree — a prior
    /// worktree removed but its branch left behind (`git worktree remove` doesn't delete the branch), or a
    /// branch made outside Steward — is *attached* (`git worktree add` with no `-b`) rather than erroring
    /// on a duplicate branch; otherwise a fresh branch and worktree are created like the "+".
    private func openIssueInWorktree(_ issue: Issue, on workspace: Workspace) {
        guard let parent = repoParent(of: workspace) else { return }
        let name = issue.worktreeName

        if let existing = store.worktrees(of: parent.id).first(where: { $0.name == name }) {
            selection = existing.id
            return
        }

        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            // Reuse the branch when it already exists (attach, no `-b`); create it otherwise.
            let branchExists = await GitWorktreeService.existingBranchNames(in: repoURL).contains(name)
            await addWorktree(
                named: name, for: parent, repoURL: repoURL,
                container: worktreeContainer(for: repoURL), newBranch: !branchExists)
        }
    }

    /// Create a worktree that checks out a PR (#82) — the PRs-pane context menu action. The folder is
    /// `pr-<number>` (see `GitHubPullRequest.worktreeName`); the checked-out branch is the PR's own head
    /// branch, not `pr-N`. Like `openIssueInWorktree`, the worktree is created under `workspace`'s
    /// top-level repo (`repoParent`), so right-clicking from an already-nested worktree still branches
    /// off the parent repo.
    ///
    /// The `pr-N` folder name is fixed, so it can already be taken: an existing worktree child is
    /// simply selected (like issues). Otherwise the PR is fetched and checked out into a fresh worktree
    /// (`git worktree add --detach` + `gh pr checkout`, which unlike a plain issue branch pulls the
    /// PR's actual code and sets up push tracking). The checked-out branch is the PR's own head branch,
    /// not `pr-N`; when that branch already exists locally (a prior checkout whose worktree was
    /// removed), `gh` reuses it, so there's no separate attach path to maintain.
    private func openPullRequestInWorktree(_ pullRequest: GitHubPullRequest, on workspace: Workspace) {
        guard let parent = repoParent(of: workspace) else { return }
        let name = pullRequest.worktreeName

        if let existing = store.worktrees(of: parent.id).first(where: { $0.name == name }) {
            selection = existing.id
            return
        }

        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let container = worktreeContainer(for: repoURL)
            await addPullRequestWorktree(
                number: pullRequest.number, named: name, for: parent,
                repoURL: repoURL, container: container)
        }
    }

    /// Run a worktree-creation `body` under `parent`'s spinner gate (#55): a no-op if a creation is
    /// already in flight for this repo — so a double click, or two quick issue/PR right-clicks, can't
    /// spawn duplicates — otherwise mark it in flight, run `body`, and clear the gate when it
    /// finishes. Shared by the random "+" (`createWorktree`), the issue action (`openIssueInWorktree`
    /// #80), and the PR action (`openPullRequestInWorktree` #82), which differ only in how they pick
    /// the worktree name and populate it.
    private func runWorktreeCreation(for parent: Workspace, _ body: @escaping () async -> Void) {
        guard !creatingWorktreeParentIDs.contains(parent.id) else { return }
        creatingWorktreeParentIDs.insert(parent.id)
        Task {
            defer { creatingWorktreeParentIDs.remove(parent.id) }
            await body()
        }
    }

    /// The sibling worktree container for a repo: `<repo>-worktrees/`, where each worktree lives in a
    /// `<name>` leaf. Shared by the random-name "+" and the issue (#80) and PR (#82) context menus.
    private func worktreeContainer(for repoURL: URL) -> URL {
        repoURL.deletingLastPathComponent()
            .appendingPathComponent(repoURL.lastPathComponent + "-worktrees", isDirectory: true)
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

    /// Shared worktree-creation tail (#55, #80): `git worktree add` — creating branch `name` when
    /// `newBranch`, else attaching the already-existing branch of that name — at `<container>/<name>`
    /// in `repoURL`, then insert the nested `Workspace` and select it. Callers own the
    /// `creatingWorktreeParentIDs` spinner gate (see `runWorktreeCreation`).
    @discardableResult
    private func addWorktree(
        named name: String, for parent: Workspace, repoURL: URL, container: URL, newBranch: Bool
    ) async -> Workspace? {
        let worktreeURL = container.appendingPathComponent(name, isDirectory: true)
        let result = await GitWorktreeService.addWorktree(
            branch: name, at: worktreeURL, in: repoURL, newBranch: newBranch)
        return insertWorktree(result, named: name, for: parent, at: worktreeURL)
    }

    /// Worktree-creation tail for a PR (#82): fetch and check out PR `number` into a fresh `pr-N`
    /// folder (`<container>/<name>`) in `repoURL` — the checked-out branch is the PR's own head branch,
    /// not `name` — then insert the nested `Workspace` and select it. The check-out mechanics live in
    /// `GitWorktreeService`; this only shares the post-creation insert/select/error handling with
    /// `addWorktree`. Callers own the spinner gate.
    private func addPullRequestWorktree(
        number: Int, named name: String, for parent: Workspace, repoURL: URL, container: URL
    ) async {
        let worktreeURL = container.appendingPathComponent(name, isDirectory: true)
        let result = await GitWorktreeService.addPullRequestWorktree(
            number: number, at: worktreeURL, in: repoURL, gh: parent.resolvedGhCommand)
        insertWorktree(result, named: name, for: parent, at: worktreeURL)
    }

    /// Handle a `GitWorktreeService` creation result (#55, #80, #82): on success insert the nested
    /// `Workspace` and select it so the user drops straight into it, returning it so a caller can act
    /// on the new worktree (f-104's prompt path seeds its Claude pane). On a git failure the message
    /// goes to the error alert; if the worktree lands on disk but the list changed during the await so
    /// it can't be added, the user is told where it is and how to remove it rather than silently
    /// orphaning it. Returns nil on any failure (git error, or couldn't be added).
    @discardableResult
    private func insertWorktree(
        _ result: Result<Void, GitWorktreeService.Failure>,
        named name: String, for parent: Workspace, at worktreeURL: URL
    ) -> Workspace? {
        switch result {
        case .success:
            let child = Workspace.forWorktree(
                name: name, at: worktreeURL, parentID: parent.id,
                commands: parent.commands, ghCommand: parent.ghCommand)
            if store.addWorktree(child) {
                selection = child.id
                return child
            } else {
                worktreeErrors.append(
                    "Created the worktree at \(worktreeURL.path), but couldn't add it to the "
                    + "sidebar (the workspace list changed). Remove it with:\n"
                    + "git worktree remove \(worktreeURL.path)")
                return nil
            }
        case .failure(let failure):
            worktreeErrors.append(failure.message)
            return nil
        }
    }

    /// Open the rename sheet for `worktree` (#72), seeding the field with its current branch (from the
    /// detector cache) so the user edits from the existing name rather than a blank field. Only
    /// reached when that branch is known — `onRename` is nil otherwise — so the `worktree.name`
    /// fallback is just belt-and-suspenders.
    private func beginRename(_ worktree: Workspace) {
        renameText = branchDetector.branchByID[worktree.id] ?? worktree.name
        renamingWorktree = worktree
    }

    /// Whether the rename sheet's "Rename" button is enabled: a non-empty name that actually differs
    /// from the current branch, and only while that branch is still known. Blocks the invalid confirms
    /// (empty, unchanged, or a branch that went detached while the sheet was open) at the button rather
    /// than routing them through `renameBranch` to no-op or pop an error alert. The service-side guards
    /// stay as defense-in-depth.
    private var canCommitRename: Bool {
        guard let worktree = renamingWorktree,
              let current = branchDetector.branchByID[worktree.id] else { return false }
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed != current
    }

    /// Confirm the rename sheet: rename the pending worktree's branch to the field's value, then close
    /// the sheet. Reads the target before clearing `renamingWorktree` so the async work has it.
    private func commitRename() {
        guard let worktree = renamingWorktree else { return }
        renamingWorktree = nil
        renameWorktreeBranch(worktree, to: renameText)
    }

    /// Rename `worktree`'s branch to `newName` via `git branch -m` in the parent repo (#72). The
    /// worktree directory is left untouched — only the branch ref moves — so the live terminals/browser
    /// rooted at the path keep working; the sidebar picks up the new name on the branch-detector refresh
    /// this kicks off. A git failure (e.g. an invalid or already-taken name) goes to the shared error
    /// alert.
    ///
    /// The old branch name is read *live* from the worktree here, not from the detector cache: the
    /// cache lags git (a refresh is fire-and-forget, and the spinner clears before it publishes), so
    /// trusting it could feed a stale name to `git branch -m <stale> …` and fail spuriously — e.g. a
    /// second rename fired before the first's refresh landed. Reading it fresh closes that race, and a
    /// nil (the worktree went to a detached HEAD in the meantime) surfaces a clear message.
    private func renameWorktreeBranch(_ worktree: Workspace, to newName: String) {
        guard !renamingBranchIDs.contains(worktree.id),
              let parentID = worktree.parentID,
              let parent = store.workspaces.first(where: { $0.id == parentID })
        else { return }
        renamingBranchIDs.insert(worktree.id)
        Task {
            defer { renamingBranchIDs.remove(worktree.id) }

            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let worktreeURL = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
            guard let oldName = await GitWorktreeService.currentBranch(at: worktreeURL) else {
                worktreeErrors.append(
                    "Couldn't rename the branch: the worktree at \(worktreeURL.path) has no "
                    + "checked-out branch (detached HEAD).")
                return
            }
            switch await GitWorktreeService.renameBranch(from: oldName, to: newName, in: repoURL) {
            case .success:
                branchDetector.refresh(store.workspaces)
            case .failure(let failure):
                worktreeErrors.append(failure.message)
            }
        }
    }

    // MARK: - Archive (#89)

    /// Archive a worktree from its sidebar row (#89): a soft, app-only, recoverable move to the
    /// archive modal — nothing is removed from disk. First checks whether the worktree is dirty; if it
    /// has uncommitted work, defer to a confirmation (`pendingDirtyArchive`) since archiving starts the
    /// 1-week clock that eventually force-discards those changes. A clean worktree archives straight
    /// away. The `archivingWorktreeIDs` gate spins the row's button and blocks a double-click while the
    /// dirty check runs.
    private func archiveWorktree(_ worktree: Workspace) {
        guard !archivingWorktreeIDs.contains(worktree.id) else { return }
        // Only a git-backed worktree (f-189) has a git worktree on disk to `git status`; a plain worktree
        // shares its parent's folder and has no uncommitted work of its own to warn about, so archive it
        // straight away, skipping the dirty-check (and its spinner) the git path runs.
        guard worktree.isGitBackedWorktree else {
            commitArchive(worktree)
            return
        }
        archivingWorktreeIDs.insert(worktree.id)
        Task {
            defer { archivingWorktreeIDs.remove(worktree.id) }
            let worktreeURL = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
            if await GitWorktreeService.hasUncommittedChanges(at: worktreeURL) {
                // Skip if this worktree is already the shown or a queued confirmation — the row stays
                // visible while its prompt waits behind another's, and a second click shouldn't stack a
                // duplicate prompt for the same worktree.
                guard confirmingDirtyArchive?.id != worktree.id,
                      !queuedDirtyArchives.contains(where: { $0.id == worktree.id }) else { return }
                queuedDirtyArchives.append(worktree)
                presentNextDirtyArchiveIfIdle()
            } else {
                commitArchive(worktree)
            }
        }
    }

    /// Perform the archive (#89): stamp the store entry archived and stop its live terminal/shell
    /// session so no process keeps running invisibly. Persisted session state (scrollback, the Claude
    /// resume id, pane layout) is deliberately *kept* — only the running session is torn down — so
    /// unarchive drops the user back where they left off. Shared by the clean path and the dirty
    /// confirmation.
    private func commitArchive(_ worktree: Workspace) {
        store.archive(id: worktree.id)
        TerminalSessionManager.shared.evict(worktree.id)
    }

    /// Promote the next queued dirty-archive (#89) into the shown confirmation, if no prompt is
    /// currently up and one is waiting. Called when a worktree is first enqueued and (via a runloop
    /// tick) after each prompt is answered.
    private func presentNextDirtyArchiveIfIdle() {
        guard confirmingDirtyArchive == nil, !queuedDirtyArchives.isEmpty else { return }
        confirmingDirtyArchive = queuedDirtyArchives.removeFirst()
    }

    /// Dismiss the current dirty-archive confirmation (#89) and present the next queued one. Clearing
    /// `confirmingDirtyArchive` is idempotent, so it's safe that both the button action and the alert's
    /// dismissal binding call this. Promotion of the next item is deferred to the following runloop
    /// tick via `Task { @MainActor }` so the current alert's dismissal fully commits first — presenting
    /// a fresh alert inside the same dismissal transaction can be silently dropped by SwiftUI.
    private func advanceDirtyArchiveQueue() {
        confirmingDirtyArchive = nil
        Task { @MainActor in presentNextDirtyArchiveIfIdle() }
    }

    /// Permanently delete an archived worktree (#89): `git worktree remove <path>` in the parent repo,
    /// then reclaim its persisted state and drop the entry. `force` is false for the modal's Delete
    /// button — git refuses a dirty worktree and the message is surfaced, so nothing is lost by
    /// accident — and true for the auto-purge, where a worktree archived over a week ago is disposed of
    /// even if dirty. `suppressError` is set by the auto-purge so a deterministically-failing target
    /// (e.g. the parent repo moved) doesn't pop the error alert on every foreground; the interactive
    /// Delete leaves it false so the user still sees why a delete didn't happen. The `removingWorktreeIDs`
    /// gate blocks a double-click and spins the modal row.
    private func permanentlyDeleteWorktree(_ worktree: Workspace, force: Bool, suppressError: Bool = false) {
        guard !removingWorktreeIDs.contains(worktree.id) else { return }
        // f-108: every path below evicts the worktree's files session (`dropArchivedEntry` →
        // `WorkspaceEvictor.evictPersistedState`), silently dropping any unsaved editor buffer — archiving
        // keeps that session alive, and an unsaved buffer leaves the file unchanged on disk so non-force
        // `git worktree remove` succeeds rather than refusing. So confirm the discard first, before any
        // eviction (this also covers the orphan-drop early return below). `force == false` is the
        // interactive Delete; the auto-purge (`force == true`) is deliberate disposal and must not prompt.
        guard WorkspaceEvictor.confirmDeletingArchivedWorktree(id: worktree.id, force: force) else { return }
        // Only a git-backed worktree (f-189) has a `git worktree` on disk to remove. A plain worktree
        // shares its parent's folder — running `git worktree remove` would target the parent's path (and
        // fail) — so just reclaim its session state and drop the entry, like the orphan case below; the
        // shared folder is the parent's and is never touched.
        guard worktree.isGitBackedWorktree else {
            dropArchivedEntry(worktree.id)
            return
        }
        // No resolvable parent repo to run `git worktree remove` in (only reachable via a hand-edited
        // orphan, since the app cascades archived children on a parent delete). There's nothing to
        // remove on disk against, so just drop the app entry — otherwise the modal's Delete would
        // silently do nothing and the purge would retry it every foreground forever.
        guard let parentID = worktree.parentID,
              let parent = store.workspaces.first(where: { $0.id == parentID })
        else {
            dropArchivedEntry(worktree.id)
            return
        }
        removingWorktreeIDs.insert(worktree.id)
        Task {
            defer { removingWorktreeIDs.remove(worktree.id) }

            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let worktreeURL = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)

            switch await GitWorktreeService.removeWorktree(at: worktreeURL, in: repoURL, force: force) {
            case .success:
                dropArchivedEntry(worktree.id)
            case .failure(let failure):
                // If the worktree directory is already gone (removed outside Steward), git errors but
                // there's nothing left to remove — drop the app entry anyway so a stale archive can't
                // wedge the purge (or a dead Delete button) forever. Otherwise surface the message,
                // unless the auto-purge asked us to stay quiet.
                if !FileManager.default.fileExists(atPath: worktreeURL.path) {
                    dropArchivedEntry(worktree.id)
                } else if !suppressError {
                    worktreeErrors.append(failure.message)
                }
            }
        }
    }

    /// Reclaim an archived worktree's persisted state and drop its entry (#89) — the shared tail of a
    /// successful permanent delete and of the "already gone from disk" cleanup.
    private func dropArchivedEntry(_ id: Workspace.ID) {
        WorkspaceEvictor.evictPersistedState(for: id)
        // Drop this space's Claude live-session sidecar (f-189) — no-op for a git-backed worktree, which
        // has none. The shared transcript store is never touched.
        ClaudeSpaceStore.shared.removeSpace(id)
        store.remove(ids: [id])
    }

    /// Permanently delete every archived worktree past its 1-week retention (#89). Run on appear and on
    /// return to the foreground (the app can stay open for days, so a launch-only check would miss
    /// windows crossing while it runs). Uses `--force` (`force: true`): the user archived these over a
    /// week ago, so they're disposed of even if dirty rather than lingering forever. `suppressError` so
    /// a target that keeps failing doesn't re-alert on every foreground. Each still routes through
    /// `permanentlyDeleteWorktree`'s in-flight gate, so an already-running delete isn't duplicated.
    private func purgeExpiredArchives() {
        for id in store.expiredArchivedIDs() {
            guard let worktree = store.workspaces.first(where: { $0.id == id }) else { continue }
            permanentlyDeleteWorktree(worktree, force: true, suppressError: true)
        }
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

/// One sidebar row: a running-status dot, the workspace name + path, and — only for git
/// repositories — a trailing git badge. Non-git folders show no trailing marker.
private struct WorkspaceRow: View {
    let workspace: Workspace

    /// Cached git-repository status passed down from `WorkspaceListView` (via
    /// `GitRepositoryDetector`) rather than recomputed here: this row re-renders on every
    /// session change, and a filesystem `stat` per render would be wasteful.
    let isGitRepository: Bool

    /// Action for the trailing "+" that adds a worktree (#55), or nil to hide it while the config is
    /// unparseable. When set, the button is shown after the git badge. On a git repo the `Bool` is
    /// whether ⇧ was held at click time (f-122): false opens the New Worktree sheet, true quick-creates
    /// a blank worktree. On a non-git workspace it adds a plain worktree (f-189) regardless of ⇧.
    let onAddWorktree: ((_ shiftHeld: Bool) -> Void)?

    /// True while this workspace's worktree creation is in flight (#55): the "+" becomes a spinner
    /// and is disabled so a second click can't spawn a duplicate.
    let isCreatingWorktree: Bool

    /// Right-click "Workspace Settings…" action (#94) opening the per-workspace settings sheet, or nil to
    /// omit the menu — nil while the config is unparseable. When nil no context menu is attached at all,
    /// so a right-click doesn't pop an empty menu.
    let onOpenSettings: (() -> Void)?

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

            if let onAddWorktree {
                addWorktreeButton(onAddWorktree)
            }
        }
        .padding(.vertical, 2)
        // Always-present "Set to Idle" (f-72) means the menu is never empty, so it's attached
        // unconditionally; "Workspace Settings…" (#94) is added below a divider only when its action
        // exists (nil while the config is unparseable — offering it would silently discard the edit).
        .contextMenu {
            Button("Set to Idle", action: sendToIdle)
                .disabled(!isRunning)
            if let onOpenSettings {
                Divider()
                Button("Workspace Settings…", action: onOpenSettings)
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
                : "Create a parallel worktree that shares this folder (its own terminal, files, and browser)")
            .accessibilityLabel("Add worktree")
        }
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

/// One indented sub-row for a git worktree (#55), shown beneath its parent workspace. Like
/// `WorkspaceRow` it carries a running-status dot (a worktree runs its own claude/shell) and the
/// branch name, plus a trailing archive button that moves the worktree to the archive (#89).
/// Selecting the row opens the worktree in the detail view — it's a full `Workspace` rooted at the
/// worktree path.
private struct WorktreeRow: View {
    let worktree: Workspace

    /// The worktree's live git branch (#72), read from git by `WorktreeBranchDetector` — nil until the
    /// first read lands, or on a detached HEAD. The row's primary label; falls back to the directory
    /// name (`worktree.name`) when nil.
    let branch: String?

    /// The PR on this worktree's branch (f-116), detected by `WorktreePullRequestDetector` — nil when
    /// the branch has no PR. Adds a `PR #NNN` line above the branch (with a `Merged`/`Closed` badge once
    /// it's no longer open, f-119) and an "Open Pull Request" context-menu item.
    let pullRequest: WorktreePullRequest?

    /// The GitHub Actions CI status of this worktree's open PR (f-118), polled by number by
    /// `WorktreeCIStatusDetector` — nil when there's no open PR or it has no Actions checks. Drives a
    /// green/yellow/red dot after the `PR #NNN` line.
    let ciStatus: WorktreeCIStatus?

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

    /// Observed so the status dot tracks this worktree's own session, exactly like `WorkspaceRow`.
    @ObservedObject private var sessions = TerminalSessionManager.shared

    /// The row's PR/branch/directory lines — a `PR #NNN` line when the branch has an open PR (f-116),
    /// the branch, plus the directory name only when it differs (#72).
    private var labels: WorktreeLabels {
        WorktreeLabels(
            pullRequestNumber: pullRequest?.number, branch: branch, directory: worktree.name)
    }

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(statusLabel)

            // A glyph marks the row as a worktree at a glance: a branch for a git worktree, next to its
            // branch name; stacked squares for a plain worktree (f-189), which has no branch and just
            // shares its parent's folder.
            Image(systemName: worktree.isPlainWorktree ? "square.on.square" : "arrow.triangle.branch")
                .font(.caption)
                .foregroundStyle(.secondary)

            VStack(alignment: .leading, spacing: 1) {
                // The PR line (f-116) sits above the branch and shares its style — same font, not a
                // colored link — so the two read as one identity block; only the directory is the caption.
                // A merged/closed PR keeps the line and gains a tinted state badge (f-119) rather than
                // vanishing. `labels.pullRequest` is non-nil exactly when `pullRequest` is, so the badge's
                // inner `if let` on the state always resolves alongside it.
                if let pullRequestText = labels.pullRequest {
                    HStack(spacing: 4) {
                        Text(pullRequestText)
                            .font(.callout)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        // The CI dot sits right after the number (f-118): green passed, yellow running,
                        // red failed. Absent when there's no open-PR Actions run to report.
                        if let ciStatus {
                            Circle()
                                .fill(ciColor(for: ciStatus))
                                .frame(width: 7, height: 7)
                                .accessibilityLabel(ciLabel(for: ciStatus))
                                .help(ciLabel(for: ciStatus))
                        }
                        if let state = pullRequest?.state, let badge = state.badgeLabel {
                            PullRequestBadge(text: badge, tint: badgeTint(for: state))
                        }
                    }
                }
                Text(labels.primary)
                    .font(.callout)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let secondary = labels.secondary {
                    Text(secondary)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            Spacer(minLength: 8)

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
                .disabled(!isRunning)
            // The PR "link" (f-116): opens the pull request in the browser. A menu item rather than a
            // clickable label keeps the PR line's style identical to the branch's and out of the way of
            // row selection. Present only when the branch has an open PR.
            if let pullRequest {
                Divider()
                Button("Open Pull Request #\(pullRequest.number)") {
                    ExternalApps.openWebURL(pullRequest.url)
                }
            }
            // Manual override (f-118/f-119): re-check the PR number/state and its CI status now, for a
            // settled PR that stopped polling, a just-opened PR, or CI that finished since the last tick.
            // Placed on its own so it's reachable whether or not a PR is currently detected.
            if let onRecheckPullRequest {
                Divider()
                Button("Check PR State", action: onRecheckPullRequest)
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
    /// The tooltip spells out the 1-week auto-purge (f-95): a clean worktree archives with no prompt
    /// (only a *dirty* one gets the confirmation), so without this the retention clock is invisible
    /// until the archive modal — a surprise if the worktree is silently deleted a week later.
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
            .help("Archive this worktree. Archived worktrees are permanently deleted after 1 week.")
            .accessibilityLabel("Archive worktree \(worktree.name)")
        }
    }

    private var isRunning: Bool {
        sessions.runningWorkspaceIDs.contains(worktree.id)
    }

    private var needsAttention: Bool {
        sessions.attentionWorkspaceIDs.contains(worktree.id)
    }

    private var statusColor: Color {
        if needsAttention { return .orange }
        return isRunning ? .green : Color.secondary.opacity(0.5)
    }

    private var statusLabel: String {
        if needsAttention { return "Needs attention" }
        return isRunning ? "Running" : "Stopped"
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
