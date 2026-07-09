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

    // MARK: - Refresh-button name suggestion (f-121)

    /// The refresh suggestion never hands back a name that's already taken or the one currently shown —
    /// the load-bearing behavior behind "suggest another name" (across many draws from the full pool).
    func testNextSuggestedNameAvoidsUsedAndCurrent() {
        let used: Set<String> = ["aurora", "cobalt", "zephyr"]
        for _ in 0..<200 {
            let name = NewWorktreeSheet.nextSuggestedName(excluding: used, current: "coral")
            XCTAssertFalse(used.contains(name))
            XCTAssertNotEqual(name, "coral")
        }
    }

    /// The current name is trimmed before it's excluded, so surrounding whitespace can't sneak the same
    /// word back into the suggestion. Every pooled name but "zephyr" is taken, so if trimming failed the
    /// only free pick would be "zephyr" itself — instead it's excluded and the generator falls back to a
    /// suffixed name, deterministically proving the trim.
    func testNextSuggestedNameTrimsCurrentBeforeExcluding() {
        let used = Set(WorktreeNameGenerator.names.filter { $0 != "zephyr" })
        let name = NewWorktreeSheet.nextSuggestedName(excluding: used, current: "  zephyr  ")
        XCTAssertNotEqual(name, "zephyr")
    }

    /// A blank current name adds nothing to the exclusion set — the suggestion is just a normal
    /// unused pick.
    func testNextSuggestedNameWithBlankCurrentReturnsUnusedName() {
        let used = Set(WorktreeNameGenerator.names.dropLast())
        let name = NewWorktreeSheet.nextSuggestedName(excluding: used, current: "   ")
        XCTAssertEqual(name, WorktreeNameGenerator.names.last)
    }
}
