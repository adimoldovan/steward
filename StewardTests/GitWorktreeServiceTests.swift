import XCTest
@testable import Steward

/// Integration tests for `GitWorktreeService` — it shells out to the real `git`, so these drive an
/// actual temp repository (like `GitStatusReaderTests`) rather than mocking. Each test builds a repo
/// with a commit (a worktree can't be created from an unborn branch) and exercises add/remove and the
/// dirty-worktree refusal the UI depends on.
final class GitWorktreeServiceTests: XCTestCase {
    private var tempDir: URL!
    private var repo: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-worktree-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        repo = tempDir.appendingPathComponent("repo", isDirectory: true)
        try FileManager.default.createDirectory(at: repo, withIntermediateDirectories: true)
        try makeRepoWithCommit()
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    @discardableResult
    private func git(_ arguments: [String], in directory: URL) throws -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = arguments
        process.currentDirectoryURL = directory
        process.standardOutput = Pipe()
        process.standardError = Pipe()
        try process.run()
        process.waitUntilExit()
        return process.terminationStatus
    }

    /// Initialize `repo` with one commit so worktrees can branch off it.
    private func makeRepoWithCommit() throws {
        try git(["init", "-q"], in: repo)
        try git(["config", "user.email", "test@example.com"], in: repo)
        try git(["config", "user.name", "Test"], in: repo)
        // Pin the initial branch name so `existingBranchNames` has a known value regardless of the
        // host git's `init.defaultBranch` setting.
        try git(["checkout", "-q", "-b", "main"], in: repo)
        try "baseline\n".write(
            to: repo.appendingPathComponent("tracked.txt"), atomically: true, encoding: .utf8)
        try git(["add", "-A"], in: repo)
        try git(["commit", "-qm", "init"], in: repo)
    }

    /// The sibling worktree path `<repo>-worktrees/<name>` the app uses.
    private func worktreeURL(named name: String) -> URL {
        tempDir.appendingPathComponent("repo-worktrees/\(name)", isDirectory: true)
    }

    /// Assert a `Result<Void, GitActionError>` is `.success` — `Result<Void, _>` isn't `Equatable` (Void
    /// isn't), so a plain `XCTAssertEqual(result, .success(()))` won't compile.
    private func assertSuccess(
        _ result: Result<Void, GitActionError>,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        if case .failure(let failure) = result {
            XCTFail("expected success, got failure: \(failure.message)", file: file, line: line)
        }
    }

    // MARK: - Add

    /// `addWorktree` creates the worktree directory on a new branch, from a repo whose sibling
    /// container doesn't exist yet (the service must create it).
    func testAddWorktreeCreatesDirectoryAndBranch() async throws {
        let path = worktreeURL(named: "aurora")

        let result = await GitWorktreeService.addWorktree(branch: "aurora", at: path, in: repo)

        assertSuccess(result)
        var isDir: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: path.path, isDirectory: &isDir))
        XCTAssertTrue(isDir.boolValue)
        // A linked worktree stores its `.git` as a file pointer.
        XCTAssertTrue(FileManager.default.fileExists(
            atPath: path.appendingPathComponent(".git").path))
        let branches = await GitWorktreeService.existingBranchNames(in: repo)
        XCTAssertTrue(branches.contains("aurora"))
    }

    /// Adding a worktree on a branch that already exists fails, and the failure carries git's own
    /// message (proving `mergingStandardError` routes stderr back to the caller).
    func testAddWorktreeFailsForExistingBranch() async throws {
        try git(["branch", "taken"], in: repo)

        let result = await GitWorktreeService.addWorktree(
            branch: "taken", at: worktreeURL(named: "taken"), in: repo)

        guard case .failure(let failure) = result else {
            return XCTFail("expected failure for an existing branch")
        }
        XCTAssertTrue(failure.message.contains("Could not create worktree"))
        XCTAssertFalse(failure.message.isEmpty)
    }

    /// With `newBranch: false`, adding *attaches* the worktree to an already-existing branch instead
    /// of creating one — the #80 recreate case, where a fixed `issue-gh-N` branch outlived a prior
    /// worktree (`git worktree remove` leaves the branch), so it's reused rather than failing on a
    /// duplicate branch.
    func testAddWorktreeAttachesExistingBranch() async throws {
        try git(["branch", "issue-gh-80"], in: repo)
        let path = worktreeURL(named: "issue-gh-80")

        let result = await GitWorktreeService.addWorktree(
            branch: "issue-gh-80", at: path, in: repo, newBranch: false)

        assertSuccess(result)
        XCTAssertTrue(FileManager.default.fileExists(atPath: path.path))
        // No *new* branch was made — the pre-existing one was checked out into the worktree.
        let branches = await GitWorktreeService.existingBranchNames(in: repo)
        XCTAssertTrue(branches.contains("issue-gh-80"))
    }

    /// `addPullRequestWorktree`'s first step is `git worktree add --detach`; when that fails (here on
    /// an unborn HEAD — a freshly `git init`-ed repo with no commit) the service returns `.failure`
    /// *before* ever reaching `gh pr checkout`, and prunes the empty container it just created so a
    /// repeatedly-failing PR action leaves no stray `<repo>-worktrees/` dir behind (#82). This covers
    /// the git-side rollback; the `gh` step itself needs network/auth and isn't unit-testable.
    func testAddPullRequestWorktreeFailsAndPrunesContainerOnUnbornHead() async throws {
        let unborn = tempDir.appendingPathComponent("unborn", isDirectory: true)
        try FileManager.default.createDirectory(at: unborn, withIntermediateDirectories: true)
        try git(["init", "-q"], in: unborn)
        let container = tempDir.appendingPathComponent("unborn-worktrees", isDirectory: true)
        let path = container.appendingPathComponent("pr-7", isDirectory: true)

        let result = await GitWorktreeService.addPullRequestWorktree(
            number: 7, at: path, in: unborn, gh: "gh", remote: nil)

        guard case .failure(let failure) = result else {
            return XCTFail("expected failure creating a worktree from an unborn HEAD")
        }
        XCTAssertTrue(failure.message.contains("Could not create worktree"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: path.path))
        // The container the service made was empty after the failed add, so it was pruned.
        XCTAssertFalse(FileManager.default.fileExists(atPath: container.path))
    }

    /// The PR-checkout command carries no `--branch`, so `gh` names the local branch after the PR's
    /// own head ref — the PR's actual branch — rather than a synthetic `pr-N` (#82 fix). Only the
    /// integer `number` is interpolated, which is what keeps the shelled-out string injection-safe.
    func testPullRequestCheckoutCommandUsesPRsOwnBranch() {
        let command = GitWorktreeService.pullRequestCheckoutCommand(number: 7, gh: "gh")
        XCTAssertEqual(command, "gh pr checkout 7")
        XCTAssertFalse(command.contains("--branch"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the checkout command, so the PR is
    /// fetched through the workspace's aliased CLI rather than the default `gh`.
    func testPullRequestCheckoutCommandUsesGhOverride() {
        XCTAssertEqual(
            GitWorktreeService.pullRequestCheckoutCommand(number: 7, gh: "ghe"),
            "ghe pr checkout 7")
    }

    // MARK: - Bridge probe (f-244)

    /// The probe (f-244) answers on stdout with one of two tokens, looks for the repo's `.git` rather
    /// than any directory at the path, and single-quotes what it tests — it's interpolated into a
    /// far-side `sh -c` script, so a path carrying a quote or a space must not break out of it.
    func testBridgeProbeCommandQuotesThePathAndAnswersOnStdout() {
        XCTAssertEqual(
            GitWorktreeService.bridgeProbeCommand(macPath: "/Users/x/OrbStack/dev-vm/srv/app"),
            "if test -e '/Users/x/OrbStack/dev-vm/srv/app/.git'; then echo steward-bridge-ok; "
                + "else echo steward-bridge-absent; fi")
        XCTAssertTrue(
            GitWorktreeService.bridgeProbeCommand(macPath: "/Users/x/OrbStack/dev-vm/a b/it's")
                .contains(#"test -e '/Users/x/OrbStack/dev-vm/a b/it'\''s/.git'"#))
    }

    /// The generated script really does print one token or the other, and only for a *repository* — run
    /// through a real shell, so the quoting is checked by `sh` rather than by eye. Wrapped in
    /// `RemoteShell.script` first (with `sh` standing in for the remote prefix), which is the second
    /// level of quoting the far side actually receives.
    func testBridgeProbeCommandRunsAndPrintsTheMatchingToken() throws {
        let present = try runLocally(remoteProbeLine(macPath: repo.path))
        XCTAssertEqual(present, "steward-bridge-ok")

        // A directory that exists but holds no repo — the half-done setup (`mkdir -p` with the full
        // path, no symlink) a bare directory test would call ready.
        let empty = tempDir.appendingPathComponent("empty dir/it's", isDirectory: true)
        try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: true)
        XCTAssertEqual(try runLocally(remoteProbeLine(macPath: empty.path)), "steward-bridge-absent")

        XCTAssertEqual(
            try runLocally(remoteProbeLine(macPath: tempDir.appendingPathComponent("gone").path)),
            "steward-bridge-absent")
    }

    /// The probe as the far side receives it: the script wrapped by `RemoteShell.script`, with `env`
    /// standing in for the remote prefix so both quoting levels are exercised. `env` passes its argv
    /// through untouched, which is what `orb` does with `sh -c <script>`.
    private func remoteProbeLine(macPath: String) -> String {
        RemoteShell.script(GitWorktreeService.bridgeProbeCommand(macPath: macPath), remote: "env")
    }

    /// The answer is read from the token, never from the exit status: `orb` exits 1 for a machine that
    /// doesn't exist, exactly as a false `test -e` does, so a status-based reading would tell a user
    /// whose VM was renamed to create a symlink that's already there. Output with neither token — and a
    /// launch failure or timeout, where there's no output at all — is `.unreachable`, carrying the far
    /// side's own first stderr line so the alert can say what went wrong.
    func testBridgeProbeResultReadsTheTokenNotTheStatus() {
        func completed(_ status: Int32, _ stdout: String, stderr: String = "") -> LoginShellCLI.Run {
            .completed(status: status, stdout: Data(stdout.utf8), stderr: stderr)
        }

        XCTAssertEqual(
            GitWorktreeService.bridgeProbeResult(of: completed(1, "steward-bridge-ok\n")), .ready)
        // A login shell that echoes what it runs puts a line carrying *both* tokens on stdout (the
        // command line contains them). Only a line that *is* a token answers, so this reads as no answer
        // rather than as ready — the one reading that would let a broken worktree be created.
        XCTAssertEqual(
            GitWorktreeService.bridgeProbeResult(
                of: completed(0, GitWorktreeService.bridgeProbeCommand(macPath: "/p") + "\n")),
            .unreachable(detail: nil))
        // …and the same noise alongside a real answer still resolves to that answer.
        XCTAssertEqual(
            GitWorktreeService.bridgeProbeResult(
                of: completed(
                    0, GitWorktreeService.bridgeProbeCommand(macPath: "/p") + "\nsteward-bridge-ok\n")),
            .ready)
        XCTAssertEqual(
            GitWorktreeService.bridgeProbeResult(of: completed(0, "steward-bridge-absent\n")), .missing)
        XCTAssertEqual(
            GitWorktreeService.bridgeProbeResult(
                of: completed(1, "", stderr: "\n[-32098] machine not found: 'gone'\n")),
            .unreachable(detail: "[-32098] machine not found: 'gone'"))
        XCTAssertEqual(
            GitWorktreeService.bridgeProbeResult(of: completed(0, "")), .unreachable(detail: nil))
        XCTAssertEqual(GitWorktreeService.bridgeProbeResult(of: .launchFailed), .unreachable(detail: nil))
        XCTAssertEqual(GitWorktreeService.bridgeProbeResult(of: .timedOut), .unreachable(detail: nil))
    }

    /// Run `script` through `/bin/sh -c`, returning its trimmed stdout.
    private func runLocally(_ script: String) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", script]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Remove

    /// A clean worktree removes successfully and its directory is gone.
    func testRemoveWorktreeSucceedsWhenClean() async throws {
        let path = worktreeURL(named: "cedar")
        _ = await GitWorktreeService.addWorktree(branch: "cedar", at: path, in: repo)

        let result = await GitWorktreeService.removeWorktree(at: path, in: repo)

        assertSuccess(result)
        XCTAssertFalse(FileManager.default.fileExists(atPath: path.path))
    }

    /// A worktree with uncommitted changes is refused (no `--force`), and the failure carries git's
    /// explanation — this is the "refuse and warn if dirty" behavior the sidebar surfaces (#55). The
    /// worktree directory stays put.
    func testRemoveWorktreeRefusesWhenDirty() async throws {
        let path = worktreeURL(named: "delta")
        _ = await GitWorktreeService.addWorktree(branch: "delta", at: path, in: repo)
        // Modify a tracked file in the worktree so git considers it dirty.
        try "changed\n".write(
            to: path.appendingPathComponent("tracked.txt"), atomically: true, encoding: .utf8)

        let result = await GitWorktreeService.removeWorktree(at: path, in: repo)

        guard case .failure(let failure) = result else {
            return XCTFail("expected git to refuse removing a dirty worktree")
        }
        XCTAssertTrue(failure.message.contains("Could not remove worktree"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: path.path),
            "a refused removal must leave the worktree in place")
    }

    // MARK: - Rename

    /// `renameBranch` moves the branch ref and the worktree checked out on it follows — its `HEAD` is
    /// a symbolic ref — so a WIP commit made in the worktree is preserved under the new name and the
    /// directory is untouched. This is the core #72 guarantee.
    func testRenameBranchMovesRefAndPreservesWorktreeCommit() async throws {
        let path = worktreeURL(named: "happy-otter")
        _ = await GitWorktreeService.addWorktree(branch: "happy-otter", at: path, in: repo)
        // Make a WIP commit inside the worktree so we can prove it survives the rename.
        try "wip\n".write(
            to: path.appendingPathComponent("wip.txt"), atomically: true, encoding: .utf8)
        try git(["add", "-A"], in: path)
        try git(["commit", "-qm", "wip"], in: path)

        let result = await GitWorktreeService.renameBranch(
            from: "happy-otter", to: "fix-login-123", in: repo)

        assertSuccess(result)
        let branches = await GitWorktreeService.existingBranchNames(in: repo)
        XCTAssertTrue(branches.contains("fix-login-123"))
        XCTAssertFalse(branches.contains("happy-otter"))
        // The worktree still exists at the same path and is now on the renamed branch, WIP intact.
        XCTAssertTrue(FileManager.default.fileExists(
            atPath: path.appendingPathComponent("wip.txt").path))
        let branch = await GitWorktreeService.currentBranch(at: path)
        XCTAssertEqual(branch, "fix-login-123")
    }

    /// Renaming to a name already used by another branch is rejected before shelling out, with a
    /// friendly message rather than git's raw error.
    func testRenameBranchRejectsExistingTarget() async throws {
        let path = worktreeURL(named: "cinder")
        _ = await GitWorktreeService.addWorktree(branch: "cinder", at: path, in: repo)

        let result = await GitWorktreeService.renameBranch(from: "cinder", to: "main", in: repo)

        guard case .failure(let failure) = result else {
            return XCTFail("expected rename to an existing branch name to fail")
        }
        XCTAssertTrue(failure.message.contains("already exists"))
        // The original branch is untouched.
        let branches = await GitWorktreeService.existingBranchNames(in: repo)
        XCTAssertTrue(branches.contains("cinder"))
    }

    /// An empty (or whitespace-only) target name is rejected without touching git.
    func testRenameBranchRejectsEmptyName() async throws {
        let result = await GitWorktreeService.renameBranch(from: "cinder", to: "   ", in: repo)

        guard case .failure(let failure) = result else {
            return XCTFail("expected rename to an empty name to fail")
        }
        XCTAssertTrue(failure.message.contains("can't be empty"))
    }

    /// Renaming to the unchanged name is a no-op success — the sheet confirming without an edit
    /// shouldn't error.
    func testRenameBranchToSameNameSucceeds() async throws {
        let path = worktreeURL(named: "cinder")
        _ = await GitWorktreeService.addWorktree(branch: "cinder", at: path, in: repo)

        let result = await GitWorktreeService.renameBranch(from: "cinder", to: "cinder", in: repo)

        assertSuccess(result)
    }

    // MARK: - Current branch

    /// `currentBranch` reads the branch checked out in a worktree.
    func testCurrentBranchReadsWorktreeBranch() async throws {
        let path = worktreeURL(named: "ember")
        _ = await GitWorktreeService.addWorktree(branch: "ember", at: path, in: repo)

        let branch = await GitWorktreeService.currentBranch(at: path)

        XCTAssertEqual(branch, "ember")
    }

    // MARK: - readBranch (found / absent / failed)

    // The three-way behind `currentBranch`, which collapses the last two to nil.
    // `WorktreeBranchDetector` needs them apart: `absent` clears a cached branch, `failed` keeps it (see
    // its `merge`), so which side of that line each real failure falls on is what these pin down.

    /// A detached HEAD is git *answering* — definitive, so the cached branch clears rather than pinning a
    /// branch the worktree isn't on.
    func testReadBranchDetachedHeadIsAbsent() async throws {
        let path = worktreeURL(named: "quartz")
        _ = await GitWorktreeService.addWorktree(branch: "quartz", at: path, in: repo)
        try git(["checkout", "-q", "--detach", "HEAD"], in: path)

        let read = await GitWorktreeService.readBranch(at: path)

        XCTAssertEqual(read, .absent)
    }

    /// A worktree whose directory is gone (a `git worktree remove` run in a terminal, an unmounted
    /// volume) can't launch git at all — definitive too, so its branch isn't retained forever.
    func testReadBranchMissingDirectoryIsAbsent() async throws {
        let read = await GitWorktreeService.readBranch(at: worktreeURL(named: "never-created"))

        XCTAssertEqual(read, .absent)
    }

    /// …and so is a path that exists but isn't a directory: git fails to launch there too (`ENOTDIR`), so
    /// a bare existence check would read it as "still there" and keep the stale branch.
    func testReadBranchPathReplacedByAFileIsAbsent() async throws {
        let path = worktreeURL(named: "not-a-dir")
        try FileManager.default.createDirectory(
            at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "not a worktree\n".write(to: path, atomically: true, encoding: .utf8)

        let read = await GitWorktreeService.readBranch(at: path)

        XCTAssertEqual(read, .absent)
    }

    /// The retention case the fix turns on: the directory is there but git couldn't be run in it, so the
    /// branch is unknown *this tick* — not gone — and the detector keeps the last-known one.
    func testReadBranchUnreadableDirectoryIsFailed() async throws {
        let path = worktreeURL(named: "sealed")
        _ = await GitWorktreeService.addWorktree(branch: "sealed", at: path, in: repo)
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: path.path)
        addTeardownBlock {
            try? FileManager.default.setAttributes(
                [.posixPermissions: 0o755], ofItemAtPath: path.path)
        }
        // Running as root would defeat the permission bits and make this assert the wrong thing.
        try XCTSkipIf(getuid() == 0, "root ignores the directory permissions this case relies on")

        let read = await GitWorktreeService.readBranch(at: path)

        XCTAssertEqual(read, .failed)
    }

    // MARK: - Branch names

    /// `existingBranchNames` lists the repo's local branches — used to keep a generated name from
    /// colliding with an existing branch.
    func testExistingBranchNamesListsLocalBranches() async throws {
        try git(["branch", "feature-x"], in: repo)

        let branches = await GitWorktreeService.existingBranchNames(in: repo)

        XCTAssertTrue(branches.contains("main"))
        XCTAssertTrue(branches.contains("feature-x"))
    }

    /// A directory that isn't a git repository yields an empty set rather than an error.
    func testExistingBranchNamesEmptyForNonRepo() async throws {
        let plain = tempDir.appendingPathComponent("plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)

        let branches = await GitWorktreeService.existingBranchNames(in: plain)

        XCTAssertTrue(branches.isEmpty)
    }

    // MARK: - Existing worktrees

    /// `existingWorktrees` lists the repo's other worktrees with their branches, and never the repo
    /// itself: the sheet's Existing tab offers only worktrees a row could be added for. git prints its
    /// own spelling of the path (`/private/var/…` where the temp dir is `/var/…`), which is why every
    /// comparison against a stored workspace path goes through `comparisonKey` rather than `==`.
    func testExistingWorktreesListsOtherWorktreesOnly() async throws {
        let worktree = tempDir.appendingPathComponent("wt/feature-x", isDirectory: true)
        _ = await GitWorktreeService.addWorktree(branch: "feature-x", at: worktree, in: repo)

        guard case .worktrees(let found) = await GitWorktreeService.existingWorktrees(in: repo) else {
            return XCTFail("expected a worktree listing")
        }

        XCTAssertEqual(found.map(\.name), ["feature-x"])
        XCTAssertEqual(found.first?.branch, "feature-x")
        XCTAssertEqual(
            found.first?.comparisonKey, ExistingWorktree.comparisonKey(worktree.path),
            "a worktree's key must match the same directory spelled the unresolved way, or an "
            + "already-added worktree is offered again and Create duplicates its row")
    }

    /// A directory that isn't a git repository reports why rather than an empty list — the tab has to
    /// tell "nothing left to open" and "git couldn't answer" apart.
    func testExistingWorktreesUnavailableForNonRepo() async throws {
        let plain = tempDir.appendingPathComponent("plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)

        guard case .unavailable(let message) = await GitWorktreeService.existingWorktrees(in: plain)
        else { return XCTFail("expected a failure for a non-repo") }

        XCTAssertTrue(message.contains("Could not list worktrees"))
        // git's own words, not just the context string — they only survive because the command merges
        // stderr into stdout, which is also what makes the parser's no-`worktree`-line filter necessary.
        XCTAssertTrue(message.contains("not a git repository"))
    }

    /// The porcelain parser drops the main worktree, bare and prunable records, and reports a detached
    /// HEAD as no branch — while *keeping* a locked worktree, which is only protected from removal, not
    /// unusable. These are the cases a real repo can't produce on demand.
    func testParseWorktreeListSkipsMainBareAndPrunable() {
        let output = """
            worktree /repo
            HEAD aaa
            branch refs/heads/main

            worktree /repo-worktrees/detached
            HEAD bbb
            detached

            worktree /repo-worktrees/locked
            HEAD ccc
            branch refs/heads/locked-work
            locked

            worktree /repo-worktrees/gone
            HEAD ddd
            branch refs/heads/gone
            prunable gitdir file points to non-existent location

            worktree /mirror
            bare

            """

        let found = GitWorktreeService.parseWorktreeList(output, excluding: "/repo")

        XCTAssertEqual(found, [
            ExistingWorktree(path: "/repo-worktrees/detached", branch: nil),
            ExistingWorktree(path: "/repo-worktrees/locked", branch: "locked-work"),
        ])
    }

    /// A record with no `worktree` line — git's stderr, merged into stdout so a failure carries its
    /// message, arriving with a blank line of its own — is discarded before the main worktree is
    /// dropped. Otherwise the noise eats that slot and the repo itself survives into the list, offered
    /// for adoption as a child of a linked worktree. Listed from a linked worktree for that reason: the
    /// exclusion by path would cover for the missing filter if `/repo` were the listing directory.
    func testParseWorktreeListIgnoresNonWorktreeRecords() {
        let output = """
            warning: ignoring broken ref refs/heads/x

            worktree /repo
            HEAD aaa
            branch refs/heads/main

            worktree /repo-worktrees/here
            HEAD bbb
            branch refs/heads/here

            worktree /repo-worktrees/sibling
            HEAD ccc
            branch refs/heads/sibling

            """

        let found = GitWorktreeService.parseWorktreeList(output, excluding: "/repo-worktrees/here")

        XCTAssertEqual(found, [ExistingWorktree(path: "/repo-worktrees/sibling", branch: "sibling")])
    }

    /// The exclusion is by path, not by position: run from a *linked* worktree (one added to the sidebar
    /// as its own workspace), git still lists the main repo first and the caller's directory somewhere
    /// after it — here last, where `dropFirst` can't reach it.
    func testParseWorktreeListExcludesTheListingDirectoryWhereverItSits() {
        let output = """
            worktree /repo
            HEAD aaa
            branch refs/heads/main

            worktree /repo-worktrees/sibling
            HEAD bbb
            branch refs/heads/sibling

            worktree /repo-worktrees/here
            HEAD ccc
            branch refs/heads/here

            """

        let found = GitWorktreeService.parseWorktreeList(output, excluding: "/repo-worktrees/here")

        XCTAssertEqual(found, [ExistingWorktree(path: "/repo-worktrees/sibling", branch: "sibling")])
    }
}
