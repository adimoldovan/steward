import XCTest
@testable import Steward

/// Unit tests for the pure worktree-PR logic behind the sidebar's `PR #NNN` line (f-116):
/// `WorktreePullRequestsReader.parse`'s JSON decode and `listCommand`'s shape. The process runner and
/// the SwiftUI row aren't exercised here — like the other readers, only the pure logic is unit-tested.
final class WorktreePullRequestsReaderTests: XCTestCase {
    /// A typical `gh pr list --json number,url,headRefName` array decodes into PRs with their fields,
    /// including the head branch each is matched on.
    func testParsesPullRequestList() {
        let json = """
        [
          {"number": 116, "url": "https://github.com/adimoldovan/steward/pull/116",
           "headRefName": "add-pr-to-worktrees"},
          {"number": 99, "url": "https://github.com/adimoldovan/steward/pull/99",
           "headRefName": "pr-filter"}
        ]
        """

        let prs = WorktreePullRequestsReader.parse(json)

        XCTAssertEqual(prs?.count, 2)
        XCTAssertEqual(prs?.first?.number, 116)
        XCTAssertEqual(prs?.first?.headRefName, "add-pr-to-worktrees")
        XCTAssertEqual(
            prs?.first?.url, URL(string: "https://github.com/adimoldovan/steward/pull/116"))
    }

    /// An empty array is a valid result (the repo has no open PRs) — decoded as `[]`, not `nil`, so the
    /// reader folds it to an empty map rather than falling back to the bracket-slice.
    func testEmptyArrayDecodesToEmpty() {
        XCTAssertEqual(WorktreePullRequestsReader.parse("[]"), [])
    }

    /// One malformed element (here a bad `url`) is dropped, not fatal: the rest still decode so a good
    /// PR keeps matching its worktree.
    func testOneBadElementIsSkipped() {
        let json = """
        [
          {"number": 1, "url": "https://example.com/1", "headRefName": "a"},
          {"number": 2, "url": "", "headRefName": "b"},
          {"number": 3, "url": "https://example.com/3", "headRefName": "c"}
        ]
        """

        XCTAssertEqual(WorktreePullRequestsReader.parse(json)?.map(\.number), [1, 3])
    }

    /// A missing required key drops just that element, mirroring the pane parsers' per-element leniency.
    func testElementMissingRequiredKeyIsSkipped() {
        let json = """
        [
          {"url": "https://example.com/x", "headRefName": "no-number"},
          {"number": 7, "url": "https://example.com/7", "headRefName": "ok"}
        ]
        """

        XCTAssertEqual(WorktreePullRequestsReader.parse(json)?.map(\.number), [7])
    }

    /// Malformed / non-JSON output returns `nil` so the reader tries the bracket-slice fallback before
    /// giving up, rather than silently treating chatter as an empty list.
    func testMalformedReturnsNil() {
        XCTAssertNil(WorktreePullRequestsReader.parse("not json"))
        XCTAssertNil(WorktreePullRequestsReader.parse(""))
    }

    // MARK: - command

    /// The list is repo-scoped (`gh pr list`, no `--repo`), open-only (the "have a PR open" case), and
    /// asks for the head branch it's matched on.
    func testListCommandScopeAndFields() {
        let command = WorktreePullRequestsReader.listCommand(gh: "gh")

        XCTAssertTrue(command.contains("gh pr list"))
        XCTAssertTrue(command.contains("--state open"))
        XCTAssertTrue(command.contains("headRefName"))
        XCTAssertFalse(command.contains("--repo"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the command — it replaces the `gh`
    /// prefix rather than being appended — so the workspace's aliased CLI runs.
    func testListCommandUsesTheGivenGhOverride() {
        let command = WorktreePullRequestsReader.listCommand(gh: "ghe")

        XCTAssertTrue(command.hasPrefix("ghe pr list"))
        XCTAssertFalse(command.contains("gh pr list"))
    }
}
