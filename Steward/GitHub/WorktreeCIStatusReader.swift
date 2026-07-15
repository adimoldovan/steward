import Foundation

/// Polls one pull request *by number* (f-118, f-119) for a worktree sidebar row: its GitHub Actions CI
/// status (the colored dot leading the PR line) and its current lifecycle state (the Merged/Closed
/// badge). One `gh pr view <number>` per open-PR worktree — keyed off the PR number the row already knows
/// from discovery — via `LoginShellCLI`, the shared runner the other GitHub readers use.
///
/// Queries the specific PR by number rather than listing the whole repo's open PRs and matching by head
/// branch: on a large repo (hundreds of open PRs, dozens of checks each) asking `gh pr list` for every
/// open PR's `statusCheckRollup` at once overwhelms GitHub's GraphQL backend and returns HTTP 504 — which
/// the reader can only treat as "no data", so *every* worktree in that repo silently loses its dot.
/// Fetching the one PR we care about keeps each query small and fast, and it's what lets this poll also
/// carry the PR's fresh `state` cheaply (see below).
///
/// Separate from `WorktreePullRequestsReader` on purpose: that reader *discovers* which PR (if any) a
/// worktree's branch has — a rarely-changing fact read only at lifecycle points. This one *polls* the
/// already-known PR: CI status changes during a run, and the PR can merge/close under the poll, so both
/// are re-read here (via `WorktreeCIStatusDetector`) rather than waiting for the next discovery pass.
enum WorktreeCIStatusReader {
    /// The fields the view requests. `statusCheckRollup` is `gh`'s per-PR array of check runs and legacy
    /// statuses (reduced to the dot); `state` drives the Merged/Closed badge; `number`/`title`/`url`/
    /// `headRefName` let the poll republish a complete, fresher `WorktreePullRequest` — the row prefers the
    /// poll's PR over the discovered one, so dropping `title` here would blank the title (f-191) on the
    /// next tick. `--json` makes `gh` emit the machine-readable object `parse` decodes.
    static let jsonFields = "number,title,url,headRefName,state,statusCheckRollup"

    /// View PR `number`'s state and check rollup. `gh` is the per-workspace `resolvedGhCommand` (e.g.
    /// `ghe` for enterprise). Pure, so it's unit-testable without shelling out.
    static func viewCommand(gh: String, number: Int) -> String {
        "\(gh) pr view \(number) --json \(jsonFields)"
    }

    /// Read PR `number` in `repoRoot` into a `WorktreeCIPoll` (its fresh PR + dot status), or nil when the
    /// read fails (not a GitHub repo, `gh` missing/unauthenticated, PR not found, timeout, unparseable
    /// output) — the row then keeps its discovered PR and shows no dot, never an error. Runs `gh` off the
    /// main thread.
    static func read(repoRoot: URL, gh: String, number: Int) async -> WorktreeCIPoll? {
        switch await LoginShellCLI.run(viewCommand(gh: gh, number: number), workingDirectory: repoRoot) {
        case .launchFailed, .timedOut:
            return nil
        case .completed(let status, let stdout, _):
            guard status == 0 else { return nil }
            // Raw stdout first (the clean case), then a brace-slice fallback for a login-interactive shell
            // that prepends rc-file chatter on stdout (see `LoginShellCLI.jsonObjectSlice`) — `gh pr view`
            // emits a JSON *object*, so the `{`…`}` slice, not the array slice `gh pr list` uses.
            guard let checks = parse(stdout) ?? parse(LoginShellCLI.jsonObjectSlice(of: stdout)) else {
                return nil
            }
            return WorktreeCIPoll(pullRequest: checks.pullRequest, ciStatus: checks.ciStatus)
        }
    }

    /// Decode `gh pr view`'s JSON object. Returns the decoded wrapper, or `nil` if the bytes weren't the
    /// expected JSON (so `read` can fall back to the brace-slice before giving up). Lenient per rollup
    /// element (via `Lenient`, shared with the pane parsers): one malformed check is dropped, not fatal to
    /// the rest.
    static func parse(_ output: Data) -> PullRequestChecks? {
        try? JSONDecoder().decode(PullRequestChecks.self, from: output)
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> PullRequestChecks? {
        parse(Data(output.utf8))
    }
}

/// One open-PR worktree's polled snapshot (f-118, f-119): the fresher `WorktreePullRequest` (whose `state`
/// may have moved to merged/closed under the poll) and its GitHub Actions dot status. A plain `Sendable`
/// value so the off-main poller can carry it across actors; the row prefers this over the unpolled
/// discovered PR when present.
struct WorktreeCIPoll: Equatable, Sendable {
    /// The PR as re-read by number: same `#NNN`/url/head as discovery, but with the current `state` — so a
    /// merge/close is reflected on the poll rather than only at the next discovery pass.
    let pullRequest: WorktreePullRequest

    /// The GitHub Actions dot status, or nil when the PR has no Actions checks *or* is no longer open (a
    /// merged/closed PR's CI is historical — badge only, no dot; see `PullRequestChecks.ciStatus`).
    let ciStatus: WorktreeCIStatus?
}

/// One PR decoded from `gh pr view --json …,statusCheckRollup`. The rollup elements are decoded
/// per-element-lenient (`Lenient`) so a single malformed check can't drop the whole result — it just
/// doesn't count toward the status. Field names match `gh`'s JSON keys so a plain `JSONDecoder` maps them.
struct PullRequestChecks: Decodable {
    let number: Int
    let title: String
    let url: URL
    let headRefName: String
    let state: WorktreePullRequestState
    let statusCheckRollup: [Lenient<CIStatusCheck>]

    /// The fresh PR value for the row (`#NNN <title>` line, Merged/Closed badge, "Open Pull Request" menu).
    var pullRequest: WorktreePullRequest {
        WorktreePullRequest(
            number: number, title: title, url: url, headRefName: headRefName, state: state)
    }

    /// The GitHub Actions dot status, or nil for no dot. Only an *open* PR gets a dot: a merged/closed
    /// PR's checks are historical and the row already marks it with a badge (f-118/f-119 scope), so its
    /// rollup is not reduced.
    var ciStatus: WorktreeCIStatus? {
        guard state == .open else { return nil }
        return WorktreeCIStatus.reduce(statusCheckRollup.decodedValues(of: "CI check"))
    }
}
