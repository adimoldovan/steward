import XCTest
@testable import Steward

/// `WorktreeBranchDetector.merge` — the fold that decides what a batch of branch reads does to the map.
/// That map is the root of the sidebar's GitHub chain (branch → PR → CI poll → the pinned "Pull Request"
/// tab), so a *failed* read must never blank it, while a definitive "no branch" still must clear it.
/// Which real git failure lands on which is pinned by `GitWorktreeServiceTests.readBranch…` instead.
/// `WorktreePullRequestDetector`'s own statics live in `WorktreeScanFreshnessTests`.
final class WorktreeBranchDetectorTests: XCTestCase {
    // MARK: - merge

    /// The three result kinds: `found` updates, `absent` clears, `failed` keeps the last-known branch.
    func testMergeAppliesEachResultKind() {
        let found = "found", detached = "detached", unreadable = "unreadable"
        let merged = WorktreeBranchDetector.merge(
            current: [found: "old", detached: "feature", unreadable: "feature"],
            liveIDs: [found, detached, unreadable],
            results: [found: .found("new"), detached: .absent, unreadable: .failed])
        XCTAssertEqual(merged[found], "new")
        XCTAssertNil(merged[detached])
        XCTAssertEqual(merged[unreadable], "feature")
    }

    /// A worktree not in this batch at all (nothing came back for it) keeps its branch.
    func testMergeKeepsWorktreesMissingFromTheBatch() {
        let id = "id"
        XCTAssertEqual(
            WorktreeBranchDetector.merge(current: [id: "main"], liveIDs: [id], results: [:])[id],
            "main")
    }

    /// A worktree that no longer exists drops out even though it still has a cached branch.
    func testMergeDropsRemovedWorktrees() {
        let gone = "gone", live = "live"
        let merged = WorktreeBranchDetector.merge(
            current: [gone: "a", live: "b"], liveIDs: [live], results: [:])
        XCTAssertNil(merged[gone])
        XCTAssertEqual(merged[live], "b")
    }

    /// A first read for a worktree with no prior entry lands.
    func testMergeAddsNewlyReadBranch() {
        let id = "id"
        XCTAssertEqual(
            WorktreeBranchDetector.merge(current: [:], liveIDs: [id], results: [id: .found("main")])[id],
            "main")
    }

    /// An all-`failed` batch leaves the map byte-identical, so `refresh`'s no-op guard suppresses the
    /// publish entirely — no `branchByID` change, so no PR refresh and no CI re-scope downstream.
    func testMergeOfAnAllFailedBatchChangesNothing() {
        let a = "a", b = "b"
        let current = [a: "one", b: "two"]
        XCTAssertEqual(
            WorktreeBranchDetector.merge(
                current: current, liveIDs: [a, b], results: [a: .failed, b: .failed]),
            current)
    }
}
