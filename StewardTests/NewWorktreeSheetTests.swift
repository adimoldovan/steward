import XCTest
@testable import Steward

/// Unit tests for `NewWorktreeSheet`'s pure list filtering (f-104). `NewWorktreeSheet` is a `View`
/// (hence `@MainActor`), so the test class matches its isolation; only the static filters are exercised
/// — no view is rendered.
@MainActor
final class NewWorktreeSheetTests: XCTestCase {

    private func issue(_ number: Int, _ title: String) -> Issue {
        Issue(
            number: number, title: title, isOpen: true,
            url: URL(string: "https://example.com/\(number)")!,
            labels: [], worktreeName: "issue-gh-\(number)")
    }

    private func pullRequest(_ number: Int, _ title: String) -> GitHubPullRequest {
        GitHubPullRequest(
            number: number, title: title,
            url: URL(string: "https://example.com/pull/\(number)")!,
            author: nil, isDraft: false, updatedAt: "2026-01-01T00:00:00Z")
    }

    func testFilterIssuesEmptySearchReturnsAll() {
        let issues = [issue(1, "Fix login"), issue(2, "Add export")]
        XCTAssertEqual(NewWorktreeSheet.filterIssues(issues, search: "  ").count, 2)
    }

    func testFilterIssuesMatchesTitleCaseInsensitively() {
        let issues = [issue(1, "Fix login"), issue(2, "Add export")]
        let filtered = NewWorktreeSheet.filterIssues(issues, search: "LOGIN")
        XCTAssertEqual(filtered.map(\.number), [1])
    }

    func testFilterIssuesMatchesNumber() {
        let issues = [issue(11, "Fix login"), issue(2, "Add export")]
        let filtered = NewWorktreeSheet.filterIssues(issues, search: "11")
        XCTAssertEqual(filtered.map(\.number), [11])
    }

    func testFilterPullRequestsMatchesTitleAndNumber() {
        let prs = [pullRequest(7, "Refactor parser"), pullRequest(8, "Bump deps")]
        XCTAssertEqual(NewWorktreeSheet.filterPullRequests(prs, search: "parser").map(\.number), [7])
        XCTAssertEqual(NewWorktreeSheet.filterPullRequests(prs, search: "8").map(\.number), [8])
        XCTAssertEqual(NewWorktreeSheet.filterPullRequests(prs, search: "").count, 2)
    }
}
