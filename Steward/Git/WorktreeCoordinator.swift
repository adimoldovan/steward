import Foundation

/// The git-touching operations `WorktreeCoordinator` needs, bundled so they can be swapped for stubs
/// in tests — the coordinator's create/rename/archive/purge *policy* (the in-flight gates, the
/// dirty-archive state machine, the purge routing) is what the unit tests exercise, while the git
/// behaviour itself stays covered by `GitWorktreeServiceTests`. Production uses `.live`, which
/// forwards straight to `GitWorktreeService`.
struct WorktreeGitOperations: Sendable {
    /// `git worktree add` — creating branch `branch` when `newBranch`, else attaching that branch.
    var addWorktree: @Sendable (_ branch: String, _ at: URL, _ repo: URL, _ newBranch: Bool) async
        -> Result<Void, GitActionError>
    /// `git worktree add --detach` + `gh pr checkout <number>` (the latter through `remote`, f-243).
    var addPullRequestWorktree:
        @Sendable (_ number: Int, _ at: URL, _ repo: URL, _ gh: String, _ remote: String?) async
        -> Result<Void, GitActionError>
    /// Whether the Mac-side path `macPath` also resolves *inside* `remote` — i.e. the VM carries the
    /// bridge symlink a remote workspace's worktrees need (f-244).
    var remoteBridgeProbe:
        @Sendable (_ macPath: String, _ remote: String) async -> GitWorktreeService.BridgeProbe
    /// `git worktree remove` (with `--force` when `force`).
    var removeWorktree: @Sendable (_ at: URL, _ repo: URL, _ force: Bool) async
        -> Result<Void, GitActionError>
    /// Whether the worktree has staged/unstaged/untracked changes (`git status --porcelain` non-empty).
    var hasUncommittedChanges: @Sendable (_ at: URL) async -> Bool
    /// The worktree's checked-out branch, or nil on a detached HEAD.
    var currentBranch: @Sendable (_ at: URL) async -> String?
    /// `git branch -m <old> <new>` in the parent repo.
    var renameBranch: @Sendable (_ from: String, _ to: String, _ repo: URL) async
        -> Result<Void, GitActionError>
    /// The repo's local branch names, for the issue-branch attach-vs-create decision.
    var existingBranchNames: @Sendable (_ repo: URL) async -> Set<String>

    static let live = WorktreeGitOperations(
        addWorktree: { await GitWorktreeService.addWorktree(branch: $0, at: $1, in: $2, newBranch: $3) },
        addPullRequestWorktree: {
            await GitWorktreeService.addPullRequestWorktree(
                number: $0, at: $1, in: $2, gh: $3, remote: $4)
        },
        remoteBridgeProbe: { await GitWorktreeService.remoteBridgeProbe(macPath: $0, remote: $1) },
        removeWorktree: { await GitWorktreeService.removeWorktree(at: $0, in: $1, force: $2) },
        hasUncommittedChanges: { await GitWorktreeService.hasUncommittedChanges(at: $0) },
        currentBranch: { await GitWorktreeService.currentBranch(at: $0) },
        renameBranch: { await GitWorktreeService.renameBranch(from: $0, to: $1, in: $2) },
        existingBranchNames: { await GitWorktreeService.existingBranchNames(in: $0) }
    )
}

/// Owns the worktree *mutation* flows that used to live inline in `WorkspaceListView` (f-186): worktree
/// creation (blank / prompt / issue / PR / plain), branch rename, the dirty-archive state machine,
/// permanent delete, and the weekly auto-purge — together with the in-flight ID sets that gate them and
/// the `worktreeErrors` alert queue. Extracted into this `@MainActor ObservableObject` (modelled on
/// `AutoPullCoordinator`) so all of it is unit-testable, which it never was behind the `View`: the flows
/// were only reachable through the sidebar, exactly the untestable-seam problem `WorkspaceEvictor`'s doc
/// comment names.
///
/// The view keeps what the card scopes to it — selection, sheets, and the alert/rename UI, plus the
/// detectors and their orchestration — and observes this coordinator's `@Published` state to drive the
/// error alert, the dirty-archive confirmation, and the per-row spinners. Selection and the two
/// detector-refresh nudges flow back through the callbacks below (wired in the view's `onAppear`, the
/// same way `AutoPullCoordinator.onDidPull` is), since those touch view-owned `@State`/detectors.
///
/// The git operations, session/space collaborators, and delete-confirmation are injected (defaulting to
/// the real implementations) so tests drive throwaway stubs without shelling out to git or touching the
/// process-wide singletons.
@MainActor
final class WorktreeCoordinator: ObservableObject {
    /// Ids of git workspaces whose worktree creation is in flight (#55), so their "+" shows a spinner
    /// and is disabled until `git worktree add` finishes — a second click can't spawn a duplicate.
    @Published private(set) var creatingWorktreeParentIDs: Set<Workspace.ID> = []

    /// Ids of worktrees whose branch rename is in flight (#72), so the row shows a spinner and the
    /// action is disabled until `git branch -m` finishes.
    @Published private(set) var renamingBranchIDs: Set<Workspace.ID> = []

    /// Ids of worktrees whose archive is in flight (#89) — while the "is it dirty?" git check runs
    /// before the actual archive — so the row's archive button shows a spinner and can't double-fire.
    @Published private(set) var archivingWorktreeIDs: Set<Workspace.ID> = []

    /// Ids of worktrees whose removal is in flight (#55), disabling their delete button until
    /// `git worktree remove` finishes.
    @Published private(set) var removingWorktreeIDs: Set<Workspace.ID> = []

    /// Worktree add/remove failure messages to show in an alert (#55) — most often git refusing to
    /// remove a worktree with uncommitted changes. A list (not a single value) so two operations
    /// failing close together don't overwrite each other. Empty when there's nothing to show.
    @Published var worktreeErrors: [String] = []

    /// The dirty worktree whose archive confirmation is currently shown (#89), or nil when none is up.
    /// Archiving a worktree with uncommitted changes needs a prompt because it starts a 1-week clock
    /// that force-removes it, discarding that work. Split from `queuedDirtyArchives` so the alert is
    /// driven by a single optional with an *idempotent* dismissal (`= nil`).
    @Published var confirmingDirtyArchive: Workspace?

    /// Dirty worktrees waiting behind `confirmingDirtyArchive` for their own confirmation (#89). Two
    /// dirty worktrees archived with near-simultaneous clicks (before either alert renders) both land
    /// here, and each is presented in turn — so neither is silently dropped.
    private var queuedDirtyArchives: [Workspace] = []

    /// The workspace list this coordinator mutates. Held (not injected per call) because every flow
    /// reads or writes it; the view passes its own `store` so both share one source of truth.
    private let store: WorkspaceStore

    /// Select the just-created/attached worktree, so the user drops straight into it. Wired to the
    /// view's `selection` in `onAppear`; defaults to a no-op for tests and the pre-appear window.
    var onSelect: (Workspace.ID) -> Void = { _ in }

    /// Nudge the branch detector after a rename, so the sidebar label catches up without waiting for
    /// the `.git` watcher to tick. Wired to `branchDetector.refresh(store.workspaces)` in `onAppear`.
    var onBranchRenamed: () -> Void = {}

    private let git: WorktreeGitOperations
    private let evictSession: (Workspace.ID) -> Void
    private let seedClaudeInput: (Workspace, String) -> Void
    private let confirmPermanentDelete: (Workspace.ID, Bool) -> Bool
    private let evictPersistedState: (Workspace.ID) -> Void
    private let claudeSpaces: ClaudeSpaceStore
    private let mostRecentClaudeSessionID: (String) -> String?

    /// The production session-teardown the archive paths run: the *full* `evict`, not the stop-only
    /// `sendToIdle` — the distinction `commitArchive` documents. A named seam taking its manager rather
    /// than an inline `{ TerminalSessionManager.shared.evict($0) }` default so a test can drive it with a
    /// throwaway manager (`testDefaultEvictSessionDropsTheSession`); every test builds the coordinator
    /// with a recording stub, so an inline closure's semantics would go unpinned. What stays unpinned is
    /// the wiring below actually *using* this — checking that would mean building a coordinator against
    /// the shared singleton, which this suite avoids; a one-line default argument is obvious enough.
    static func defaultEvictSession(
        _ terminals: TerminalSessionManager = .shared
    ) -> (Workspace.ID) -> Void {
        { terminals.evict($0) }
    }

    init(
        store: WorkspaceStore,
        git: WorktreeGitOperations = .live,
        claudeSpaces: ClaudeSpaceStore = .shared,
        evictSession: @escaping (Workspace.ID) -> Void = WorktreeCoordinator.defaultEvictSession(),
        seedClaudeInput: @escaping (Workspace, String) -> Void = {
            TerminalSessionManager.shared.session(for: $0).claude.seedInput($1)
        },
        confirmPermanentDelete: @escaping (Workspace.ID, Bool) -> Bool = {
            WorkspaceEvictor.confirmDeletingArchivedWorktree(id: $0, force: $1)
        },
        evictPersistedState: @escaping (Workspace.ID) -> Void = {
            WorkspaceEvictor.evictPersistedState(for: $0)
        },
        mostRecentClaudeSessionID: @escaping (String) -> String? = {
            ClaudeSessionStore.mostRecentSessionID(forWorkspacePath: $0)
        }
    ) {
        self.store = store
        self.git = git
        self.claudeSpaces = claudeSpaces
        self.evictSession = evictSession
        self.seedClaudeInput = seedClaudeInput
        self.confirmPermanentDelete = confirmPermanentDelete
        self.evictPersistedState = evictPersistedState
        self.mostRecentClaudeSessionID = mostRecentClaudeSessionID
    }

    /// The refusal for a workspace that can host neither kind of worktree: it isn't a git repository, so
    /// there's no `git worktree` to add, and it's remote, so a plain one (f-189) is off too (f-244).
    /// Shared by the sidebar's pre-flight check and the creation path so both word it the same way.
    static func noRepositoryMessage(for workspace: Workspace) -> String {
        "Can't create a worktree of \(workspace.name): there's no git repository at "
            + "\(workspace.expandedPath)."
    }

    /// The sibling worktree container for a repo: `<repo>-worktrees/`, where each worktree lives in a
    /// `<name>` leaf. Shared with `WorkspaceListView`'s name-suggestion helpers (which stat it), so it's
    /// a static both can call.
    static func container(for repoURL: URL) -> URL {
        repoURL.deletingLastPathComponent()
            .appendingPathComponent(repoURL.lastPathComponent + "-worktrees", isDirectory: true)
    }

    /// Resolve the New Worktree sheet's Folder row to a path relative to `parentPath` — `""` for the
    /// parent's own folder, `"projects/dashboard"` for one inside it, nil when it lands outside.
    ///
    /// The field takes what a person would type or a folder panel would return: a relative path, an
    /// absolute one, `~/…`, with `..` and stray slashes. All of it is standardized and then checked to
    /// be at or under the parent, so containment is decided once, here, rather than by the two callers
    /// (the sheet, which greys out Create, and the creation path, which refuses).
    static func subpath(_ folder: String, inside parentPath: String) -> String? {
        let trimmed = folder.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return "" }
        let parent = URL(fileURLWithPath: parentPath, isDirectory: true).standardizedFileURL
        let expanded = (trimmed as NSString).expandingTildeInPath
        let candidate = expanded.hasPrefix("/")
            ? URL(fileURLWithPath: expanded, isDirectory: true)
            : parent.appendingPathComponent(expanded, isDirectory: true)
        let path = candidate.standardizedFileURL.path
        if path == parent.path { return "" }
        guard path.hasPrefix(parent.path + "/") else { return nil }
        return String(path.dropFirst(parent.path.count + 1))
    }

    // MARK: - Creation (#55)

    /// Dispatch a `NewWorktreeSource` chosen in the sheet (f-104) to the matching creation handler for
    /// `parent`. Blank and prompt create a fresh branch + worktree; issue and PR reuse the existing
    /// handlers, so their dedup/attach/checkout behaviour is unchanged.
    ///
    /// A *non-git* parent gets the same sheet (f-252) but no git: every source it can offer becomes a
    /// named plain worktree (f-189) instead. Decided by a live `.git` stat rather than the cached
    /// detector, for the reason `quickCreatePlainWorktree` documents.
    ///
    /// `folder` is the sheet's Folder row: a path *inside* a non-git parent to root the plain worktree
    /// at (`projects/dashboard`), empty for the parent's own folder. It means nothing for a repo, whose
    /// worktrees git places in `<repo>-worktrees/`, so it's ignored there.
    func createWorktree(from source: NewWorktreeSource, folder: String = "", for parent: Workspace) {
        guard parent.isGitRepository else {
            createPlainWorktree(from: source, folder: folder, for: parent)
            return
        }
        switch source {
        case .blank(let name):
            createBlankWorktree(named: name, for: parent)
        case .issue(let issue):
            openIssueInWorktree(issue, under: parent)
        case .pullRequest(let pullRequest):
            openPullRequestInWorktree(pullRequest, under: parent)
        case .prompt(let name, let contents):
            openPromptInWorktree(named: name, contents: contents, on: parent)
        case .existing(let worktree):
            openExistingWorktree(worktree, under: parent)
        }
    }

    /// Adopt a worktree that already exists on disk (the sheet's Existing tab): a `git worktree` made in
    /// a terminal, or one whose sidebar row was deleted while the worktree stayed. There's nothing to
    /// create — no branch, no `git worktree add` — so this is only the tail the other flows share: build
    /// the nested `Workspace` at git's own path, add it, select it.
    ///
    /// It still runs under `runWorktreeCreation` rather than synchronously (the way a plain worktree
    /// does), for the remote bridge check that lives there (f-244): a VM missing the symlink makes an
    /// adopted worktree just as dead in its panes as a freshly created one, so the other flows' refusal
    /// has to cover this one.
    ///
    /// Two staleness checks the other flows don't need, since the sheet can sit open for minutes over a
    /// list that was true when it loaded:
    ///
    /// - A row already on that directory is selected instead of duplicated — unarchived if it was in the
    ///   archive, refused if it belongs to some other parent (there's nothing to select *here*). The
    ///   lookup is the store's own `workspace(atExpandedPath:)`, so it resolves symlinks (a row's path
    ///   and git's may spell one directory two ways) and covers every row, not just this parent's
    ///   children: a second window may have added one since the tab loaded.
    /// - The directory itself is re-checked — a `.git` in it, not merely a folder — because every other
    ///   flow *makes* what it adds and this one takes it on trust. A `git worktree remove` run in a
    ///   terminal meanwhile would otherwise leave a row whose every pane is rooted at nothing, or (if
    ///   something recreated the folder) one that claims a worktree git no longer has.
    ///
    /// What keeps the first check from being check-then-act is that nothing below it awaits: the lookup,
    /// the stat, and `addWorktree` run in one uninterrupted main-actor turn. The in-flight gate can't
    /// stand in for that — each window has its own coordinator over the one shared store — so anything
    /// added between them (a `.git` stat moved off the main thread, say) hands two windows the same
    /// directory and two rows on it.
    func openExistingWorktree(_ worktree: ExistingWorktree, under parent: Workspace) {
        guard store.canMutate else { return }
        runWorktreeCreation(for: parent) {
            if let existing = self.store.workspace(atExpandedPath: worktree.path) {
                guard existing.parentID == parent.id else {
                    self.worktreeErrors.append(
                        existing.isArchived
                        ? "\(worktree.path) already has a row, “\(existing.name)”, in the archive — "
                          + "unarchive it there rather than adding it again."
                        : "\(worktree.path) is already open as “\(existing.name)”, outside "
                          + "\(parent.name) — so there's nothing to add here.")
                    return
                }
                self.store.unarchive(id: existing.id)
                self.onSelect(existing.id)
                return
            }
            let url = URL(fileURLWithPath: worktree.path, isDirectory: true)
            guard FileManager.default.fileExists(
                atPath: url.appendingPathComponent(".git").path) else {
                self.worktreeErrors.append(
                    "There's no worktree at \(worktree.path) any more — it was removed while the New "
                    + "Worktree sheet was open.")
                return
            }
            let child = Workspace.forWorktree(
                name: worktree.name, at: url, parentID: parent.id,
                commands: parent.commands, ghCommand: parent.ghCommand,
                remoteCommand: parent.remoteCommand)
            guard self.store.addWorktree(child) else {
                self.worktreeErrors.append(
                    "Couldn't add the worktree at \(worktree.path) to the sidebar (the workspace list "
                    + "changed).")
                return
            }
            self.onSelect(child.id)
        }
    }

    /// Create a blank git worktree named `name` under `parent` and select it (f-104) — the sheet's
    /// Blank tab, and (with a generator-suggested name from the view) the ⇧-click quick path (f-122).
    /// `git worktree add -b <name>` creates the branch and the worktree at `<repo>-worktrees/<name>`; on
    /// success a nested `Workspace` is added and selected, on failure the git message is shown in an
    /// alert. The name is validated by the caller, so this always creates a fresh branch.
    func createBlankWorktree(named name: String, for parent: Workspace) {
        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            await self.addWorktree(
                named: name, for: parent, repoURL: repoURL,
                container: Self.container(for: repoURL), newBranch: true)
        }
    }

    /// Create a blank worktree named `name`, then seed it from a prompt (f-104) — the sheet's Prompt
    /// tab. After the worktree lands and its nested `Workspace` is inserted+selected, the prompt is
    /// pre-typed — unsubmitted — into that worktree's Claude pane, so the user reviews it and presses
    /// Enter to run it. That pre-typed seed is the sole delivery: no file is written into the worktree
    /// (f-128 dropped f-104's `PROMPT.md`). The session is created eagerly here so the seed is armed
    /// regardless of when the view mounts; `session(for:)` is idempotent, so the view reuses it.
    func openPromptInWorktree(named name: String, contents: String, on parent: Workspace) {
        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let container = Self.container(for: repoURL)
            guard let child = await self.addWorktree(
                named: name, for: parent, repoURL: repoURL, container: container, newBranch: true)
            else { return }
            self.seedClaudeInput(child, contents)
        }
    }

    /// Quick-create a "plain" worktree of a non-git workspace (f-189) and select it — the ⇧-click "+" on
    /// a non-git top-level row, mirroring the ⇧-click blank fast path a repo's "+" offers (f-122). The
    /// name is a generator pick that avoids the parent's existing worktree children; a plain worktree
    /// touches nothing on disk, so a distinct sidebar label is the only collision to avoid. Archived
    /// children count (`allWorktrees`), so a fresh label can't collide with one sitting in the archive
    /// and reappear once it's unarchived.
    func quickCreatePlainWorktree(for parent: Workspace) {
        let used = Set(store.allWorktrees(of: parent.id).map(\.name))
        addPlainWorktree(named: WorktreeNameGenerator.generate(excluding: used), for: parent)
    }

    /// Create a named plain worktree for the source the sheet handed back (f-252) — a non-git workspace
    /// now opens the same New Worktree sheet a repo does, so every source it can offer lands here with a
    /// name instead of the generator's pick. There's no branch to make, so blank and prompt use the typed
    /// name and an issue uses its `worktreeName`; the prompt is pre-typed into the pane exactly as
    /// `openPromptInWorktree` does for a repo — including when the name resolves to a worktree that
    /// already exists, whose pane may well be running, since delivering the prompt into a live Claude
    /// beats dropping what the user typed.
    private func createPlainWorktree(
        from source: NewWorktreeSource, folder: String, for parent: Workspace
    ) {
        let name: String
        switch source {
        case .blank(let chosen), .prompt(let chosen, _):
            name = chosen
        case .issue(let issue):
            name = issue.worktreeName
        case .pullRequest, .existing:
            // The sheet omits the PR and Existing tabs for a non-git workspace, so this is only reachable
            // if the repo stopped being one while the sheet was open. Say so rather than dropping the click.
            worktreeErrors.append(Self.noRepositoryMessage(for: parent))
            return
        }
        guard let child = addPlainWorktree(named: name, folder: folder, for: parent) else { return }
        if case .prompt(_, let contents) = source { seedClaudeInput(child, contents) }
    }

    /// Add a plain worktree named `name` under `parent` and select it (f-189), returning the worktree to
    /// work in — or nil when there's none to give. There's no branch or `git worktree` to make: it's a
    /// second, independent terminal/files/browser session sharing `parent`'s folder, so this just builds
    /// the child via `Workspace.forPlainWorktree` and adds it (synchronously — no git to await, so no
    /// spinner gate). Guarded to top-level non-git parents so it can't be reached for a repo or a nested
    /// worktree.
    @discardableResult
    private func addPlainWorktree(
        named name: String, folder: String = "", for parent: Workspace
    ) -> Workspace? {
        // Live `.git` stat, not the cached detector, so this can't be fooled by the pre-detection window
        // into creating a plain worktree inside a real repo's folder (matches the view's dispatch, f-189).
        guard store.canMutate, parent.parentID == nil, !parent.isGitRepository else { return nil }
        // Remote workspaces are excluded (f-244 lifted the gate for *git* worktrees only): a plain
        // worktree's whole isolation rests on Claude session pinning, and a remote pane's command starts
        // with the prefix, not `claude`, so `resolveClaudeCommand` returns it verbatim and the two panes
        // sharing the folder would cross-load each other's conversation. `WorkspaceStore`'s cascade
        // refuses the same combination from the other direction. Reported, not silent: the only way here
        // is a remote repo that has stopped being one, and a click that does nothing reads as a bug.
        guard !parent.isRemote else {
            worktreeErrors.append(Self.noRepositoryMessage(for: parent))
            return nil
        }

        // The Folder row's path, resolved against the parent and refused if it escapes it — the sheet
        // offers a picker rooted in the parent, but the field is typeable and the sheet can sit open
        // while folders move, and a child rooted outside its parent is a top-level workspace wearing a
        // worktree's row.
        guard let subpath = Self.subpath(folder, inside: parent.expandedPath) else {
            worktreeErrors.append(
                "Can't create a worktree at \(folder): it's outside \(parent.expandedPath).")
            return nil
        }
        // A folder that isn't there yet is created (the sheet lets you type one that doesn't exist —
        // "a new project" is the whole point of the row); an existing one is left alone.
        let childPath = subpath.isEmpty ? parent.expandedPath : parent.expandedPath + "/" + subpath
        do {
            try FileManager.default.createDirectory(
                atPath: childPath, withIntermediateDirectories: true)
        } catch {
            worktreeErrors.append(
                "Couldn't create \(childPath): \(error.localizedDescription)")
            return nil
        }

        // Register the parent as a Claude "space" before it starts sharing its cwd (f-189): once plain
        // children live in the same folder, the parent's default `--continue` would resume whichever of
        // them ran most recently instead of the parent's own chat. Adopt the parent's *current* most-
        // recent conversation (what `--continue` resolves to now, the parent's own on the usual path,
        // where no child has run yet) so its pane keeps resuming that exact session; fall back to a
        // fresh id when it has never run claude here. `ensureSpace` is a one-time seed — it won't clobber a live id the
        // SessionStart hook has since recorded. Ahead of the reuse branch below: the parent shares its
        // folder from the moment a child exists at all, including one a hand-written config declared.
        // Only for a child that actually shares the folder: one rooted at a sub-folder has a cwd of its
        // own, so `--continue` resolves the parent's own conversation exactly as it did before.
        if subpath.isEmpty {
            claudeSpaces.ensureSpace(
                parent.id,
                sessionID: mostRecentClaudeSessionID(parent.expandedPath) ?? UUID().uuidString)
        }

        // A child already holding the name is reused rather than duplicated — what makes re-picking the
        // same issue land on the worktree it already has, the way the git path's dedup does. Archived
        // children count (nothing on disk stops a second row taking the name, and the name suggestion
        // excludes them for that reason); an archived match is unarchived, since it has no sidebar row to
        // select and leaving it there would collide the moment it came back.
        if let existing = store.allWorktrees(of: parent.id).first(where: { $0.name == name }) {
            store.unarchive(id: existing.id)
            onSelect(existing.id)
            return existing
        }

        let child = Workspace.forPlainWorktree(
            name: name, parentPath: parent.path, parentID: parent.id, subpath: subpath,
            commands: parent.commands, browserURL: parent.browserURL)
        // Register the child as its own space with a fresh session, so its pane launches isolated from
        // the first spawn rather than racing `ensureSpace` in the session provider.
        claudeSpaces.seedSpace(child.id, sessionID: UUID().uuidString)
        guard store.addWorktree(child) else {
            claudeSpaces.removeSpace(child.id)  // creation lost the race — don't strand the sidecar
            return nil
        }
        onSelect(child.id)
        return child
    }

    /// Create a worktree named after an issue (#80, #96) — the issues-pane context menu action, shared by
    /// GitHub issues and Fizzy cards since both are `Issue`s. The branch and folder are the issue's
    /// `worktreeName` (`issue-gh-<number>` for GitHub, `card-fz-<number>` for Fizzy). `parent` is the
    /// top-level repo the worktree is created under, resolved by the caller (`repoParent`), so
    /// right-clicking from an already-nested worktree still branches off the parent repo.
    ///
    /// The name is fixed (unlike the random "+"), so it can already be taken. Handled in order: an
    /// existing worktree child for it is simply selected; an existing *branch* with no worktree — a prior
    /// worktree removed but its branch left behind, or a branch made outside Steward — is *attached*
    /// (`git worktree add` with no `-b`) rather than erroring on a duplicate branch; otherwise a fresh
    /// branch and worktree are created like the "+".
    func openIssueInWorktree(_ issue: Issue, under parent: Workspace) {
        // Re-check `canMutate` at action time (the old inline path guarded this via `repoParent`): the New
        // Worktree sheet can stay open across a config becoming unparseable, and proceeding then would
        // route through `store.addWorktree`'s own `canMutate` no-op into a spurious "couldn't add" error.
        guard store.canMutate else { return }
        let name = issue.worktreeName

        if let existing = store.worktrees(of: parent.id).first(where: { $0.name == name }) {
            onSelect(existing.id)
            return
        }

        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            // Reuse the branch when it already exists (attach, no `-b`); create it otherwise.
            let branchExists = await self.git.existingBranchNames(repoURL).contains(name)
            await self.addWorktree(
                named: name, for: parent, repoURL: repoURL,
                container: Self.container(for: repoURL), newBranch: !branchExists)
        }
    }

    /// Create a worktree that checks out a PR (#82) — the PRs-pane context menu action. The folder is
    /// `pr-<number>` (see `GitHubPullRequest.worktreeName`); the checked-out branch is the PR's own head
    /// branch, not `pr-N`. Like `openIssueInWorktree`, the worktree is created under the caller-resolved
    /// top-level repo (`parent`), so right-clicking from an already-nested worktree still branches off it.
    ///
    /// The `pr-N` folder name is fixed, so it can already be taken: an existing worktree child is simply
    /// selected (like issues). Otherwise the PR is fetched and checked out into a fresh worktree
    /// (`git worktree add --detach` + `gh pr checkout`, which unlike a plain issue branch pulls the PR's
    /// actual code and sets up push tracking). When that branch already exists locally (a prior checkout
    /// whose worktree was removed), `gh` reuses it, so there's no separate attach path to maintain.
    func openPullRequestInWorktree(_ pullRequest: GitHubPullRequest, under parent: Workspace) {
        // Same action-time `canMutate` re-check as `openIssueInWorktree` — the sheet path lost the old
        // `repoParent` guard that covered it.
        guard store.canMutate else { return }
        let name = pullRequest.worktreeName

        if let existing = store.worktrees(of: parent.id).first(where: { $0.name == name }) {
            onSelect(existing.id)
            return
        }

        runWorktreeCreation(for: parent) {
            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let container = Self.container(for: repoURL)
            await self.addPullRequestWorktree(
                number: pullRequest.number, named: name, for: parent,
                repoURL: repoURL, container: container)
        }
    }

    /// Run a worktree-creation `body` under `parent`'s spinner gate (#55): a no-op if a creation is
    /// already in flight for this repo — so a double click, or two quick issue/PR right-clicks, can't
    /// spawn duplicates — otherwise mark it in flight, run `body`, and clear the gate when it finishes.
    ///
    /// For a *remote* parent the VM's bridge symlink is checked first (f-244), here rather than in each
    /// of the five creation flows since they all pass through this. A worktree created without it looks
    /// fine on the Mac and is broken inside the VM — every git command in its panes fails — so the
    /// creation is refused with the two commands that fix it instead.
    private func runWorktreeCreation(for parent: Workspace, _ body: @escaping () async -> Void) {
        guard !creatingWorktreeParentIDs.contains(parent.id) else { return }
        creatingWorktreeParentIDs.insert(parent.id)
        Task {
            defer { creatingWorktreeParentIDs.remove(parent.id) }
            guard await ensureRemoteBridge(for: parent) else { return }
            await body()
        }
    }

    /// Whether `parent`'s worktrees can be created: true for a local workspace, and for a remote one
    /// only when the Mac's path also resolves inside its VM. Pushes the reason into the error alert
    /// otherwise — with, for the one cause that has a user-runnable fix, the `ln -s` itself. Steward
    /// names that command rather than running it: it's a one-time, root-owned setup step inside the VM,
    /// and a `sudo` spawned from here has no terminal to ask for a password on.
    private func ensureRemoteBridge(for parent: Workspace) async -> Bool {
        guard let remote = parent.resolvedRemoteCommand else { return true }
        let refusal = "Can't create a worktree of \(parent.name): "
        guard let bridge = RemoteShell.bridgeRoot(forBridgePath: parent.expandedPath) else {
            worktreeErrors.append(
                refusal + "its path (\(parent.expandedPath)) isn't an OrbStack bridge path, so the "
                + "worktree git creates here has no counterpart inside \(remote). Point the workspace "
                + "at the machine's bridge path (~/OrbStack/<machine>/…) instead.")
            return false
        }
        switch await git.remoteBridgeProbe(parent.expandedPath, remote) {
        case .ready:
            return true
        case .missing:
            // The two commands are shown for the user to paste into a root shell, so the path is
            // quoted like any other interpolation into a command line — one with a space would
            // otherwise read as two arguments and make `ln` do something else entirely.
            worktreeErrors.append(
                refusal + "\(bridge) doesn't resolve inside \(remote), so git's worktree links — "
                + "written with this Mac's paths — would be dead there. Run this once in the VM, then "
                + "try again:\n"
                + "sudo mkdir -p "
                + ShellQuoting.singleQuoted((bridge as NSString).deletingLastPathComponent) + "\n"
                + "sudo ln -sfn / \(ShellQuoting.singleQuoted(bridge))")
            return false
        case .unreachable(let detail):
            worktreeErrors.append(
                refusal + "couldn't check whether \(bridge) resolves inside \(remote) — the machine "
                + "didn't answer. Is it running, and is the remote command on your PATH?"
                + (detail.map { "\n\($0)" } ?? ""))
            return false
        }
    }

    /// Shared worktree-creation tail (#55, #80): `git worktree add` — creating branch `name` when
    /// `newBranch`, else attaching the already-existing branch of that name — at `<container>/<name>` in
    /// `repoURL`, then insert the nested `Workspace` and select it. Callers own the spinner gate.
    @discardableResult
    private func addWorktree(
        named name: String, for parent: Workspace, repoURL: URL, container: URL, newBranch: Bool
    ) async -> Workspace? {
        let worktreeURL = container.appendingPathComponent(name, isDirectory: true)
        let result = await git.addWorktree(name, worktreeURL, repoURL, newBranch)
        return insertWorktree(result, named: name, for: parent, at: worktreeURL)
    }

    /// Worktree-creation tail for a PR (#82): fetch and check out PR `number` into a fresh `pr-N` folder
    /// (`<container>/<name>`) in `repoURL` — the checked-out branch is the PR's own head branch, not
    /// `name` — then insert the nested `Workspace` and select it. Callers own the spinner gate.
    private func addPullRequestWorktree(
        number: Int, named name: String, for parent: Workspace, repoURL: URL, container: URL
    ) async {
        let worktreeURL = container.appendingPathComponent(name, isDirectory: true)
        let result = await git.addPullRequestWorktree(
            number, worktreeURL, repoURL, parent.resolvedGhCommand, parent.resolvedRemoteCommand)
        insertWorktree(result, named: name, for: parent, at: worktreeURL)
    }

    /// Handle a `GitWorktreeService` creation result (#55, #80, #82): on success insert the nested
    /// `Workspace` and select it so the user drops straight into it, returning it so a caller can act on
    /// the new worktree (f-104's prompt path seeds its Claude pane). On a git failure the message goes to
    /// the error alert; if the worktree lands on disk but the list changed during the await so it can't
    /// be added, the user is told where it is and how to remove it rather than silently orphaning it.
    /// Returns nil on any failure (git error, or couldn't be added).
    @discardableResult
    private func insertWorktree(
        _ result: Result<Void, GitActionError>,
        named name: String, for parent: Workspace, at worktreeURL: URL
    ) -> Workspace? {
        switch result {
        case .success:
            let child = Workspace.forWorktree(
                name: name, at: worktreeURL, parentID: parent.id,
                commands: parent.commands, ghCommand: parent.ghCommand,
                remoteCommand: parent.remoteCommand)
            if store.addWorktree(child) {
                onSelect(child.id)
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

    // MARK: - Rename (#72)

    /// Rename `worktree`'s branch to `newName` via `git branch -m` in the parent repo (#72). The worktree
    /// directory is left untouched — only the branch ref moves — so the live terminals/browser rooted at
    /// the path keep working; the sidebar picks up the new name on the branch-detector refresh this kicks
    /// off (`onBranchRenamed`). A git failure (e.g. an invalid or already-taken name) goes to the shared
    /// error alert.
    ///
    /// The old branch name is read *live* from the worktree here, not from the detector cache: the cache
    /// lags git, so trusting it could feed a stale name to `git branch -m <stale> …` and fail spuriously
    /// — e.g. a second rename fired before the first's refresh landed. Reading it fresh closes that race,
    /// and a nil (the worktree went to a detached HEAD in the meantime) surfaces a clear message.
    func renameBranch(_ worktree: Workspace, to newName: String) {
        guard !renamingBranchIDs.contains(worktree.id),
              let parentID = worktree.parentID,
              let parent = store.workspaces.first(where: { $0.id == parentID })
        else { return }
        renamingBranchIDs.insert(worktree.id)
        Task {
            defer { renamingBranchIDs.remove(worktree.id) }

            let repoURL = URL(fileURLWithPath: parent.expandedPath, isDirectory: true)
            let worktreeURL = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
            guard let oldName = await git.currentBranch(worktreeURL) else {
                worktreeErrors.append(
                    "Couldn't rename the branch: the worktree at \(worktreeURL.path) has no "
                    + "checked-out branch (detached HEAD).")
                return
            }
            switch await git.renameBranch(oldName, newName, repoURL) {
            case .success:
                onBranchRenamed()
            case .failure(let failure):
                worktreeErrors.append(failure.message)
            }
        }
    }

    // MARK: - Archive (#89)

    /// Archive a worktree from its sidebar row (#89): a soft, app-only, recoverable move to the archive
    /// modal — nothing is removed from disk. First checks whether the worktree is dirty; if it has
    /// uncommitted work, defer to a confirmation (`confirmingDirtyArchive`) since archiving starts the
    /// 1-week clock that eventually force-discards those changes. A clean worktree archives straight
    /// away. The `archivingWorktreeIDs` gate spins the row's button and blocks a double-click while the
    /// dirty check runs.
    func archiveWorktree(_ worktree: Workspace) {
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
            if await git.hasUncommittedChanges(worktreeURL) {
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

    /// Perform the archive (#89): stamp the store entry archived and `evict` its terminal session so no
    /// process keeps running invisibly. Shared by the clean path and the dirty confirmation.
    ///
    /// Eviction is a *full* teardown, not the `sendToIdle` stop-only kind: it drops the cached session
    /// along with its terminal NSViews, and **terminal scrollback lives only in those views** — nothing
    /// persists it — so archiving loses it and unarchive comes back to blank terminals. That's the
    /// intent (f-174): an archived worktree has no sidebar row to reach its panes through, so leaving
    /// its `claude`/shell processes and ptys alive behind it — for the week until the purge — is exactly
    /// what archiving should avoid. (Not a memory policy: the *files* session is deliberately left
    /// resident, unsaved buffers and all — see `WorkspaceEvictor.confirmDeletingArchivedWorktree`.)
    /// `TerminalSessionManagerTests.testEvictDropsSessionAndNextLookupRebuilds` pins the drop and
    /// `testSendToIdleStopsRunningSessionAndKeepsItCached` the stop-only alternative.
    ///
    /// What *is* kept is everything stored outside the terminal session: the pane layout and the open
    /// file tabs — reclaimed only by a permanent delete (`dropArchivedEntry`), or by deleting the parent
    /// workspace, which cascades its archived children — plus the Claude conversation itself: a
    /// git-backed worktree resumes it by cwd (`--continue`), a plain worktree by its `live-session`
    /// sidecar, and Steward never touches either transcript. So unarchive restores the layout and picks
    /// the conversation back up; only the terminals' visible history is gone.
    func commitArchive(_ worktree: Workspace) {
        store.archive(id: worktree.id)
        evictSession(worktree.id)
    }

    /// Promote the next queued dirty-archive (#89) into the shown confirmation, if no prompt is currently
    /// up and one is waiting. Called when a worktree is first enqueued and (via a runloop tick) after
    /// each prompt is answered.
    private func presentNextDirtyArchiveIfIdle() {
        guard confirmingDirtyArchive == nil, !queuedDirtyArchives.isEmpty else { return }
        confirmingDirtyArchive = queuedDirtyArchives.removeFirst()
    }

    /// Dismiss the current dirty-archive confirmation (#89) and present the next queued one. Clearing
    /// `confirmingDirtyArchive` is idempotent, so it's safe that both the button action and the alert's
    /// dismissal binding call this. Promotion of the next item is deferred to the following runloop tick
    /// via `Task { @MainActor }` so the current alert's dismissal fully commits first — presenting a
    /// fresh alert inside the same dismissal transaction can be silently dropped by SwiftUI.
    func advanceDirtyArchiveQueue() {
        confirmingDirtyArchive = nil
        Task { @MainActor in presentNextDirtyArchiveIfIdle() }
    }

    // MARK: - Permanent delete + purge (#89)

    /// Permanently delete an archived worktree (#89): `git worktree remove <path>` in the parent repo,
    /// then reclaim its persisted state and drop the entry. `force` is false for the modal's Delete button
    /// — git refuses a dirty worktree and the message is surfaced, so nothing is lost by accident — and
    /// true for the auto-purge, where a worktree archived over a week ago is disposed of even if dirty.
    /// `suppressError` is set by the auto-purge so a deterministically-failing target (e.g. the parent
    /// repo moved) doesn't pop the error alert on every foreground; the interactive Delete leaves it false
    /// so the user still sees why a delete didn't happen. The `removingWorktreeIDs` gate blocks a
    /// double-click and spins the modal row.
    func permanentlyDeleteWorktree(_ worktree: Workspace, force: Bool, suppressError: Bool = false) {
        guard !removingWorktreeIDs.contains(worktree.id) else { return }
        // f-108: every path below evicts the worktree's files session (`dropArchivedEntry` →
        // `WorkspaceEvictor.evictPersistedState`), silently dropping any unsaved editor buffer — archiving
        // keeps that session alive, and an unsaved buffer leaves the file unchanged on disk so non-force
        // `git worktree remove` succeeds rather than refusing. So confirm the discard first, before any
        // eviction (this also covers the orphan-drop early return below). `force == false` is the
        // interactive Delete; the auto-purge (`force == true`) is deliberate disposal and must not prompt.
        guard confirmPermanentDelete(worktree.id, force) else { return }
        // Only a git-backed worktree (f-189) has a `git worktree` on disk to remove. A plain worktree
        // shares its parent's folder — running `git worktree remove` would target the parent's path (and
        // fail) — so just reclaim its session state and drop the entry, like the orphan case below; the
        // shared folder is the parent's and is never touched.
        guard worktree.isGitBackedWorktree else {
            dropArchivedEntry(worktree.id)
            return
        }
        // No resolvable parent repo to run `git worktree remove` in (only reachable via a hand-edited
        // orphan, since the app cascades archived children on a parent delete). There's nothing to remove
        // on disk against, so just drop the app entry — otherwise the modal's Delete would silently do
        // nothing and the purge would retry it every foreground forever.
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

            switch await git.removeWorktree(worktreeURL, repoURL, force) {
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
        evictPersistedState(id)
        // Drop this space's Claude live-session sidecar (f-189) — no-op for a git-backed worktree, which
        // has none. The shared transcript store is never touched.
        claudeSpaces.removeSpace(id)
        store.remove(ids: [id])
    }

    /// Permanently delete every archived worktree past its 1-week retention (#89). Run on appear and on
    /// return to the foreground (the app can stay open for days, so a launch-only check would miss windows
    /// crossing while it runs). Uses `--force` (`force: true`): the user archived these over a week ago,
    /// so they're disposed of even if dirty rather than lingering forever. `suppressError` so a target
    /// that keeps failing doesn't re-alert on every foreground. Each still routes through
    /// `permanentlyDeleteWorktree`'s in-flight gate, so an already-running delete isn't duplicated.
    func purgeExpiredArchives() {
        for id in store.expiredArchivedIDs() {
            guard let worktree = store.workspaces.first(where: { $0.id == id }) else { continue }
            permanentlyDeleteWorktree(worktree, force: true, suppressError: true)
        }
    }
}
