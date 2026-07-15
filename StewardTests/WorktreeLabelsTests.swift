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
}
