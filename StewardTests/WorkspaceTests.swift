import XCTest
@testable import Steward

/// Unit tests for `Workspace`'s pure computed accessors — the nil-collapsing defaults that the rest
/// of the app reads instead of re-spelling `?? true` / `?? []`.
final class WorkspaceTests: XCTestCase {
    /// The issues toggle (#94) defaults to *on* when absent (nil), and otherwise reflects the stored
    /// value. `showsIssues` is what gates the issues pane, so this pins the default a hand-written/older
    /// config (no `issuesEnabled` key) relies on.
    func testIssuesToggleDefaultsToOnWhenAbsent() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.issuesEnabled)
        XCTAssertTrue(untouched.showsIssues)

        let off = Workspace(id: "b", name: "Bravo", path: "~/b", issuesEnabled: false)
        XCTAssertFalse(off.showsIssues)
    }

    /// The PR filter (#99) defaults to `.mine` when absent, reflects a stored filter when set, and — for
    /// configs written before the filter existed — falls back to the legacy `pullRequestsEnabled` bool
    /// (`false` → none, else → mine). `showsPullRequests` tracks it: on unless the filter is none.
    func testPullRequestsFilterResolutionAndLegacyFallback() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.pullRequestsFilter)
        XCTAssertNil(untouched.pullRequestsEnabled)
        XCTAssertEqual(untouched.resolvedPullRequestsFilter, .mine)
        XCTAssertTrue(untouched.showsPullRequests)

        // A stored filter wins outright.
        let all = Workspace(id: "b", name: "Bravo", path: "~/b", pullRequestsFilter: .all)
        XCTAssertEqual(all.resolvedPullRequestsFilter, .all)
        XCTAssertTrue(all.showsPullRequests)

        let none = Workspace(id: "c", name: "Charlie", path: "~/c", pullRequestsFilter: .noPullRequests)
        XCTAssertEqual(none.resolvedPullRequestsFilter, .noPullRequests)
        XCTAssertFalse(none.showsPullRequests)

        // Legacy configs (no `pullRequestsFilter` key) map the old on/off bool onto the filter.
        let legacyOff = Workspace(id: "d", name: "Delta", path: "~/d", pullRequestsEnabled: false)
        XCTAssertEqual(legacyOff.resolvedPullRequestsFilter, .noPullRequests)
        XCTAssertFalse(legacyOff.showsPullRequests)

        let legacyOn = Workspace(id: "e", name: "Echo", path: "~/e", pullRequestsEnabled: true)
        XCTAssertEqual(legacyOn.resolvedPullRequestsFilter, .mine)
        XCTAssertTrue(legacyOn.showsPullRequests)

        // When both keys are present the new filter takes precedence over the stale legacy bool.
        let bothSet = Workspace(
            id: "f", name: "Foxtrot", path: "~/f",
            pullRequestsEnabled: true, pullRequestsFilter: .noPullRequests)
        XCTAssertEqual(bothSet.resolvedPullRequestsFilter, .noPullRequests)
        XCTAssertFalse(bothSet.showsPullRequests)
    }

    /// The issue source (#95) defaults to GitHub when absent (nil), and otherwise reflects the stored
    /// value — the default a hand-written/older config (no `issueSource` key) relies on.
    func testIssueSourceDefaultsToGitHubWhenAbsent() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.issueSource)
        XCTAssertEqual(untouched.resolvedIssueSource, .github)

        let fizzy = Workspace(id: "b", name: "Bravo", path: "~/b", issueSource: .fizzy)
        XCTAssertEqual(fizzy.resolvedIssueSource, .fizzy)
    }

    /// `fizzyBoard` trims surrounding whitespace and collapses a blank/absent value to nil, so the Fizzy
    /// pane's "configure a board" prompt keys off a single accessor rather than re-checking empty/nil.
    func testFizzyBoardTrimsAndCollapsesBlank() {
        XCTAssertNil(Workspace(id: "a", name: "Alpha", path: "~/a").fizzyBoard)
        XCTAssertNil(Workspace(id: "b", name: "Bravo", path: "~/b", fizzyBoardID: "   ").fizzyBoard)
        XCTAssertEqual(
            Workspace(id: "c", name: "Charlie", path: "~/c", fizzyBoardID: "  board-1 ").fizzyBoard,
            "board-1")
    }
}
