import XCTest
@testable import Steward

/// Unit tests for the pure worktree-PR logic behind the sidebar's `#NNN <title>` line (f-116, f-191)
/// and its merged/closed state badge (f-119): `WorktreePullRequestsReader.parse`'s JSON decode and
/// `listCommand`'s shape. The process runner and the SwiftUI row aren't exercised here — like the
/// other readers, only the pure logic is unit-tested.
final class WorktreePullRequestsReaderTests: XCTestCase {
    /// A typical `gh pr list --json number,title,url,headRefName,state` array decodes into PRs with their
    /// fields: the head branch each is matched on, the state that drives the row's badge, and the title
    /// shown after the number (f-191).
    func testParsesPullRequestList() {
        let json = """
        [
          {"number": 116, "title": "Add PR to worktrees",
           "url": "https://github.com/adimoldovan/steward/pull/116",
           "headRefName": "add-pr-to-worktrees", "state": "OPEN"},
          {"number": 99, "title": "Filter PRs",
           "url": "https://github.com/adimoldovan/steward/pull/99",
           "headRefName": "pr-filter", "state": "OPEN"}
        ]
        """

        let prs = WorktreePullRequestsReader.parse(json)

        XCTAssertEqual(prs?.count, 2)
        XCTAssertEqual(prs?.first?.number, 116)
        XCTAssertEqual(prs?.first?.title, "Add PR to worktrees")
        XCTAssertEqual(prs?.first?.headRefName, "add-pr-to-worktrees")
        XCTAssertEqual(prs?.first?.state, .open)
        XCTAssertEqual(
            prs?.first?.url, URL(string: "https://github.com/adimoldovan/steward/pull/116"))
    }

    /// The three `gh` states map to the enum cases the badge keys off (f-119): a merged PR is kept
    /// (badged), not dropped as it was under `--state open`.
    func testParsesEachState() {
        let json = """
        [
          {"number": 1, "title": "One", "url": "https://example.com/1",
           "headRefName": "a", "state": "OPEN"},
          {"number": 2, "title": "Two", "url": "https://example.com/2",
           "headRefName": "b", "state": "MERGED"},
          {"number": 3, "title": "Three", "url": "https://example.com/3",
           "headRefName": "c", "state": "CLOSED"}
        ]
        """

        XCTAssertEqual(WorktreePullRequestsReader.parse(json)?.map(\.state), [.open, .merged, .closed])
    }

    /// An unrecognised state drops just that element (the enum decode throws, caught per-element by
    /// `Lenient`), so a `gh` that grows a new state can't take the whole list down with it.
    func testUnknownStateElementIsSkipped() {
        let json = """
        [
          {"number": 1, "title": "One", "url": "https://example.com/1",
           "headRefName": "a", "state": "OPEN"},
          {"number": 2, "title": "Two", "url": "https://example.com/2",
           "headRefName": "b", "state": "QUEUED"}
        ]
        """

        XCTAssertEqual(WorktreePullRequestsReader.parse(json)?.map(\.number), [1])
    }

    /// An empty array is a valid result (the repo has no PRs) — decoded as `[]`, not `nil`, so the
    /// reader folds it to an empty map rather than falling back to the bracket-slice.
    func testEmptyArrayDecodesToEmpty() {
        XCTAssertEqual(WorktreePullRequestsReader.parse("[]"), [])
    }

    /// One malformed element (here a bad `url`) is dropped, not fatal: the rest still decode so a good
    /// PR keeps matching its worktree.
    func testOneBadElementIsSkipped() {
        let json = """
        [
          {"number": 1, "title": "One", "url": "https://example.com/1",
           "headRefName": "a", "state": "OPEN"},
          {"number": 2, "title": "Two", "url": "", "headRefName": "b", "state": "OPEN"},
          {"number": 3, "title": "Three", "url": "https://example.com/3",
           "headRefName": "c", "state": "OPEN"}
        ]
        """

        XCTAssertEqual(WorktreePullRequestsReader.parse(json)?.map(\.number), [1, 3])
    }

    /// A missing required key drops just that element, mirroring the pane parsers' per-element leniency.
    /// Covers f-191's `title`, which is decoded as required like every other field — `gh` errors out on an
    /// unknown `--json` field and the API types `title` non-null, so an element short a key is a malformed
    /// element, not a case to design around.
    func testElementMissingRequiredKeyIsSkipped() {
        let json = """
        [
          {"title": "No number", "url": "https://example.com/x",
           "headRefName": "no-number", "state": "OPEN"},
          {"number": 4, "url": "https://example.com/4", "headRefName": "no-title", "state": "OPEN"},
          {"number": 7, "title": "Ok", "url": "https://example.com/7",
           "headRefName": "ok", "state": "OPEN"}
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

    // MARK: - mapByHead tiebreak

    /// One PR per branch is the common case: it maps straight through, keyed by head branch.
    func testMapByHeadKeysOnHeadBranch() {
        let prs = WorktreePullRequestsReader.parse("""
        [
          {"number": 1, "title": "One", "url": "https://example.com/1",
           "headRefName": "a", "state": "OPEN"},
          {"number": 2, "title": "Two", "url": "https://example.com/2",
           "headRefName": "b", "state": "MERGED"}
        ]
        """)!

        let map = WorktreePullRequestsReader.mapByHead(prs)

        XCTAssertEqual(map["a"]?.number, 1)
        XCTAssertEqual(map["b"]?.number, 2)
    }

    /// When a reused branch has an open PR older than a later closed one, the open PR wins regardless of
    /// input order — the row must link the live PR, not the newer closed one (the f-119 edge case).
    func testMapByHeadPrefersOpenOverNewerClosed() {
        let openOlder = WorktreePullRequest(
            number: 5, title: "Open older", url: URL(string: "https://example.com/5")!,
            headRefName: "reused", state: .open)
        let closedNewer = WorktreePullRequest(
            number: 10, title: "Closed newer", url: URL(string: "https://example.com/10")!,
            headRefName: "reused", state: .closed)

        XCTAssertEqual(WorktreePullRequestsReader.mapByHead([closedNewer, openOlder])["reused"], openOlder)
        XCTAssertEqual(WorktreePullRequestsReader.mapByHead([openOlder, closedNewer])["reused"], openOlder)
    }

    /// With no open PR on a reused branch, the highest number (most recent) wins, order-independently.
    func testMapByHeadPrefersHighestNumberAmongNonOpen() {
        let merged = WorktreePullRequest(
            number: 3, title: "Merged", url: URL(string: "https://example.com/3")!,
            headRefName: "reused", state: .merged)
        let closedNewer = WorktreePullRequest(
            number: 8, title: "Closed newer", url: URL(string: "https://example.com/8")!,
            headRefName: "reused", state: .closed)

        XCTAssertEqual(WorktreePullRequestsReader.mapByHead([merged, closedNewer])["reused"], closedNewer)
        XCTAssertEqual(WorktreePullRequestsReader.mapByHead([closedNewer, merged])["reused"], closedNewer)
    }

    // MARK: - state badge

    /// Only a non-open PR gets a badge, and the words match what the row renders (f-119).
    func testBadgeLabelPerState() {
        XCTAssertNil(WorktreePullRequestState.open.badgeLabel)
        XCTAssertEqual(WorktreePullRequestState.merged.badgeLabel, "Merged")
        XCTAssertEqual(WorktreePullRequestState.closed.badgeLabel, "Closed")
    }

    // MARK: - command

    /// The list is repo-scoped (`gh pr list`, no `--repo`), spans all states (so a merged/closed PR is
    /// badged rather than dropped, f-119), and asks for the head branch and state it's matched/badged on,
    /// plus the title the row shows after the number (f-191).
    func testListCommandScopeAndFields() {
        let command = WorktreePullRequestsReader.listCommand(gh: "gh")

        XCTAssertTrue(command.contains("gh pr list"))
        XCTAssertTrue(command.contains("--state all"))
        XCTAssertTrue(command.contains("headRefName"))
        // The `state` JSON field specifically (not just the `--state` flag) — it drives the badge.
        XCTAssertTrue(command.contains("--json \(WorktreePullRequestsReader.jsonFields)"))
        XCTAssertTrue(WorktreePullRequestsReader.jsonFields.contains("state"))
        XCTAssertTrue(WorktreePullRequestsReader.jsonFields.contains("title"))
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
