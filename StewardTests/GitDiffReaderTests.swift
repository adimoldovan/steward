import XCTest
@testable import Steward

/// Integration tests for `GitDiffReader` (#37) — it shells out to the real `git`, so these drive an
/// actual temp repository (like `GitStatusReaderTests`) rather than mocking the process. Each test
/// builds a working-tree state and asserts the unified diff the reader returns for one path.
final class GitDiffReaderTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-gitdiff-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    @discardableResult
    private func git(_ arguments: [String]) throws -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = arguments
        process.currentDirectoryURL = tempDir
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

    private func makeRepoWithBaseline() throws {
        try git(["init", "-q"])
        try git(["config", "user.email", "test@example.com"])
        try git(["config", "user.name", "Test"])
        try write("baseline\n", to: "tracked.txt")
        try git(["add", "-A"])
        try git(["commit", "-qm", "init"])
    }

    private func source(_ path: String, staged: Bool, untracked: Bool = false) -> DiffSource {
        DiffSource(repositoryRoot: tempDir, path: path, staged: staged, untracked: untracked)
    }

    /// The Activity-pane entries recorded for `directory`, polled because the recorder hands off to the
    /// main actor without awaiting. `expecting: 0` returns at once, for asserting a directory stayed
    /// empty — sound because `read` awaits every launch it makes before returning, so by then nothing
    /// of its own is still in flight.
    private func recordedEntries(
        for directory: URL, expecting: Int = 1
    ) async throws -> [ActivityEntry] {
        let key = ActivityLog.key(for: directory)
        var landed = false
        for _ in 0..<100 where !landed {
            landed = await MainActor.run { ActivityLog.shared.entries(forKey: key).count >= expecting }
            if !landed { try await Task.sleep(for: .milliseconds(10)) }
        }
        if !landed { XCTFail("timed out waiting for \(expecting) activity entries") }
        return await MainActor.run { ActivityLog.shared.entries(forKey: key) }
    }

    /// Unwrap the unified-diff text, failing on `.empty`/`.failed`.
    private func diffText(_ result: GitDiffResult, file: StaticString = #filePath, line: UInt = #line) throws -> String {
        guard case .diff(let text) = result else {
            XCTFail("expected a diff, got \(result)", file: file, line: line)
            return ""
        }
        return text
    }

    // MARK: - Tests

    /// A workspace nested inside a larger repo: the diff runs in the repository root (git resolves the
    /// pathspec against it) but the Activity pane has to file it under the workspace whose pane opened
    /// it, or the pane silently omits every diff read (f-250).
    func testDiffIsRecordedAgainstTheWorkspaceRatherThanTheRepositoryRoot() async throws {
        try makeRepoWithBaseline()
        try write("baseline\n", to: "packages/app/nested.txt")
        try git(["add", "-A"])
        try git(["commit", "-qm", "nested"])
        try write("changed\n", to: "packages/app/nested.txt")
        let repositoryRoot = tempDir!
        let workspace = repositoryRoot.appendingPathComponent("packages/app", isDirectory: true)

        let result = await GitDiffReader.read(
            source("packages/app/nested.txt", staged: false), attributedTo: workspace)
        // A failed read launches git a *second* time to recover its stderr, so the count below only
        // pins one launch if this one succeeded.
        guard case .diff = result else { return XCTFail("expected a diff, got \(result)") }

        let recorded = try await recordedEntries(for: workspace)
        XCTAssertEqual(recorded.count, 1)
        XCTAssertTrue(recorded.first?.command.hasPrefix("git diff") == true)
        let atRepositoryRoot = try await recordedEntries(for: repositoryRoot, expecting: 0)
        XCTAssertTrue(atRepositoryRoot.isEmpty)
    }

    /// The working-tree diff of a modified tracked file shows the removed and added lines.
    func testWorkingTreeDiffOfModifiedFile() async throws {
        try makeRepoWithBaseline()
        try write("changed\n", to: "tracked.txt")

        let text = try diffText(
            await GitDiffReader.read(source("tracked.txt", staged: false), attributedTo: tempDir))

        XCTAssertTrue(text.contains("-baseline"), "diff should show the removed line: \(text)")
        XCTAssertTrue(text.contains("+changed"), "diff should show the added line: \(text)")
    }

    /// The staged diff (`--staged`) shows a change that's been `git add`ed; the working-tree side of
    /// the same file is then empty, since there's nothing left unstaged.
    func testStagedDiffAndEmptyWorkingTree() async throws {
        try makeRepoWithBaseline()
        try write("staged change\n", to: "tracked.txt")
        try git(["add", "tracked.txt"])

        let staged = try diffText(
            await GitDiffReader.read(source("tracked.txt", staged: true), attributedTo: tempDir))
        XCTAssertTrue(staged.contains("+staged change"), "staged diff should show the change: \(staged)")

        let working = await GitDiffReader.read(source("tracked.txt", staged: false), attributedTo: tempDir)
        XCTAssertEqual(working, .empty, "nothing is left unstaged")
    }

    /// When a file has both a staged change and a further unstaged edit, the two sides show
    /// different hunks — the reason `DiffSource` carries `staged`. The staged diff is index-vs-HEAD;
    /// the working-tree diff is worktree-vs-index.
    func testStagedAndUnstagedDiffsAreSeparate() async throws {
        try makeRepoWithBaseline()
        try write("staged change\n", to: "tracked.txt")
        try git(["add", "tracked.txt"])
        try write("further change\n", to: "tracked.txt")

        let staged = try diffText(
            await GitDiffReader.read(source("tracked.txt", staged: true), attributedTo: tempDir))
        XCTAssertTrue(staged.contains("+staged change"), "staged side shows the staged hunk: \(staged)")
        XCTAssertFalse(staged.contains("further change"), "staged side must not show the unstaged hunk: \(staged)")

        let working = try diffText(
            await GitDiffReader.read(source("tracked.txt", staged: false), attributedTo: tempDir))
        XCTAssertTrue(working.contains("+further change"), "working side shows the unstaged hunk: \(working)")
        XCTAssertFalse(working.contains("+staged change"), "working side must not show the staged hunk: \(working)")
    }

    /// A staged rename produces a non-empty diff for the destination path (not `.empty`/`.failed`),
    /// so clicking a renamed entry in the pane shows something.
    func testStagedRenameDiff() async throws {
        try makeRepoWithBaseline()
        try git(["mv", "tracked.txt", "renamed.txt"])

        let text = try diffText(
            await GitDiffReader.read(source("renamed.txt", staged: true), attributedTo: tempDir))

        XCTAssertTrue(text.contains("renamed.txt"), "rename diff should reference the destination: \(text)")
    }

    /// An untracked file — which plain `git diff` ignores — is diffed against `/dev/null` so its
    /// whole contents show as added.
    func testUntrackedFileDiff() async throws {
        try makeRepoWithBaseline()
        try write("brand new\n", to: "fresh.txt")

        let text = try diffText(await GitDiffReader.read(
            source("fresh.txt", staged: false, untracked: true), attributedTo: tempDir))

        XCTAssertTrue(text.contains("+brand new"), "untracked diff should show the file as added: \(text)")
    }

    /// A tracked file with no working-tree changes yields `.empty`, not a spurious diff.
    func testUnchangedFileIsEmpty() async throws {
        try makeRepoWithBaseline()

        let result = await GitDiffReader.read(source("tracked.txt", staged: false), attributedTo: tempDir)

        XCTAssertEqual(result, .empty)
    }

    /// Reading a diff where the directory isn't a git repository fails rather than returning an
    /// empty diff, so the viewer can show its "unavailable" state — and the `.failed` case carries a
    /// non-empty message (git's own, or the generic fallback) so the viewer shows *why* (f-184).
    func testNonRepositoryFails() async {
        let result = await GitDiffReader.read(source("tracked.txt", staged: false), attributedTo: tempDir)

        guard case .failed(let message) = result else {
            return XCTFail("expected .failed, got \(result)")
        }
        XCTAssertFalse(
            message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            "the failed state should carry a message to display")
    }
}
