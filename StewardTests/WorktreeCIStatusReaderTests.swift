import XCTest
@testable import Steward

/// Unit tests for the pure worktree-CI logic behind the sidebar's PR CI dot (f-118):
/// `WorktreeCIStatus.reduce`'s GitHub-Actions filtering and failure→running→passed precedence,
/// `WorktreeCIStatusReader.parse`'s JSON decode of `statusCheckRollup`, and `listCommand`'s shape. The
/// process runner and the SwiftUI dot aren't exercised here — like the other readers, only the pure
/// logic is unit-tested.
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

    // MARK: - parse + mapByHead

    /// A typical `gh pr list --json number,headRefName,statusCheckRollup` array decodes and folds into a
    /// per-head-branch status map, keeping only branches with GitHub Actions checks.
    func testParsesAndMapsByHead() {
        let json = """
        [
          {"number": 1, "headRefName": "green-branch", "statusCheckRollup": [
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS", "workflowName": "CI"}
          ]},
          {"number": 2, "headRefName": "running-branch", "statusCheckRollup": [
            {"__typename": "CheckRun", "status": "IN_PROGRESS", "conclusion": null, "workflowName": "CI"}
          ]},
          {"number": 3, "headRefName": "red-branch", "statusCheckRollup": [
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE", "workflowName": "CI"}
          ]},
          {"number": 4, "headRefName": "no-actions-branch", "statusCheckRollup": [
            {"__typename": "StatusContext", "state": "SUCCESS", "context": "ci/other"}
          ]},
          {"number": 5, "headRefName": "no-ci-branch", "statusCheckRollup": []}
        ]
        """

        let map = WorktreeCIStatusReader.mapByHead(WorktreeCIStatusReader.parse(json)!)

        XCTAssertEqual(map["green-branch"], .passed)
        XCTAssertEqual(map["running-branch"], .running)
        XCTAssertEqual(map["red-branch"], .failed)
        // A branch with no GitHub Actions checks is absent from the map (no dot), not a key with nil.
        XCTAssertNil(map["no-actions-branch"])
        XCTAssertNil(map["no-ci-branch"])
    }

    /// One malformed rollup element is dropped, not fatal: the rest of the PR's checks still reduce, so a
    /// good check keeps driving the dot.
    func testOneBadRollupElementIsSkipped() {
        let json = """
        [
          {"number": 1, "headRefName": "a", "statusCheckRollup": [
            {"status": "COMPLETED", "conclusion": "SUCCESS", "workflowName": "CI"},
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE", "workflowName": "CI"}
          ]}
        ]
        """
        // The first element is missing `__typename` (required), so it's dropped; the failing one remains.
        let map = WorktreeCIStatusReader.mapByHead(WorktreeCIStatusReader.parse(json)!)
        XCTAssertEqual(map["a"], .failed)
    }

    /// An empty array is a valid result (no open PRs) — decoded as `[]`, not `nil`.
    func testEmptyArrayDecodesToEmpty() {
        XCTAssertEqual(WorktreeCIStatusReader.parse("[]")?.count, 0)
    }

    /// Malformed / non-JSON output returns `nil` so the reader tries the bracket-slice fallback before
    /// giving up.
    func testMalformedReturnsNil() {
        XCTAssertNil(WorktreeCIStatusReader.parse("not json"))
        XCTAssertNil(WorktreeCIStatusReader.parse(""))
    }

    // MARK: - command

    /// The list is repo-scoped (`gh pr list`, no `--repo`), scoped to open PRs (f-118: CI is polled only
    /// for actionable open PRs), and asks for the head branch and the check rollup it reduces.
    func testListCommandScopeAndFields() {
        let command = WorktreeCIStatusReader.listCommand(gh: "gh")

        XCTAssertTrue(command.contains("gh pr list"))
        XCTAssertTrue(command.contains("--state open"))
        XCTAssertTrue(command.contains("--json \(WorktreeCIStatusReader.jsonFields)"))
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("statusCheckRollup"))
        XCTAssertTrue(WorktreeCIStatusReader.jsonFields.contains("headRefName"))
        XCTAssertFalse(command.contains("--repo"))
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the command rather than being
    /// appended, so the workspace's aliased CLI runs.
    func testListCommandUsesTheGivenGhOverride() {
        let command = WorktreeCIStatusReader.listCommand(gh: "ghe")

        XCTAssertTrue(command.hasPrefix("ghe pr list"))
        XCTAssertFalse(command.contains("gh pr list"))
    }

    // MARK: - buildGroups scoping (f-118: open PRs only)

    /// A worktree whose branch has an OPEN PR is polled; merged/closed PRs are excluded (they already show
    /// a state badge, and their CI is historical), and a worktree with no PR at all is excluded.
    func testBuildGroupsIncludesOnlyOpenPRWorktrees() {
        let workspaces = [
            worktree(id: "wt-open", parent: "repo"),
            worktree(id: "wt-merged", parent: "repo"),
            worktree(id: "wt-closed", parent: "repo"),
            worktree(id: "wt-nopr", parent: "repo"),
        ]
        let branches = [
            "wt-open": "open-branch", "wt-merged": "merged-branch",
            "wt-closed": "closed-branch", "wt-nopr": "nopr-branch",
        ]
        let prs = [
            "wt-open": pr(number: 1, head: "open-branch", state: .open),
            "wt-merged": pr(number: 2, head: "merged-branch", state: .merged),
            "wt-closed": pr(number: 3, head: "closed-branch", state: .closed),
        ]

        let groups = WorktreeCIStatusDetector.buildGroups(workspaces, branches: branches, pullRequests: prs)

        let ids = groups.flatMap { $0.items.map(\.id) }.sorted()
        XCTAssertEqual(ids, ["wt-open"])
    }

    /// A worktree with an open PR but no known branch yet is skipped (nothing to match a PR head against),
    /// as is a top-level workspace with no parent repo.
    func testBuildGroupsSkipsBranchlessAndParentless() {
        let workspaces = [
            worktree(id: "wt-nobranch", parent: "repo"),
            Workspace(id: "repo", name: "Repo", path: "~/repo"), // parentless top-level
        ]
        let prs = [
            "wt-nobranch": pr(number: 1, head: "b", state: .open),
            "repo": pr(number: 2, head: "main", state: .open),
        ]

        // wt-nobranch has an open PR but no entry in `branches`; the parentless repo has no parentID.
        let groups = WorktreeCIStatusDetector.buildGroups(workspaces, branches: [:], pullRequests: prs)

        XCTAssertTrue(groups.isEmpty)
    }

    /// Two open-PR worktrees of the same repo collapse into one group (one `gh` call per repo), carrying
    /// both (id, branch) pairs.
    func testBuildGroupsCollapsesWorktreesOfOneRepo() {
        let workspaces = [
            worktree(id: "wt-a", parent: "repo"),
            worktree(id: "wt-b", parent: "repo"),
        ]
        let branches = ["wt-a": "branch-a", "wt-b": "branch-b"]
        let prs = [
            "wt-a": pr(number: 1, head: "branch-a", state: .open),
            "wt-b": pr(number: 2, head: "branch-b", state: .open),
        ]

        let groups = WorktreeCIStatusDetector.buildGroups(workspaces, branches: branches, pullRequests: prs)

        XCTAssertEqual(groups.count, 1)
        XCTAssertEqual(groups.first?.items.map(\.id).sorted(), ["wt-a", "wt-b"])
    }

    // MARK: - helpers

    /// A GitHub Actions check run (non-empty `workflowName`) with the given lifecycle/result.
    private func check(status: String?, conclusion: String?) -> CIStatusCheck {
        CIStatusCheck(typename: "CheckRun", status: status, conclusion: conclusion, workflowName: "CI")
    }

    /// A linked worktree under `parent`.
    private func worktree(id: String, parent: String) -> Workspace {
        Workspace(id: id, name: id, path: "~/wt/\(id)", parentID: parent)
    }

    /// A worktree PR in the given state on `head`.
    private func pr(number: Int, head: String, state: WorktreePullRequestState) -> WorktreePullRequest {
        WorktreePullRequest(
            number: number, url: URL(string: "https://example.com/\(number)")!,
            headRefName: head, state: state)
    }
}
