import XCTest
@testable import Steward

/// Unit tests for the pure worktree-CI logic behind the sidebar's PR CI dot (f-118) and its unified
/// state poll (f-119): `WorktreeCIStatus.reduce`'s GitHub-Actions filtering and failure→running→passed
/// precedence, `WorktreeCIStatusReader.parse`'s decode of a `gh pr view --json` object into a
/// `PullRequestChecks` (and its `ciStatus`/`pullRequest` derivation), `viewCommand`'s shape, and
/// `WorktreeCIStatusDetector.buildItems`' open-PR scoping. The process runner and the SwiftUI dot aren't
/// exercised here — like the other readers, only the pure logic is unit-tested.
final class WorktreeCIStatusReaderTests: XCTestCase {
    // MARK: - reduce precedence

    /// All GitHub Actions checks completed successfully → passed (green).
    func testReducePassedWhenAllSucceed() {
        let checks = [
            check(status: "COMPLETED", conclusion: "SUCCESS"),
            check(status: "COMPLETED", conclusion: "SUCCESS"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .passed)
    }

    /// A check still queued/in-progress (and none failed) → running (yellow).
    func testReduceRunningWhenAnyInProgress() {
        let checks = [
            check(status: "COMPLETED", conclusion: "SUCCESS"),
            check(status: "IN_PROGRESS", conclusion: nil),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .running)
    }

    /// A completed failing check → failed (red).
    func testReduceFailedWhenAnyFails() {
        let checks = [
            check(status: "COMPLETED", conclusion: "SUCCESS"),
            check(status: "COMPLETED", conclusion: "FAILURE"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .failed)
    }

    /// The f-118 decision: failure wins over a still-running check — a problem is surfaced immediately,
    /// not after the slow jobs settle.
    func testReduceFailedWinsOverRunning() {
        let checks = [
            check(status: "IN_PROGRESS", conclusion: nil),
            check(status: "COMPLETED", conclusion: "FAILURE"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .failed)
    }

    /// Cancelled/timed-out/stale count as failures (not a clean pass); neutral/skipped do not.
    func testReduceFailureConclusions() {
        for conclusion in ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED", "STALE"] {
            XCTAssertEqual(
                WorktreeCIStatus.reduce([check(status: "COMPLETED", conclusion: conclusion)]), .failed,
                "\(conclusion) should read as failed")
        }
        for conclusion in ["SUCCESS", "NEUTRAL", "SKIPPED"] {
            XCTAssertEqual(
                WorktreeCIStatus.reduce([check(status: "COMPLETED", conclusion: conclusion)]), .passed,
                "\(conclusion) should read as passed")
        }
    }

    // MARK: - GitHub Actions filtering

    /// A legacy `StatusContext` (Travis and the like) is not a GitHub Actions check, so it's ignored —
    /// with only a status context present, there's no dot.
    func testReduceIgnoresStatusContext() {
        let statusContext = CIStatusCheck(
            typename: "StatusContext", status: nil, conclusion: nil, workflowName: nil)
        XCTAssertNil(WorktreeCIStatus.reduce([statusContext]))
    }

    /// A `CheckRun` from a non-Actions GitHub App has no workflow name, so it's excluded from the dot.
    func testReduceIgnoresCheckRunWithoutWorkflowName() {
        let otherApp = CIStatusCheck(
            typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", workflowName: "")
        XCTAssertNil(WorktreeCIStatus.reduce([otherApp]))
    }

    /// A failing non-Actions check alongside a passing Actions check must not turn the dot red — only the
    /// Actions check counts.
    func testReduceCountsOnlyActionsAmongMixedProviders() {
        let checks = [
            check(status: "COMPLETED", conclusion: "SUCCESS"),
            CIStatusCheck(typename: "StatusContext", status: nil, conclusion: nil, workflowName: nil),
            CIStatusCheck(typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", workflowName: ""),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .passed)
    }

    /// No checks at all → nil (no dot).
    func testReduceEmptyIsNil() {
        XCTAssertNil(WorktreeCIStatus.reduce([]))
    }

    // MARK: - superseded attempts

    /// The bug: a check auto-cancelled by its workflow's concurrency group stays in the rollup next to the
    /// re-run that succeeded, so the raw array reduces red on a PR GitHub shows green. Only the newest
    /// attempt of a given name+workflow counts.
    func testReduceIgnoresCancelledAttemptSupersededByLaterSuccess() {
        let checks = [
            attempt(name: "label_project", startedAt: "2026-07-20T12:14:18Z", conclusion: "CANCELLED"),
            attempt(name: "label_project", startedAt: "2026-07-20T11:57:49Z", conclusion: "SUCCESS"),
            attempt(name: "label_project", startedAt: "2026-07-20T12:15:14Z", conclusion: "SUCCESS"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .passed)
    }

    /// Deduplication keeps the *newest* attempt whatever its outcome — a fresh failure after an earlier pass
    /// is still red, so the fix can't mask a genuine break.
    func testReduceKeepsLatestAttemptWhenItFails() {
        let checks = [
            attempt(name: "unit", startedAt: "2026-07-20T11:00:00Z", conclusion: "SUCCESS"),
            attempt(name: "unit", startedAt: "2026-07-20T12:00:00Z", conclusion: "FAILURE"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .failed)
    }

    /// Same check name under two *different* workflows is two distinct checks, not two attempts of one:
    /// each workflow can define a job of that name. Collapsing them would hide a real failure.
    func testReduceKeepsSameNameAcrossDifferentWorkflows() {
        let checks = [
            attempt(name: "build", startedAt: "2026-07-20T12:00:00Z", conclusion: "SUCCESS"),
            attempt(
                name: "build", startedAt: "2026-07-20T11:00:00Z", conclusion: "FAILURE",
                workflow: "Nightly"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .failed)
    }

    /// A superseding re-run that hasn't finished turns the dot yellow, not red — the old attempt's failure
    /// is stale, and this is the interaction (red → running) deduplication most changes.
    func testReduceLetsARunningRerunSupersedeAnEarlierFailure() {
        let checks = [
            attempt(name: "unit", startedAt: "2026-07-20T11:00:00Z", conclusion: "FAILURE"),
            attempt(
                name: "unit", startedAt: "2026-07-20T12:00:00Z", conclusion: nil,
                status: "IN_PROGRESS"),
        ]
        XCTAssertEqual(WorktreeCIStatus.reduce(checks), .running)
    }

    /// `gh`'s timestamps are second-granularity, so a concurrency-cancelled run and the re-run that replaced
    /// it can report the *same* `startedAt`. The tie must not be broken by array order — resolving it toward
    /// the cancelled attempt would put the red dot straight back.
    func testReduceBreaksAStartedAtTieAgainstTheFailedAttempt() {
        let cancelled = attempt(
            name: "label_project", startedAt: "2026-07-20T12:14:18Z", conclusion: "CANCELLED")
        let succeeded = attempt(
            name: "label_project", startedAt: "2026-07-20T12:14:18Z", conclusion: "SUCCESS")

        XCTAssertEqual(WorktreeCIStatus.reduce([cancelled, succeeded]), .passed)
        XCTAssertEqual(
            WorktreeCIStatus.reduce([succeeded, cancelled]), .passed,
            "the tiebreak must not depend on the order gh happened to return the attempts in")
    }

    /// The tie is broken *totally*, not just against failures: two non-failing attempts sharing a timestamp
    /// must still resolve the same way whichever order they arrive in — and toward the more cautious dot.
    func testReduceBreaksATieBetweenNonFailingAttemptsTowardTheUnfinishedOne() {
        let running = attempt(
            name: "unit", startedAt: "2026-07-20T12:00:00Z", conclusion: nil, status: "IN_PROGRESS")
        let passed = attempt(name: "unit", startedAt: "2026-07-20T12:00:00Z", conclusion: "SUCCESS")

        XCTAssertEqual(WorktreeCIStatus.reduce([running, passed]), .running)
        XCTAssertEqual(WorktreeCIStatus.reduce([passed, running]), .running)
    }

    /// A *queued* attempt has no `startedAt` yet, but it's the newest one — it was only just created. It
    /// must not be dropped in favour of an older passing attempt, which would show green while a run of
    /// that check is pending.
    func testReduceTreatsAQueuedAttemptAsNewest() {
        let queuedRerun = CIStatusCheck(
            typename: "CheckRun", status: "QUEUED", conclusion: nil, workflowName: "CI", name: "unit")
        let earlierPass = attempt(name: "unit", startedAt: "2026-07-20T11:00:00Z", conclusion: "SUCCESS")

        XCTAssertEqual(WorktreeCIStatus.reduce([queuedRerun, earlierPass]), .running)
        XCTAssertEqual(WorktreeCIStatus.reduce([earlierPass, queuedRerun]), .running)
    }

    /// An attempt that reached a conclusion without ever starting sorts oldest instead: it can only have
    /// been cancelled before it ran, so it's superseded, and keeping it would pin the dot red permanently —
    /// the exact bug class this deduplication exists to fix.
    func testReduceTreatsAnAttemptCancelledBeforeStartingAsOldest() {
        let cancelledBeforeStarting = CIStatusCheck(
            typename: "CheckRun", status: "COMPLETED", conclusion: "CANCELLED", workflowName: "CI",
            name: "unit")
        let rerun = attempt(name: "unit", startedAt: "2026-07-20T12:00:00Z", conclusion: "SUCCESS")

        XCTAssertEqual(WorktreeCIStatus.reduce([cancelledBeforeStarting, rerun]), .passed)
        XCTAssertEqual(WorktreeCIStatus.reduce([rerun, cancelledBeforeStarting]), .passed)
    }

    /// A check `gh` returns with no `name` can't be keyed to a check at all, so it's kept as-is rather than
    /// collapsed against its peers: an attempt we can't identify might be the live one, so dropping it could
    /// hide a real failure. Here the unidentifiable failure keeps the dot red.
    func testReduceKeepsChecksMissingTheAttemptName() {
        let noName = CIStatusCheck(
            typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE", workflowName: "CI",
            startedAt: "2026-07-20T11:00:00Z")
        let fresh = attempt(name: "unit", startedAt: "2026-07-20T12:00:00Z", conclusion: "SUCCESS")

        XCTAssertEqual(WorktreeCIStatus.reduce([noName, fresh]), .failed)
    }

    // MARK: - parse (gh pr view object)

    /// A typical `gh pr view --json number,title,url,headRefName,state,statusCheckRollup` object decodes
    /// into a `PullRequestChecks` whose `pullRequest` carries the PR fields and whose `ciStatus` reduces
    /// the rollup — a failing Actions check makes the open PR red.
    func testParsesViewObject() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 42, headRef: "feature", state: "OPEN", rollup: """
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE", "workflowName": "CI"}
            """))

        XCTAssertEqual(checks?.pullRequest.number, 42)
        XCTAssertEqual(checks?.pullRequest.headRefName, "feature")
        XCTAssertEqual(checks?.pullRequest.state, .open)
        XCTAssertEqual(checks?.ciStatus, .failed)
    }

    /// Deduplication has to survive the *decode*: `name` and `startedAt` are keyed off `gh`'s own JSON field
    /// names, and misspelling one would leave that field nil on every check, silently reducing the fix to a
    /// no-op in production while the in-memory reducer tests all still pass. So both are asserted on the
    /// decoded value directly — the reduced dot alone can't see a lost `startedAt`, since the tiebreak would
    /// pick the same winner anyway. Real `gh` bytes, cancelled attempt plus its re-run — green.
    func testParsesAttemptKeyFieldsFromRealGhKeys() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 66793, headRef: "storybook-nightly-build-broken", state: "OPEN", rollup: """
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "CANCELLED", \
            "workflowName": "Label Pull Request Project", "name": "label_project", \
            "startedAt": "2026-07-20T12:14:18Z"},
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS", \
            "workflowName": "Label Pull Request Project", "name": "label_project", \
            "startedAt": "2026-07-20T12:15:14Z"}
            """))

        let decoded = checks?.statusCheckRollup.decodedValues(of: "check").first
        XCTAssertEqual(decoded?.name, "label_project")
        XCTAssertEqual(decoded?.startedAt, "2026-07-20T12:14:18Z")
        XCTAssertEqual(checks?.ciStatus, .passed)
    }

    /// `gh` never reports "hasn't started" as a null `startedAt`: its `StartedAt` is a non-pointer
    /// `time.Time` marshalled unconditionally, so a queued run comes out as Go's zero time. Taken at face
    /// value that's a valid year-1 timestamp, which would sort the queued re-run *behind* the passing
    /// attempt it supersedes and show green while a run is pending. Real `gh` bytes, so the reducer's
    /// in-memory `nil` fixtures can't paper over it.
    func testParsesGoZeroTimeAsAnUnstartedAttempt() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 203, headRef: "queued-rerun", state: "OPEN", rollup: """
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS", \
            "workflowName": "CI", "name": "unit", "startedAt": "2026-07-20T11:00:00Z"},
            {"__typename": "CheckRun", "status": "QUEUED", "conclusion": "", \
            "workflowName": "CI", "name": "unit", "startedAt": "0001-01-01T00:00:00Z"}
            """))

        XCTAssertEqual(checks?.ciStatus, .running)
    }

    /// The poll's republished PR carries the title through (f-191). The row prefers the poll over the
    /// discovered PR, so a title dropped here would blank the line on the next tick — a regression the
    /// number/state assertions above wouldn't catch.
    func testPolledPullRequestCarriesTheTitle() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 191, headRef: "pr-title", state: "OPEN", rollup: "",
            title: "Pull PR title with the PR number"))

        XCTAssertEqual(checks?.pullRequest.title, "Pull PR title with the PR number")
    }

    /// The poll's republished PR carries the author through (f-237), for the same reason as the title:
    /// the row prefers the poll, so an author dropped here would blank the caption on the next tick.
    /// Output without the field (an older poll) leaves it nil rather than failing the decode.
    func testPolledPullRequestCarriesTheAuthor() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 237, headRef: "pr-author", state: "OPEN", rollup: "", author: "octocat"))

        XCTAssertEqual(checks?.pullRequest.author?.login, "octocat")

        let withoutAuthor = WorktreeCIStatusReader.parse(viewJSON(
            number: 237, headRef: "pr-author", state: "OPEN", rollup: ""))

        XCTAssertNil(withoutAuthor?.pullRequest.author)
    }

    /// A merged (or closed) PR gets no dot even with a failing check: its CI is historical and the row
    /// shows a badge instead (f-118/f-119). `ciStatus` is nil while `state` still decodes for the badge.
    func testMergedPRHasNoDot() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 7, headRef: "done", state: "MERGED", rollup: """
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE", "workflowName": "CI"}
            """))

        XCTAssertEqual(checks?.pullRequest.state, .merged)
        XCTAssertNil(checks?.ciStatus)
    }

    /// An open PR with no GitHub Actions checks (empty rollup, or only a status context) → nil dot, but it
    /// still decodes (so the poll can carry its open state).
    func testOpenPRWithNoActionsHasNoDot() {
        let empty = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: ""))
        XCTAssertEqual(empty?.pullRequest.state, .open)
        XCTAssertNil(empty?.ciStatus)

        let contextOnly = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: """
            {"__typename": "StatusContext", "state": "SUCCESS", "context": "ci/other"}
            """))
        XCTAssertNil(contextOnly?.ciStatus)
    }

    /// One malformed rollup element is dropped, not fatal: the rest of the PR's checks still reduce, so a
    /// good check keeps driving the dot.
    func testOneBadRollupElementIsSkipped() {
        // The first element is missing `__typename` (required), so it's dropped; the failing one remains.
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "a", state: "OPEN", rollup: """
            {"status": "COMPLETED", "conclusion": "SUCCESS", "workflowName": "CI"},
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE", "workflowName": "CI"}
            """))
        XCTAssertEqual(checks?.ciStatus, .failed)
    }

    /// Malformed / non-JSON output returns `nil` so the reader tries the brace-slice fallback before
    /// giving up.
    func testMalformedReturnsNil() {
        XCTAssertNil(WorktreeCIStatusReader.parse("not json"))
        XCTAssertNil(WorktreeCIStatusReader.parse(""))
    }

    // MARK: - approvedByViewer (f-198: "PRs that I already approved")

    /// My own latest review being an approval lights the flag — the "approved by me" glyph's signal.
    func testApprovedByViewerWhenMyLatestReviewApproved() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: review(login: "me", state: "APPROVED")))

        XCTAssertTrue(checks?.approvedByViewer(login: "me") ?? false)
    }

    /// Someone *else's* approval doesn't count — the card is "PRs that I already approved", so only my own
    /// login's verdict lights the glyph.
    func testNotApprovedWhenAnotherUserApproved() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: review(login: "someone-else", state: "APPROVED")))

        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    /// My latest verdict being a request-for-changes (not an approval) doesn't light the flag.
    func testNotApprovedWhenMyLatestReviewIsChangesRequested() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: review(login: "me", state: "CHANGES_REQUESTED")))

        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    /// A nil viewer login (couldn't resolve the authenticated user) reads as not-approved rather than
    /// matching anyone — no glyph when we don't know who "I" am.
    func testNotApprovedWhenViewerLoginUnknown() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: review(login: "me", state: "APPROVED")))

        XCTAssertFalse(checks?.approvedByViewer(login: nil) ?? true)
    }

    /// My review matches my login case-insensitively — GitHub logins are, and `gh api user`'s casing needn't
    /// match the review's, which would otherwise silently drop the glyph.
    func testApprovedMatchesLoginCaseInsensitively() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: review(login: "AdiMoldovan", state: "APPROVED")))

        XCTAssertTrue(checks?.approvedByViewer(login: "adimoldovan") ?? false)
    }

    /// A merged/closed PR doesn't light the glyph even if I approved it: its badge already marks it, so
    /// (like the CI dot) the approval is gated on the PR still being open.
    func testNotApprovedOnceMerged() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "MERGED", rollup: "",
            reviews: review(login: "me", state: "APPROVED")))

        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    /// A PR with no reviews at all (the `reviews` field absent, the default output) reads as not-approved
    /// and still decodes — older `gh` output without the field mustn't break the poll.
    func testNotApprovedWhenNoReviewsField() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: ""))

        XCTAssertNotNil(checks)
        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    /// One malformed review element (missing the required `state` key) is dropped by `Lenient`, not fatal:
    /// my valid approval among them still lights the flag.
    func testOneBadReviewElementIsSkipped() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: """
            {"author": {"login": "half"}},
            \(review(login: "me", state: "APPROVED"))
            """))

        XCTAssertTrue(checks?.approvedByViewer(login: "me") ?? false)
    }

    /// A review by a deleted ("ghost") account comes through with a null `author`; it decodes fine (the
    /// author is optional) and simply can't match my login, so it's harmless — no crash, no false match.
    func testNullAuthorReviewIsHarmless() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: """
            {"author": null, "state": "APPROVED"}
            """))

        XCTAssertNotNil(checks)
        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    /// The fork-PR regression: my `APPROVED` review sits in the full `reviews` history alongside another
    /// author's `COMMENTED`. GitHub's `latestReviews` dropped my approval on such PRs (only the comment came
    /// back) so the glyph never lit; reducing the full `reviews` list catches it.
    func testApprovedWhenMyApprovalSharesHistoryWithAnotherComment() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: """
            \(review(login: "bot", state: "COMMENTED", submittedAt: "2026-07-25T18:03:34Z")),
            \(review(login: "me", state: "APPROVED", submittedAt: "2026-07-27T15:54:11Z"))
            """))

        XCTAssertTrue(checks?.approvedByViewer(login: "me") ?? false)
    }

    /// A later plain `COMMENTED` reply of mine doesn't undo my earlier approval — only opinionated reviews
    /// move the verdict, mirroring GitHub's `latestOpinionatedReviews`.
    func testApprovedWhenALaterCommentFollowsMyApproval() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: """
            \(review(login: "me", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z")),
            \(review(login: "me", state: "COMMENTED", submittedAt: "2026-07-27T11:00:00Z"))
            """))

        XCTAssertTrue(checks?.approvedByViewer(login: "me") ?? false)
    }

    /// But a later request-for-changes of mine *does* supersede my earlier approval — the glyph goes dark.
    func testNotApprovedWhenMyApprovalIsSupersededByLaterChangesRequested() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: """
            \(review(login: "me", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z")),
            \(review(login: "me", state: "CHANGES_REQUESTED", submittedAt: "2026-07-27T12:00:00Z"))
            """))

        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    /// A dismissal of my earlier approval also darkens the glyph: `DISMISSED` is opinionated, so once it's my
    /// latest opinionated verdict the approval no longer counts.
    func testNotApprovedWhenMyApprovalWasDismissed() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: """
            \(review(login: "me", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z")),
            \(review(login: "me", state: "DISMISSED", submittedAt: "2026-07-27T13:00:00Z"))
            """))

        XCTAssertFalse(checks?.approvedByViewer(login: "me") ?? true)
    }

    // MARK: - approval (f-236: "approved badge for PRs I authored")

    /// A PR I opened that a reviewer approved lights the same glyph, labelled as my PR's approval rather
    /// than as a review of mine.
    func testApprovalOfMyPullRequestWhenAnotherUserApproved() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: review(login: "reviewer", state: "APPROVED")))

        XCTAssertEqual(checks?.approval(viewerLogin: "me"), .ofViewersPullRequest)
    }

    /// My own approving review still reads as `.byViewer` — the f-198 case keeps its own label.
    func testApprovalByViewerTakesTheReviewLabel() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "someone-else",
            reviews: review(login: "me", state: "APPROVED")))

        XCTAssertEqual(checks?.approval(viewerLogin: "me"), .byViewer)
    }

    /// Someone else's PR that a third party approved stays dark: it says nothing about what I have left to
    /// do, and the glyph would read as my own sign-off.
    func testNoApprovalWhenAnotherUserApprovedSomeoneElsesPullRequest() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "someone-else",
            reviews: review(login: "reviewer", state: "APPROVED")))

        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// Authorship matches case-insensitively too, so `gh api user`'s casing needn't match the PR's author.
    func testApprovalMatchesAuthorLoginCaseInsensitively() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "AdiMoldovan",
            reviews: review(login: "reviewer", state: "APPROVED")))

        XCTAssertEqual(checks?.approval(viewerLogin: "adimoldovan"), .ofViewersPullRequest)
    }

    /// A reviewer's *latest* verdict is what counts on my PR too: their later request-for-changes supersedes
    /// their earlier approval.
    func testNoApprovalWhenTheReviewerLaterRequestedChanges() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: """
            \(review(login: "reviewer", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z")),
            \(review(login: "reviewer", state: "CHANGES_REQUESTED", submittedAt: "2026-07-27T12:00:00Z"))
            """))

        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// One reviewer's approval doesn't clear *another's* outstanding request for changes: GitHub summarizes
    /// that PR as "Changes requested" and blocks the merge under branch protection, so the glyph stays dark.
    func testNoApprovalWhileAnotherReviewerRequestedChanges() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: """
            \(review(login: "blocker", state: "CHANGES_REQUESTED", submittedAt: "2026-07-27T12:00:00Z")),
            \(review(login: "reviewer", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z"))
            """))

        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// Once that blocker withdraws their request (their latest verdict becoming an approval of their own),
    /// the PR is approved — the reduction tracks each reviewer's *current* stance, not their history.
    func testApprovalOnceTheBlockingReviewerApproves() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: """
            \(review(login: "blocker", state: "CHANGES_REQUESTED", submittedAt: "2026-07-27T12:00:00Z")),
            \(review(login: "blocker", state: "APPROVED", submittedAt: "2026-07-27T14:00:00Z"))
            """))

        XCTAssertEqual(checks?.approval(viewerLogin: "me"), .ofViewersPullRequest)
    }

    /// A reviewer's approval that was dismissed (a fresh push under "dismiss stale reviews") no longer counts
    /// — `DISMISSED` is opinionated, so it supersedes their approval without blocking the PR either. Written
    /// as a *single* review whose `state` reads `DISMISSED`, which is how GitHub reports it: the dismissal
    /// mutates the existing review in place rather than appending a second one.
    func testNoApprovalWhenTheReviewersApprovalWasDismissed() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: review(login: "reviewer", state: "DISMISSED", submittedAt: "2026-07-27T10:00:00Z")))

        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// And a dismissal doesn't *block* either — one reviewer's approval stands while another's review sits
    /// dismissed, which is what GitHub shows too.
    func testApprovalWhenOneReviewerApprovedAndAnothersWasDismissed() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: """
            \(review(login: "reviewer", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z")),
            \(review(login: "dismissed", state: "DISMISSED", submittedAt: "2026-07-27T12:00:00Z"))
            """))

        XCTAssertEqual(checks?.approval(viewerLogin: "me"), .ofViewersPullRequest)
    }

    /// My own approval still wins the label on someone else's PR even while another reviewer blocks it: the
    /// `.byViewer` reading is about *my* verdict, so the blocking rule (which governs my own PRs) doesn't
    /// reach it.
    func testApprovalByViewerWinsWhileAnotherReviewerBlocks() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "someone-else",
            reviews: """
            \(review(login: "me", state: "APPROVED", submittedAt: "2026-07-27T10:00:00Z")),
            \(review(login: "blocker", state: "CHANGES_REQUESTED", submittedAt: "2026-07-27T12:00:00Z"))
            """))

        XCTAssertEqual(checks?.approval(viewerLogin: "me"), .byViewer)
    }

    /// A ghost *author* (`gh` emits a null author for a deleted account) can't be matched to my login, so an
    /// approved PR of theirs stays dark rather than reading as mine.
    func testNoApprovalWhenThePullRequestAuthorIsAGhost() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "",
            reviews: review(login: "reviewer", state: "APPROVED")))

        XCTAssertNotNil(checks)
        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// A merged/closed PR of mine doesn't light the glyph either — its badge already marks it, matching the
    /// f-198 gate.
    func testNoApprovalOfMyPullRequestOnceMerged() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "MERGED", rollup: "", author: "me",
            reviews: review(login: "reviewer", state: "APPROVED")))

        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// An unresolved viewer login reads as no approval: neither "did I approve this" nor "is this mine" is
    /// answerable without knowing who I am.
    func testNoApprovalWhenViewerLoginUnknown() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: review(login: "reviewer", state: "APPROVED")))

        XCTAssertNil(checks?.approval(viewerLogin: nil))
    }

    /// A ghost *reviewer* (`"author": null` on the review) can't be attributed to anyone, so their verdict is
    /// dropped rather than counted as an approval of my PR — and it must not crash the reduction.
    func testNoApprovalFromAGhostReviewer() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: """
            {"author": null, "state": "APPROVED"}
            """))

        XCTAssertNotNil(checks)
        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    /// A PR of mine with only comments (no opinionated verdict) isn't approved.
    func testNoApprovalWhenMyPullRequestOnlyHasComments() {
        let checks = WorktreeCIStatusReader.parse(viewJSON(
            number: 1, headRef: "b", state: "OPEN", rollup: "", author: "me",
            reviews: review(login: "reviewer", state: "COMMENTED")))

        XCTAssertNil(checks?.approval(viewerLogin: "me"))
    }

    // MARK: - command

    /// The command views one PR by number (`gh pr view <number>`, no `--repo`) and asks for the state and
    /// check rollup it reduces — the by-number query that avoids the repo-wide `gh pr list` 504.
    func testViewCommandScopeAndFields() {
        let command = WorktreeCIStatusReader.viewCommand(gh: "gh", number: 123)

        XCTAssertTrue(command.contains("gh pr view 123"))
        XCTAssertTrue(command.contains("--json \(WorktreeCIStatusReader.jsonFields)"))
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("statusCheckRollup"))
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("state"))
        // The poll republishes the row's PR, so it must re-read the title (f-191) and author (f-237) too.
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("title"))
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("author"))
        // And the full review history the "approved by me" glyph reduces (f-198) — `reviews`, not
        // `latestReviews`, which omits fork-PR approvals.
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("reviews"))
        XCTAssertFalse(WorktreeCIStatusReader.jsonFields.contains("latestReviews"))
        XCTAssertFalse(command.contains("--repo"))
        XCTAssertFalse(command.contains("pr list"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the command rather than being
    /// appended, so the workspace's aliased CLI runs.
    func testViewCommandUsesTheGivenGhOverride() {
        let command = WorktreeCIStatusReader.viewCommand(gh: "ghe", number: 5)

        XCTAssertTrue(command.hasPrefix("ghe pr view 5"))
        XCTAssertFalse(command.contains("gh pr view"))
    }

    // MARK: - buildItems scoping (f-118: open PRs only)

    /// A worktree whose PR is OPEN is polled; merged/closed PRs are excluded (they show a state badge, and
    /// their CI is historical), and a worktree with no PR at all is excluded. The item carries the PR
    /// number the poll views by.
    func testBuildItemsIncludesOnlyOpenPRWorktrees() {
        let workspaces = [
            worktree(id: "wt-open", parent: "repo"),
            worktree(id: "wt-merged", parent: "repo"),
            worktree(id: "wt-closed", parent: "repo"),
            worktree(id: "wt-nopr", parent: "repo"),
        ]
        let prs = [
            "wt-open": pr(number: 11, head: "open-branch", state: .open),
            "wt-merged": pr(number: 2, head: "merged-branch", state: .merged),
            "wt-closed": pr(number: 3, head: "closed-branch", state: .closed),
        ]

        let items = WorktreeCIStatusDetector.buildItems(workspaces, pullRequests: prs)

        XCTAssertEqual(items.map(\.id), ["wt-open"])
        XCTAssertEqual(items.first?.number, 11)
    }

    /// A top-level workspace with no parent repo is skipped even if it somehow has an open PR entry — it's
    /// not a worktree, so there's nothing to poll under it.
    func testBuildItemsSkipsParentless() {
        let workspaces = [
            Workspace(id: "repo", name: "Repo", path: "~/repo"), // parentless top-level
        ]
        let prs = ["repo": pr(number: 2, head: "main", state: .open)]

        XCTAssertTrue(WorktreeCIStatusDetector.buildItems(workspaces, pullRequests: prs).isEmpty)
    }

    /// An archived worktree is never polled (f-239), even while its open PR is still in the map: it draws
    /// no sidebar row, so a poll would spend a `gh pr view` every sweep — for the whole archive retention
    /// week — on a dot nobody can see.
    func testBuildItemsSkipsArchived() {
        var archived = worktree(id: "wt-archived", parent: "repo")
        archived.archivedAt = Date()
        let workspaces = [worktree(id: "wt-live", parent: "repo"), archived]
        let prs = [
            "wt-live": pr(number: 1, head: "live-branch", state: .open),
            "wt-archived": pr(number: 2, head: "archived-branch", state: .open),
        ]

        let items = WorktreeCIStatusDetector.buildItems(workspaces, pullRequests: prs)

        XCTAssertEqual(items.map(\.id), ["wt-live"])
    }

    /// Two open-PR worktrees of the same repo each become their own item (one `gh pr view` per PR), each
    /// carrying its own number.
    func testBuildItemsOnePerOpenPRWorktree() {
        let workspaces = [
            worktree(id: "wt-a", parent: "repo"),
            worktree(id: "wt-b", parent: "repo"),
        ]
        let prs = [
            "wt-a": pr(number: 1, head: "branch-a", state: .open),
            "wt-b": pr(number: 2, head: "branch-b", state: .open),
        ]

        let items = WorktreeCIStatusDetector.buildItems(workspaces, pullRequests: prs)

        XCTAssertEqual(items.map(\.id).sorted(), ["wt-a", "wt-b"])
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0.number) }),
                       ["wt-a": 1, "wt-b": 2])
    }

    // MARK: - loginHosts scoping (f-237: the sidebar needs my login wherever a PR shows)

    /// The viewer login is resolved for every host with a PR-carrying worktree, *including* merged/closed
    /// ones — wider than the open-PR poll set. Without a login the row can't tell my own PR from someone
    /// else's, so a workspace whose PRs have all merged would otherwise name me on every row forever. One
    /// entry per host, keyed exactly as the sidebar looks it up (`Host(worktree)`).
    func testLoginHostsCoversSettledPRsAndDedupesByGhCommand() {
        let merged = worktree(id: "wt-merged", parent: "repo")
        let settledOnly = WorktreeCIStatusDetector.loginHosts(
            [merged], pullRequests: ["wt-merged": pr(number: 2, head: "m", state: .merged)])

        // The whole point: a workspace with no *open* PR left — nothing to poll — still resolves a login.
        XCTAssertEqual(settledOnly, [.init(merged): merged.expandedPath])

        let workspaces = [merged, worktree(id: "wt-open", parent: "repo"),
                          worktree(id: "wt-nopr", parent: "repo")]
        let prs = [
            "wt-merged": pr(number: 2, head: "merged-branch", state: .merged),
            "wt-open": pr(number: 11, head: "open-branch", state: .open),
        ]

        // Two PR-carrying worktrees on one host is still one `gh api user`; a PR-less one adds nothing.
        XCTAssertEqual(
            Array(WorktreeCIStatusDetector.loginHosts(workspaces, pullRequests: prs).keys),
            [.init(merged)])
    }

    /// A host resolves in an *open*-PR worktree's directory when it has one: that's the path the poll is
    /// about to run `gh pr view` in, so it's the one with evidence of still existing — a settled worktree
    /// removed outside the app would leave a stale path whose `gh api user` can only fail.
    func testLoginHostsPrefersAnOpenPRWorktreePath() {
        let settled = worktree(id: "wt-merged", parent: "repo")
        let open = worktree(id: "wt-open", parent: "repo")
        let prs = [
            "wt-merged": pr(number: 2, head: "merged-branch", state: .merged),
            "wt-open": pr(number: 11, head: "open-branch", state: .open),
        ]

        // Both orders: the open one is picked whether or not it comes first.
        for workspaces in [[settled, open], [open, settled]] {
            let hosts = WorktreeCIStatusDetector.loginHosts(workspaces, pullRequests: prs)

            XCTAssertEqual(hosts[.init(open)], open.expandedPath)
        }
    }

    /// A plain worktree (f-189) is skipped like it is in the poll set: it shares a non-git folder, so
    /// there's no repo there to ask who I am.
    func testLoginHostsSkipsPlainWorktrees() {
        var plain = worktree(id: "wt-plain", parent: "repo")
        plain.plainWorktree = true
        let prs = ["wt-plain": pr(number: 1, head: "a", state: .open)]

        XCTAssertTrue(WorktreeCIStatusDetector.loginHosts([plain], pullRequests: prs).isEmpty)
    }

    /// A per-workspace gh override (e.g. `ghe`) is its own host with its own login, so an enterprise
    /// worktree resolves separately from a github.com one. A parentless workspace is skipped, like the
    /// poll set — it isn't a worktree.
    func testLoginHostsSeparatesGhOverridesAndSkipsParentless() {
        var enterprise = worktree(id: "wt-ghe", parent: "repo")
        enterprise.ghCommand = "ghe"
        let workspaces = [worktree(id: "wt", parent: "repo"), enterprise,
                          Workspace(id: "repo", name: "Repo", path: "~/repo")]
        let prs = [
            "wt": pr(number: 1, head: "a", state: .open),
            "wt-ghe": pr(number: 2, head: "b", state: .open),
            "repo": pr(number: 3, head: "main", state: .open),
        ]

        let hosts = WorktreeCIStatusDetector.loginHosts(workspaces, pullRequests: prs)

        XCTAssertEqual(hosts.keys.map(\.gh).sorted(), ["gh", "ghe"])
        XCTAssertEqual(hosts[.init(enterprise)], enterprise.expandedPath)
    }

    /// A remote workspace (f-243) runs `gh` inside its VM, against that machine's own GitHub account —
    /// so it's a separate host from a local worktree on the same `gh` alias. Keying on the alias alone
    /// would let the Mac's login answer for the VM's PRs and mislabel whose they are.
    func testLoginHostsSeparatesRemoteWorkspacesFromLocalOnes() {
        var remote = worktree(id: "wt-remote", parent: "repo")
        remote.remoteCommand = "orb -m dev-vm"
        let local = worktree(id: "wt-local", parent: "repo")
        let prs = [
            "wt-remote": pr(number: 1, head: "a", state: .open),
            "wt-local": pr(number: 2, head: "b", state: .open),
        ]

        let hosts = WorktreeCIStatusDetector.loginHosts([remote, local], pullRequests: prs)

        XCTAssertEqual(hosts.count, 2)
        XCTAssertEqual(hosts[.init(remote)], remote.expandedPath)
        XCTAssertEqual(hosts[.init(local)], local.expandedPath)
    }

    // MARK: - applyPoll (stop-on-settle + snapshot retention)

    /// A PR the batch reports merged/closed is dropped from the poll set (the timer stops hitting it) but
    /// its snapshot is retained in the map so its badge survives until discovery re-scopes.
    func testApplyPollStopsPollingSettledButRetainsSnapshot() {
        let items = [item(id: "open", number: 1), item(id: "gone", number: 2)]
        let computed = [
            "open": poll(number: 1, state: .open, ci: .running),
            "gone": poll(number: 2, state: .merged, ci: nil),
        ]

        let next = WorktreeCIStatusDetector.applyPoll(computed: computed, into: [:], items: items)

        // "gone" is no longer polled...
        XCTAssertEqual(next.items.map(\.id), ["open"])
        // ...but its snapshot (the merged badge) is retained.
        XCTAssertEqual(next.pollByID["gone"]?.pullRequest.state, .merged)
        XCTAssertEqual(next.pollByID["open"]?.ciStatus, .running)
    }

    /// Merge, not replace: an item whose read failed this tick (absent from `computed`) keeps its
    /// last-known poll rather than flickering the dot off; a present item is overridden with the fresh one.
    func testApplyPollMergesOverExistingKeepingFailedReads() {
        let existing = [
            "a": poll(number: 1, state: .open, ci: .passed),
            "b": poll(number: 2, state: .open, ci: .running),
        ]
        // This tick only got a fresh result for "a" (now failing); "b"'s read failed, so it's absent.
        let computed = ["a": poll(number: 1, state: .open, ci: .failed)]

        let next = WorktreeCIStatusDetector.applyPoll(
            computed: computed, into: existing, items: [item(id: "a", number: 1), item(id: "b", number: 2)])

        XCTAssertEqual(next.pollByID["a"]?.ciStatus, .failed) // overridden with the fresh read
        XCTAssertEqual(next.pollByID["b"]?.ciStatus, .running) // retained across the failed read
        XCTAssertEqual(next.items.map(\.id).sorted(), ["a", "b"]) // both still polled (neither settled)
    }

    /// An all-open batch keeps every item in the poll set (nothing settles).
    func testApplyPollKeepsAllOpenItems() {
        let items = [item(id: "a", number: 1), item(id: "b", number: 2)]
        let computed = [
            "a": poll(number: 1, state: .open, ci: .passed),
            "b": poll(number: 2, state: .open, ci: .failed),
        ]

        let next = WorktreeCIStatusDetector.applyPoll(computed: computed, into: [:], items: items)

        XCTAssertEqual(next.items.map(\.id).sorted(), ["a", "b"])
    }

    // MARK: - freshEntries (per-worktree staleness gate)

    /// A never-seen worktree (no prior generation) is accepted and stamped with the read's token.
    func testFreshEntriesAcceptsUnseen() {
        let computed = ["a": poll(number: 1, state: .open, ci: .running)]

        let gated = WorktreeCIStatusDetector.freshEntries(computed: computed, token: 5, appliedGeneration: [:])

        XCTAssertEqual(gated.fresh.keys.sorted(), ["a"])
        XCTAssertEqual(gated.appliedGeneration["a"], 5)
    }

    /// A read older than what's already applied for a worktree is dropped for it, and the applied
    /// generation is left untouched — a slow older read can't clobber a newer value for the same worktree.
    func testFreshEntriesDropsStalePerWorktree() {
        let computed = ["a": poll(number: 1, state: .open, ci: .passed)]

        let gated = WorktreeCIStatusDetector.freshEntries(
            computed: computed, token: 3, appliedGeneration: ["a": 7])

        XCTAssertTrue(gated.fresh.isEmpty)
        XCTAssertEqual(gated.appliedGeneration["a"], 7)
    }

    /// The key case for the fixed-tick change: a slow sweep (token 10) landing *after* a newer running-only
    /// read already applied one of its worktrees (token 11 → "a") keeps the sweep's *other* worktrees ("b",
    /// "c") instead of discarding the whole batch. Only "a" is gated out.
    func testFreshEntriesKeepsOtherWorktreesWhenOneWasSuperseded() {
        let computed = [
            "a": poll(number: 1, state: .open, ci: .running),
            "b": poll(number: 2, state: .open, ci: .passed),
            "c": poll(number: 3, state: .open, ci: .failed),
        ]

        let gated = WorktreeCIStatusDetector.freshEntries(
            computed: computed, token: 10, appliedGeneration: ["a": 11])

        XCTAssertEqual(gated.fresh.keys.sorted(), ["b", "c"])
        XCTAssertEqual(gated.appliedGeneration["a"], 11) // untouched — a newer read owns it
        XCTAssertEqual(gated.appliedGeneration["b"], 10)
        XCTAssertEqual(gated.appliedGeneration["c"], 10)
    }

    // MARK: - dueItems (per-tick due-selection)

    /// On a non-sweep tick only a PR with a run in progress is due; a settled (passed/failed) or
    /// dot-less PR is skipped, so a busy PR is polled at the base cadence without dragging the rest along.
    func testDueItemsPollsOnlyRunningBetweenSweeps() {
        let items = [item(id: "run", number: 1), item(id: "green", number: 2), item(id: "none", number: 3)]
        let pollByID = [
            "run": poll(number: 1, state: .open, ci: .running),
            "green": poll(number: 2, state: .open, ci: .passed),
            "none": poll(number: 3, state: .open, ci: nil),
        ]

        let due = WorktreeCIStatusDetector.dueItems(tick: 1, items: items, pollByID: pollByID)

        XCTAssertEqual(due.map(\.id), ["run"])
    }

    /// A non-sweep tick with nothing running is due for no one — the timer wakes but issues zero `gh` calls.
    func testDueItemsIsEmptyWhenNothingRunningBetweenSweeps() {
        let items = [item(id: "green", number: 1), item(id: "red", number: 2)]
        let pollByID = [
            "green": poll(number: 1, state: .open, ci: .passed),
            "red": poll(number: 2, state: .open, ci: .failed),
        ]

        for tick in [1, 2, 9, 11, 19] {
            XCTAssertTrue(
                WorktreeCIStatusDetector.dueItems(tick: tick, items: items, pollByID: pollByID).isEmpty,
                "tick \(tick) should poll nobody when nothing is running")
        }
    }

    /// Every `settledSweepEveryTicks`th tick is a full sweep: every open-PR worktree is due regardless of
    /// its dot, so a newly-started run on an otherwise-settled PR is caught within one sweep.
    func testDueItemsSweepsEveryonePeriodically() {
        let items = [item(id: "green", number: 1), item(id: "red", number: 2), item(id: "none", number: 3)]
        let pollByID = [
            "green": poll(number: 1, state: .open, ci: .passed),
            "red": poll(number: 2, state: .open, ci: .failed),
            "none": poll(number: 3, state: .open, ci: nil),
        ]

        for tick in [10, 20, 30] {
            XCTAssertEqual(
                WorktreeCIStatusDetector.dueItems(tick: tick, items: items, pollByID: pollByID).map(\.id).sorted(),
                ["green", "none", "red"],
                "tick \(tick) should sweep every open-PR worktree")
        }
    }

    /// A PR with no poll snapshot yet (never read) is treated as not-running, so it waits for the next
    /// sweep rather than being polled every tick.
    func testDueItemsTreatsUnknownAsNotRunning() {
        let items = [item(id: "fresh", number: 1)]

        XCTAssertTrue(WorktreeCIStatusDetector.dueItems(tick: 3, items: items, pollByID: [:]).isEmpty)
        XCTAssertEqual(WorktreeCIStatusDetector.dueItems(tick: 10, items: items, pollByID: [:]).map(\.id), ["fresh"])
    }

    /// A zero sweep period (which `StewardSettings` normally floors at 1) must not trap the modulo — the
    /// `max(1, …)` guard makes every tick a sweep instead of crashing.
    func testDueItemsZeroSweepDoesNotTrap() {
        let items = [item(id: "fresh", number: 1)]

        XCTAssertEqual(
            WorktreeCIStatusDetector.dueItems(
                tick: 1, items: items, pollByID: [:], settledSweepEveryTicks: 0).map(\.id),
            ["fresh"])
    }

    // MARK: - helpers

    /// A poll item for the given id/number (repo path and host don't matter to `applyPoll`).
    private func item(id: Workspace.ID, number: Int) -> WorktreeCIStatusDetector.Item {
        WorktreeCIStatusDetector.Item(
            id: id, repoPath: "~/wt/\(id)",
            host: WorktreeCIStatusDetector.Host(gh: "gh", remote: nil), number: number)
    }

    /// A `WorktreeCIPoll` with the given PR state and dot status. Unapproved: the scheduling these polls
    /// feed (`dueItems`) keys off the dot, never the approval.
    private func poll(
        number: Int, state: WorktreePullRequestState, ci: WorktreeCIStatus?
    ) -> WorktreeCIPoll {
        WorktreeCIPoll(
            pullRequest: pr(number: number, head: "b\(number)", state: state),
            ciStatus: ci, approval: nil)
    }

    /// A GitHub Actions check run (non-empty `workflowName`) with the given lifecycle/result.
    private func check(status: String?, conclusion: String?) -> CIStatusCheck {
        CIStatusCheck(typename: "CheckRun", status: status, conclusion: conclusion, workflowName: "CI")
    }

    /// An Actions check run carrying the identity fields deduplication keys off. Completed by default,
    /// since that's the shape of a superseded attempt.
    private func attempt(
        name: String, startedAt: String, conclusion: String?, workflow: String = "CI",
        status: String = "COMPLETED"
    ) -> CIStatusCheck {
        CIStatusCheck(
            typename: "CheckRun", status: status, conclusion: conclusion, workflowName: workflow,
            name: name, startedAt: startedAt)
    }

    /// A `gh pr view --json …` object with the given fields and a `statusCheckRollup` body (raw JSON
    /// elements, comma-separated; empty for `[]`). `reviews` (raw `reviews` elements) is included only when
    /// non-empty, so the default leaves the field *absent* — exercising the older/no-reviews output.
    private func viewJSON(
        number: Int, headRef: String, state: String, rollup: String, title: String = "A PR",
        author: String? = nil, reviews: String = ""
    ) -> String {
        let reviewsField = reviews.isEmpty ? "" : ", \"reviews\": [\(reviews)]"
        let authorField = author.map { ", \"author\": {\"login\": \"\($0)\"}" } ?? ""
        return """
        {"number": \(number), "title": "\(title)", "url": "https://example.com/\(number)",
         "headRefName": "\(headRef)", "state": "\(state)", \
        "statusCheckRollup": [\(rollup)]\(authorField)\(reviewsField)}
        """
    }

    /// One `reviews` element (raw JSON) with the given author login and verdict, optionally stamped with a
    /// `submittedAt` so tests can order a reviewer's successive verdicts.
    private func review(login: String, state: String, submittedAt: String? = nil) -> String {
        let stamp = submittedAt.map { ", \"submittedAt\": \"\($0)\"" } ?? ""
        return """
        {"author": {"login": "\(login)"}, "state": "\(state)"\(stamp)}
        """
    }

    /// A linked worktree under `parent`.
    private func worktree(id: String, parent: String) -> Workspace {
        Workspace(id: id, name: id, path: "~/wt/\(id)", parentID: parent)
    }

    /// A worktree PR in the given state on `head`.
    private func pr(number: Int, head: String, state: WorktreePullRequestState) -> WorktreePullRequest {
        WorktreePullRequest(
            number: number, title: "PR \(number)", url: URL(string: "https://example.com/\(number)")!,
            headRefName: head, state: state)
    }
}
