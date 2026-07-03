import XCTest
@testable import Steward

/// Unit tests for `GitHubIssue`'s pure model helpers. The JSON decode is covered by
/// `GitHubIssuesParserTests`; this focuses on the mapping into the source-agnostic `Issue` (#96) the
/// views rely on.
final class GitHubIssueTests: XCTestCase {
    private func issue(number: Int, state: String = "OPEN") -> GitHubIssue {
        GitHubIssue(
            number: number,
            title: "t",
            state: state,
            url: URL(string: "https://example.com/\(number)")!,
            labels: []
        )
    }

    /// The mapped `Issue`'s worktree name for the "open in a new worktree" action (#80) is
    /// `issue-gh-<number>` — the branch and leaf-folder name created for the issue, with the `gh` token
    /// marking the source (#f-70).
    func testToIssueWorktreeNameIsIssueNumber() {
        XCTAssertEqual(issue(number: 80).toIssue().worktreeName, "issue-gh-80")
        XCTAssertEqual(issue(number: 1).toIssue().worktreeName, "issue-gh-1")
    }

    /// `toIssue()` carries the number, url, and labels through and derives `isOpen` from the `gh` state
    /// (case-insensitively).
    func testToIssueMapsFields() {
        let open = issue(number: 5).toIssue()
        XCTAssertEqual(open.number, 5)
        XCTAssertEqual(open.url, URL(string: "https://example.com/5"))
        XCTAssertTrue(open.isOpen)

        XCTAssertFalse(issue(number: 6, state: "CLOSED").toIssue().isOpen)
        XCTAssertTrue(issue(number: 7, state: "open").toIssue().isOpen)
    }
}
