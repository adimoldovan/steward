import Foundation

/// The GitHub Actions CI outcome for a worktree's open pull request (f-118), shown as a colored dot
/// leading the PR line on the worktree's sidebar row (f-191): green when the run passed, yellow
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
        let actions = latestAttempts(of: checks.filter(\.isGitHubActions))
        guard !actions.isEmpty else { return nil }
        if actions.contains(where: \.isFailure) { return .failed }
        if actions.contains(where: \.isRunning) { return .running }
        return .passed
    }

    /// Keep only the most recent attempt of each check. A PR's `statusCheckRollup` carries *every*
    /// check run on the head commit, superseded ones included: one commit can get two runs of the same
    /// workflow — a re-run, or a second triggering event (`labeled`, `ready_for_review`) — and the
    /// workflow's concurrency group cancels the earlier while the later succeeds. Both stay in that
    /// commit's rollup forever, so reducing the raw array pins the dot red on a PR GitHub itself shows
    /// green.
    ///
    /// Identity is name + workflow — two *different* workflows can each define a job of the same name, and
    /// those are separate checks, not attempts of one. Latest wins by `startedAt`; an attempt with no start
    /// time is ordered by whether it finished (see `startOrder`), and one with no usable `name` can't be
    /// keyed at all, so it's left alone rather than collapsed against its peers — dropping an attempt we
    /// can't identify risks hiding a live failure, while keeping a stale one only costs a briefly-wrong dot
    /// that the next poll corrects.
    ///
    /// `gh pr checks` deduplicates the same way but keys on name + workflow + *triggering event*, so a
    /// workflow that runs on two events for one commit keeps both. This key is deliberately broader,
    /// because it has to be: `gh pr view --json statusCheckRollup` doesn't export the event at all, and the
    /// bug being fixed is exactly a second-event pair. The accepted consequence is that duplicates which
    /// are *concurrently valid* rather than superseded — two live runs on one SHA from a workflow with no
    /// concurrency group — collapse too, so an older failing one is hidden by a newer passing one even
    /// though GitHub still counts both. Rare, and the alternative is the permanent false red this fixes.
    private static func latestAttempts(of checks: [CIStatusCheck]) -> [CIStatusCheck] {
        var latest: [AttemptKey: CIStatusCheck] = [:]
        var unkeyed: [CIStatusCheck] = []
        for check in checks {
            guard let name = check.name, !name.isEmpty, let workflow = check.workflowName else {
                unkeyed.append(check)
                continue
            }
            let key = AttemptKey(name: name, workflow: workflow)
            if let seen = latest[key], seen.supersedes(check) { continue }
            latest[key] = check
        }
        return unkeyed + latest.values
    }

    /// What makes two rollup elements attempts of *the same* check. A struct rather than an interpolated
    /// string so a name containing the separator can't collide with a different name/workflow pair.
    private struct AttemptKey: Hashable {
        let name: String
        let workflow: String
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

    /// The check's display name (`gh`'s `name`). Together with `workflowName` it identifies *which* check
    /// a rollup element is an attempt of, so superseded attempts can be dropped (see `latestAttempts`).
    ///
    /// `var`, unlike the `let`s above, on purpose: only a `var` optional gets an implicit `nil` default in
    /// the synthesized memberwise initializer, which is what lets callers that predate this field keep
    /// constructing a `CIStatusCheck` without naming it. Tidying it to `let` breaks them.
    var name: String?

    /// When this attempt started, as `gh`'s ISO-8601 Zulu timestamp — compared as text (that format sorts
    /// chronologically) to pick the newest attempt. Read through `startTimestamp`, never directly: a check
    /// run that hasn't started yet (`QUEUED`/`WAITING`) doesn't report this as null, it reports Go's *zero
    /// time*. `var` for the same memberwise-default reason as `name`.
    var startedAt: String?

    /// `startedAt` with "hasn't started" normalized to nil, which is what the ordering reasons about.
    ///
    /// `gh` declares its `StartedAt` as a non-pointer `time.Time` and marshals it unconditionally, so a
    /// check run GitHub reports no start time for comes out as `"0001-01-01T00:00:00Z"` rather than null or
    /// absent. Left as-is that string is a *valid, very old* timestamp: a queued re-run would sort before
    /// every real attempt and lose to the passing predecessor it supersedes, showing green while a run of
    /// that check is pending — for as long as the queue lasts, which for a `WAITING` environment approval
    /// is unbounded. Empty and missing are folded in too, so hand-built values behave the same.
    var startTimestamp: String? {
        guard let startedAt, !startedAt.isEmpty, !startedAt.hasPrefix("0001-01-01") else { return nil }
        return startedAt
    }

    enum CodingKeys: String, CodingKey {
        case typename = "__typename"
        case status, conclusion, workflowName, name, startedAt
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

    /// Whether this already-kept attempt should win over `other`, another attempt of the same check (see
    /// `WorktreeCIStatus.latestAttempts`). Later `startedAt` wins, with attempts that have no timestamp
    /// placed by `startOrder`.
    ///
    /// `gh`'s timestamps are second-granularity, so a run cancelled by its workflow's concurrency group and
    /// the re-run that replaced it can report the *same* start — and there the winner must not come down to
    /// the order GitHub happened to return the two in. `tieBreak` settles that, making the comparison total:
    /// the dot is a function of the rollup's contents alone, never of their order.
    func supersedes(_ other: CIStatusCheck) -> Bool {
        let mine = (startOrder, startTimestamp ?? "", tieBreak)
        let theirs = (other.startOrder, other.startTimestamp ?? "", other.tieBreak)
        return mine >= theirs
    }

    /// Where an attempt sits when it has no start time to compare, high is newer. A still-queued attempt
    /// was just created, so it's newer than anything that has run — dropping it for an older *passing*
    /// attempt would show green while a run is pending. One that reached a conclusion without ever starting
    /// can only have been cancelled before it ran, so it's older than anything that did run. A timestamped
    /// attempt sits between them and is ordered by its timestamp.
    private var startOrder: Int {
        guard startTimestamp == nil else { return 1 }
        return isRunning ? 2 : 0
    }

    /// Which of two attempts that started in the same second to believe, high wins. A failure ranks last —
    /// picking the cancelled half of a cancelled/re-run pair would reinstate the very red-dot bug the
    /// deduplication exists to fix. An unfinished attempt outranks a passed one so a tie resolves toward the
    /// more cautious dot (yellow, not green) rather than claiming a pass that may not hold.
    private var tieBreak: Int {
        if isFailure { return 0 }
        return isRunning ? 2 : 1
    }
}
