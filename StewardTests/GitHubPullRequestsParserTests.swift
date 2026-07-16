import XCTest
@testable import Steward

/// Unit tests for the pure GitHub-pull-requests logic behind the PRs pane (#76):
/// `GitHubPullRequestsParser`'s JSON decode and `GitHubPullRequestsReader.merge`'s union/dedup/tag.
/// The process runner and the SwiftUI view aren't exercised here — like the other readers, only the
/// pure parsing and merge logic are unit-tested.
final class GitHubPullRequestsParserTests: XCTestCase {
    /// A typical `gh pr list --json …` array decodes into PRs with their fields; `reviewRequested`
    /// isn't in `gh`'s JSON and defaults to `false` until the reader sets it.
    func testParsesPullRequestList() {
        let json = """
        [
          {"number": 76, "title": "Add Github PRs list", "url": "https://github.com/adimoldovan/steward/pull/76",
           "author": {"login": "adimoldovan"}, "isDraft": false, "updatedAt": "2026-07-01T16:11:01Z"},
          {"number": 70, "title": "Draft work", "url": "https://github.com/adimoldovan/steward/pull/70",
           "author": {"login": "someone"}, "isDraft": true, "updatedAt": "2026-06-30T09:00:00Z"}
        ]
        """

        let prs = GitHubPullRequestsParser.parse(json)

        XCTAssertEqual(prs?.count, 2)
        XCTAssertEqual(prs?.first?.number, 76)
        XCTAssertEqual(prs?.first?.title, "Add Github PRs list")
        XCTAssertEqual(prs?.first?.author?.login, "adimoldovan")
        XCTAssertEqual(prs?.first?.isDraft, false)
        XCTAssertEqual(prs?.first?.reviewRequested, false)
        XCTAssertEqual(prs?.last?.isDraft, true)
    }

    /// An empty array is a valid result (I'm involved in no open PR) — decoded as `[]`, not `nil`, so
    /// the pane can tell "none" apart from a failed read.
    func testEmptyArrayDecodesToEmpty() {
        XCTAssertEqual(GitHubPullRequestsParser.parse("[]"), [])
    }

    /// A null author (a ghost/deleted user) decodes to `nil` rather than failing the whole parse.
    func testNullAuthorDecodesToNil() {
        let json = """
        [{"number": 1, "title": "t", "url": "https://example.com/1", "author": null,
          "isDraft": false, "updatedAt": "2026-01-01T00:00:00Z"}]
        """
        let prs = GitHubPullRequestsParser.parse(json)

        XCTAssertEqual(prs?.count, 1)
        XCTAssertNil(prs?.first?.author)
    }

    /// One malformed element (here a bad `url`) is dropped, not fatal: the rest of the list still
    /// decodes so the pane keeps every good PR instead of collapsing to "Unavailable" (#f-90).
    func testOneBadElementIsSkipped() {
        let json = """
        [
          {"number": 1, "title": "good", "url": "https://example.com/1",
           "author": {"login": "me"}, "isDraft": false, "updatedAt": "2026-01-01T00:00:00Z"},
          {"number": 2, "title": "bad url", "url": "",
           "author": {"login": "me"}, "isDraft": false, "updatedAt": "2026-01-01T00:00:00Z"},
          {"number": 3, "title": "also good", "url": "https://example.com/3",
           "author": {"login": "me"}, "isDraft": false, "updatedAt": "2026-01-01T00:00:00Z"}
        ]
        """

        let prs = GitHubPullRequestsParser.parse(json)

        XCTAssertEqual(prs?.map(\.number), [1, 3])
    }

    /// A missing required key drops just that element, mirroring `FizzyCardsParser`'s per-card leniency.
    func testElementMissingRequiredKeyIsSkipped() {
        let json = """
        [
          {"title": "no number", "url": "https://example.com/x",
           "author": {"login": "me"}, "isDraft": false, "updatedAt": "2026-01-01T00:00:00Z"},
          {"number": 7, "title": "ok", "url": "https://example.com/7",
           "author": {"login": "me"}, "isDraft": false, "updatedAt": "2026-01-01T00:00:00Z"}
        ]
        """

        XCTAssertEqual(GitHubPullRequestsParser.parse(json)?.map(\.number), [7])
    }

    /// Malformed / non-JSON output returns `nil` so the caller shows a parse-error state rather than
    /// silently rendering an empty list.
    func testMalformedReturnsNil() {
        XCTAssertNil(GitHubPullRequestsParser.parse("not json"))
        XCTAssertNil(GitHubPullRequestsParser.parse(""))
    }

    // MARK: - merge

    private func pr(_ number: Int, updated: String, url: String? = nil) -> GitHubPullRequest {
        let json = """
        {"number": \(number), "title": "PR \(number)", "url": "\(url ?? "https://example.com/\(number)")",
         "author": {"login": "me"}, "isDraft": false, "updatedAt": "\(updated)"}
        """
        return GitHubPullRequestsParser.parse("[\(json)]")!.first!
    }

    /// A PR in only the review-requested query still appears, tagged `reviewRequested`. This is the
    /// category `involves:@me` misses, so it must come from the second query.
    func testMergeIncludesReviewOnlyPR() {
        let merged = GitHubPullRequestsReader.merge(
            primary: [],
            reviewRequested: [pr(5, updated: "2026-01-01T00:00:00Z")]
        )

        XCTAssertEqual(merged.map(\.number), [5])
        XCTAssertEqual(merged.first?.reviewRequested, true)
    }

    /// A PR matching both queries appears once, tagged `reviewRequested`.
    func testMergeDedupsPRInBothQueries() {
        let url = "https://example.com/9"
        let merged = GitHubPullRequestsReader.merge(
            primary: [pr(9, updated: "2026-01-01T00:00:00Z", url: url)],
            reviewRequested: [pr(9, updated: "2026-01-01T00:00:00Z", url: url)]
        )

        XCTAssertEqual(merged.count, 1)
        XCTAssertEqual(merged.first?.reviewRequested, true)
    }

    /// An involved-only PR isn't tagged `reviewRequested`.
    func testMergeLeavesInvolvedOnlyPRUntagged() {
        let merged = GitHubPullRequestsReader.merge(
            primary: [pr(3, updated: "2026-01-01T00:00:00Z")],
            reviewRequested: []
        )

        XCTAssertEqual(merged.map(\.number), [3])
        XCTAssertEqual(merged.first?.reviewRequested, false)
    }

    /// The union is ordered newest-updated first, across both inputs.
    func testMergeSortsNewestUpdatedFirst() {
        let merged = GitHubPullRequestsReader.merge(
            primary: [
                pr(1, updated: "2026-01-01T00:00:00Z"),
                pr(2, updated: "2026-03-01T00:00:00Z"),
            ],
            reviewRequested: [pr(3, updated: "2026-02-01T00:00:00Z")]
        )

        XCTAssertEqual(merged.map(\.number), [2, 3, 1])
    }

    /// PRs sharing an `updatedAt` (timestamps are second-resolution, so batch edits collide) get a
    /// stable order via the `number` tiebreak — otherwise the list would reshuffle between refreshes.
    func testMergeBreaksEqualTimestampTiesDeterministically() {
        let same = "2026-01-01T00:00:00Z"
        let merged = GitHubPullRequestsReader.merge(
            primary: [pr(1, updated: same), pr(3, updated: same), pr(2, updated: same)],
            reviewRequested: []
        )

        XCTAssertEqual(merged.map(\.number), [3, 2, 1], "equal timestamps sort by descending number")
    }

    // MARK: - commands

    /// The searches are repo-scoped (`gh pr list`, no `--repo`) and cover the issue's four categories:
    /// `involves:@me` for created/assigned/mentioned/commented, `review-requested:@me` for asked-to-review.
    func testCommandsScopeAndCoverTheCategories() {
        XCTAssertTrue(GitHubPullRequestsReader.involvedCommand(gh: "gh").contains("gh pr list"))
        XCTAssertTrue(GitHubPullRequestsReader.involvedCommand(gh: "gh").contains("--state open"))
        XCTAssertTrue(GitHubPullRequestsReader.involvedCommand(gh: "gh").contains("involves:@me"))
        XCTAssertTrue(GitHubPullRequestsReader.reviewRequestedCommand(gh: "gh").contains("review-requested:@me"))
    }

    /// The `.all` command (#99) lists the repo's open PRs unfiltered: same repo-scoped `gh pr list` as
    /// the involved query, but *without* the `involves:@me` search that would scope it to me.
    func testAllCommandIsUnfilteredOpenList() {
        XCTAssertTrue(GitHubPullRequestsReader.allCommand(gh: "gh").contains("gh pr list"))
        XCTAssertTrue(GitHubPullRequestsReader.allCommand(gh: "gh").contains("--state open"))
        XCTAssertFalse(GitHubPullRequestsReader.allCommand(gh: "gh").contains("--search"))
        XCTAssertFalse(GitHubPullRequestsReader.allCommand(gh: "gh").contains("involves:@me"))
    }

    /// `primaryCommand(for:gh:)` selects the query per filter (#99): the unfiltered whole-repo list for
    /// `.all`, the involvement-scoped one for `.mine`, and — defensively, since it never reaches `read` —
    /// the involved query for `.noPullRequests`.
    func testPrimaryCommandSelectionPerFilter() {
        XCTAssertEqual(
            GitHubPullRequestsReader.primaryCommand(for: .all, gh: "gh"),
            GitHubPullRequestsReader.allCommand(gh: "gh"))
        XCTAssertEqual(
            GitHubPullRequestsReader.primaryCommand(for: .mine, gh: "gh"),
            GitHubPullRequestsReader.involvedCommand(gh: "gh"))
        XCTAssertEqual(
            GitHubPullRequestsReader.primaryCommand(for: .noPullRequests, gh: "gh"),
            GitHubPullRequestsReader.involvedCommand(gh: "gh"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads every query — it replaces the `gh`
    /// prefix rather than being appended — so the workspace's aliased CLI, not the default `gh`, runs.
    func testCommandsUseTheGivenGhOverride() {
        XCTAssertTrue(GitHubPullRequestsReader.involvedCommand(gh: "ghe").hasPrefix("ghe pr list"))
        XCTAssertTrue(GitHubPullRequestsReader.allCommand(gh: "ghe").hasPrefix("ghe pr list"))
        XCTAssertTrue(GitHubPullRequestsReader.reviewRequestedCommand(gh: "ghe").hasPrefix("ghe pr list"))
        XCTAssertFalse(GitHubPullRequestsReader.allCommand(gh: "ghe").contains("gh pr list"))
    }

    // MARK: - search command (f-196)

    /// The New Worktree sheet's search (f-196) lists open PRs across all authors matching the query — the
    /// repo-scoped `gh pr list` with the user's text handed to `--search` (which matches number/title/body),
    /// and no `@me` scoping, so it isn't limited to my involvement.
    func testSearchCommandIsUnscopedOpenSearch() {
        let command = GitHubPullRequestsReader.searchCommand(query: "login bug", gh: "gh")
        XCTAssertTrue(command.contains("gh pr list"))
        XCTAssertTrue(command.contains("--state open"))
        XCTAssertTrue(command.contains("--search"))
        XCTAssertTrue(command.contains("login bug"))
        XCTAssertFalse(command.contains("@me"))
        XCTAssertTrue(GitHubPullRequestsReader.searchCommand(query: "x", gh: "ghe").hasPrefix("ghe pr list"))
    }

    /// The query is single-quoted, so shell metacharacters the user types (quotes, `$(…)`, `;`) reach `gh`
    /// verbatim as one argument and can't break out of the command string (`sh -c` runs it).
    func testSearchCommandQuotesTheQuery() {
        // A double quote and `;` have no special meaning inside single quotes, so the whole query is one
        // single-quoted word after --search — asserted as a literal so a regression in the quoting rule fails.
        let command = GitHubPullRequestsReader.searchCommand(query: "a\"; echo hi", gh: "gh")
        XCTAssertTrue(command.contains("--search 'a\"; echo hi'"))

        // An embedded single quote must be closed, escaped, and reopened (`'\''`) — the POSIX idiom — so it
        // can't terminate the quoting early. `it's` → `'it'\''s'`.
        let withApostrophe = GitHubPullRequestsReader.searchCommand(query: "it's", gh: "gh")
        XCTAssertTrue(withApostrophe.contains("--search 'it'\\''s'"))
    }
}
