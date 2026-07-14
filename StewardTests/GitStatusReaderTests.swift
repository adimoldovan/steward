import XCTest
@testable import Steward

/// Integration tests for `GitStatusReader` — it shells out to the real `git`, so these drive an
/// actual temp repository (like `FileSystemWatcherTests` drives a real temp dir) rather than mocking
/// the process. Each test builds a repo state on disk and asserts the parsed result, exercising the
/// `rev-parse` + `status` plumbing and the repo-root resolution together.
final class GitStatusReaderTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-gitreader-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    /// Run `git` synchronously in `tempDir` (or a subdirectory), failing the test on a launch error.
    @discardableResult
    private func git(_ arguments: [String], in directory: URL? = nil) throws -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = arguments
        process.currentDirectoryURL = directory ?? tempDir
        process.standardOutput = Pipe()
        process.standardError = Pipe()
        try process.run()
        process.waitUntilExit()
        return process.terminationStatus
    }

    private func write(_ contents: String, to relativePath: String) throws {
        let url = tempDir.appendingPathComponent(relativePath)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        try contents.write(to: url, atomically: true, encoding: .utf8)
    }

    /// Initialize a repo in `tempDir` with committed baseline files (one at the root, one in `sub/`
    /// so that directory is tracked), so later changes show as diffs and a new file inside `sub/`
    /// isn't collapsed by git into a single `sub/` untracked-directory entry.
    private func makeRepoWithBaseline() throws {
        try git(["init", "-q"])
        try git(["config", "user.email", "test@example.com"])
        try git(["config", "user.name", "Test"])
        try write("baseline\n", to: "tracked.txt")
        try write("baseline\n", to: "sub/existing.txt")
        try git(["add", "-A"])
        try git(["commit", "-qm", "init"])
    }

    /// Overwrite `.git/index` with garbage so `git status` exits non-zero ("index file corrupt") while
    /// `rev-parse --show-toplevel` still resolves — the reader's status-failure-against-a-live-repo
    /// path (#167). Reading the index isn't part of resolving the top-level, so the root stays known.
    private func corruptIndex() throws {
        try Data("not a valid git index".utf8)
            .write(to: tempDir.appendingPathComponent(".git/index"))
    }

    // MARK: - Tests

    /// A directory that isn't a git repo reports `isRepository == false` and no entries.
    func testNonRepositoryDirectory() async {
        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertFalse(result.isRepository)
        XCTAssertTrue(result.isEmpty)
    }

    /// A freshly committed repo with no working changes is a repository but has no entries.
    func testCleanRepository() async throws {
        try makeRepoWithBaseline()

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertTrue(result.isRepository)
        XCTAssertTrue(result.isEmpty)
        XCTAssertEqual(result.repositoryRoot?.standardizedFileURL, tempDir.standardizedFileURL)
    }

    /// An untracked file shows up as a single unstaged, `.untracked` entry resolvable under the repo
    /// root.
    func testUntrackedFile() async throws {
        try makeRepoWithBaseline()
        try write("hello\n", to: "fresh.txt")

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertEqual(result.staged.count, 0)
        XCTAssertEqual(result.unstaged.map(\.path), ["fresh.txt"])
        XCTAssertEqual(result.unstaged.first?.kind, .untracked)
        let repoRoot = try XCTUnwrap(result.repositoryRoot)
        XCTAssertEqual(
            result.unstaged.first?.url(under: repoRoot).standardizedFileURL,
            tempDir.appendingPathComponent("fresh.txt").standardizedFileURL
        )
    }

    /// Files moved into a brand-new directory are listed individually, not collapsed into a single
    /// untracked-directory entry. Git's default `--untracked-files=normal` reports a wholly-untracked
    /// directory as one `?? newdir/` record, which the pane can only render as a dimmed, unexpandable
    /// row — so the moved files can't be seen, opened, or staged. Passing `--untracked-files=all` makes
    /// git list each file, matching the "move files into a new folder" workflow.
    func testFilesMovedIntoNewDirectoryAreListedIndividually() async throws {
        try makeRepoWithBaseline()
        // A plain filesystem move (not `git mv`): git sees the sources deleted and the destinations —
        // in a directory it has never tracked — as untracked.
        try FileManager.default.createDirectory(
            at: tempDir.appendingPathComponent("moved"), withIntermediateDirectories: true
        )
        try FileManager.default.moveItem(
            at: tempDir.appendingPathComponent("tracked.txt"),
            to: tempDir.appendingPathComponent("moved/tracked.txt")
        )
        try FileManager.default.moveItem(
            at: tempDir.appendingPathComponent("sub/existing.txt"),
            to: tempDir.appendingPathComponent("moved/existing.txt")
        )

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        // Each moved file appears as its own untracked entry, not a single collapsed `moved/` row.
        let untracked = result.unstaged.filter { $0.kind == .untracked }
        XCTAssertEqual(untracked.map(\.path).sorted(), ["moved/existing.txt", "moved/tracked.txt"])
        XCTAssertTrue(untracked.allSatisfy(\.isOpenable), "individual moved files must be openable, not a collapsed directory")
    }

    /// A file modified after being staged appears in both groups — the end-to-end version of the
    /// parser's `MM` case, produced by real git.
    func testStagedThenModifiedAppearsInBothGroups() async throws {
        try makeRepoWithBaseline()
        try write("staged change\n", to: "tracked.txt")
        try git(["add", "tracked.txt"])
        try write("further change\n", to: "tracked.txt")

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertEqual(result.staged.map(\.path), ["tracked.txt"])
        XCTAssertEqual(result.unstaged.map(\.path), ["tracked.txt"])
    }

    /// A staged rename is reported in the staged group as `.renamed` with both the new path and its
    /// source, produced by real git's `-z` two-token form.
    func testStagedRename() async throws {
        try makeRepoWithBaseline()
        try git(["mv", "tracked.txt", "renamed.txt"])

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertEqual(result.staged.map(\.kind), [.renamed])
        XCTAssertEqual(result.staged.first?.path, "renamed.txt")
        XCTAssertEqual(result.staged.first?.originalPath, "tracked.txt")
    }

    /// A working-tree deletion of a tracked file is an unstaged `.deleted` entry, and that entry is
    /// not openable (the file is gone).
    func testWorkingTreeDeletion() async throws {
        try makeRepoWithBaseline()
        try FileManager.default.removeItem(at: tempDir.appendingPathComponent("tracked.txt"))

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertEqual(result.unstaged.map(\.kind), [.deleted])
        XCTAssertEqual(result.unstaged.first?.isOpenable, false)
    }

    /// Passing a known repo root (#35) skips `rev-parse` yet still reads status, producing the same
    /// result the discovering read would — the repo root is used directly and `git status` runs in
    /// the workspace as before.
    func testKnownRepositoryRootReadsStatus() async throws {
        try makeRepoWithBaseline()
        try write("hello\n", to: "fresh.txt")

        let result = await GitStatusReader.read(workspaceRoot: tempDir, knownRepositoryRoot: tempDir)

        XCTAssertTrue(result.isRepository)
        XCTAssertEqual(result.repositoryRoot?.standardizedFileURL, tempDir.standardizedFileURL)
        XCTAssertEqual(result.unstaged.map(\.path), ["fresh.txt"])
        XCTAssertEqual(result.unstaged.first?.kind, .untracked)
    }

    /// With a known repo root, status is read against the repo root the caller supplied even when the
    /// reader runs from a subdirectory — paths stay relative to that root, matching the discovering
    /// read. This is the cached-root case the pane relies on for a workspace nested in a larger repo.
    func testKnownRepositoryRootFromSubdirectory() async throws {
        try makeRepoWithBaseline()
        let subdir = tempDir.appendingPathComponent("sub", isDirectory: true)
        try write("hi\n", to: "sub/nested.txt")

        let result = await GitStatusReader.read(workspaceRoot: subdir, knownRepositoryRoot: tempDir)

        XCTAssertEqual(result.repositoryRoot?.standardizedFileURL, tempDir.standardizedFileURL)
        XCTAssertEqual(result.unstaged.map(\.path), ["sub/nested.txt"])
    }

    /// A workspace that isn't a repository yet must keep being read with no known root so a later
    /// `git init` is detected: the nil-root read reports not-a-repo before init and the repo after.
    func testInitAfterNonRepositoryIsDetected() async throws {
        let before = await GitStatusReader.read(workspaceRoot: tempDir)
        XCTAssertFalse(before.isRepository)

        try makeRepoWithBaseline()

        let after = await GitStatusReader.read(workspaceRoot: tempDir)
        XCTAssertTrue(after.isRepository)
        XCTAssertEqual(after.repositoryRoot?.standardizedFileURL, tempDir.standardizedFileURL)
    }

    /// A repository de-initialized under a live cache (its `.git` removed) is reported as
    /// not-a-repository, not pinned to a stale "clean repo": a known-root read whose `git status`
    /// now fails re-confirms the root by rediscovering it (#35), and finds it gone.
    func testKnownRepositoryRootDetectsDeinitializedRepo() async throws {
        try makeRepoWithBaseline()
        // Cache the root as the pane would, then de-initialize the repo.
        let discovered = await GitStatusReader.read(workspaceRoot: tempDir)
        let cachedRoot = try XCTUnwrap(discovered.repositoryRoot)
        try FileManager.default.removeItem(at: tempDir.appendingPathComponent(".git"))

        let result = await GitStatusReader.read(workspaceRoot: tempDir, knownRepositoryRoot: cachedRoot)

        XCTAssertFalse(result.isRepository)
        XCTAssertTrue(result.isEmpty)
    }

    /// A `git status` failure against a live repository is reported as `statusUnreadable`, not a clean
    /// tree (#167). Corrupting `.git/index` makes `git status` exit non-zero while
    /// `rev-parse --show-toplevel` still resolves the root, so the repo is recognized but its change
    /// set is genuinely unknown — the pane must show a neutral "Status Unavailable" state, not the
    /// green "working tree is clean" checkmark. This is the discovered-root path (no cached root).
    func testUnreadableStatusIsNotReportedAsClean() async throws {
        try makeRepoWithBaseline()
        try corruptIndex()

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertTrue(result.isRepository, "root still resolves, so the repo is recognized")
        XCTAssertTrue(result.statusUnreadable, "a status failure must not masquerade as a clean tree")
        XCTAssertTrue(result.isEmpty)
    }

    /// The same failure under a cached root (#35) also reports `statusUnreadable`: a known-root read
    /// whose `git status` fails re-confirms the root by rediscovering it, finds the repo still present,
    /// and surfaces the unreadable status rather than pinning to a stale clean tree (#167).
    func testUnreadableStatusWithCachedRoot() async throws {
        try makeRepoWithBaseline()
        try corruptIndex()

        let result = await GitStatusReader.read(workspaceRoot: tempDir, knownRepositoryRoot: tempDir)

        XCTAssertTrue(result.isRepository)
        XCTAssertTrue(result.statusUnreadable)
    }

    /// A clean repository is *not* flagged unreadable — the flag is reserved for genuine status
    /// failures, so the clean-tree path stays distinguishable from the error path (#167).
    func testCleanRepositoryIsNotUnreadable() async throws {
        try makeRepoWithBaseline()

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertFalse(result.statusUnreadable)
    }

    /// The reader reports the checked-out branch name (#74), read from the `--branch` header of the
    /// same `git status` call. Uses an explicit branch name so the assertion is independent of git's
    /// configured default (`main` vs `master`).
    func testReadsCurrentBranch() async throws {
        try makeRepoWithBaseline()
        try git(["checkout", "-q", "-b", "feature-x"])

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertEqual(result.branch, .named("feature-x"))
    }

    /// A detached head has no branch to name (#74): the reader reports `.detached` while the
    /// workspace is still recognized as a repository.
    func testDetachedHeadReportsDetached() async throws {
        try makeRepoWithBaseline()
        // Detach onto the commit itself; `HEAD` resolves to the SHA, leaving no current branch.
        try git(["checkout", "-q", "--detach", "HEAD"])

        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertTrue(result.isRepository)
        XCTAssertEqual(result.branch, .detached)
    }

    /// A directory that isn't a repository reports `.unknown` (not `.detached`) — the pane must not
    /// render a branch header there.
    func testNonRepositoryBranchIsUnknown() async {
        let result = await GitStatusReader.read(workspaceRoot: tempDir)

        XCTAssertEqual(result.branch, .unknown)
    }

    /// Run from a subdirectory of the repo, the reader still finds the repo root and reports paths
    /// relative to it — the case that justifies resolving against `rev-parse --show-toplevel` rather
    /// than the workspace root.
    func testWorkspaceInSubdirectoryResolvesRepoRoot() async throws {
        try makeRepoWithBaseline()
        let subdir = tempDir.appendingPathComponent("sub", isDirectory: true)
        try write("hi\n", to: "sub/nested.txt")

        let result = await GitStatusReader.read(workspaceRoot: subdir)

        XCTAssertTrue(result.isRepository)
        XCTAssertEqual(result.repositoryRoot?.standardizedFileURL, tempDir.standardizedFileURL)
        XCTAssertEqual(result.unstaged.map(\.path), ["sub/nested.txt"])
    }
}
