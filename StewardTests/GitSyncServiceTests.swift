import XCTest
@testable import Steward

/// Integration tests for `GitSyncService` — the manual Fetch / Pull / Push behind the changed-files
/// pane's branch-header menu (f-176). Like `GitPullServiceTests`, they shell out to the real `git`
/// against temp repositories wired through a shared bare "origin"; all remotes are local `file://`
/// paths, so nothing touches the network.
final class GitSyncServiceTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-sync-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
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

    /// Run git and return its trimmed stdout (for assertions on ref state).
    private func gitOutput(_ arguments: [String], in directory: URL) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = arguments
        process.currentDirectoryURL = directory
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = Pipe()
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func configureIdentity(in repo: URL) throws {
        try git(["config", "user.email", "test@example.com"], in: repo)
        try git(["config", "user.name", "Test"], in: repo)
    }

    private func path(_ name: String) -> URL {
        tempDir.appendingPathComponent(name, isDirectory: true)
    }

    private func write(_ contents: String, to name: String, in repo: URL) throws {
        try contents.write(
            to: repo.appendingPathComponent(name), atomically: true, encoding: .utf8)
    }

    private func read(_ name: String, in repo: URL) -> String? {
        try? String(contentsOf: repo.appendingPathComponent(name), encoding: .utf8)
    }

    /// Build a bare `origin` with an initial commit on `main`, plus a clone that tracks it and a
    /// "publisher" clone used to advance origin. Mirrors `GitPullServiceTests`.
    private func makeOriginAndClone() throws -> (clone: URL, publisher: URL, origin: URL) {
        let origin = path("origin.git")
        try git(["init", "-q", "--bare", "-b", "main", origin.path], in: tempDir)

        let publisher = path("publisher")
        try git(["clone", "-q", origin.path, publisher.path], in: tempDir)
        try configureIdentity(in: publisher)
        try write("v1\n", to: "file.txt", in: publisher)
        try git(["add", "-A"], in: publisher)
        try git(["commit", "-qm", "v1"], in: publisher)
        try git(["push", "-q", "-u", "origin", "main"], in: publisher)

        let clone = path("clone")
        try git(["clone", "-q", origin.path, clone.path], in: tempDir)
        try configureIdentity(in: clone)
        return (clone, publisher, origin)
    }

    /// Advance origin by one commit from the publisher clone.
    private func advanceOrigin(_ publisher: URL, contents: String) throws {
        try write(contents, to: "file.txt", in: publisher)
        try git(["add", "-A"], in: publisher)
        try git(["commit", "-qm", "advance"], in: publisher)
        try git(["push", "-q", "origin", "main"], in: publisher)
    }

    /// Commit `contents` locally in `repo` without pushing.
    private func commitLocally(_ contents: String, in repo: URL) throws {
        try write(contents, to: "file.txt", in: repo)
        try git(["add", "-A"], in: repo)
        try git(["commit", "-qm", "local"], in: repo)
    }

    // MARK: - Fetch

    /// Fetch updates the remote-tracking ref without touching the working tree: after origin advances,
    /// the clone's `origin/main` moves forward (so the behind-count would populate) while `file.txt`
    /// stays at the un-pulled content.
    func testFetchUpdatesRemoteTrackingRef() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()
        try advanceOrigin(publisher, contents: "v2\n")

        // Before fetch the clone hasn't seen origin's new commit.
        XCTAssertEqual(try gitOutput(["rev-list", "--count", "HEAD..origin/main"], in: clone), "0")

        let result = await GitSyncService.fetch(in: clone, attributedTo: clone)
        guard case .success = result else {
            return XCTFail("Expected .success fetching from origin, got \(result)")
        }

        // The remote-tracking ref advanced by one commit, but the working tree is untouched.
        XCTAssertEqual(try gitOutput(["rev-list", "--count", "HEAD..origin/main"], in: clone), "1")
        XCTAssertEqual(read("file.txt", in: clone), "v1\n")
    }

    /// A remote that isn't a repository can't be fetched — git exits non-zero and the message is
    /// surfaced. (A plain `git fetch` with *no* remote at all is a no-op that exits 0, so this points
    /// at a bogus local path instead — no network involved.)
    func testFetchFailsWhenRemoteUnreachable() async throws {
        let repo = path("solo")
        try git(["init", "-q", "-b", "main", repo.path], in: tempDir)
        try configureIdentity(in: repo)
        try commitLocally("only\n", in: repo)
        try git(["remote", "add", "origin", path("does-not-exist").path], in: repo)

        let result = await GitSyncService.fetch(in: repo, attributedTo: repo)
        guard case .failure(let failure) = result else {
            return XCTFail("Expected .failure fetching an unreachable remote, got \(result)")
        }
        XCTAssertTrue(failure.message.contains("Could not fetch"), "message was: \(failure.message)")
    }

    // MARK: - Push

    /// Push publishes the branch's local commit to origin, so the publisher clone can then pull it.
    func testPushAdvancesOrigin() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()
        try commitLocally("pushed\n", in: clone)

        let result = await GitSyncService.push(in: clone, attributedTo: clone)
        guard case .success = result else {
            return XCTFail("Expected .success pushing to origin, got \(result)")
        }

        // Origin now carries the commit: pulling into the publisher brings the content across.
        try git(["pull", "-q", "--ff-only"], in: publisher)
        XCTAssertEqual(read("file.txt", in: publisher), "pushed\n")
    }

    /// A non-fast-forward push (local and origin both advanced independently) is rejected — git exits
    /// non-zero without changing origin, surfaced as `.failure`.
    func testPushFailsWhenRejected() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()
        try commitLocally("local\n", in: clone)
        try advanceOrigin(publisher, contents: "remote\n")

        let result = await GitSyncService.push(in: clone, attributedTo: clone)
        guard case .failure(let failure) = result else {
            return XCTFail("Expected .failure for a rejected push, got \(result)")
        }
        XCTAssertTrue(failure.message.contains("Could not push"), "message was: \(failure.message)")
    }

    /// A branch with no upstream can't be pushed by a bare `git push` — the app doesn't auto-set the
    /// upstream, so git's "no upstream branch" error is surfaced rather than silently publishing.
    func testPushFailsWithNoUpstream() async throws {
        let origin = path("origin.git")
        try git(["init", "-q", "--bare", "-b", "main", origin.path], in: tempDir)
        let repo = path("solo")
        try git(["init", "-q", "-b", "main", repo.path], in: tempDir)
        try configureIdentity(in: repo)
        try commitLocally("only\n", in: repo)
        // Remote exists, but the branch never got an upstream (`push -u`), so `git push` refuses.
        try git(["remote", "add", "origin", origin.path], in: repo)

        let result = await GitSyncService.push(in: repo, attributedTo: repo)
        guard case .failure(let failure) = result else {
            return XCTFail("Expected .failure pushing with no upstream, got \(result)")
        }
        XCTAssertTrue(failure.message.contains("Could not push"), "message was: \(failure.message)")
    }

    // MARK: - Pull

    /// Pull delegates to `GitPullService`'s `--ff-only`: origin has moved ahead, so the tree fast-forwards.
    func testPullFastForwards() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()
        try advanceOrigin(publisher, contents: "v2\n")

        let result = await GitSyncService.pull(in: clone, attributedTo: clone)
        guard case .success = result else {
            return XCTFail("Expected .success pulling a fast-forward, got \(result)")
        }
        XCTAssertEqual(read("file.txt", in: clone), "v2\n")
    }

    /// A diverged branch can't fast-forward: `GitPullService`'s `.failed` flows through
    /// `GitSyncService.pull` as a `.failure` carrying git's message under the "Could not pull" framing
    /// (shared with the auto-pull, re-worded off "auto-pull" so the manual alert reads right — f-176).
    func testPullFailsWhenDiverged() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()
        try commitLocally("local\n", in: clone)
        try advanceOrigin(publisher, contents: "remote\n")

        let result = await GitSyncService.pull(in: clone, attributedTo: clone)
        guard case .failure(let failure) = result else {
            return XCTFail("Expected .failure pulling a diverged branch, got \(result)")
        }
        XCTAssertTrue(failure.message.contains("Could not pull"), "message was: \(failure.message)")
        // The local commit is preserved — --ff-only never touched the tree.
        XCTAssertEqual(read("file.txt", in: clone), "local\n")
    }

    /// A manual pull on a branch with no upstream is an informative failure — unlike the silent
    /// auto-pull skip, the user asked for it, so a silent no-op would read as a bug.
    func testPullFailsWithNoUpstream() async throws {
        let repo = path("solo")
        try git(["init", "-q", "-b", "main", repo.path], in: tempDir)
        try configureIdentity(in: repo)
        try commitLocally("only\n", in: repo)

        let result = await GitSyncService.pull(in: repo, attributedTo: repo)
        guard case .failure(let failure) = result else {
            return XCTFail("Expected .failure pulling with no upstream, got \(result)")
        }
        XCTAssertTrue(failure.message.contains("no upstream"), "message was: \(failure.message)")
    }
}
