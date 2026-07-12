import XCTest
@testable import Steward

/// Unit tests for the pull-requests pane header count formatter (f-184): it collapses to "100+" at the
/// reader's per-query `--limit` ceiling, where an exact figure would read as precise when the list is
/// actually truncated.
@MainActor
final class GitHubPullRequestsCountLabelTests: XCTestCase {
    func testBelowLimitShowsExactCount() {
        XCTAssertEqual(GitHubPullRequestsView.countLabel(0), "0")
        XCTAssertEqual(GitHubPullRequestsView.countLabel(1), "1")
        XCTAssertEqual(GitHubPullRequestsView.countLabel(99), "99")
    }

    func testAtOrAboveLimitCollapsesToPlus() {
        let limit = GitHubPullRequestsReader.listLimit
        XCTAssertEqual(GitHubPullRequestsView.countLabel(limit), "\(limit)+")
        // A union of the two per-query fetches can exceed the single-query limit, but it's still a
        // truncated view of the repo, so it stays "100+" rather than an exact-looking larger figure.
        XCTAssertEqual(GitHubPullRequestsView.countLabel(limit + 37), "\(limit)+")
    }
}
