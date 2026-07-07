import XCTest
@testable import Steward

/// Integration tests for `GitPullService` — it shells out to the real `git` (like
/// `GitStageServiceTests`), so these drive actual temp repositories wired through a shared bare
/// "origin" and assert on real working-tree state after a pull. All remotes are local `file://`
/// paths, so nothing touches the network.
final class GitPullServiceTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-pull-tests-\(UUID().uuidString)", isDirectory: true)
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

    private func configureIdentity(in repo: URL) throws {
        try git(["config", "user.email", "test@example.com"], in: repo)
        try git(["config", "user.name", "Test"], in: repo)
    }

    /// A subdirectory URL under the test's temp dir (not yet created — git makes it).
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

    /// Build a bare `origin` with an initial commit on `main`, plus a clone that tracks it (upstream
    /// set via `push -u`). Returns the clone and a "publisher" clone used to advance origin.
    private func makeOriginAndClone() throws -> (clone: URL, publisher: URL, origin: URL) {
        let origin = path("origin.git")
        try git(["init", "-q", "--bare", "-b", "main", origin.path], in: tempDir)

        // The publisher seeds origin with the first commit and later advances it.
        let publisher = path("publisher")
        try git(["clone", "-q", origin.path, publisher.path], in: tempDir)
        try configureIdentity(in: publisher)
        try write("v1\n", to: "file.txt", in: publisher)
        try git(["add", "-A"], in: publisher)
        try git(["commit", "-qm", "v1"], in: publisher)
        try git(["push", "-q", "-u", "origin", "main"], in: publisher)

        // The clone under test — its `main` tracks origin/main out of the box.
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

    // MARK: - Tests

    /// The happy path: origin has moved ahead, the clone's branch tracks it, so `--ff-only` fast-forwards
    /// and the working tree picks up the new content.
    func testPullFastForwardsFromOrigin() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()
        XCTAssertEqual(read("file.txt", in: clone), "v1\n")

        try advanceOrigin(publisher, contents: "v2\n")

        let outcome = await GitPullService.pull(in: clone)
        XCTAssertEqual(outcome, .pulled)
        XCTAssertEqual(read("file.txt", in: clone), "v2\n")
    }

    /// Already up to date is still `.pulled` — `git pull --ff-only` exits 0 and the tree is unchanged.
    func testPullAlreadyUpToDateSucceeds() async throws {
        let (clone, _, _) = try makeOriginAndClone()
        let outcome = await GitPullService.pull(in: clone)
        XCTAssertEqual(outcome, .pulled)
        XCTAssertEqual(read("file.txt", in: clone), "v1\n")
    }

    /// A repo whose current branch has no upstream (a plain `git init` with a commit, no remote) is
    /// `.skipped`, not `.failed` — there's nothing to pull, and it isn't an error.
    func testPullSkipsWhenNoUpstream() async throws {
        let repo = path("solo")
        try git(["init", "-q", "-b", "main", repo.path], in: tempDir)
        try configureIdentity(in: repo)
        try write("only\n", to: "file.txt", in: repo)
        try git(["add", "-A"], in: repo)
        try git(["commit", "-qm", "init"], in: repo)

        let outcome = await GitPullService.pull(in: repo)
        XCTAssertEqual(outcome, .skipped)
    }

    /// A detached HEAD has no upstream to resolve, so it's `.skipped`.
    func testPullSkipsWhenDetachedHead() async throws {
        let (clone, _, _) = try makeOriginAndClone()
        // Add a second commit so there's a prior revision to detach onto.
        try write("v1b\n", to: "file.txt", in: clone)
        try git(["add", "-A"], in: clone)
        try git(["commit", "-qm", "second"], in: clone)
        try git(["checkout", "-q", "HEAD~1"], in: clone)

        let outcome = await GitPullService.pull(in: clone)
        XCTAssertEqual(outcome, .skipped)
    }

    /// When the clone has its own local commit while origin also advanced, the branches diverge, so a
    /// fast-forward is impossible: `--ff-only` refuses and the tree is left untouched — `.failed`.
    func testPullFailsWhenDiverged() async throws {
        let (clone, publisher, _) = try makeOriginAndClone()

        // Local commit on the clone…
        try write("local\n", to: "file.txt", in: clone)
        try git(["add", "-A"], in: clone)
        try git(["commit", "-qm", "local"], in: clone)
        // …and origin advances independently, so neither is an ancestor of the other.
        try advanceOrigin(publisher, contents: "remote\n")

        let outcome = await GitPullService.pull(in: clone)
        guard case .failed = outcome else {
            return XCTFail("Expected .failed for a diverged branch, got \(outcome)")
        }
        // The local commit's content is preserved — --ff-only never touched the tree.
        XCTAssertEqual(read("file.txt", in: clone), "local\n")
    }
}
