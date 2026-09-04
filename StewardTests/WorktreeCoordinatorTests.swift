import XCTest
@testable import Steward

/// Unit tests for `WorktreeCoordinator` — the create/rename/archive/purge policy extracted from
/// `WorkspaceListView` (f-186) that was never reachable behind the view. The git operations, the
/// delete-confirmation, and the session/space collaborators are stubbed, so nothing shells out to git
/// or touches the process-wide singletons; the git behaviour itself stays covered by
/// `GitWorktreeServiceTests`. Each test points the store at a throwaway config file and the Claude
/// space store at a throwaway root.
@MainActor
final class WorktreeCoordinatorTests: XCTestCase {
    private var tempDir: URL!
    private var configURL: URL!
    /// The space store every coordinator these tests build is handed — rooted in the throwaway temp dir,
    /// so seeding and asserting on sidecars never reaches the real `~/.config/steward` one.
    private var spaces: ClaudeSpaceStore!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-worktree-coord-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        configURL = tempDir.appendingPathComponent("workspaces.json")
        spaces = ClaudeSpaceStore(
            root: tempDir.appendingPathComponent("claude-spaces", isDirectory: true))
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Recording collaborators

    /// Records the stubbed collaborator calls. Touched only on the main actor (both the tests and the
    /// coordinator's spawned `Task`s inherit its `@MainActor` isolation), so `@unchecked Sendable` is
    /// safe — the git closures the coordinator holds are `@Sendable`, which is what forces the marker.
    private final class Recorder: @unchecked Sendable {
        var addWorktreeCalls: [(branch: String, newBranch: Bool)] = []
        var addPullRequestCalls: [(number: Int, remote: String?)] = []
        var bridgeProbes: [(path: String, remote: String)] = []
        var removeWorktreeCalls: [(path: String, force: Bool)] = []
        var renameCalls: [(from: String, to: String)] = []
        var evictedSessions: [Workspace.ID] = []
        var evictedState: [Workspace.ID] = []
        var seededInput: [(id: Workspace.ID, text: String)] = []
        var didRenameBranch = 0
        var selected: [Workspace.ID] = []
    }

    /// Stubbed git ops with per-op result knobs; every call is recorded in `rec`.
    private func gitStub(
        rec: Recorder,
        addResult: Result<Void, GitActionError> = .success(()),
        removeResult: Result<Void, GitActionError> = .success(()),
        renameResult: Result<Void, GitActionError> = .success(()),
        hasUncommitted: Bool = false,
        currentBranch: String? = "main",
        existingBranches: Set<String> = [],
        bridge: GitWorktreeService.BridgeProbe = .ready
    ) -> WorktreeGitOperations {
        WorktreeGitOperations(
            addWorktree: { branch, _, _, newBranch in
                await MainActor.run { rec.addWorktreeCalls.append((branch, newBranch)) }
                return addResult
            },
            addPullRequestWorktree: { number, _, _, _, remote in
                await MainActor.run { rec.addPullRequestCalls.append((number, remote)) }
                return addResult
            },
            remoteBridgeProbe: { path, remote in
                await MainActor.run { rec.bridgeProbes.append((path, remote)) }
                return bridge
            },
            removeWorktree: { url, _, force in
                await MainActor.run { rec.removeWorktreeCalls.append((url.path, force)) }
                return removeResult
            },
            hasUncommittedChanges: { _ in hasUncommitted },
            currentBranch: { _ in currentBranch },
            renameBranch: { from, to, _ in
                await MainActor.run { rec.renameCalls.append((from, to)) }
                return renameResult
            },
            existingBranchNames: { _ in existingBranches }
        )
    }

    private func makeCoordinator(store: WorkspaceStore, git: WorktreeGitOperations, rec: Recorder)
        -> WorktreeCoordinator {
        let coordinator = WorktreeCoordinator(
            store: store,
            git: git,
            claudeSpaces: spaces,
            evictSession: { rec.evictedSessions.append($0) },
            seedClaudeInput: { rec.seededInput.append(($0.id, $1)) },
            confirmPermanentDelete: { _, _ in true },
            evictPersistedState: { rec.evictedState.append($0) },
            mostRecentClaudeSessionID: { _ in nil }
        )
        coordinator.onSelect = { rec.selected.append($0) }
        coordinator.onBranchRenamed = { rec.didRenameBranch += 1 }
        return coordinator
    }

    /// Let the coordinator's spawned `Task`s run to completion (and the deferred queue promotion tick).
    private func drain() async {
        for _ in 0..<8 { await Task.yield() }
    }

    private func repoParent(in store: WorkspaceStore, id: String = "repo") -> Workspace {
        let repo = Workspace(id: id, name: id, path: tempDir.appendingPathComponent(id).path)
        store.add(repo)
        return repo
    }

    /// A directory that looks like a git worktree to the coordinator's staleness check: the folder plus
    /// the `.git` *file* git writes in a linked worktree (a `gitdir:` pointer, whose contents don't
    /// matter here).
    @discardableResult
    private func makeWorktreeDirectory(at url: URL) throws -> URL {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try "gitdir: /elsewhere\n".write(
            to: url.appendingPathComponent(".git"), atomically: true, encoding: .utf8)
        return url
    }

    // MARK: - Creation

    /// The in-flight gate: two creations fired at the same repo before the first finishes spawn only one
    /// `git worktree add` — the second is swallowed, so a double-click can't make a duplicate worktree.
    func testCreationGateBlocksConcurrentAddForSameRepo() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        coordinator.createBlankWorktree(named: "beta", for: parent)  // gated out — first still in flight
        await drain()

        XCTAssertEqual(rec.addWorktreeCalls.count, 1)
        XCTAssertEqual(rec.addWorktreeCalls.first?.branch, "alpha")
    }

    /// The gate *releases* once the creation finishes: a second create for the same repo after the first
    /// completes runs its own `git worktree add` rather than staying blocked.
    func testCreationGateReleasesAfterCompletion() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()
        coordinator.createBlankWorktree(named: "beta", for: parent)  // first done → gate released
        await drain()

        XCTAssertEqual(rec.addWorktreeCalls.map(\.branch), ["alpha", "beta"])
    }

    /// When the git worktree lands on disk but the store refuses the row (an unknown/missing parent, or a
    /// config that became unparseable), the user gets the "created on disk, remove it with…" error rather
    /// than a silent orphan.
    func testCreationSurfacesErrorWhenStoreRejectsRow() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        // A parent that was never added to the store → `store.addWorktree` returns false for its child.
        let orphanParent = Workspace(id: "ghost", name: "ghost", path: tempDir.appendingPathComponent("ghost").path)

        coordinator.createBlankWorktree(named: "alpha", for: orphanParent)
        await drain()

        XCTAssertEqual(coordinator.worktreeErrors.count, 1)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("git worktree remove") == true)
        XCTAssertTrue(rec.selected.isEmpty)
    }

    /// A successful blank creation inserts the nested worktree, selects it, and reports no error.
    func testBlankCreationSuccessInsertsAndSelects() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        let child = store.worktrees(of: parent.id).first
        XCTAssertEqual(child?.name, "alpha")
        XCTAssertEqual(rec.selected, [child?.id])
        XCTAssertTrue(coordinator.worktreeErrors.isEmpty)
    }

    /// A git failure on creation surfaces the message in `worktreeErrors` and adds nothing to the store.
    func testCreationGitFailureSurfacesErrorAndAddsNothing() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let git = gitStub(rec: rec, addResult: .failure(.init(message: "branch exists")))
        let coordinator = makeCoordinator(store: store, git: git, rec: rec)
        let parent = repoParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        XCTAssertEqual(coordinator.worktreeErrors, ["branch exists"])
        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(rec.selected.isEmpty)
    }

    /// The prompt path seeds the new worktree's Claude pane with the unsubmitted prompt after it lands.
    func testPromptCreationSeedsClaudeInput() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)

        coordinator.openPromptInWorktree(named: "alpha", contents: "do the thing", on: parent)
        await drain()

        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        XCTAssertEqual(rec.seededInput.map(\.id), [child.id])
        XCTAssertEqual(rec.seededInput.first?.text, "do the thing")
    }

    // MARK: - Remote parents (f-244)

    private func pullRequest(number: Int) -> GitHubPullRequest {
        GitHubPullRequest(
            number: number, title: "PR \(number)",
            url: URL(string: "https://example.com/pull/\(number)")!,
            author: nil, isDraft: false, updatedAt: "2026-08-10T00:00:00Z")
    }

    /// A remote workspace rooted at an OrbStack bridge path, added to `store`.
    private func remoteParent(
        in store: WorkspaceStore, path: String = "/Users/x/OrbStack/dev-vm/srv/app"
    ) -> Workspace {
        let repo = Workspace(id: "remote", name: "remote", path: path, remoteCommand: "orb -m dev-vm")
        store.add(repo)
        return repo
    }

    /// Creating a worktree of a remote workspace first checks that the Mac's path resolves inside the
    /// VM — the bridge symlink git's worktree links depend on — and proceeds when it does.
    func testRemoteCreationProbesTheBridgeThenCreates() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = remoteParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        XCTAssertEqual(rec.bridgeProbes.map(\.path), ["/Users/x/OrbStack/dev-vm/srv/app"])
        XCTAssertEqual(rec.bridgeProbes.first?.remote, "orb -m dev-vm")
        XCTAssertEqual(rec.addWorktreeCalls.map(\.branch), ["alpha"])
    }

    /// Without the symlink the worktree would be created Mac-side and dead inside the VM, so nothing is
    /// created and the error names the exact `ln -s` that fixes it.
    func testRemoteCreationWithoutTheBridgeRefusesAndNamesTheSymlink() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(
            store: store, git: gitStub(rec: rec, bridge: .missing), rec: rec)
        let parent = remoteParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        XCTAssertTrue(rec.addWorktreeCalls.isEmpty)
        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        // Quoted: the two commands are meant to be pasted into a root shell, so a path with a space
        // can't turn `ln -sfn / <bridge>` into a three-argument `ln`.
        let error = try XCTUnwrap(coordinator.worktreeErrors.first)
        XCTAssertTrue(error.contains("sudo mkdir -p '/Users/x/OrbStack'"))
        XCTAssertTrue(error.contains("sudo ln -sfn / '/Users/x/OrbStack/dev-vm'"))
    }

    /// A probe that never got an answer (the machine is asleep, renamed, or gone) still refuses — but
    /// must not claim the symlink is missing and send the user to fix a thing that isn't broken. The far
    /// side's own complaint rides along, since it usually names the real cause.
    func testRemoteCreationWithAnUnreachableMachineRefusesWithoutBlamingTheSymlink() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(
            store: store,
            git: gitStub(rec: rec, bridge: .unreachable(detail: "machine not found: 'dev-vm'")),
            rec: rec)
        let parent = remoteParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        XCTAssertTrue(rec.addWorktreeCalls.isEmpty)
        let error = try XCTUnwrap(coordinator.worktreeErrors.first)
        XCTAssertTrue(error.contains("didn't answer"))
        XCTAssertTrue(error.contains("machine not found: 'dev-vm'"))
        XCTAssertFalse(error.contains("ln -sfn"))
    }

    /// A remote workspace whose path isn't a bridge path has no VM-side counterpart at all — there's no
    /// symlink that would make one — so creation is refused without probing.
    func testRemoteCreationOutsideTheBridgeRefusesWithoutProbing() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = remoteParent(in: store, path: "/tmp/elsewhere")

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        XCTAssertTrue(rec.bridgeProbes.isEmpty)
        XCTAssertTrue(rec.addWorktreeCalls.isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("bridge path") == true)
    }

    /// A local workspace pays nothing for the check: no probe, straight to `git worktree add`.
    func testLocalCreationSkipsTheBridgeProbe() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)

        coordinator.createBlankWorktree(named: "alpha", for: parent)
        await drain()

        XCTAssertTrue(rec.bridgeProbes.isEmpty)
        XCTAssertEqual(rec.addWorktreeCalls.map(\.branch), ["alpha"])
    }

    /// A PR worktree of a remote parent checks out through the VM's `gh` (f-243's rule), not the Mac's —
    /// otherwise the personal repo would be fetched with the work identity's token.
    func testPullRequestWorktreeCheckoutCarriesTheRemotePrefix() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = remoteParent(in: store)

        coordinator.openPullRequestInWorktree(pullRequest(number: 12), under: parent)
        await drain()

        XCTAssertEqual(rec.addPullRequestCalls.map(\.number), [12])
        XCTAssertEqual(rec.addPullRequestCalls.first?.remote, "orb -m dev-vm")
    }

    /// Plain worktrees stay off for remote workspaces: they share the parent's folder and rely on Claude
    /// session pinning, which a prefixed command drops — so the two panes would cross-load conversations.
    func testPlainWorktreeIsRefusedForARemoteParent() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = remoteParent(in: store)

        coordinator.quickCreatePlainWorktree(for: parent)

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(rec.selected.isEmpty)
        XCTAssertTrue(
            coordinator.worktreeErrors.first?.contains("no git repository") == true,
            "refused, and said so — the ⇧-click that gets here can't silently do nothing")
    }

    // MARK: - Sheet sources on a non-git workspace (f-252)

    /// A top-level workspace whose folder holds a `.git`, so `createWorktree(from:)`'s live stat routes
    /// it down the git path. `repoParent`'s folder doesn't exist on disk, which is exactly the non-git
    /// case these tests need on the other side.
    private func gitRepoParent(in store: WorkspaceStore, id: String) throws -> Workspace {
        let root = tempDir.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent(".git", isDirectory: true),
            withIntermediateDirectories: true)
        let repo = Workspace(id: id, name: id, path: root.path)
        store.add(repo)
        return repo
    }

    /// A non-git workspace now opens the same sheet a repo does (f-252), and its Create makes a *named*
    /// plain worktree — no `git worktree add` anywhere near the folder it shares with its parent.
    func testSheetBlankSourceOnNonGitParentCreatesNamedPlainWorktree() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")  // folder doesn't exist — not a repo

        coordinator.createWorktree(from: .blank(name: "drafting"), for: parent)
        await drain()

        let children = store.worktrees(of: parent.id)
        XCTAssertEqual(children.map(\.name), ["drafting"])
        XCTAssertTrue(children.first?.isPlainWorktree == true)
        XCTAssertEqual(children.first?.path, parent.path, "a plain worktree shares the parent's folder")
        XCTAssertEqual(rec.selected, [children.first?.id])
        XCTAssertTrue(rec.addWorktreeCalls.isEmpty, "no git touches a non-git workspace")
    }

    /// The Prompt tab works the same there: the plain worktree takes the typed name and the prompt is
    /// pre-typed into *its* Claude pane, as it is for a repo's worktree.
    func testSheetPromptSourceOnNonGitParentSeedsTheNewPlainWorktree() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .prompt(name: "outline", contents: "Draft it"), for: parent)
        await drain()

        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        XCTAssertEqual(child.name, "outline")
        XCTAssertEqual(rec.seededInput.map(\.id), [child.id])
        XCTAssertEqual(rec.seededInput.first?.text, "Draft it")
    }

    /// Picking the same issue twice lands on the worktree it already made rather than a second row with
    /// the same name — the dedup by name the git path does.
    func testSheetIssueSourceOnNonGitParentReusesTheExistingWorktree() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .issue(issue(number: 7)), for: parent)
        await drain()
        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        XCTAssertEqual(child.name, "issue-gh-7")

        coordinator.createWorktree(from: .issue(issue(number: 7)), for: parent)
        await drain()

        XCTAssertEqual(store.worktrees(of: parent.id).count, 1, "no duplicate for the same issue")
        XCTAssertEqual(rec.selected, [child.id, child.id], "the second pick selects the existing one")
    }

    // MARK: - Opening an existing worktree

    /// Adopting a worktree that's already on disk adds the nested row at git's own path and selects it,
    /// without running `git worktree add` — there's nothing to create.
    func testOpenExistingWorktreeAdoptsTheDirectoryAndSelectsIt() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let directory = try makeWorktreeDirectory(
            at: tempDir.appendingPathComponent("repo-worktrees/alpha", isDirectory: true))

        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: parent)
        await drain()

        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        XCTAssertEqual(child.name, "alpha")
        XCTAssertEqual(child.expandedPath, directory.path)
        XCTAssertEqual(rec.selected, [child.id])
        XCTAssertTrue(rec.addWorktreeCalls.isEmpty, "nothing is created — the worktree already exists")
        XCTAssertTrue(coordinator.worktreeErrors.isEmpty)
    }

    /// A worktree whose row already exists is selected (and unarchived), never duplicated — including
    /// when git spells the directory the resolved way (`/private/var/…`) and the row holds the
    /// unresolved one. A second row on one directory would give two Claude panes the same cwd and let
    /// either row's purge `git worktree remove --force` the other's folder.
    func testOpenExistingWorktreeReusesTheRowForTheSameDirectory() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        // One directory, two spellings: `link/alpha` goes through a symlinked parent, `real/alpha` is
        // what git would print. A raw `==` sees two folders here, which is the bug this pins.
        let real = tempDir.appendingPathComponent("repo-worktrees", isDirectory: true)
        let link = tempDir.appendingPathComponent("repo-links", isDirectory: true)
        try makeWorktreeDirectory(at: real.appendingPathComponent("alpha", isDirectory: true))
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)

        coordinator.openExistingWorktree(
            ExistingWorktree(path: link.appendingPathComponent("alpha").path, branch: "alpha"),
            under: parent)
        await drain()
        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        store.archive(id: child.id)

        coordinator.openExistingWorktree(
            ExistingWorktree(path: real.appendingPathComponent("alpha").path, branch: "alpha"),
            under: parent)
        await drain()

        XCTAssertEqual(store.allWorktrees(of: parent.id).count, 1, "no second row on the same folder")
        XCTAssertEqual(store.worktrees(of: parent.id).first?.id, child.id, "the archived one is back")
        XCTAssertEqual(rec.selected, [child.id, child.id])
    }

    /// Adoption goes through the same remote bridge check as creation (f-244): a VM missing the symlink
    /// leaves an adopted worktree just as dead in its panes as a freshly created one, so it's refused
    /// with the `ln -s` rather than added.
    func testOpenExistingWorktreeOnARemoteParentWithoutTheBridgeRefuses() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(
            store: store, git: gitStub(rec: rec, bridge: .missing), rec: rec)
        let parent = remoteParent(in: store)
        let directory = try makeWorktreeDirectory(
            at: tempDir.appendingPathComponent("alpha", isDirectory: true))

        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("sudo ln -sfn /") == true)
    }

    /// A directory that some *other* workspace already holds is refused rather than adopted a second
    /// time — the sheet's list filters against every row, so this only happens when another window added
    /// one while the sheet sat open, and there's no row under this parent to select instead.
    func testOpenExistingWorktreeRefusesADirectoryAnotherWorkspaceHolds() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let other = repoParent(in: store, id: "other")
        let directory = try makeWorktreeDirectory(
            at: tempDir.appendingPathComponent("repo-worktrees/alpha", isDirectory: true))

        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: other)
        await drain()
        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertEqual(store.worktrees(of: other.id).count, 1, "the row it already has is untouched")
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("already open") == true)
    }

    /// A directory whose row sits in the *archive* is refused with the archive named: it's a row the
    /// user still has, so adding a second one for the same folder is wrong, but "already open" would be
    /// a lie about something they can't see.
    func testOpenExistingWorktreeRefusesADirectoryHeldByAnArchivedRowElsewhere() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let other = repoParent(in: store, id: "other")
        let directory = try makeWorktreeDirectory(
            at: tempDir.appendingPathComponent("repo-worktrees/alpha", isDirectory: true))

        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: other)
        await drain()
        store.archive(id: try XCTUnwrap(store.worktrees(of: other.id).first).id)

        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("in the archive") == true)
    }

    /// A folder that's no longer a worktree — `git worktree remove` in a terminal, then something
    /// recreates the directory — is refused too: the row would claim a worktree git doesn't have, and
    /// its permanent delete would then fail on `git worktree remove`.
    func testOpenExistingWorktreeRefusesAFolderThatIsNoLongerAWorktree() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let directory = tempDir.appendingPathComponent("repo-worktrees/alpha", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

        coordinator.openExistingWorktree(
            ExistingWorktree(path: directory.path, branch: "alpha"), under: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("no worktree at") == true)
    }

    /// A worktree removed in a terminal while the sheet sat open is refused, not adopted: the row would
    /// be rooted at a directory that no longer exists, with every pane failing.
    func testOpenExistingWorktreeRefusesAVanishedDirectory() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let gone = tempDir.appendingPathComponent("repo-worktrees/gone", isDirectory: true)

        coordinator.openExistingWorktree(ExistingWorktree(path: gone.path, branch: "gone"), under: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(rec.selected.isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("no worktree at") == true)
    }

    /// The sheet omits the Existing tab for a non-git workspace, so — like a PR source — one only
    /// arrives if the detection the sheet was built from went stale. It reports rather than adopting a
    /// worktree as a child of a folder that has no repository.
    func testSheetExistingSourceOnNonGitParentReportsAnError() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(
            from: .existing(ExistingWorktree(path: tempDir.appendingPathComponent("alpha").path,
                                             branch: "alpha")),
            for: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("no git repository") == true)
    }

    /// The sheet omits the PR tab for a non-git workspace, so a PR source only arrives if the detection
    /// the sheet was built from went stale. It reports rather than dropping the click silently.
    func testSheetPullRequestSourceOnNonGitParentReportsAnError() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .pullRequest(pullRequest(number: 3)), for: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(rec.addPullRequestCalls.isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("no git repository") == true)
    }

    /// The dedup counts *archived* children too: nothing on disk stops a second row taking the name, so
    /// without this an unarchive would leave two worktrees called `issue-gh-7`. The archived one comes
    /// back instead — it's the conversation the issue's work is already in.
    func testSheetIssueSourceOnNonGitParentUnarchivesTheMatchingWorktree() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .issue(issue(number: 7)), for: parent)
        await drain()
        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        store.archive(id: child.id)

        coordinator.createWorktree(from: .issue(issue(number: 7)), for: parent)
        await drain()

        XCTAssertEqual(store.allWorktrees(of: parent.id).count, 1, "no second row with the same name")
        XCTAssertTrue(store.worktrees(of: parent.id).first?.id == child.id, "the archived one is back")
    }

    /// Reusing an existing worktree still delivers the prompt: the name was already taken (a race with
    /// the sheet's name validation, which has no git to catch it here), and dropping what the user typed
    /// would be silent data loss.
    func testSheetPromptSourceOnNonGitParentSeedsTheReusedWorktree() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .blank(name: "outline"), for: parent)
        await drain()
        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)

        coordinator.createWorktree(from: .prompt(name: "outline", contents: "Draft it"), for: parent)
        await drain()

        XCTAssertEqual(store.worktrees(of: parent.id).count, 1)
        XCTAssertEqual(rec.seededInput.map(\.id), [child.id])
    }

    /// The parent is registered as a Claude space whenever a child of it is created — including when the
    /// name resolves to a child that was already there (a hand-written config declares one). Otherwise the
    /// parent's pane would keep resolving `--continue` in a folder it shares, i.e. to a child's chat.
    func testSheetSourceOnNonGitParentRegistersTheParentSpaceEvenWhenReusing() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")
        let declared = Workspace.forPlainWorktree(
            name: "drafting", parentPath: parent.path, parentID: parent.id)
        XCTAssertTrue(store.addWorktree(declared), "precondition: the config's own child is in the store")
        XCTAssertFalse(spaces.hasSpace(parent.id), "precondition: nothing registered the parent yet")

        coordinator.createWorktree(from: .blank(name: "drafting"), for: parent)
        await drain()

        XCTAssertTrue(spaces.hasSpace(parent.id))
        XCTAssertEqual(store.worktrees(of: parent.id).count, 1, "reused, not duplicated")
    }

    // MARK: - Plain worktree folder (the sheet's Folder row)

    /// A folder picked in the sheet roots the plain worktree *inside* the parent instead of sharing its
    /// folder — the point of the row, for a workspace whose projects live in sub-directories. The folder
    /// is created if it isn't there, and the parent needs no Claude space: the child has its own cwd, so
    /// the parent's `--continue` still resolves the parent's own conversation.
    func testSheetSourceOnNonGitParentRootsTheWorktreeAtTheChosenFolder() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(
            from: .blank(name: "dashboard"), folder: "projects/dashboard", for: parent)
        await drain()

        let child = try XCTUnwrap(store.worktrees(of: parent.id).first)
        XCTAssertEqual(child.expandedPath, parent.expandedPath + "/projects/dashboard")
        XCTAssertTrue(child.isPlainWorktree)
        XCTAssertTrue(FileManager.default.fileExists(atPath: child.expandedPath))
        XCTAssertFalse(spaces.hasSpace(parent.id), "the parent's folder isn't shared")
    }

    /// A folder outside the parent is refused: a child rooted elsewhere is a top-level workspace wearing
    /// a worktree's row. Reported rather than silently clamped, since the typed path is the user's.
    func testSheetSourceOnNonGitParentRefusesAFolderOutsideTheParent() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .blank(name: "dashboard"), folder: "../elsewhere", for: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("outside") == true)
    }

    /// No folder is the pre-existing behaviour: the child shares the parent's path, and the parent is
    /// registered as a Claude space because it now shares its cwd.
    func testSheetSourceOnNonGitParentWithNoFolderStillSharesTheParentFolder() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store, id: "notes")

        coordinator.createWorktree(from: .blank(name: "drafting"), for: parent)
        await drain()

        XCTAssertEqual(store.worktrees(of: parent.id).first?.path, parent.path)
        XCTAssertTrue(spaces.hasSpace(parent.id))
    }

    /// `subpath` takes what a person types or a panel returns and answers with a path relative to the
    /// parent — or nil when it lands outside, which is the containment check both callers share.
    func testSubpathResolvesAgainstTheParentAndRefusesEscapes() {
        let parent = "/Users/me/a8c"
        XCTAssertEqual(WorktreeCoordinator.subpath("", inside: parent), "")
        XCTAssertEqual(WorktreeCoordinator.subpath("   ", inside: parent), "")
        XCTAssertEqual(WorktreeCoordinator.subpath("projects/dash", inside: parent), "projects/dash")
        XCTAssertEqual(WorktreeCoordinator.subpath("projects/dash/", inside: parent), "projects/dash")
        XCTAssertEqual(
            WorktreeCoordinator.subpath("/Users/me/a8c/projects/dash", inside: parent), "projects/dash")
        XCTAssertEqual(WorktreeCoordinator.subpath("/Users/me/a8c", inside: parent), "")
        XCTAssertEqual(WorktreeCoordinator.subpath("projects/../lib", inside: parent), "lib")
        XCTAssertNil(WorktreeCoordinator.subpath("../elsewhere", inside: parent))
        XCTAssertNil(WorktreeCoordinator.subpath("/Users/me/other", inside: parent))
        // A sibling whose name merely starts with the parent's isn't inside it.
        XCTAssertNil(WorktreeCoordinator.subpath("/Users/me/a8c-old/x", inside: parent))
    }

    /// A remote workspace that has stopped being a repo can host neither kind of worktree (f-244), so the
    /// sheet's Create reports it — a click that quietly does nothing reads as a bug.
    func testSheetBlankSourceOnRemoteNonGitParentReportsAnError() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = remoteParent(in: store)  // bridge folder doesn't exist — not a repo

        coordinator.createWorktree(from: .blank(name: "drafting"), for: parent)
        await drain()

        XCTAssertTrue(store.worktrees(of: parent.id).isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.first?.contains("no git repository") == true)
    }

    /// The same entry point still branches for a real repo — the routing keys off the folder, not off
    /// which tab the source came from.
    func testSheetBlankSourceOnGitParentStillBranches() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = try gitRepoParent(in: store, id: "repo")

        coordinator.createWorktree(from: .blank(name: "alpha"), for: parent)
        await drain()

        XCTAssertEqual(rec.addWorktreeCalls.map(\.branch), ["alpha"])
        XCTAssertTrue(store.worktrees(of: parent.id).first?.isPlainWorktree == false)
    }

    // MARK: - Issue worktrees

    private func issue(number: Int) -> Issue {
        Issue(
            number: number, title: "Issue \(number)", isOpen: true,
            url: URL(string: "https://example.com/\(number)")!, labels: [],
            worktreeName: "issue-gh-\(number)")
    }

    /// When a worktree for the issue already exists, it's simply selected — no git call.
    func testIssueWorktreeSelectsExistingChild() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let existing = Workspace(id: "wt", name: "issue-gh-7", path: "~/wt", parentID: parent.id)
        store.addWorktree(existing)

        coordinator.openIssueInWorktree(issue(number: 7), under: parent)
        await drain()

        XCTAssertEqual(rec.selected, ["wt"])
        XCTAssertTrue(rec.addWorktreeCalls.isEmpty)
    }

    /// An issue whose branch already exists is *attached* (newBranch false); a fresh one creates the
    /// branch (newBranch true).
    func testIssueWorktreeAttachesExistingBranchElseCreates() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let git = gitStub(rec: rec, existingBranches: ["issue-gh-7"])
        let coordinator = makeCoordinator(store: store, git: git, rec: rec)
        let parent = repoParent(in: store)

        coordinator.openIssueInWorktree(issue(number: 7), under: parent)  // branch exists → attach
        await drain()
        coordinator.openIssueInWorktree(issue(number: 8), under: parent)  // no branch → create
        await drain()

        XCTAssertEqual(rec.addWorktreeCalls.map(\.branch), ["issue-gh-7", "issue-gh-8"])
        XCTAssertEqual(rec.addWorktreeCalls.map(\.newBranch), [false, true])
    }

    /// The sheet can stay open across the config becoming unparseable; creating an issue worktree then is
    /// a no-op (the action-time `canMutate` re-check), not a spurious "couldn't add" error.
    func testIssueWorktreeNoOpsWhenConfigUnparseable() async throws {
        try "{ not valid json".write(to: configURL, atomically: true, encoding: .utf8)
        let store = WorkspaceStore(configURL: configURL)
        XCTAssertFalse(store.canMutate, "precondition: an unparseable config disables mutation")
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = Workspace(id: "repo", name: "repo", path: tempDir.appendingPathComponent("repo").path)

        coordinator.openIssueInWorktree(issue(number: 7), under: parent)
        await drain()

        XCTAssertTrue(rec.addWorktreeCalls.isEmpty)
        XCTAssertTrue(coordinator.worktreeErrors.isEmpty)
    }

    // MARK: - Archive

    /// A git-backed worktree child (`parentID` set, not plain) with an explicit id, added under
    /// `parent`. Uses the id-taking initializer rather than `Workspace.forWorktree` (which mints a
    /// random UUID) so tests can address it by a stable id.
    private func gitWorktree(id: String, of parent: Workspace, in store: WorkspaceStore) -> Workspace {
        let child = Workspace(
            id: id, name: id, path: tempDir.appendingPathComponent(id).path, parentID: parent.id)
        store.addWorktree(child)
        return child
    }

    /// A clean worktree archives straight away — the store entry is stamped archived and its session
    /// evicted — with no dirty-archive confirmation shown.
    func testCleanArchiveArchivesImmediately() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(
            store: store, git: gitStub(rec: rec, hasUncommitted: false), rec: rec)
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)

        coordinator.archiveWorktree(child)
        await drain()

        XCTAssertTrue(store.workspaces.first { $0.id == "wt" }?.isArchived == true)
        XCTAssertEqual(rec.evictedSessions, ["wt"])
        XCTAssertNil(coordinator.confirmingDirtyArchive)
    }

    /// A dirty worktree defers to a confirmation rather than archiving — the store entry stays live
    /// until the user confirms.
    func testDirtyArchiveDefersToConfirmation() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(
            store: store, git: gitStub(rec: rec, hasUncommitted: true), rec: rec)
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)

        coordinator.archiveWorktree(child)
        await drain()

        XCTAssertEqual(coordinator.confirmingDirtyArchive?.id, "wt")
        XCTAssertFalse(store.workspaces.first { $0.id == "wt" }?.isArchived == true)
        XCTAssertTrue(rec.evictedSessions.isEmpty)
    }

    /// Two near-simultaneous dirty archives queue: the first is shown, the second waits, and advancing
    /// the queue promotes the second before clearing to nil — so neither is dropped.
    func testDirtyArchiveQueuePresentsInOrder() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(
            store: store, git: gitStub(rec: rec, hasUncommitted: true), rec: rec)
        let parent = repoParent(in: store)
        let first = gitWorktree(id: "wt1", of: parent, in: store)
        let second = gitWorktree(id: "wt2", of: parent, in: store)

        coordinator.archiveWorktree(first)
        await drain()
        coordinator.archiveWorktree(second)
        await drain()
        XCTAssertEqual(coordinator.confirmingDirtyArchive?.id, "wt1", "first shown, second queued")

        coordinator.advanceDirtyArchiveQueue()
        await drain()
        XCTAssertEqual(coordinator.confirmingDirtyArchive?.id, "wt2", "second promoted")

        coordinator.advanceDirtyArchiveQueue()
        await drain()
        XCTAssertNil(coordinator.confirmingDirtyArchive, "queue drained")
    }

    /// A plain worktree (f-189) has no git worktree of its own, so it archives straight away, never
    /// running the dirty check that would `git status` the parent's shared folder.
    func testPlainWorktreeArchiveSkipsDirtyCheck() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        // hasUncommitted true would defer to a confirmation *if* the dirty check ran — it must not.
        let coordinator = makeCoordinator(
            store: store, git: gitStub(rec: rec, hasUncommitted: true), rec: rec)
        let parent = repoParent(in: store)
        let plain = Workspace.forPlainWorktree(name: "p", parentPath: parent.path, parentID: parent.id)
        store.addWorktree(plain)

        coordinator.archiveWorktree(store.workspaces.first { $0.id == plain.id }!)
        await drain()

        XCTAssertTrue(store.workspaces.first { $0.id == plain.id }?.isArchived == true)
        XCTAssertNil(coordinator.confirmingDirtyArchive)
        XCTAssertEqual(rec.evictedSessions, [plain.id])
    }

    /// Archiving tears down only the *live* terminal session (f-174). Everything held outside it
    /// survives: the persisted pane layout and open tabs (`evictPersistedState` runs on permanent delete
    /// only) and, for a plain worktree, the `live-session` sidecar holding its Claude resume id — so
    /// unarchive restores the layout and picks the same conversation back up. Terminal scrollback is
    /// *not* in that set — it lives in the torn-down session's views — but that's the injected teardown's
    /// doing, pinned by `testDefaultEvictSessionDropsTheSession` rather than here.
    /// A plain worktree because only a space (plain worktree / non-git parent) has a sidecar at all — a
    /// git-backed worktree has a unique cwd and resumes via `claude --continue`, untouched either way.
    func testArchiveKeepsPersistedStateAndClaudeSpace() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let plain = Workspace.forPlainWorktree(name: "p", parentPath: parent.path, parentID: parent.id)
        store.addWorktree(plain)
        let sessionID = UUID().uuidString
        XCTAssertTrue(spaces.seedSpace(plain.id, sessionID: sessionID), "precondition: space seeded")

        coordinator.archiveWorktree(store.workspaces.first { $0.id == plain.id }!)
        await drain()

        XCTAssertTrue(
            store.workspaces.first { $0.id == plain.id }?.isArchived == true,
            "precondition: the archive ran — the assertions below are vacuous without it")
        XCTAssertTrue(rec.evictedState.isEmpty, "persisted layout/tabs survive the archive")
        XCTAssertEqual(spaces.liveSessionID(plain.id), sessionID, "the Claude resume id survives")
    }

    /// The archive's *production* teardown is the full `evict` — the session is dropped, taking its
    /// terminal views and their scrollback with it — and not the stop-only `sendToIdle` that would keep
    /// them cached (f-174). Every other test here injects a recording stub for it, so without this the
    /// default could be swapped to `sendToIdle` with the suite still green. Driven with a throwaway
    /// manager; nothing spawns, since only `start()`/`restart()` do and neither runs here (the
    /// nonexistent path is the same belt-and-suspenders sentinel `TerminalSessionManagerTests` uses).
    func testDefaultEvictSessionDropsTheSession() {
        let terminals = TerminalSessionManager()
        let workspace = Workspace(id: "wt", name: "wt", path: "/steward-tests/does-not-exist/wt")
        _ = terminals.session(for: workspace)
        XCTAssertTrue(terminals.hasSession(for: "wt"), "precondition: a session to tear down")

        WorktreeCoordinator.defaultEvictSession(terminals)("wt")

        XCTAssertFalse(terminals.hasSession(for: "wt"), "dropped, not merely stopped")
    }

    // MARK: - Permanent delete + purge

    /// The purge force-removes every expired archive and, on success, reclaims its state and drops the
    /// entry — routing each through the same `git worktree remove --force`.
    func testPurgeForceRemovesExpiredArchives() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)
        store.archive(id: child.id, at: Date(timeIntervalSince1970: 0))  // long expired

        coordinator.purgeExpiredArchives()
        await drain()

        XCTAssertEqual(rec.removeWorktreeCalls.map(\.force), [true])
        XCTAssertNil(store.workspaces.first { $0.id == "wt" }, "entry dropped after successful remove")
        XCTAssertEqual(rec.evictedState, ["wt"])
    }

    /// The counterpart to `testArchiveKeepsPersistedStateAndClaudeSpace`: what archiving spared, the
    /// permanent delete reclaims — the persisted layout/tabs and the space's sidecar both go. And a plain
    /// worktree (f-189) has no git worktree of its own, so it takes the early-return path that skips
    /// `git worktree remove` entirely rather than aiming it at the parent's shared folder.
    func testPermanentDeleteOfPlainWorktreeReclaimsStateAndSpace() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = makeCoordinator(store: store, git: gitStub(rec: rec), rec: rec)
        let parent = repoParent(in: store)
        let plain = Workspace.forPlainWorktree(name: "p", parentPath: parent.path, parentID: parent.id)
        store.addWorktree(plain)
        XCTAssertTrue(
            spaces.seedSpace(plain.id, sessionID: UUID().uuidString), "precondition: space seeded")
        store.archive(id: plain.id)

        coordinator.permanentlyDeleteWorktree(
            store.workspaces.first { $0.id == plain.id }!, force: false)
        await drain()

        XCTAssertNil(store.workspaces.first { $0.id == plain.id }, "entry dropped")
        XCTAssertEqual(rec.evictedState, [plain.id], "persisted layout/tabs reclaimed")
        XCTAssertFalse(spaces.hasSpace(plain.id), "the space's sidecar is gone")
        XCTAssertTrue(rec.removeWorktreeCalls.isEmpty, "never git-removes the parent's shared folder")
    }

    /// The interactive permanent delete is gated on confirmation: a declined prompt removes nothing.
    func testPermanentDeleteHonorsDeclinedConfirmation() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = WorktreeCoordinator(
            store: store,
            git: gitStub(rec: rec),
            claudeSpaces: spaces,
            evictSession: { rec.evictedSessions.append($0) },
            confirmPermanentDelete: { _, _ in false },  // user cancels the discard
            evictPersistedState: { rec.evictedState.append($0) }
        )
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)
        store.archive(id: child.id)

        coordinator.permanentlyDeleteWorktree(store.workspaces.first { $0.id == "wt" }!, force: false)
        await drain()

        XCTAssertTrue(rec.removeWorktreeCalls.isEmpty)
        XCTAssertNotNil(store.workspaces.first { $0.id == "wt" })
    }

    /// A `git worktree remove` failure on the interactive Delete, while the worktree is still on disk,
    /// surfaces git's message and keeps the entry — nothing is silently dropped.
    func testInteractiveDeleteSurfacesGitFailureWhenStillOnDisk() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let git = gitStub(rec: rec, removeResult: .failure(.init(message: "worktree is dirty")))
        let coordinator = makeCoordinator(store: store, git: git, rec: rec)
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)
        // The worktree directory must exist so the "already gone → drop anyway" fallback isn't taken.
        try FileManager.default.createDirectory(
            at: URL(fileURLWithPath: child.expandedPath), withIntermediateDirectories: true)
        store.archive(id: child.id)

        coordinator.permanentlyDeleteWorktree(store.workspaces.first { $0.id == "wt" }!, force: false)
        await drain()

        XCTAssertEqual(coordinator.worktreeErrors, ["worktree is dirty"])
        XCTAssertNotNil(store.workspaces.first { $0.id == "wt" }, "entry kept after a surfaced failure")
        XCTAssertTrue(rec.evictedState.isEmpty)
    }

    // MARK: - Rename

    /// A rename against a detached-HEAD worktree (no current branch) reports a clear error and never
    /// calls `git branch -m`.
    func testRenameOnDetachedHeadReportsError() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let git = gitStub(rec: rec, currentBranch: nil)
        let coordinator = makeCoordinator(store: store, git: git, rec: rec)
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)

        coordinator.renameBranch(child, to: "feature")
        await drain()

        XCTAssertTrue(rec.renameCalls.isEmpty)
        XCTAssertEqual(coordinator.worktreeErrors.count, 1)
        XCTAssertEqual(rec.didRenameBranch, 0)
    }

    /// A successful rename runs `git branch -m <live-branch> <new>` and nudges the branch detector.
    func testRenameSuccessRefreshesBranchDetector() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let git = gitStub(rec: rec, currentBranch: "old-branch")
        let coordinator = makeCoordinator(store: store, git: git, rec: rec)
        let parent = repoParent(in: store)
        let child = gitWorktree(id: "wt", of: parent, in: store)

        coordinator.renameBranch(child, to: "new-branch")
        await drain()

        XCTAssertEqual(rec.renameCalls.first?.from, "old-branch")
        XCTAssertEqual(rec.renameCalls.first?.to, "new-branch")
        XCTAssertEqual(rec.didRenameBranch, 1)
        XCTAssertTrue(coordinator.worktreeErrors.isEmpty)
    }

    // MARK: - Plain worktree creation

    /// The non-git "+" builds a plain worktree that shares the parent's folder, registers it as its own
    /// Claude space, and selects it.
    func testQuickCreatePlainWorktreeAddsAndSelects() async throws {
        let store = WorkspaceStore(configURL: configURL)
        let rec = Recorder()
        let coordinator = WorktreeCoordinator(
            store: store, git: gitStub(rec: rec), claudeSpaces: spaces,
            mostRecentClaudeSessionID: { _ in nil })
        coordinator.onSelect = { rec.selected.append($0) }
        // A real folder with no `.git`, so `parent.isGitRepository`'s live stat reads non-git.
        let parentDir = tempDir.appendingPathComponent("plainparent", isDirectory: true)
        try FileManager.default.createDirectory(at: parentDir, withIntermediateDirectories: true)
        let parent = Workspace(id: "np", name: "np", path: parentDir.path)
        store.add(parent)

        coordinator.quickCreatePlainWorktree(for: parent)

        let child = try XCTUnwrap(store.worktrees(of: "np").first)
        XCTAssertTrue(child.isPlainWorktree)
        XCTAssertEqual(child.path, parent.path, "plain worktree shares the parent's folder")
        XCTAssertEqual(rec.selected, [child.id])
        XCTAssertTrue(spaces.hasSpace(child.id), "child seeded its own Claude space")
    }
}
