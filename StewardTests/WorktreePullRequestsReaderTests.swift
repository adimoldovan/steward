import XCTest
@testable import Steward

/// Unit tests for the pure worktree-PR logic behind the sidebar's `#NNN <title>` line (f-116, f-191)
/// and its merged/closed state badge (f-119): `WorktreePullRequestsReader.parse`'s JSON decode,
/// `listCommand`'s shape, and the `markdownLink` behind the row's "Copy Pull Request Link" (f-256).
/// The process runner and the SwiftUI row aren't exercised here — like the other readers, only the
/// pure logic is unit-tested.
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

    // MARK: - author (f-237)

    /// The author decodes off `gh`'s nested object, so the row can name whoever opened the PR. A null
    /// author (a deleted "ghost" account) decodes to nil rather than dropping the element — the PR line
    /// still shows, just without a name.
    func testParsesAuthorIncludingGhost() {
        let json = """
        [
          {"number": 1, "title": "One", "url": "https://example.com/1",
           "headRefName": "a", "state": "OPEN", "author": {"login": "octocat"}},
          {"number": 2, "title": "Two", "url": "https://example.com/2",
           "headRefName": "b", "state": "OPEN", "author": null}
        ]
        """

        XCTAssertEqual(WorktreePullRequestsReader.parse(json)?.map { $0.author?.login }, ["octocat", nil])
    }

    // MARK: - best tiebreak

    /// One PR on the branch is the common case: it's picked straight through; none yields nil (no PR
    /// line).
    func testBestPicksSinglePullRequest() {
        let pr = WorktreePullRequest(
            number: 1, title: "One", url: URL(string: "https://example.com/1")!,
            headRefName: "a", state: .open)

        XCTAssertEqual(WorktreePullRequestsReader.best([pr]), pr)
        XCTAssertNil(WorktreePullRequestsReader.best([]))
    }

    /// When a reused branch has an open PR older than a later closed one, the open PR wins regardless of
    /// input order — the row must link the live PR, not the newer closed one (the f-119 edge case).
    func testBestPrefersOpenOverNewerClosed() {
        let openOlder = WorktreePullRequest(
            number: 5, title: "Open older", url: URL(string: "https://example.com/5")!,
            headRefName: "reused", state: .open)
        let closedNewer = WorktreePullRequest(
            number: 10, title: "Closed newer", url: URL(string: "https://example.com/10")!,
            headRefName: "reused", state: .closed)

        XCTAssertEqual(WorktreePullRequestsReader.best([closedNewer, openOlder]), openOlder)
        XCTAssertEqual(WorktreePullRequestsReader.best([openOlder, closedNewer]), openOlder)
    }

    /// Two *open* PRs on one head (different bases — GitHub's constraint is one open PR per head+base
    /// pair): the highest number wins, order-independently, so the pick doesn't lean on `gh`'s result
    /// ordering.
    func testBestPrefersHighestNumberAmongOpen() {
        let openOlder = WorktreePullRequest(
            number: 5, title: "Open older", url: URL(string: "https://example.com/5")!,
            headRefName: "reused", state: .open)
        let openNewer = WorktreePullRequest(
            number: 9, title: "Open newer", url: URL(string: "https://example.com/9")!,
            headRefName: "reused", state: .open)

        XCTAssertEqual(WorktreePullRequestsReader.best([openOlder, openNewer]), openNewer)
        XCTAssertEqual(WorktreePullRequestsReader.best([openNewer, openOlder]), openNewer)
    }

    /// With no open PR on a reused branch, the highest number (most recent) wins, order-independently.
    func testBestPrefersHighestNumberAmongNonOpen() {
        let merged = WorktreePullRequest(
            number: 3, title: "Merged", url: URL(string: "https://example.com/3")!,
            headRefName: "reused", state: .merged)
        let closedNewer = WorktreePullRequest(
            number: 8, title: "Closed newer", url: URL(string: "https://example.com/8")!,
            headRefName: "reused", state: .closed)

        XCTAssertEqual(WorktreePullRequestsReader.best([merged, closedNewer]), closedNewer)
        XCTAssertEqual(WorktreePullRequestsReader.best([closedNewer, merged]), closedNewer)
    }

    // MARK: - state badge

    /// Only a non-open PR gets a badge, and the words match what the row renders (f-119).
    func testBadgeLabelPerState() {
        XCTAssertNil(WorktreePullRequestState.open.badgeLabel)
        XCTAssertEqual(WorktreePullRequestState.merged.badgeLabel, "Merged")
        XCTAssertEqual(WorktreePullRequestState.closed.badgeLabel, "Closed")
    }

    // MARK: - command

    /// The list is branch-scoped via `--head` (never a repo-wide window a high-churn repo's PRs fall
    /// out of), spans all states (so a merged/closed PR is badged rather than dropped, f-119), and asks
    /// for the head branch and state it's matched/badged on, plus the title the row shows after the
    /// number (f-191).
    func testListCommandScopeAndFields() {
        let command = WorktreePullRequestsReader.listCommand(gh: "gh", branch: "my-branch")

        XCTAssertTrue(command.contains("gh pr list"))
        XCTAssertTrue(command.contains("--state all"))
        XCTAssertTrue(command.contains("--head 'my-branch'"))
        XCTAssertTrue(command.contains("headRefName"))
        // The `state` JSON field specifically (not just the `--state` flag) — it drives the badge.
        XCTAssertTrue(command.contains("--json \(WorktreePullRequestsReader.jsonFields)"))
        XCTAssertTrue(WorktreePullRequestsReader.jsonFields.contains("state"))
        XCTAssertTrue(WorktreePullRequestsReader.jsonFields.contains("title"))
        XCTAssertTrue(WorktreePullRequestsReader.jsonFields.contains("author"))
        XCTAssertFalse(command.contains("--repo"))
    }

    /// The branch is single-quoted (`sh -c` runs the command), so a name with shell metacharacters
    /// reaches `gh` as one argument and can't break out of the command string.
    func testListCommandQuotesTheBranch() {
        let command = WorktreePullRequestsReader.listCommand(gh: "gh", branch: "a b'; echo x")

        XCTAssertTrue(command.contains("--head 'a b'\\''; echo x'"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the command — it replaces the `gh`
    /// prefix rather than being appended — so the workspace's aliased CLI runs.
    func testListCommandUsesTheGivenGhOverride() {
        let command = WorktreePullRequestsReader.listCommand(gh: "ghe", branch: "b")

        XCTAssertTrue(command.hasPrefix("ghe pr list"))
        XCTAssertFalse(command.contains("gh pr list"))
    }

    // MARK: - classify (failed vs absent vs found — f-227)

    private func classify(status: Int32, _ stdout: String) -> WorktreePullRequestsReader.ReadResult {
        WorktreePullRequestsReader.classify(status: status, stdout: Data(stdout.utf8))
    }

    /// A non-zero exit is a failure, not "no PR" — the freshness guard must retry it, not cache it.
    func testClassifyNonZeroStatusIsFailed() {
        XCTAssertEqual(classify(status: 1, "[]"), .failed)
    }

    /// Status 0 with an empty array is a definitive "no PR" — clear the row.
    func testClassifyEmptyArrayIsAbsent() {
        XCTAssertEqual(classify(status: 0, "[]"), .absent)
    }

    /// Status 0 whose output decodes as neither raw JSON nor a bracket-slice is a failure, not absent —
    /// this is the regression the fix closed (garbage no longer masquerades as "no PR").
    func testClassifyUnparseableIsFailed() {
        XCTAssertEqual(classify(status: 0, "not json at all"), .failed)
    }

    /// Status 0 with a real PR array is `.found` carrying the branch's best PR.
    func testClassifyFoundReturnsBestPullRequest() {
        let json = """
        [{"number": 7, "title": "T", "url": "https://x/7", "headRefName": "b", "state": "OPEN"}]
        """
        XCTAssertEqual(classify(status: 0, json), .found(WorktreePullRequest(
            number: 7, title: "T", url: URL(string: "https://x/7")!, headRefName: "b", state: .open)))
    }

    /// The row's "Copy Pull Request Link" (f-256) writes `[repo#number](url)`, with the repo name off the
    /// PR URL's `…/owner/repo/pull/<number>` tail — a fork's PR therefore names the upstream repo the
    /// PR lives in, which is what a pasted reference should point at.
    func testMarkdownLinkNamesRepoAndNumber() {
        let pr = WorktreePullRequest(
            number: 2, title: "T", url: URL(string: "https://github.com/adimoldovan/steward/pull/2")!,
            headRefName: "b", state: .open)

        XCTAssertEqual(
            pr.markdownLink, "[steward#2](https://github.com/adimoldovan/steward/pull/2)")
    }
}
