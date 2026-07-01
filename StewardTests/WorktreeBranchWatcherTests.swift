import XCTest
@testable import Steward

/// Unit tests for `WorktreeBranchWatcher.isBranchRefPath`: the filter that decides whether an
/// FSEvents path under a repo's `.git` is one a branch *name* change touches, so the sidebar only
/// rereads worktree branches (#72) on the relevant `.git` writes rather than every one.
final class WorktreeBranchWatcherTests: XCTestCase {
    /// The repo's own symbolic HEAD — rewritten when the checked-out branch is renamed — is watched.
    func testRepoHeadIsBranchRef() {
        XCTAssertTrue(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/HEAD"))
    }

    /// A linked worktree's HEAD lives under `worktrees/<name>/HEAD` in the parent's `.git`; renaming
    /// that worktree's branch rewrites it, so it must count.
    func testWorktreeHeadIsBranchRef() {
        XCTAssertTrue(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/worktrees/fix-login/HEAD"))
    }

    /// A loose ref under `refs/heads/` moves on a rename (new name created, old deleted).
    func testLooseHeadRefIsBranchRef() {
        XCTAssertTrue(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/refs/heads/fix-login"))
    }

    /// `packed-refs` is rewritten when a packed branch is renamed.
    func testPackedRefsIsBranchRef() {
        XCTAssertTrue(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/packed-refs"))
    }

    /// The high-frequency `.git` writes a branch rename never involves are ignored, so a terminal
    /// running `git status`/commit/fetch doesn't churn the sidebar.
    func testNonBranchGitWritesIgnored() {
        XCTAssertFalse(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/index"))
        XCTAssertFalse(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/FETCH_HEAD"))
        XCTAssertFalse(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/objects/ab/cdef"))
        XCTAssertFalse(WorktreeBranchWatcher.isBranchRefPath("/repo/.git/refs/tags/v1"))
    }
}
