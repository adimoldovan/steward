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
