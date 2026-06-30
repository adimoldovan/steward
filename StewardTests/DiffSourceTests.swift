import XCTest
@testable import Steward

/// Unit tests for `DiffSource` (#37) — the value identifying one changed file's diff. Pure, no git.
final class DiffSourceTests: XCTestCase {
    private let repo = URL(fileURLWithPath: "/repo")

    /// The title labels which side the diff is, so a file's staged and unstaged diffs read as
    /// different tabs.
    func testTitleLabelsTheSide() {
        XCTAssertEqual(DiffSource(repositoryRoot: repo, path: "src/Cart.swift", staged: true, untracked: false).title,
                       "Cart.swift (Staged)")
        XCTAssertEqual(DiffSource(repositoryRoot: repo, path: "src/Cart.swift", staged: false, untracked: false).title,
                       "Cart.swift (Working Tree)")
    }

    /// `fileURL` resolves the repo-relative path against the repository root.
    func testFileURLResolvesAgainstRepoRoot() {
        let source = DiffSource(repositoryRoot: repo, path: "src/Cart.swift", staged: false, untracked: false)
        XCTAssertEqual(source.fileURL.standardizedFileURL,
                       repo.appendingPathComponent("src/Cart.swift").standardizedFileURL)
    }

    /// Building from a `GitFileStatus` carries the path and marks the diff untracked only for an
    /// untracked status — so the reader knows to use `--no-index`.
    func testInitFromStatusDetectsUntracked() {
        let untracked = GitFileStatus(kind: .untracked, path: "new.txt", originalPath: nil)
        let untrackedSource = DiffSource(status: untracked, staged: false, repositoryRoot: repo)
        XCTAssertEqual(untrackedSource.path, "new.txt")
        XCTAssertTrue(untrackedSource.untracked)

        let modified = GitFileStatus(kind: .modified, path: "tracked.txt", originalPath: nil)
        let modifiedSource = DiffSource(status: modified, staged: true, repositoryRoot: repo)
        XCTAssertTrue(modifiedSource.staged)
        XCTAssertFalse(modifiedSource.untracked)
    }
}
