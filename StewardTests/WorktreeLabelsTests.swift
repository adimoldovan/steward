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
}
