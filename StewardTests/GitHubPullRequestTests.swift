import XCTest
@testable import Steward

/// Unit tests for `GitHubPullRequest`'s pure model helpers. The JSON decode is covered by
/// `GitHubPullRequestsParserTests`; this focuses on the derived values the views rely on.
final class GitHubPullRequestTests: XCTestCase {
    private func pullRequest(number: Int) -> GitHubPullRequest {
        GitHubPullRequest(
            number: number,
            title: "t",
            url: URL(string: "https://example.com/pull/\(number)")!,
            author: nil,
            isDraft: false,
            updatedAt: "2026-07-02T00:00:00Z"
        )
    }

    /// The worktree name for the "open in a new worktree" action (#82) is `pr-<number>` — the leaf
    /// folder name the PR is checked out into (the branch inside is the PR's own head branch).
    func testWorktreeNameIsPRNumber() {
        XCTAssertEqual(pullRequest(number: 82).worktreeName, "pr-82")
        XCTAssertEqual(pullRequest(number: 1).worktreeName, "pr-1")
    }

    /// What the row's "Copy ID" copies (f-180): `#<number>`, GitHub's own reference form — distinct
    /// from the `pr-<number>` worktree folder name.
    func testReferenceIsHashPrefixedNumber() {
        XCTAssertEqual(pullRequest(number: 76).reference, "#76")
    }
}
