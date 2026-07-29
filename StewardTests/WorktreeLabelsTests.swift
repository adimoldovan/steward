import XCTest
@testable import Steward

/// Unit tests for `WorktreeLabels` (#72): the sidebar rule that a worktree row shows its branch, and
/// its directory name only when the two differ.
final class WorktreeLabelsTests: XCTestCase {
    /// A fresh worktree — branch equals the directory name — collapses to a single line, no caption.
    func testBranchEqualsDirectoryShowsSingleLine() {
        let labels = WorktreeLabels(branch: "happy-otter", directory: "happy-otter")

        XCTAssertEqual(labels.primary, "happy-otter")
        XCTAssertNil(labels.secondary)
    }

    /// After a rename the branch moves but the folder stays, so both show: branch first, folder as the
    /// caption, keeping the worktree findable on disk.
    func testBranchDiffersFromDirectoryShowsBoth() {
        let labels = WorktreeLabels(branch: "fix-login-123", directory: "happy-otter")

        XCTAssertEqual(labels.primary, "fix-login-123")
        XCTAssertEqual(labels.secondary, "happy-otter")
    }

    /// With no known branch (detached HEAD, or the branch not yet read) the row falls back to the
    /// directory name and shows no caption — repeating it would be noise.
    func testUnknownBranchFallsBackToDirectory() {
        let labels = WorktreeLabels(branch: nil, directory: "happy-otter")

        XCTAssertEqual(labels.primary, "happy-otter")
        XCTAssertNil(labels.secondary)
    }

    // MARK: - Pull request line (f-116)

    /// No PR number (the default) means no PR line — the row is unchanged from the #72 behavior.
    func testNoPullRequestHasNoPRLine() {
        let labels = WorktreeLabels(branch: "fix-login-123", directory: "happy-otter")

        XCTAssertNil(labels.pullRequest)
        XCTAssertNil(labels.pullRequestTitle)
    }

    /// A PR on a `pr-N`-style worktree (branch differs from folder) shows all three lines: PR, branch,
    /// then the folder as the caption. The PR line is formatted `#NNN` plus the title beside it (f-191).
    func testPullRequestShowsThreeLinesWhenBranchDiffersFromDirectory() {
        let labels = WorktreeLabels(
            pullRequestNumber: 116, pullRequestTitle: "Add PR to worktrees",
            branch: "add-pr-to-worktrees", directory: "pr-116")

        XCTAssertEqual(labels.pullRequest, "#116")
        XCTAssertEqual(labels.pullRequestTitle, "Add PR to worktrees")
        XCTAssertEqual(labels.primary, "add-pr-to-worktrees")
        XCTAssertEqual(labels.secondary, "pr-116")
    }

    /// A PR on a fresh worktree (branch == folder) still collapses the redundant directory line — the
    /// row shows PR then branch, not the branch name twice.
    func testPullRequestCollapsesDirectoryWhenItEqualsBranch() {
        let labels = WorktreeLabels(
            pullRequestNumber: 42, pullRequestTitle: "Fix the otter",
            branch: "happy-otter", directory: "happy-otter")

        XCTAssertEqual(labels.pullRequest, "#42")
        XCTAssertEqual(labels.primary, "happy-otter")
        XCTAssertNil(labels.secondary)
    }

    // MARK: - Pull request title (f-191)

    /// A blank or whitespace-only title (which `gh` shouldn't return) is dropped rather than rendering as
    /// a stray gap after the number; the number line itself stays.
    func testBlankPullRequestTitleIsDropped() {
        for blank in ["", "   ", "\n"] {
            let labels = WorktreeLabels(
                pullRequestNumber: 42, pullRequestTitle: blank, branch: "b", directory: "d")

            XCTAssertEqual(labels.pullRequest, "#42")
            XCTAssertNil(labels.pullRequestTitle, "expected \(blank.debugDescription) to be dropped")
        }
    }

    /// A title is trimmed, so stray leading/trailing whitespace can't push it off the number.
    func testPullRequestTitleIsTrimmed() {
        let labels = WorktreeLabels(
            pullRequestNumber: 42, pullRequestTitle: "  Fix the otter\n", branch: "b", directory: "d")

        XCTAssertEqual(labels.pullRequestTitle, "Fix the otter")
    }

    /// A title without a number has no line to sit on, so it's ignored — the row can't show a bare title.
    func testTitleWithoutNumberIsIgnored() {
        let labels = WorktreeLabels(pullRequestTitle: "Orphan", branch: "b", directory: "d")

        XCTAssertNil(labels.pullRequest)
        XCTAssertNil(labels.pullRequestTitle)
    }

    // MARK: - Pull request author (f-237)

    /// Someone else's PR names its author on the caption line, beside the directory — kept a separate
    /// field from `secondary` so the row can truncate the folder name without cutting the login.
    func testAuthorAccompaniesTheDirectoryCaption() {
        let labels = WorktreeLabels(
            pullRequestNumber: 237, pullRequestTitle: "Add the PR author", pullRequestAuthor: "octocat",
            viewerLogin: "adimoldovan", branch: "add-pr-author", directory: "pr-237")

        XCTAssertEqual(labels.secondary, "pr-237")
        XCTAssertEqual(labels.pullRequestAuthor, "octocat")
    }

    /// With the directory line collapsed (branch == folder) the author still shows — it's the caption on
    /// its own, not a suffix to a folder name that happens to differ.
    func testAuthorShowsWhenDirectoryCollapses() {
        let labels = WorktreeLabels(
            pullRequestNumber: 237, pullRequestAuthor: "octocat", viewerLogin: "adimoldovan",
            branch: "happy-otter", directory: "happy-otter")

        XCTAssertNil(labels.secondary)
        XCTAssertEqual(labels.pullRequestAuthor, "octocat")
    }

    /// My own PR — nearly every worktree — doesn't name me. GitHub logins are case-insensitive, so a
    /// differently-cased login is still me.
    func testOwnAuthorIsDropped() {
        for login in ["adimoldovan", "AdiMoldovan"] {
            let labels = WorktreeLabels(
                pullRequestNumber: 237, pullRequestAuthor: login, viewerLogin: "adimoldovan",
                branch: "add-pr-author", directory: "pr-237")

            XCTAssertNil(labels.pullRequestAuthor, "expected \(login) to read as me")
            XCTAssertEqual(labels.secondary, "pr-237")
        }
    }

    /// While the viewer login is unresolved the author is withheld, not shown: "is this me?" can't be
    /// answered yet, and showing every author on launch only to retract my own a tick later would flicker
    /// a name onto every row.
    func testUnknownViewerWithholdsTheAuthor() {
        let labels = WorktreeLabels(
            pullRequestNumber: 237, pullRequestAuthor: "octocat", branch: "b", directory: "d")

        XCTAssertNil(labels.pullRequestAuthor)
        XCTAssertEqual(labels.secondary, "d")
    }

    /// A blank author (which `gh` shouldn't return) is dropped rather than rendering as a stray separator.
    func testBlankAuthorIsDropped() {
        for blank in ["", "   ", "\n"] {
            let labels = WorktreeLabels(
                pullRequestNumber: 237, pullRequestAuthor: blank, viewerLogin: "adimoldovan",
                branch: "b", directory: "d")

            XCTAssertNil(labels.pullRequestAuthor, "expected \(blank.debugDescription) to be dropped")
        }
    }

    /// An author login is trimmed, like the title.
    func testAuthorIsTrimmed() {
        let labels = WorktreeLabels(
            pullRequestNumber: 237, pullRequestAuthor: "  octocat\n", viewerLogin: "adimoldovan",
            branch: "b", directory: "d")

        XCTAssertEqual(labels.pullRequestAuthor, "octocat")
    }

    /// An author without a number has no PR to belong to, so it's ignored — matching how a bare title is.
    func testAuthorWithoutNumberIsIgnored() {
        let labels = WorktreeLabels(
            pullRequestAuthor: "octocat", viewerLogin: "adimoldovan", branch: "b", directory: "d")

        XCTAssertNil(labels.pullRequestAuthor)
        XCTAssertEqual(labels.secondary, "d")
    }
}
