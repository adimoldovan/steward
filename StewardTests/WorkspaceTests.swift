import XCTest
@testable import Steward

/// Unit tests for `Workspace`'s pure computed accessors — the nil-collapsing defaults that the rest
/// of the app reads instead of re-spelling `?? true` / `?? []`.
final class WorkspaceTests: XCTestCase {
    /// The GitHub pane toggles (#94) default to *on* when absent (nil), and otherwise reflect the stored
    /// value. `showsIssues`/`showsPullRequests` are what gate the panes, so this pins the default that a
    /// hand-written/older config relies on (no `issuesEnabled`/`pullRequestsEnabled` key → pane shown).
    func testGitHubPaneTogglesDefaultToOnWhenAbsent() {
        let untouched = Workspace(id: "a", name: "Alpha", path: "~/a")
        XCTAssertNil(untouched.issuesEnabled)
        XCTAssertNil(untouched.pullRequestsEnabled)
        XCTAssertTrue(untouched.showsIssues)
        XCTAssertTrue(untouched.showsPullRequests)

        let off = Workspace(
            id: "b", name: "Bravo", path: "~/b",
            issuesEnabled: false, pullRequestsEnabled: false)
        XCTAssertFalse(off.showsIssues)
        XCTAssertFalse(off.showsPullRequests)

        let mixed = Workspace(
            id: "c", name: "Charlie", path: "~/c",
            issuesEnabled: false, pullRequestsEnabled: true)
        XCTAssertFalse(mixed.showsIssues)
        XCTAssertTrue(mixed.showsPullRequests)
    }
}
