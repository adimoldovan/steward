import Foundation

/// The GitHub Actions CI outcome for a worktree's open pull request (f-118), shown as a colored dot
/// right after the `PR #NNN` line on the worktree's sidebar row: green when the run passed, yellow
/// while it's running, red when it failed. Absent (no dot) when the PR has no GitHub Actions checks.
///
/// A plain `Sendable` value (no view or process coupling) so the off-main poller can carry it across
/// actors and the reducer stays unit-testable; the row maps each case to a color.
enum WorktreeCIStatus: Equatable, Sendable {
    /// Every GitHub Actions check finished without a failing conclusion — green dot.
    case passed

    /// At least one GitHub Actions check is still queued or in progress (and none have failed yet) —
    /// yellow dot.
    case running

    /// At least one GitHub Actions check finished with a failing conclusion — red dot. Failure wins over
    /// a still-running check (f-118 decision): a problem is surfaced immediately, not after slow jobs
    /// settle.
    case failed

    /// Collapse a PR's `statusCheckRollup` into the single dot status, or `nil` when the PR has no
    /// GitHub Actions checks (so the row shows no dot). Only GitHub Actions check runs count — legacy
    /// commit statuses and other apps' check runs are ignored (f-118 scope: "GitHub Actions only").
    ///
    /// Precedence is failure → running → passed: any failed Actions check makes the whole rollup red
    /// even while others run; otherwise any unfinished check is yellow; otherwise green. Pure, so the
    /// precedence is unit-testable without shelling out to `gh`.
    static func reduce(_ checks: [CIStatusCheck]) -> WorktreeCIStatus? {
        let actions = checks.filter(\.isGitHubActions)
        guard !actions.isEmpty else { return nil }
        if actions.contains(where: \.isFailure) { return .failed }
        if actions.contains(where: \.isRunning) { return .running }
        return .passed
    }
}

/// One element of a PR's `gh` `statusCheckRollup` array. GitHub returns two shapes: a `CheckRun` (the
/// Checks API — GitHub Actions and other GitHub Apps) or a legacy `StatusContext` (the commit-status
/// API — Travis and the like). Only the fields the reducer needs are decoded; the rest are ignored, and
/// the `StatusContext`-only keys (`state`, `context`) are simply absent here — which is why every field
/// but `typename` is optional, so a `StatusContext` element decodes cleanly rather than being dropped.
struct CIStatusCheck: Decodable, Equatable, Sendable {
    /// `"CheckRun"` or `"StatusContext"` — GitHub's discriminator for the two rollup shapes. The only
    /// always-present field; a missing one drops the element via `Lenient`.
    let typename: String

    /// A `CheckRun`'s lifecycle: `QUEUED`, `IN_PROGRESS`, `COMPLETED`, `WAITING`, `PENDING`, `REQUESTED`.
    /// Absent for a `StatusContext`.
    let status: String?

    /// A completed `CheckRun`'s result: `SUCCESS`, `FAILURE`, `TIMED_OUT`, `CANCELLED`, `NEUTRAL`,
    /// `SKIPPED`, `ACTION_REQUIRED`, `STARTUP_FAILURE`, `STALE`. Absent (or empty) until the run finishes.
    let conclusion: String?

    /// The name of the GitHub Actions workflow this check belongs to. `gh` populates it only for Actions
    /// check runs (they belong to a workflow run); a non-Actions GitHub App's check run and every legacy
    /// `StatusContext` leave it empty/absent — so a non-empty value is the "GitHub Actions only" marker.
    let workflowName: String?

    enum CodingKeys: String, CodingKey {
        case typename = "__typename"
        case status, conclusion, workflowName
    }

    /// A GitHub Actions check run: a `CheckRun` (not a legacy status) that carries a workflow name. The
    /// f-118 scope filter — everything else is excluded from the dot.
    var isGitHubActions: Bool {
        typename == "CheckRun" && !(workflowName ?? "").isEmpty
    }

    /// A finished check whose conclusion is a failure (red). Cancelled/timed-out/stale count as failures
    /// (they aren't a clean pass); `SUCCESS`/`NEUTRAL`/`SKIPPED` do not. A still-running check isn't a
    /// failure yet, so it's gated on `COMPLETED`.
    var isFailure: Bool {
        guard status == "COMPLETED" else { return false }
        switch conclusion {
        case "FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED", "STALE":
            return true
        default:
            return false
        }
    }

    /// A check that hasn't finished (yellow): anything but `COMPLETED`. A nil status (shouldn't happen
    /// for an Actions run) reads as running rather than silently passing.
    var isRunning: Bool {
        status != "COMPLETED"
    }
}
