import XCTest
@testable import Steward

/// The per-worktree freshness policy (f-227) that stops a worktree add / foreground return from
/// re-querying `gh` for every worktree, and the `StewardSettings` parsing that makes its window
/// configurable.
final class WorktreeScanFreshnessTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 10_000)

    // MARK: - shouldRescan

    func testNeverScannedIsStale() {
        XCTAssertTrue(WorktreePullRequestDetector.shouldRescan(
            nil, branch: "main", now: now, threshold: 60))
    }

    func testWithinWindowIsFresh() {
        let last = WorktreePullRequestDetector.ScanStamp(branch: "main", at: now.addingTimeInterval(-30))
        XCTAssertFalse(WorktreePullRequestDetector.shouldRescan(
            last, branch: "main", now: now, threshold: 60))
    }

    func testPastWindowIsStale() {
        let last = WorktreePullRequestDetector.ScanStamp(branch: "main", at: now.addingTimeInterval(-61))
        XCTAssertTrue(WorktreePullRequestDetector.shouldRescan(
            last, branch: "main", now: now, threshold: 60))
    }

    /// A branch change re-queries immediately even inside the window — the cached PR is for the old branch.
    func testBranchChangeIsStaleEvenWhenRecent() {
        let last = WorktreePullRequestDetector.ScanStamp(branch: "old", at: now.addingTimeInterval(-1))
        XCTAssertTrue(WorktreePullRequestDetector.shouldRescan(
            last, branch: "new", now: now, threshold: 60))
    }

    /// A zero window means always re-scan (the guard disabled), even for a scan taken "now".
    func testZeroThresholdAlwaysStale() {
        let last = WorktreePullRequestDetector.ScanStamp(branch: "main", at: now)
        XCTAssertTrue(WorktreePullRequestDetector.shouldRescan(
            last, branch: "main", now: now, threshold: 0))
    }

    // MARK: - merge (carry-forward / clear / keep-on-failure)

    private func pr(_ number: Int) -> WorktreePullRequest {
        WorktreePullRequest(
            number: number, title: "PR \(number)", url: URL(string: "https://x/\(number)")!,
            headRefName: "branch-\(number)", state: .open)
    }

    /// A found PR updates, a definitive absent clears the row, a failed read keeps the last-known PR, and
    /// a worktree not queried this batch (fresh-skipped) keeps its value.
    func testMergeAppliesEachResultKind() {
        let a = "a", b = "b", c = "c", fresh = "fresh"
        let current = [a: pr(1), b: pr(2), c: pr(3), fresh: pr(9)]
        let merged = WorktreePullRequestDetector.merge(
            current: current,
            currentIDs: [a, b, c, fresh],
            results: [a: .found(pr(11)), b: .absent, c: .failed])
        XCTAssertEqual(merged.map[a], pr(11))          // found → updated
        XCTAssertNil(merged.map[b])                    // absent → cleared
        XCTAssertEqual(merged.map[c], pr(3))           // failed → kept
        XCTAssertEqual(merged.map[fresh], pr(9))       // not queried → kept
        XCTAssertEqual(merged.scanned, [a, b])         // only found/absent are "definitively scanned"
    }

    /// A worktree gone from `currentIDs` (removed) drops out even if it still has a cached PR.
    func testMergeDropsRemovedWorktrees() {
        let gone = "gone", live = "live"
        let merged = WorktreePullRequestDetector.merge(
            current: [gone: pr(1), live: pr(2)],
            currentIDs: [live],
            results: [:])
        XCTAssertNil(merged.map[gone])
        XCTAssertEqual(merged.map[live], pr(2))
        XCTAssertTrue(merged.scanned.isEmpty)
    }

    /// A newly-found PR on a worktree with no prior entry is added.
    func testMergeAddsNewlyFound() {
        let id = "id"
        let merged = WorktreePullRequestDetector.merge(
            current: [:], currentIDs: [id], results: [id: .found(pr(5))])
        XCTAssertEqual(merged.map[id], pr(5))
        XCTAssertEqual(merged.scanned, [id])
    }

    // MARK: - liveWorktreeIDs

    /// The PR map's retention scope is "still exists", independent of any branch map: a worktree whose
    /// branch is momentarily unknown stays in scope and keeps its PR. Plain worktrees (no git, no PR) and
    /// top-level workspaces are out.
    func testLiveWorktreeIDsCoverEveryGitBackedWorktree() {
        let root = Workspace(id: "root", name: "root", path: "/tmp/root")
        let worktree = Workspace(id: "wt", name: "wt", path: "/tmp/root/wt", parentID: root.id)
        let plain = Workspace(
            id: "plain", name: "plain", path: "/tmp/root", parentID: root.id, plainWorktree: true)

        let ids = WorktreePullRequestDetector.liveWorktreeIDs([root, worktree, plain])
        XCTAssertEqual(ids, [worktree.id])
    }

    /// An archived worktree drops out of the PR map (f-239). It stays in the store for its retention week
    /// but draws no row, so holding its PR would only keep the CI poller running `gh pr view` against
    /// something invisible — the retention scope is "still exists *and* still shown".
    func testLiveWorktreeIDsExcludeArchivedWorktrees() {
        let root = Workspace(id: "root", name: "root", path: "/tmp/root")
        let live = Workspace(id: "live", name: "live", path: "/tmp/root/live", parentID: root.id)
        var archived = Workspace(
            id: "archived", name: "archived", path: "/tmp/root/archived", parentID: root.id)
        archived.archivedAt = Date()

        let ids = WorktreePullRequestDetector.liveWorktreeIDs([root, live, archived])
        XCTAssertEqual(ids, [live.id])
    }

    // MARK: - StewardSettings loading

    private func write(_ json: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("settings-\(UUID().uuidString).json")
        try json.write(to: url, atomically: true, encoding: .utf8)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    func testMissingFileYieldsDefaults() {
        let missing = FileManager.default.temporaryDirectory
            .appendingPathComponent("does-not-exist-\(UUID().uuidString).json")
        XCTAssertEqual(StewardSettings.load(from: missing), .default)
    }

    func testPartialFileFillsMissingFieldsFromDefault() throws {
        let url = try write(#"{ "worktreeScanFreshnessSeconds": 120 }"#)
        let s = StewardSettings.load(from: url)
        XCTAssertEqual(s.worktreeScanFreshnessSeconds, 120)
        XCTAssertEqual(s.autoPullMinIntervalSeconds, StewardSettings.default.autoPullMinIntervalSeconds)
        XCTAssertEqual(s.ciSettledSweepEveryTicks, StewardSettings.default.ciSettledSweepEveryTicks)
    }

    /// A hand-edit typo (negative interval, zero/negative tick or sweep) falls back to the safe default
    /// rather than poisoning the poller; a zero freshness is a valid "always re-scan" choice and is kept.
    func testInvalidValuesFallBackButZeroFreshnessKept() throws {
        let url = try write(#"""
        {
          "worktreeScanFreshnessSeconds": 0,
          "remoteListFreshnessSeconds": -1,
          "autoPullMinIntervalSeconds": -5,
          "ciPollBaseTickSeconds": 0,
          "ciSettledSweepEveryTicks": 0,
          "maxConcurrentShellQueries": 0
        }
        """#)
        let s = StewardSettings.load(from: url)
        XCTAssertEqual(s.worktreeScanFreshnessSeconds, 0)
        XCTAssertEqual(
            s.remoteListFreshnessSeconds, StewardSettings.default.remoteListFreshnessSeconds)
        XCTAssertEqual(s.autoPullMinIntervalSeconds, StewardSettings.default.autoPullMinIntervalSeconds)
        XCTAssertEqual(s.ciPollBaseTickSeconds, StewardSettings.default.ciPollBaseTickSeconds)
        XCTAssertEqual(s.ciSettledSweepEveryTicks, StewardSettings.default.ciSettledSweepEveryTicks)
        XCTAssertEqual(s.maxConcurrentShellQueries, StewardSettings.default.maxConcurrentShellQueries)
    }

    /// Zero is a valid choice for the pane freshness too — the template documents it as "fetch on every
    /// visit", so it must decode as 0 rather than folding back to the default like a negative does.
    func testZeroRemoteListFreshnessIsKept() throws {
        let url = try write(#"{ "remoteListFreshnessSeconds": 0 }"#)
        XCTAssertEqual(StewardSettings.load(from: url).remoteListFreshnessSeconds, 0)
    }

    /// A sub-second base tick would busy-loop the poll timer, so it folds back to the default rather than
    /// being accepted like a positive-but-tiny value.
    func testSubSecondBaseTickFallsBack() throws {
        let url = try write(#"{ "ciPollBaseTickSeconds": 0.1 }"#)
        XCTAssertEqual(
            StewardSettings.load(from: url).ciPollBaseTickSeconds,
            StewardSettings.default.ciPollBaseTickSeconds)
    }

    /// An absurd concurrency cap is clamped to the ceiling, so a fat-fingered value can't reinstate the
    /// unbounded first-scan burst the cap exists to prevent.
    func testMaxConcurrentShellQueriesClampedToCeiling() throws {
        let url = try write(#"{ "maxConcurrentShellQueries": 1000 }"#)
        XCTAssertEqual(StewardSettings.load(from: url).maxConcurrentShellQueries, 32)
    }

    /// The auto-created file (first-launch template) must parse back to exactly `.default` — the guard
    /// that its commented values don't drift from the constants they document. The value check alone
    /// wouldn't catch a *dropped* key (lenient decode fills it from `.default`), so also assert every key
    /// is present, so a template missing one fails loudly rather than shipping an undocumented knob.
    func testDefaultFileContentsRoundTripsToDefaults() throws {
        let url = try write(StewardSettings.defaultFileContents)
        XCTAssertEqual(StewardSettings.load(from: url), .default)

        for key in ["worktreeScanFreshnessSeconds", "remoteListFreshnessSeconds",
                    "autoPullMinIntervalSeconds", "ciPollBaseTickSeconds", "ciSettledSweepEveryTicks",
                    "maxConcurrentShellQueries"] {
            XCTAssertTrue(
                StewardSettings.defaultFileContents.contains("\"\(key)\""),
                "template is missing key \(key)")
        }
    }

    /// `createFileIfAbsent` writes the template where none exists, and the result loads as `.default`.
    func testCreateFileWritesTemplateWhenAbsent() {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("new-\(UUID().uuidString)/settings.json")
        addTeardownBlock { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        StewardSettings.createFileIfAbsent(at: url)
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        XCTAssertEqual(StewardSettings.load(from: url), .default)
    }

    /// It never overwrites a user's edited file.
    func testCreateFileDoesNotOverwriteExisting() throws {
        let url = try write(#"{ "autoPullMinIntervalSeconds": 123 }"#)
        StewardSettings.createFileIfAbsent(at: url)
        XCTAssertEqual(StewardSettings.load(from: url).autoPullMinIntervalSeconds, 123)
    }

    /// `//` comments and trailing commas are tolerated, matching `workspaces.json`.
    func testJSON5CommentsAndTrailingCommaTolerated() throws {
        let url = try write(#"""
        {
          // sidebar polling
          "autoPullMinIntervalSeconds": 90,
        }
        """#)
        XCTAssertEqual(StewardSettings.load(from: url).autoPullMinIntervalSeconds, 90)
    }
}
