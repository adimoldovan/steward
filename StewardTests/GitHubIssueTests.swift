import XCTest
@testable import Steward

/// Unit tests for `GitHubIssue`'s pure model helpers. The JSON decode is covered by
/// `GitHubIssuesParserTests`; this focuses on the derived values the views rely on.
final class GitHubIssueTests: XCTestCase {
    private func issue(number: Int) -> GitHubIssue {
        GitHubIssue(
            number: number,
            title: "t",
            state: "OPEN",
            url: URL(string: "https://example.com/\(number)")!,
            labels: []
        )
    }

    /// The worktree name for the "open in a new worktree" action (#80) is `issue-<number>` — the
    /// branch and leaf-folder name created for the issue.
    func testWorktreeNameIsIssueNumber() {
        XCTAssertEqual(issue(number: 80).worktreeName, "issue-80")
        XCTAssertEqual(issue(number: 1).worktreeName, "issue-1")
    }
}
