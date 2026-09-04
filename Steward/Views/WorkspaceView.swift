import SwiftUI

/// The detail view for a single workspace.
///
/// Layout follows PLAN.md "Architecture": an `HSplitView` whose right column is a
/// vertical split of two live terminals rooted at the same path — pane 1 auto-runs
/// `claude`, pane 2 is a free login shell. The left column is a placeholder for the
/// file browser/viewer arriving in M3.
///
/// The two `TerminalController`s are *not* owned by this view. They live in the
/// workspace's `WorkspaceSession`, retained by `TerminalSessionManager` keyed by
/// workspace id, so each terminal's `NSView` — and any running `claude` — survives this
/// detail view being torn down and rebuilt on a workspace switch (PLAN.md, "Critical
/// design point — terminal session lifetime"). The view merely looks the session up.
struct WorkspaceView: View {
    /// The workspace to show. The sidebar (#7) drives this; for now `StewardApp` passes a
    /// single hardcoded workspace.
    let workspace: Workspace

    /// Whether this workspace is the main worktree, and so *eligible* to show the GitHub issues/PRs pane
    /// below the file viewer (#78). Supplied by `WorkspaceListView` (which owns the store): true for the
    /// main worktree, false for a linked worktree — created for one specific issue/PR, so the
    /// repository-wide list adds nothing there. The pane also requires `isGitRepository` (#84): a non-git
    /// workspace has no remote, so it's hidden there too regardless of this flag.
    let showsIssuesPane: Bool

    /// Whether this workspace is a git repository (#79). When false both the git changed-files pane
    /// (#79) and the GitHub issues/PRs pane (#84) are hidden entirely rather than shown with a "not a
    /// repository" placeholder or an empty list. Supplied by `WorkspaceListView` from its cached
    /// `GitRepositoryDetector` (the same `.git`-existence flag the sidebar badge uses), so no `stat` runs
    /// in this view's body; a linked worktree reads as a repo. Required (no default) so the sole caller
    /// can't silently forget the wiring and suppress the panes.
    let isGitRepository: Bool

    /// Whether this workspace's GitHub *issues* pane is turned on (#94), from its per-workspace settings.
    /// When both this and `showsPullRequests` are off the whole bottom GitHub pane is hidden; when only
    /// one is off, that pane fills the whole bottom row and the off one is hidden outright (#66).
    /// Supplied by `WorkspaceListView` from the workspace's `showsIssues` (defaulting to on).
    let showsIssues: Bool

    /// How this workspace's GitHub *pull-requests* pane filters what it fetches (#99): all, mine, or
    /// none. Supplied by `WorkspaceListView` from the workspace's `resolvedPullRequestsFilter`
    /// (defaulting to `.mine`). `.noPullRequests` is the old "off" — it pairs with `showsIssues` to gate
    /// the bottom pane exactly as the old on/off bool did (both off/none → no pane).
    let pullRequestsFilter: PullRequestFilter

    /// Which service backs the issues pane (#95): GitHub issues or a Fizzy board. Supplied by
    /// `WorkspaceListView` from the workspace's `resolvedIssueSource` (defaulting to GitHub). Only the
    /// issues pane switches; the PRs pane stays GitHub.
    let issueSource: IssueSource

    /// The Fizzy board id when `issueSource` is `.fizzy` (#95), already trimmed/empty-collapsed
    /// (`Workspace.fizzyBoard`), or nil when none is set. Ignored for the GitHub source; nil makes the
    /// Fizzy pane prompt to configure a board.
    let fizzyBoardID: String?

    /// Right-click action for the issues pane's "open in a new worktree" (#80, #96), forwarded down to
    /// `IssuesView` — the same action for GitHub issues and Fizzy cards, since both are `Issue`s.
    /// Supplied by `WorkspaceListView` (which owns the store/selection); nil when this workspace has no
    /// top-level git repo to branch from or the config is unparseable.
    var onOpenIssueInWorktree: ((Issue) -> Void)?

    /// Right-click action for the PRs pane's "open in a new worktree" (#82), forwarded down to
    /// `GitHubPullRequestsView`. Same supplier and nil conditions as `onOpenIssueInWorktree`.
    var onOpenPullRequestInWorktree: ((GitHubPullRequest) -> Void)?

    /// Open this workspace's settings sheet, where commands are managed (f-105) — forwarded to the
    /// commands pane's "+". Supplied by `WorkspaceListView` (which owns the sheet); nil while the config
    /// is unparseable, which disables the pane's "+".
    var onOpenSettings: (() -> Void)?

    /// The pull request tracked by this worktree's branch (f-197), or `nil` when it has none. Supplied
    /// by `WorkspaceListView` from `WorktreePullRequestDetector`; drives the file viewer's pinned "Pull
    /// Request" tab, which is shown only when this is non-nil and opens a browser at the PR's page.
    var pullRequestURL: URL?

    /// The resolved session for `workspace`. Held in `@State` and populated from a `.task`
    /// rather than looked up in `body`: `session(for:)` lazily *creates and spawns* the
    /// session, which is a side effect that must not run during view-body evaluation (SwiftUI
    /// may evaluate `body` speculatively). The sidebar (#7) keys the detail by `workspace.id`,
    /// so switching workspaces builds a *fresh* `WorkspaceView` and this `.task` runs anew;
    /// the manager returns the cached session on a revisit, so `claude` keeps running. Keying
    /// the task on `workspace.id` too is belt-and-suspenders should that outer `.id()` ever go.
    @State private var session: WorkspaceSession?

    /// The resolved file-browser/viewer state for `workspace`: the open tabs, their buffers, and the
    /// folder expansion. Like the terminal `session`, it's looked up from a process-wide manager
    /// keyed by `workspace.id` and held in `@State` from a `.task` rather than `body` (the lookup
    /// lazily creates and *restores* the session, a side effect that mustn't run during speculative
    /// body evaluation). Retaining it outside the view is what makes open files survive a workspace
    /// switch (#38); the manager persists them across app restarts too.
    @State private var files: WorkspaceFilesSession?

    /// Tracks which pane (editor / claude / shell) holds keyboard focus so the active one is
    /// bordered and the rest dimmed. Owned here — the common ancestor of both the terminals and
    /// the editor column — and shared into both via `focus:`.
    @StateObject private var paneFocus = PaneFocusModel()

    var body: some View {
        // Three columns left-to-right: file browser, file viewer, terminals. The browser and
        // viewer sit side by side (viewer to the right of the browser as the 3rd column overall)
        // rather than stacked, so opened files preview alongside the tree. `WorkspaceSplit` owns the
        // path-bound `FileSystemWatcher`; the open-file `FileTabs`/documents and folder expansion
        // come from the workspace's retained `WorkspaceFilesSession` so they outlive this view.
        Group {
            if let files {
                WorkspaceSplit(
                    root: workspaceRootURL,
                    workspaceID: workspace.id,
                    tabs: files.tabs,
                    documents: files.documents,
                    expansion: files.expansion,
                    browser: files.browser,
                    focus: paneFocus,
                    showsIssuesPane: showsIssuesPane,
                    isGitRepository: isGitRepository,
                    showsIssues: showsIssues,
                    pullRequestsFilter: pullRequestsFilter,
                    issueSource: issueSource,
                    fizzyBoardID: fizzyBoardID,
                    gh: workspace.resolvedGhCommand,
                    remote: workspace.resolvedRemoteCommand,
                    browserDefaultURL: workspace.resolvedBrowserURL,
                    pullRequestBrowser: files.pullRequestBrowser,
                    pullRequestURL: pullRequestURL,
                    onOpenIssueInWorktree: onOpenIssueInWorktree,
                    onOpenPullRequestInWorktree: onOpenPullRequestInWorktree
                ) {
                    terminalColumn
                }
                .id(workspaceRootURL)
            } else {
                // The single frame before `.task` resolves the files session on first appearance.
                Color.clear
            }
        }
        // Register each command's keyboard shortcut (#90) as a hidden, zero-size button so pressing
        // the key runs the command in the shell pane *without* opening the palette. Placed in a
        // background overlay so it's in the responder chain but takes no layout space. Only the
        // selected workspace's `WorkspaceView` is in the hierarchy (the detail is `.id`-keyed by
        // workspace), so these can't clash across workspaces.
        .background(shortcutButtons)
        .background(paneFocusButtons)
        .onAppear { paneFocus.start() }
        .onDisappear { paneFocus.stop() }
        // Keyed on the remote command as well as the id: it's baked into the session at init, so a
        // change has to re-resolve here or the panes on screen would keep the session built for the
        // old one (the manager rebuilds it; this is what re-binds the view to the replacement).
        .task(id: "\(workspace.id)\u{0}\(workspace.resolvedRemoteCommand ?? "")") {
            // Resolve the files session always — the file-browser UI tests need it, and it spawns
            // nothing (just restores persisted tabs).
            files = WorkspaceFilesManager.shared.session(
                for: workspace.id, defaultBrowserURL: workspace.resolvedBrowserURL
            )
            // Skip spawning the workspace's shells under UI testing — the file-browser tests
            // don't need them, and launching `claude`/login shells on every run is slow and noisy.
            guard ProcessInfo.processInfo.environment["STEWARD_UI_TESTING"] == nil else { return }
            session = TerminalSessionManager.shared.session(for: workspace)
        }
    }

    /// Fixed height of the pinned custom-commands bar (#85), in points. Sized to comfortably fit the
    /// single row of command buttons plus the bar's vertical padding, so nothing clips; the bar is
    /// pinned to exactly this (min == max thickness) rather than sharing the vertical flex.
    private let commandsBarHeight: CGFloat = 44

    /// The two terminal panes, once the session has been resolved. Shows nothing for the
    /// single frame before `.task` runs on first appearance.
    @ViewBuilder
    private var terminalColumn: some View {
        if let session {
            // Per-workspace autosave so each workspace remembers its own claude/shell split heights
            // across switches and restarts (issue #26). The commands bar (#29) sits between the two
            // terminals, *pinned* to a fixed height (min == max, #85) so it's always a slim strip —
            // it's a single row of buttons with no reason to be resizable, and pinning stops it from
            // seeding tall on a fresh worktree (where a stale/absent saved default would otherwise let
            // it take a third of the column). The two terminals keep all the flex, equal by default.
            SplitView(
                axis: .vertical,
                autosaveName: SplitView.terminalsAutosaveName(for: workspace.id),
                panes: [
                    SplitView.Pane(minThickness: 120) {
                        LabeledTerminalPane(title: "claude", controller: session.claude, pane: .claude)
                            .paneHighlight(.claude, focus: paneFocus)
                            .onAppear {
                                paneFocus.register(session.claude.terminalView, as: .claude)
                                focusClaude(session)
                            }
                    },
                    SplitView.Pane(minThickness: commandsBarHeight, maxThickness: commandsBarHeight) {
                        WorkspaceCommandsView(
                            commands: workspace.commandList,
                            onRun: { session.shell.runInWorkspaceRoot($0.command) },
                            onOpenSettings: onOpenSettings
                        )
                    },
                    SplitView.Pane(minThickness: 120) {
                        LabeledTerminalPane(title: "shell", controller: session.shell, pane: .shell)
                            .paneHighlight(.shell, focus: paneFocus)
                            .onAppear { paneFocus.register(session.shell.terminalView, as: .shell) }
                    },
                ]
            )
            // Identity tied to the session object, not just the workspace: `TerminalPaneView` hands
            // AppKit its controller's cached `NSView` from `makeNSView` and does nothing in
            // `updateNSView`, so under a stable identity a *replacement* session (the manager rebuilds
            // one when the remote command changes) would never reach the screen — the panes would keep
            // showing the terminals it just stopped while the header and command buttons drove the new
            // one. Re-identifying remounts both panes, which also re-runs the `.onAppear` that
            // registers them for pane focus. Stable for the life of a session, so the common path
            // (no remote change) rebuilds nothing.
            .id(ObjectIdentifier(session))
        } else {
            Color.clear
        }
    }

    /// Land keyboard focus on the claude pane — the main terminal — when the workspace appears (f-107).
    /// Switching workspaces recreates this `.id(workspace.id)`-keyed view, so the claude pane's
    /// `.onAppear` re-fires on every switch; focusing here means the user can type to the agent
    /// immediately without first clicking into the pane.
    ///
    /// Deferred one main-actor turn because `.onAppear` runs during the SwiftUI update that mounts the
    /// pane. Two paths, by whether the terminal `NSView` is window-attached yet:
    /// - **Warm** (switch between workspaces): the window already exists, so focus directly and
    ///   `recompute()` immediately — the active-pane highlight must follow this programmatic focus or
    ///   it lags, the exact case ``PaneFocusModel/start()`` warns a focus-restoring action must handle.
    /// - **Cold** (first launch): the view can mount before its window exists, where `makeFirstResponder`
    ///   would no-op. Hand the request to the view's `focusesOnNextWindowAttach` one-shot so it grabs
    ///   focus exactly when it attaches, and pair a `recompute()` callback so the highlight settles then
    ///   too — the launch window is usually already key by attach time, so nothing else would fire it.
    private func focusClaude(_ session: WorkspaceSession) {
        Task { @MainActor in
            let view = session.claude.terminalView
            if let window = view.window {
                window.makeFirstResponder(view)
                paneFocus.recompute()
            } else {
                view.onFocusedViaWindowAttach = { [weak paneFocus] in paneFocus?.recompute() }
                view.focusesOnNextWindowAttach = true
            }
        }
    }

    /// Hidden buttons that bind each command's keyboard shortcut (#90) to running it in the shell
    /// pane. Only commands with a *valid* parsed shortcut get a button; an invalid string is ignored.
    /// A no-op until the shell session resolves (so a shortcut pressed before `.task` runs, or under
    /// UI testing where shells aren't spawned, does nothing rather than crashing). Two commands sharing
    /// a shortcut is left to the user — SwiftUI dispatches the key to one of the matching buttons.
    @ViewBuilder
    private var shortcutButtons: some View {
        ForEach(Array(workspace.commandList.enumerated()), id: \.offset) { _, command in
            if let shortcut = command.parsedShortcut {
                // Zero-size, transparent (not `.hidden()`) so the button stays a live control that
                // registers its key equivalent window-wide — the same pattern the editor's ⌘-S button
                // uses (FileViewerView). A non-empty label reliably materializes the backing control.
                Button(command.name) {
                    session?.shell.runInWorkspaceRoot(command.command)
                }
                .keyboardShortcut(shortcut.keyEquivalent, modifiers: shortcut.modifiers)
                .frame(width: 0, height: 0)
                .opacity(0)
                .accessibilityHidden(true)
            }
        }
    }

    /// Hidden buttons binding ⌘1 / ⌘2 / ⌘3 to focusing a pane (f-159) — the keyboard route between
    /// the editor and the two terminals the app previously lacked (switching panes needed the mouse).
    /// The table lives on ``PaneFocusShortcut``, which also renders the hints in the pane tooltips.
    ///
    /// Same zero-size, transparent-button pattern as `shortcutButtons` and the editor's ⌘S, so the
    /// key equivalent registers window-wide even while a terminal holds focus. `localization: .custom`
    /// pins the literal digit: the default `.automatic` lets AppKit remap the equivalent on layouts
    /// where digits are shifted, which would silently move these off ⌘1–⌘3.
    ///
    /// A shortcut whose pane isn't focusable right now — the editor with no text file open, either
    /// terminal before its session resolves — no-ops (`PaneFocusModel.focus(_:)` returns false).
    @ViewBuilder
    private var paneFocusButtons: some View {
        ForEach(PaneFocusShortcut.all) { shortcut in
            Button(shortcut.title) { paneFocus.focus(shortcut.pane) }
                .keyboardShortcut(KeyboardShortcut(shortcut.key, modifiers: .command, localization: .custom))
                .frame(width: 0, height: 0)
                .opacity(0)
                .accessibilityHidden(true)
        }
    }

    /// The workspace root as a file URL, with any leading `~` expanded (PLAN.md, "Edge
    /// cases": expand `~` before any use).
    private var workspaceRootURL: URL {
        URL(fileURLWithPath: workspace.expandedPath, isDirectory: true)
    }
}

/// The whole-workspace horizontal split: file browser, then file viewer, then the terminals
/// column (supplied by the caller). The browser and viewer are independent columns side by
/// side — viewer to the right of the browser — rather than a vertical stack.
///
/// Owns the live `FileSystemWatcher` (#11) on the workspace root as a `@StateObject` tied to this
/// view's identity. The open-file `FileTabs`, their `documents`, and the folder `expansion` are
/// *passed in* from the workspace's retained `WorkspaceFilesSession` rather than created here, so
/// they outlive a workspace switch (#38) — only the path-bound watcher is rebuilt with the view.
/// Forwards the watcher's change signals to both file columns: the browser rebuilds its tree when
/// the tree-scoped `treeChangeCount` advances (only for changes to *listed* paths — an agent's
/// `.git/`/`node_modules/` churn is filtered out, Fizzy f-85), while the git panes and the viewer's
/// deleted-file re-stat ride the every-batch `changeCount`, and the viewer reloads the active file's
/// preview when a `fileChanges` batch names it. The shared `tabs` lets a browser click open a file
/// the viewer then previews.
private struct WorkspaceSplit<Terminals: View>: View {
    let root: URL
    /// The workspace id, used to key the per-workspace column-width autosave (issue #26).
    let workspaceID: String
    /// Shared active-pane focus tracker, forwarded to the editor column (for its highlight and
    /// view registration). The terminals register themselves up in `WorkspaceView`.
    let focus: PaneFocusModel
    private let terminals: Terminals

    /// The watcher for `root`. Built in the `@StateObject` initializer (once per identity) so a
    /// body re-evaluation never restarts the FSEvents stream.
    @StateObject private var watcher: FileSystemWatcher

    /// Whether the Activity pane is open (f-242). Lives here rather than inside `ActivityPane` because
    /// the two states are different *layouts* — expanded, Activity is a resizable `SplitView` pane;
    /// collapsed, a header bar — and `middleColumn` is what picks between them. Starts closed, and
    /// resets closed on a workspace switch (this view is keyed by workspace id): a diagnostic pane is
    /// something you open to check on, not a mode left on.
    @State private var activityExpanded = false

    /// Whether the left column (file tree + changed files) is hidden, toggled from the toolbar
    /// (`WorkspaceListView`). App-wide and persisted, so a narrow screen stays narrow-friendly across
    /// workspaces and launches. Collapsed, the column's content is `Color.clear` rather than a
    /// zero-width browser — nothing to lay out, and no file watching or git polling behind a pane
    /// nobody can see.
    @AppStorage(LayoutPreferences.leftColumnCollapsedKey) private var leftColumnCollapsed = false

    /// The files open as tabs, shared between browser and viewer. Owned by `WorkspaceFilesManager`
    /// and `@ObservedObject` here so this view (and its `$tabs.activeURL` binding) tracks changes,
    /// while the tab set persists across workspace switches.
    @ObservedObject var tabs: FileTabs

    /// The editable buffers behind the open tabs, retained alongside `tabs` in the files session.
    let documents: FileDocumentStore

    /// The browser's per-folder expansion store, retained in the files session so expansion survives
    /// a workspace switch. Forwarded to `FileBrowserView`, which passes each directory row its own
    /// `FolderExpansion` to observe (#44).
    let expansion: BrowserExpansion

    /// The in-column web browser's controller (card-#131), retained in the files session so its User
    /// Agent, viewport, and page survive a workspace switch (f-155). Forwarded to `FileViewerView`.
    let browser: BrowserController

    /// Whether this is the main worktree, making it eligible to show the GitHub issues/PRs pane below the
    /// file viewer (#78). False for a linked worktree, which is created for one specific issue/PR and so
    /// has no use for the repository-wide list. The pane also requires `isGitRepository` (#84); when
    /// either is false the viewer takes the full column.
    let showsIssuesPane: Bool

    /// Whether the workspace is a git repository (#79). Gates two panes: the git changed-files pane in the
    /// left column (#79) and the GitHub issues/PRs pane in the middle column (#84). When false the left
    /// column is just the file browser (no changes pane) and the middle column is just the viewer (no
    /// issues/PRs pane) — a non-git folder has neither local diffs nor a remote to list.
    let isGitRepository: Bool

    /// Whether the GitHub *issues* pane is turned on for this workspace (#94). Gates the bottom pane's
    /// presence together with `showsPullRequests` (both off → no bottom pane) and, when only one is on,
    /// which single pane fills the row (#66) — the off side is hidden rather than shown a message.
    let showsIssues: Bool

    /// How the GitHub *pull-requests* pane filters what it fetches (#99): all, mine, or none. `.noPullRequests`
    /// is the old "off" and pairs with `showsIssues` (via `showsPullRequests`) to gate the bottom pane's
    /// presence; the pane itself takes the filter to decide whether to list all or only my PRs.
    let pullRequestsFilter: PullRequestFilter

    /// Whether the pull-requests pane shows at all (#99) — false only when the filter is `.noPullRequests`.
    /// Keeps the layout gating below reading the same as it did with the old on/off bool.
    private var showsPullRequests: Bool { pullRequestsFilter != .noPullRequests }

    /// Which service backs the issues pane (#95): GitHub issues or a Fizzy board. Selects which view
    /// fills the bottom-left issues slot; the PRs slot stays GitHub.
    let issueSource: IssueSource

    /// The Fizzy board id when `issueSource` is `.fizzy` (#95), or nil when none is set (the Fizzy pane
    /// then prompts to configure one). Ignored for the GitHub source.
    let fizzyBoardID: String?

    /// The CLI run in place of `gh` for this workspace's GitHub panes (#34, #76) — the workspace's
    /// `resolvedGhCommand`, `gh` unless overridden (e.g. `ghe` for enterprise). Forwarded to the issues
    /// and pull-requests panes; the Fizzy issues source ignores it.
    let gh: String

    /// The workspace's remote prefix (`resolvedRemoteCommand`), or nil when it's local. Forwarded to both
    /// panes, which run their CLI inside that machine instead of on the Mac (f-243) — so a remote
    /// workspace's issues, cards, and PRs come from the VM's own GitHub/Fizzy accounts.
    let remote: String?

    /// The address the in-workspace browser opens at for this workspace (f-138) — the workspace's
    /// `resolvedBrowserURL` (`about:blank` unless configured). The retained `BrowserController` is seeded
    /// from it when the files session is first created (f-155); this is forwarded to `FileViewerView` only
    /// to reconcile a live setting edit against the already-created controller.
    let browserDefaultURL: String

    /// The retained second browser backing the PR tab (f-197), from the workspace's files session so its
    /// page survives switches like `browser`. Forwarded to `FileViewerView`, which seeds it with the PR URL.
    let pullRequestBrowser: BrowserController

    /// This worktree's pull-request URL (f-197), or `nil` when it has none — gates the file viewer's PR tab.
    let pullRequestURL: URL?

    /// Issues-pane "open in a new worktree" action (#80, #96), forwarded to `IssuesView`; nil hides that
    /// context menu item. Shared by both sources — a Fizzy card opens in a worktree just like a GitHub
    /// issue (#96).
    let onOpenIssueInWorktree: ((Issue) -> Void)?

    /// PRs-pane "open in a new worktree" action (#82), forwarded to `GitHubPullRequestsView`; nil
    /// hides that context menu item.
    let onOpenPullRequestInWorktree: ((GitHubPullRequest) -> Void)?

    init(
        root: URL,
        workspaceID: String,
        tabs: FileTabs,
        documents: FileDocumentStore,
        expansion: BrowserExpansion,
        browser: BrowserController,
        focus: PaneFocusModel,
        showsIssuesPane: Bool,
        isGitRepository: Bool,
        showsIssues: Bool,
        pullRequestsFilter: PullRequestFilter,
        issueSource: IssueSource,
        fizzyBoardID: String?,
        gh: String,
        remote: String?,
        browserDefaultURL: String,
        pullRequestBrowser: BrowserController,
        pullRequestURL: URL?,
        onOpenIssueInWorktree: ((Issue) -> Void)?,
        onOpenPullRequestInWorktree: ((GitHubPullRequest) -> Void)?,
        @ViewBuilder terminals: () -> Terminals
    ) {
        self.root = root
        self.workspaceID = workspaceID
        self._tabs = ObservedObject(wrappedValue: tabs)
        self.documents = documents
        self.expansion = expansion
        self.browser = browser
        self.focus = focus
        self.showsIssuesPane = showsIssuesPane
        self.isGitRepository = isGitRepository
        self.showsIssues = showsIssues
        self.pullRequestsFilter = pullRequestsFilter
        self.issueSource = issueSource
        self.fizzyBoardID = fizzyBoardID
        self.gh = gh
        self.remote = remote
        self.browserDefaultURL = browserDefaultURL
        self.pullRequestBrowser = pullRequestBrowser
        self.pullRequestURL = pullRequestURL
        self.onOpenIssueInWorktree = onOpenIssueInWorktree
        self.onOpenPullRequestInWorktree = onOpenPullRequestInWorktree
        self.terminals = terminals()
        self._watcher = StateObject(wrappedValue: FileSystemWatcher(root: root))
    }

    var body: some View {
        // Per-workspace autosave so column widths persist across workspace switches and restarts
        // (issue #26). Default weights give the browser the narrow first column and split the rest
        // evenly between the viewer and the terminals, so those two start at equal widths.
        SplitView(
            axis: .horizontal,
            autosaveName: SplitView.columnsAutosaveName(for: workspaceID),
            panes: [
                leftColumnCollapsed
                    // Pinned to nothing rather than dropped from the split: the pane count has to stay
                    // fixed (`SplitView.updateNSViewController`), and pinning is what lets the column
                    // reopen at the width it was dragged to (f-251's ratio capture/restore).
                    ? SplitView.Pane(minThickness: 0, maxThickness: 0) { Color.clear }
                    : SplitView.Pane(minThickness: 180, weight: 1) {
                        leftColumn
                    },
                SplitView.Pane(minThickness: 240, weight: 2) {
                    middleColumn
                },
                SplitView.Pane(minThickness: 360, weight: 2) {
                    terminals
                },
            ]
        )
    }

    /// The middle column: the viewer stack, with the Activity pane (f-242) along the bottom.
    ///
    /// Activity is on **every** workspace, unlike the issues/PRs row it sits under — a linked worktree
    /// and a non-git workspace both run background commands (the per-worktree PR/CI detectors most of
    /// all), so scoping it to the row would have hidden it exactly where it's least obvious what ran.
    ///
    /// It's always a `SplitView` pane, so dragging the border above it resizes *Activity* rather than
    /// redistributing height among the panes above it — which is what a `VStack` with a taller child
    /// did. Collapsed (its default) that pane is **pinned** to the header's height, the same mechanism
    /// the custom-commands bar uses (#85), so it reads as a plain bar and its divider can't be dragged.
    ///
    /// One split across both states rather than an `if`/`else` between two layouts: the branches would
    /// have different structural identity, so every toggle would tear down and remount the file viewer
    /// and the issues/PRs panes underneath — the text editor included.
    ///
    /// Pinning the pane shut would otherwise *forget* the height it was dragged to: the required
    /// `maximumThickness` moves the divider to the header height, and that is what the autosave
    /// records. So `SplitView` captures the split's ratios just before a pane pins — and, for the two
    /// paths that lose them without a collapse, on teardown (a workspace switch) and at quit — then
    /// re-applies them just after it unpins (f-251). The pane reopens where it was left, across
    /// switches and launches, falling back to `activityExpandedMinimum` when it has never been open.
    private var middleColumn: some View {
        SplitView(
            axis: .vertical,
            autosaveName: SplitView.activityAutosaveName(for: workspaceID),
            panes: [
                SplitView.Pane(minThickness: 160, weight: 4) { viewerStack },
                activityExpanded
                    ? SplitView.Pane(minThickness: activityExpandedMinimum, weight: 1) { activityPane }
                    : SplitView.Pane(
                        minThickness: activityHeaderHeight,
                        maxThickness: activityHeaderHeight) { activityPane },
            ]
        )
    }

    /// The pinned height of the collapsed Activity bar — its header row and nothing else, matching the
    /// `commandsBarHeight` idiom above. Scaled with the text style the header uses: pinned means
    /// `min == max`, so a fixed value would *clip* the label rather than grow for it.
    @ScaledMetric(relativeTo: .callout) private var activityHeaderHeight: CGFloat = 26

    /// The floor the Activity pane can be dragged to, and the height it reopens at before it has ever
    /// been dragged — sized to show a few rows rather than the sliver a smaller minimum would open to.
    private let activityExpandedMinimum: CGFloat = 160

    private var activityPane: some View {
        ActivityPane(root: root, expanded: $activityExpanded)
    }

    /// The file viewer, with the GitHub issues/PRs pane below it only on the main worktree of a git
    /// repository. It's hidden on a linked worktree (`showsIssuesPane == false`, #78) — scoped to one
    /// issue/PR, so the repo-wide list adds nothing — and on a non-git workspace (`isGitRepository ==
    /// false`, #84), which has no remote and thus no issues/PRs to list. It's also hidden when *both*
    /// per-workspace toggles are off (#94) — nothing to show. When only one is off the pane stays but
    /// shows just the on side full-width, the off side hidden outright (#66, handled in
    /// `issuesAndPRsPane`). In any hidden case the viewer takes the whole stack with no bottom pane.
    @ViewBuilder
    private var viewerStack: some View {
        if showsIssuesPane && isGitRepository && (showsIssues || showsPullRequests) {
            // Split vertically: the file viewer on top, the GitHub issues pane below (#34). Per-workspace
            // autosave so its divider height persists like the others (#26); the viewer gets the larger
            // default share.
            SplitView(
                axis: .vertical,
                autosaveName: SplitView.viewerAutosaveName(for: workspaceID),
                panes: [
                    SplitView.Pane(minThickness: 160, weight: 2) { fileViewer },
                    SplitView.Pane(minThickness: 120, weight: 1) { issuesAndPRsPane },
                ]
            )
        } else {
            fileViewer
        }
    }

    /// The file viewer with its active-pane highlight. Shared by both middle-column layouts (#78) so the
    /// viewer behaves identically whether or not the issues pane is present.
    ///
    /// The highlight spans the whole viewer, but only the *text editor* registers as the `.editor` pane
    /// (FileViewerView.swift). So it dims when a terminal is active, yet only lights its own border when a
    /// text file is focused — a QuickLook preview or empty state can be dimmed but never becomes the
    /// active pane. Intentional: "editor pane".
    private var fileViewer: some View {
        FileViewerView(
            tabs: tabs,
            documents: documents,
            changeToken: watcher.changeCount,
            fileChanges: watcher.fileChanges,
            focus: focus,
            root: root,
            // A link in the markdown preview opens like a browser single-click (f-206): the same reusable
            // preview slot, with the same dirty-displaced pin.
            onOpenFile: openInPreview,
            browser: browser,
            browserURL: browserDefaultURL,
            pullRequestBrowser: pullRequestBrowser,
            pullRequestURL: pullRequestURL
        )
        .paneHighlight(.editor, focus: focus)
    }

    /// The bottom row of the git main-worktree middle column (#76): the issues pane on the left, the PRs
    /// I'm involved in on the right. When *both* panes are on they're split side-by-side — horizontal axis
    /// → a vertical divider, with its own per-workspace autosave so its width persists (#26). When only one
    /// is on (#66) the split is dropped and that pane fills the whole row; the off pane is hidden outright
    /// rather than shown with a "turned off" message. `middleColumn` only reaches this when at least one is
    /// on, so the "neither" case can't occur here.
    ///
    /// The left pane is either the GitHub issues list or a Fizzy board's cards depending on the workspace's
    /// `issueSource` (#95); the right pane is always GitHub pull requests.
    @ViewBuilder
    private var issuesAndPRsPane: some View {
        if showsIssues && showsPullRequests {
            SplitView(
                axis: .horizontal,
                autosaveName: SplitView.bottomRowAutosaveName(for: workspaceID),
                panes: [
                    SplitView.Pane(minThickness: 120, weight: 1) {
                        issuesPane
                    },
                    SplitView.Pane(minThickness: 120, weight: 1) {
                        pullRequestsPane
                    },
                ]
            )
        } else if showsIssues {
            issuesPane
        } else {
            pullRequestsPane
        }
    }

    /// The right pane of the bottom row (#76): the GitHub pull requests I'm involved in on the workspace's
    /// repo. Always GitHub, whatever the issue source (#95). Only built when `showsPullRequests` is on, so
    /// it never has to render a "turned off" state itself.
    private var pullRequestsPane: some View {
        GitHubPullRequestsView(
            root: root,
            filter: pullRequestsFilter,
            gh: gh,
            remote: remote,
            onOpenInWorktree: onOpenPullRequestInWorktree
        )
    }

    /// The left pane of the bottom row: the unified issues pane (#96), backed by GitHub issues or a Fizzy
    /// board's cards depending on the workspace's issue source (#95). Both flow through the one
    /// `IssuesView` as `Issue`s — same list, same "open in a new worktree" context menu — with the source
    /// selecting presentation and fetch. Only built when `showsIssues` is on (#66, #94); when off the pane
    /// is hidden by `issuesAndPRsPane` rather than shown with a "turned off" message.
    private var issuesPane: some View {
        let source = issuesViewSource
        // Key the pane on the source identity so editing the issue source or Fizzy board id *in place*
        // (the settings sheet publishes a new workspace value without changing `workspace.id`, so the
        // `.id(workspace.id)`-keyed `WorkspaceView` isn't rebuilt) tears down the pane and its `@State`
        // and starts fresh — otherwise the previous source's already-loaded `result` would render under
        // the new source's presentation (wrong rows/header) until the refetch lands. This restores the
        // reset the pre-unification two-type `@ViewBuilder` switch got for free.
        return IssuesView(
            source: source,
            onOpenInWorktree: onOpenIssueInWorktree
        )
        .id(source.identity)
    }

    /// The `IssuesView.Source` for this workspace's issue source (#96): GitHub for `.github`, the Fizzy
    /// board (which may be unconfigured when `fizzyBoardID` is nil) for `.fizzy`.
    private var issuesViewSource: IssuesView.Source {
        switch issueSource {
        case .github: .github(root: root, gh: gh, remote: remote)
        case .fizzy: .fizzy(root: root, boardID: fizzyBoardID, remote: remote)
        }
    }

    /// The left column: the file tree on top and, for a git repo, the changed-files pane below (#28),
    /// split vertically with a per-workspace autosaved divider (#26) and the tree given the larger
    /// default share. For a non-repo workspace the changes pane is hidden entirely (#79), so the column
    /// is just the file browser with no inner split.
    @ViewBuilder
    private var leftColumn: some View {
        if isGitRepository {
            SplitView(
                axis: .vertical,
                autosaveName: SplitView.browserAutosaveName(for: workspaceID),
                panes: [
                    SplitView.Pane(minThickness: 120, weight: 2) { fileBrowser },
                    SplitView.Pane(minThickness: 100, weight: 1) {
                        ChangedFilesView(
                            root: root,
                            onOpenDiff: openDiffInPreview,
                            onOpenSource: openInPreview,
                            changeToken: watcher.changeCount
                        )
                    },
                ]
            )
        } else {
            fileBrowser
        }
    }

    /// The file-tree browser, shared by both left-column layouts (with or without the changes pane).
    private var fileBrowser: some View {
        FileBrowserView(
            root: root,
            activeURL: $tabs.activeURL,
            expansion: expansion,
            onOpen: openInPreview,
            onOpenInNewTab: { tabs.openInNewTab($0) },
            hasUnsavedEdits: { hasUnsavedEdits(under: $0) },
            onDeleted: { closeTabs(under: $0) },
            onRenamed: { old, _ in closeTabs(under: old) },
            // A drag-and-drop move (f-125) relocates the file on disk just like a rename, so it needs the
            // same tab reconciliation: close any open tab pointing at the old path (or, for a folder, at
            // anything beneath it). The user reopens it at its new path if they want it.
            onMoved: { old, _ in closeTabs(under: old) },
            // The tree-scoped token (Fizzy f-85): rebuild only when a *listed* path changed, so an
            // agent's `.git/`/`node_modules/` churn doesn't re-run the tree's main-thread readdir.
            changeToken: watcher.treeChangeCount
        )
    }

    /// Open `url` in the viewer's reusable preview tab — the file browser's single-click action.
    private func openInPreview(_ url: URL) {
        cleanUp(displaced: tabs.open(url, keepingDisplaced: isDirtyFile))
    }

    /// Open a changed file's diff in the viewer's reusable preview tab (#37) — the changed-files
    /// pane's single-click action. Shares the one preview slot with `openInPreview`, so opening a
    /// diff and opening a file replace each other there.
    private func openDiffInPreview(_ source: DiffSource) {
        cleanUp(displaced: tabs.openDiff(source, keepingDisplaced: isDirtyFile))
    }

    /// Whether displaced preview `content` is a file tab with unsaved edits. When it is, `FileTabs`
    /// pins that tab rather than discarding it (#23), so the edits stay visible instead of being
    /// orphaned in the document store with no tab. A diff tab holds no buffer and is never dirty.
    private func isDirtyFile(_ content: FileTabs.Content) -> Bool {
        guard case .file(let url) = content else { return false }
        return documents.document(for: url).isDirty
    }

    /// Drop the buffer of the content displaced from the preview slot, so browsing doesn't
    /// accumulate `FileDocument`s indefinitely. Only file tabs have a buffer (a diff tab holds
    /// none). A dirty preview is pinned rather than displaced (#23), so this normally only sees
    /// clean buffers; the dirty guard stays as a backstop so unsaved edits can't be dropped here.
    private func cleanUp(displaced: FileTabs.Content?) {
        guard case .file(let url) = displaced, !documents.document(for: url).isDirty else { return }
        documents.forget(url)
    }

    /// Whether any open file tab beneath `path` has unsaved edits — the gate the browser checks before
    /// renaming (#73). A rename moves the file on disk while the edits live only in the in-memory
    /// buffer, and `FileDocument`'s URL is fixed, so re-pointing the buffer isn't straightforward;
    /// refusing the rename until the user saves is the safe, non-destructive choice. Reads
    /// `dirtyDocuments` (no lazy document creation) and matches a file rename (self) or a folder rename
    /// (any dirty descendant).
    private func hasUnsavedEdits(under path: URL) -> Bool {
        documents.dirtyDocuments.contains { FileOperations.isSelfOrDescendant($0.url, of: path) }
    }

    /// Close any open tab whose file is `path` or lives beneath it, dropping the backing buffer — the
    /// tab reconciliation after a context-menu delete or rename (#73). A file matches only itself; a
    /// folder matches its whole subtree, so trashing/renaming a directory doesn't leave tabs pointing
    /// at now-moved children. Both file and diff tabs (#37) for the path are closed. The `FileBrowser`
    /// has already performed the filesystem change and the watcher rebuilds the tree; this only tidies
    /// the viewer. A renamed file is intentionally *not* reopened at its new path — the user reopens it.
    ///
    /// Forgetting a buffer here can drop unsaved edits, but the rename path is guarded by
    /// `hasUnsavedEdits(under:)` so it only reaches clean buffers; the delete path is an explicit,
    /// confirmed trash, where losing the in-memory edits along with the file is expected.
    private func closeTabs(under path: URL) {
        // Snapshot first: `close` mutates `tabs.tabs`, so iterate a filtered copy rather than the live
        // array.
        let affected = tabs.tabs.filter { FileOperations.isSelfOrDescendant($0.url, of: path) }
        for tab in affected {
            if case .file(let fileURL) = tab.content {
                documents.forget(fileURL)
            }
            tabs.close(tab.content)
        }
    }
}

/// A single terminal pane with a header showing its name, a running-status dot, and
/// restart / stop-start controls (PLAN.md calls for explicit per-pane restart and
/// stop/close). Renders the live terminal, or the controller's startup error if the
/// workspace path is invalid.
private struct LabeledTerminalPane: View {
    let title: String
    @ObservedObject var controller: TerminalController

    /// Which focusable pane this terminal is, used only to show its ⌘-digit focus shortcut (f-159) in
    /// the header tooltip — those shortcuts are otherwise invisible, since they're carried by hidden
    /// buttons rather than menu items.
    let pane: FocusablePane

    /// A destructive header action awaiting confirmation (f-173). Restart and stop kill the running
    /// process immediately — on the claude pane that discards a live agent turn — so while the
    /// terminal is running they route through a confirmation instead of firing on the first click.
    private enum PendingAction {
        case restart, stop
    }

    @State private var pendingAction: PendingAction?

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            content
        }
        .frame(minHeight: 120)
    }

    private var header: some View {
        HStack(spacing: 8) {
            // The header keeps a status dot even though the sidebar rows traded theirs for a colored
            // row name (f-204): it reports this one pane's own process, including a startup failure,
            // next to that pane's start/stop controls — not the workspace-level state.
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(statusLabel)
            Text(title)
                .font(.callout.weight(.semibold))
            // The program's OSC-set title (f-184) as secondary context — e.g. the shell's cwd or a
            // tool naming itself. Dropped when it just echoes the pane name, so it adds signal rather
            // than a duplicate.
            if let osTitle = controller.osTitle, osTitle != title {
                Text(osTitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityLabel("Terminal title: \(osTitle)")
            }
            Spacer()
            Button(action: controller.clearScrollback) {
                Image(systemName: "clear")
            }
            .help("Clear this terminal's scrollback")
            .accessibilityLabel("Clear \(title) terminal scrollback")

            Button(action: requestRestart) {
                Image(systemName: "arrow.clockwise")
            }
            .help("Restart this terminal")
            .accessibilityLabel("Restart \(title) terminal")

            Button(action: requestToggle) {
                Image(systemName: controller.isRunning ? "stop.fill" : "play.fill")
            }
            .help(controller.isRunning ? "Stop this terminal" : "Start this terminal")
            .accessibilityLabel("\(controller.isRunning ? "Stop" : "Start") \(title) terminal")
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
        // Advertise the pane's focus shortcut (f-159) across the whole header strip — the buttons
        // keep their own, more specific `.help`.
        .help(PaneFocusShortcut.hint(for: pane))
        .confirmationDialog(
            confirmTitle,
            isPresented: $pendingAction.isPresent(),
            presenting: pendingAction
        ) { action in
            Button(action == .restart ? "Restart" : "Stop", role: .destructive) { perform(action) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("This ends the \(title) terminal's running process. Anything in progress is lost.")
        }
        .onChange(of: controller.isRunning) { _, running in
            // If the process exits on its own while the confirm dialog is up, the destructive action no
            // longer applies (f-173) — drop it so a stale "Stop the … terminal?" doesn't linger.
            if !running { pendingAction = nil }
        }
    }

    /// Green when running, yellow when the path is invalid, gray when stopped.
    private var statusColor: Color {
        if controller.startupError != nil { return .yellow }
        return controller.isRunning ? .green : .secondary
    }

    /// Spells out the status the dot's color conveys (f-184) for VoiceOver, like the sidebar rows, whose
    /// own color-carried state is announced by `WorkspaceStatus.accessibilityLabel(for:)`.
    private var statusLabel: String {
        if controller.startupError != nil { return "Terminal unavailable" }
        return controller.isRunning ? "Terminal running" : "Terminal stopped"
    }

    @ViewBuilder
    private var content: some View {
        if let error = controller.startupError {
            VStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(.yellow)
                Text(error)
                    .font(.callout)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            // A little left breathing room inside the pane (#43). The strip shows the same color
            // as the terminal's own background (both `textBackgroundColor`), so it reads as inner
            // padding rather than a seam.
            TerminalPaneView(controller: controller)
                .padding(.leading, 8)
                .background(Color(nsColor: .textBackgroundColor))
        }
    }

    /// Title of the pending confirmation, phrased for whichever action is queued (f-173).
    private var confirmTitle: String {
        switch pendingAction {
        case .restart: return "Restart the \(title) terminal?"
        case .stop, .none: return "Stop the \(title) terminal?"
        }
    }

    /// Restart button. A stopped terminal just relaunches; a running one confirms first (f-173),
    /// since `restart()` synchronously terminates the current process.
    private func requestRestart() {
        if controller.isRunning {
            pendingAction = .restart
        } else {
            controller.restart()
        }
    }

    /// Stop/start button. Starting a stopped terminal is harmless and runs immediately; stopping a
    /// running one confirms first (f-173).
    private func requestToggle() {
        if controller.isRunning {
            pendingAction = .stop
        } else {
            controller.start()
        }
    }

    private func perform(_ action: PendingAction) {
        switch action {
        case .restart: controller.restart()
        case .stop: controller.stop()
        }
    }
}
