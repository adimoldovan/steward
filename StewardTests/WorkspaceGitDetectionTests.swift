import XCTest
@testable import Steward

/// Unit tests for `Workspace.isGitRepository` and the `GitRepositoryDetector` cache built on
/// it — the sidebar git badge is driven by the presence of a `.git` entry in the workspace
/// folder, so this is the load-bearing detection. Each test builds a throwaway folder in a
/// unique temp directory.
final class WorkspaceGitDetectionTests: XCTestCase {
    private var tempDir: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-git-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    private func workspace(at url: URL) -> Workspace {
        Workspace(id: "w", name: url.lastPathComponent, path: url.path)
    }

    /// A folder with a `.git` **directory** (an ordinary clone) is a git repository.
    func testFolderWithGitDirectoryIsRepository() throws {
        let repo = tempDir.appendingPathComponent("repo", isDirectory: true)
        try FileManager.default.createDirectory(
            at: repo.appendingPathComponent(".git", isDirectory: true),
            withIntermediateDirectories: true
        )

        XCTAssertTrue(workspace(at: repo).isGitRepository)
    }

    /// A linked worktree / submodule stores its `.git` as a **file** (a `gitdir:` pointer),
    /// not a directory — that still counts as a git repository.
    func testFolderWithGitFileIsRepository() throws {
        let worktree = tempDir.appendingPathComponent("worktree", isDirectory: true)
        try FileManager.default.createDirectory(at: worktree, withIntermediateDirectories: true)
        try "gitdir: /somewhere/.git/worktrees/x\n"
            .write(to: worktree.appendingPathComponent(".git"), atomically: true, encoding: .utf8)

        XCTAssertTrue(workspace(at: worktree).isGitRepository)
    }

    /// A plain folder with no `.git` entry is not a git repository — its row shows no badge.
    func testFolderWithoutGitIsNotRepository() throws {
        let plain = tempDir.appendingPathComponent("plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)

        XCTAssertFalse(workspace(at: plain).isGitRepository)
    }

    /// Detection expands a leading `~` before checking, matching how the rest of the app reads
    /// `path`. Proven with a real `.git` created under the home directory and referenced by its
    /// tilde-form path: `fileExists` on the literal `~/…` string would be false, so a `true`
    /// here can only come from `expandedPath` being applied first.
    func testDetectionExpandsTilde() throws {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let dirName = "steward-git-tilde-tests-\(UUID().uuidString)"
        let repo = home.appendingPathComponent(dirName, isDirectory: true)
        try FileManager.default.createDirectory(
            at: repo.appendingPathComponent(".git", isDirectory: true),
            withIntermediateDirectories: true
        )
        addTeardownBlock { try? FileManager.default.removeItem(at: repo) }

        let tildePath = "~/\(dirName)"
        let workspace = Workspace(id: "t", name: "t", path: tildePath)
        XCTAssertEqual(workspace.path, tildePath, "raw path stays tilde-form")
        XCTAssertTrue(workspace.isGitRepository, "isGitRepository must expand ~ before checking")
    }

    /// A non-existent path is simply "not a repo" rather than a crash — guards the negative
    /// branch of the tilde/expansion handling.
    func testMissingPathIsNotRepository() throws {
        let missing = Workspace(id: "m", name: "m", path: "~/definitely-not-a-real-steward-dir")
        XCTAssertFalse(missing.isGitRepository)
    }

    /// `GitRepositoryDetector.detect` — the pure mapping the sidebar cache is built on — keys
    /// each workspace's git status by id, mixing repos and non-repos in one pass.
    func testDetectorMapsStatusByWorkspaceID() throws {
        let repo = tempDir.appendingPathComponent("repo", isDirectory: true)
        try FileManager.default.createDirectory(
            at: repo.appendingPathComponent(".git", isDirectory: true),
            withIntermediateDirectories: true
        )
        let plain = tempDir.appendingPathComponent("plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)

        let repoWorkspace = Workspace(id: "repo", name: "repo", path: repo.path)
        let plainWorkspace = Workspace(id: "plain", name: "plain", path: plain.path)

        let status = GitRepositoryDetector.detect([repoWorkspace, plainWorkspace])

        XCTAssertEqual(status, ["repo": true, "plain": false])
    }

    /// Detecting over an empty list yields an empty map, not a crash — the first-launch /
    /// no-workspaces state.
    func testDetectorHandlesEmptyList() {
        XCTAssertTrue(GitRepositoryDetector.detect([]).isEmpty)
    }
}
