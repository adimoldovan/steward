import XCTest
@testable import Steward

/// Integration tests for `GitStageService` — it shells out to the real `git` (like
/// `GitWorktreeServiceTests`), so these drive an actual temp repository and assert on real index /
/// working-tree state after each stage, unstage, and discard. The discard cases are the interesting
/// ones: each file kind takes a different git command (verified here to leave the tree in the
/// expected state).
final class GitStageServiceTests: XCTestCase {
    private var tempDir: URL!
    private var repo: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-stage-tests-\(UUID().uuidString)", isDirectory: true)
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

    /// A committed repo with one tracked file (`tracked.txt`) so both HEAD-relative and index-relative
    /// operations have something to work against.
    private func makeRepoWithCommit() throws {
        try git(["init", "-q"], in: repo)
        try git(["config", "user.email", "test@example.com"], in: repo)
        try git(["config", "user.name", "Test"], in: repo)
        try git(["checkout", "-q", "-b", "main"], in: repo)
        try "baseline\n".write(
            to: repo.appendingPathComponent("tracked.txt"), atomically: true, encoding: .utf8)
        try git(["add", "-A"], in: repo)
        try git(["commit", "-qm", "init"], in: repo)
    }

    private func write(_ contents: String, to name: String) throws {
        try contents.write(
            to: repo.appendingPathComponent(name), atomically: true, encoding: .utf8)
    }

    private func read(_ name: String) -> String? {
        try? String(contentsOf: repo.appendingPathComponent(name), encoding: .utf8)
    }

    private func exists(_ name: String) -> Bool {
        FileManager.default.fileExists(atPath: repo.appendingPathComponent(name).path)
    }

    /// The porcelain status of `repo`, with the trailing newline stripped — empty means a clean tree.
    /// Only newlines are trimmed, never the leading status space: porcelain marks a clean index half
    /// with a leading space (e.g. ` M tracked.txt`), which the assertions depend on.
    private func status() throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = ["status", "--porcelain"]
        process.currentDirectoryURL = repo
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = Pipe()
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .newlines)
    }

    private func assertSuccess(
        _ result: Result<Void, GitActionError>,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        if case .failure(let failure) = result {
            XCTFail("expected success, got failure: \(failure.message)", file: file, line: line)
        }
    }

    // MARK: - Stage

    /// Staging an unstaged modification moves it to the index (`M ` — staged, worktree clean).
    func testStageModifiedFile() async throws {
        try write("changed\n", to: "tracked.txt")

        let result = await GitStageService.stage(path: "tracked.txt", in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try status(), "M  tracked.txt")
    }

    /// Staging an untracked file adds it to the index (`A `).
    func testStageUntrackedFile() async throws {
        try write("new\n", to: "new.txt")

        let result = await GitStageService.stage(path: "new.txt", in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try status(), "A  new.txt")
    }

    /// Staging a deletion records the removal in the index (`D `) — modern `git add` stages deletions.
    func testStageDeletedFile() async throws {
        try FileManager.default.removeItem(at: repo.appendingPathComponent("tracked.txt"))

        let result = await GitStageService.stage(path: "tracked.txt", in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try status(), "D  tracked.txt")
    }

    // MARK: - Unstage

    /// Unstaging a staged modification returns it to the worktree half (` M`) without changing the
    /// file on disk.
    func testUnstageModifiedFile() async throws {
        try write("changed\n", to: "tracked.txt")
        try git(["add", "tracked.txt"], in: repo)

        let result = await GitStageService.unstage(path: "tracked.txt", in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try status(), " M tracked.txt")
        XCTAssertEqual(read("tracked.txt"), "changed\n")
    }

    /// Unstaging a staged-added file leaves it on disk but untracked (`??`).
    func testUnstageAddedFileBecomesUntracked() async throws {
        try write("new\n", to: "new.txt")
        try git(["add", "new.txt"], in: repo)

        let result = await GitStageService.unstage(path: "new.txt", in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try status(), "?? new.txt")
        XCTAssertTrue(exists("new.txt"))
    }

    // MARK: - Discard (unstaged)

    /// Discarding an unstaged modification restores the working file from the index (here HEAD).
    func testDiscardUnstagedModification() async throws {
        try write("changed\n", to: "tracked.txt")
        let status = GitFileStatus(kind: .modified, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertEqual(read("tracked.txt"), "baseline\n")
    }

    /// Discarding an unstaged deletion brings the file back.
    func testDiscardUnstagedDeletion() async throws {
        try FileManager.default.removeItem(at: repo.appendingPathComponent("tracked.txt"))
        let status = GitFileStatus(kind: .deleted, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertTrue(exists("tracked.txt"))
    }

    /// Discarding an untracked file permanently deletes it (`git clean`).
    func testDiscardUntrackedFile() async throws {
        try write("junk\n", to: "junk.txt")
        let status = GitFileStatus(kind: .untracked, path: "junk.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertFalse(exists("junk.txt"))
    }

    /// Discarding an untracked *directory* entry (git collapses it to `dir/`) removes it and its
    /// contents — the `-d` in the clean command.
    func testDiscardUntrackedDirectory() async throws {
        let dir = repo.appendingPathComponent("scratch", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try "x\n".write(to: dir.appendingPathComponent("x.txt"), atomically: true, encoding: .utf8)
        let status = GitFileStatus(kind: .untracked, path: "scratch/", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertFalse(exists("scratch"))
    }

    /// Discarding the *unstaged* half of a file changed in both halves (`MM`) drops only the worktree
    /// edit and keeps the staged one (`M `).
    func testDiscardUnstagedKeepsStagedHalf() async throws {
        try write("staged\n", to: "tracked.txt")
        try git(["add", "tracked.txt"], in: repo)
        try write("working\n", to: "tracked.txt")
        let status = GitFileStatus(kind: .modified, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "M  tracked.txt")
        XCTAssertEqual(read("tracked.txt"), "staged\n")
    }

    // MARK: - Discard (staged)

    /// Discarding a staged modification restores both the index and the working tree to HEAD.
    func testDiscardStagedModification() async throws {
        try write("changed\n", to: "tracked.txt")
        try git(["add", "tracked.txt"], in: repo)
        let status = GitFileStatus(kind: .modified, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: true, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertEqual(read("tracked.txt"), "baseline\n")
    }

    /// Discarding a staged-added file unstages and deletes it (`git rm -f`) — there's nothing in HEAD
    /// to restore to.
    func testDiscardStagedAddedFile() async throws {
        try write("new\n", to: "new.txt")
        try git(["add", "new.txt"], in: repo)
        let status = GitFileStatus(kind: .added, path: "new.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: true, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertFalse(exists("new.txt"))
    }

    /// Discarding a staged deletion brings the file back and clears the staged removal.
    func testDiscardStagedDeletion() async throws {
        try git(["rm", "-q", "tracked.txt"], in: repo)
        let status = GitFileStatus(kind: .deleted, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: true, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertTrue(exists("tracked.txt"))
    }

    /// Discarding a staged rename fully reverts the move — the source path (passed alongside the
    /// destination) is brought back and the destination removed.
    func testDiscardStagedRename() async throws {
        try git(["mv", "tracked.txt", "renamed.txt"], in: repo)
        let status = GitFileStatus(kind: .renamed, path: "renamed.txt", originalPath: "tracked.txt")

        let result = await GitStageService.discard(status, staged: true, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertTrue(exists("tracked.txt"))
        XCTAssertFalse(exists("renamed.txt"))
    }

    /// Discarding the *staged* half of a file changed in both halves (`MM`) restores the file fully to
    /// HEAD — dropping the unstaged working-tree edit along with the staged change. Pins the behaviour
    /// the confirmation copy warns about.
    func testDiscardStagedHalfAlsoDropsUnstagedEdit() async throws {
        try write("staged\n", to: "tracked.txt")
        try git(["add", "tracked.txt"], in: repo)
        try write("working\n", to: "tracked.txt")
        let status = GitFileStatus(kind: .modified, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: true, in: repo, attributedTo: repo)

        assertSuccess(result)
        XCTAssertEqual(try self.status(), "")
        XCTAssertEqual(read("tracked.txt"), "baseline\n")
    }

    /// Discarding a conflicted (unmerged) file resets it to HEAD, clearing the conflict — the one kind
    /// the parser always routes through the `.conflicted` discard command.
    func testDiscardConflictedFile() async throws {
        // Build a real merge conflict on `tracked.txt`: two branches change the same line.
        try git(["checkout", "-q", "-b", "other"], in: repo)
        try write("theirs\n", to: "tracked.txt")
        try git(["commit", "-qam", "theirs"], in: repo)
        try git(["checkout", "-q", "main"], in: repo)
        try write("ours\n", to: "tracked.txt")
        try git(["commit", "-qam", "ours"], in: repo)
        _ = try git(["merge", "other"], in: repo) // non-zero: conflicts
        XCTAssertEqual(try status(), "UU tracked.txt")
        let status = GitFileStatus(kind: .conflicted, path: "tracked.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: repo, attributedTo: repo)

        assertSuccess(result)
        // The conflict is resolved to HEAD (`ours`); the file is no longer unmerged.
        XCTAssertFalse(try self.status().contains("U"))
        XCTAssertEqual(read("tracked.txt"), "ours\n")
    }

    // MARK: - Failure (stage / unstage)

    /// A failed stage comes back as a `.failure` with a stage-specific message, not a crash.
    func testStageFailsOutsideRepository() async throws {
        let plain = tempDir.appendingPathComponent("plain-stage", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)

        let result = await GitStageService.stage(path: "whatever.txt", in: plain, attributedTo: plain)

        guard case .failure(let failure) = result else {
            return XCTFail("expected failure staging outside a repository")
        }
        XCTAssertTrue(failure.message.contains("Could not stage file"))
    }

    /// A failed unstage comes back as a `.failure` with an unstage-specific message.
    func testUnstageFailsOutsideRepository() async throws {
        let plain = tempDir.appendingPathComponent("plain-unstage", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)

        let result = await GitStageService.unstage(path: "whatever.txt", in: plain, attributedTo: plain)

        guard case .failure(let failure) = result else {
            return XCTFail("expected failure unstaging outside a repository")
        }
        XCTAssertTrue(failure.message.contains("Could not unstage file"))
    }

    // MARK: - Failure

    /// A command that can't run (a directory that isn't a repository) comes back as a `.failure`
    /// carrying git's own message, not a crash — the pane surfaces it in an alert.
    func testDiscardFailsOutsideRepository() async throws {
        let plain = tempDir.appendingPathComponent("plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
        let status = GitFileStatus(kind: .modified, path: "whatever.txt", originalPath: nil)

        let result = await GitStageService.discard(status, staged: false, in: plain, attributedTo: plain)

        guard case .failure(let failure) = result else {
            return XCTFail("expected failure running git outside a repository")
        }
        XCTAssertTrue(failure.message.contains("Could not discard changes"))
        XCTAssertFalse(failure.message.isEmpty)
    }
}
