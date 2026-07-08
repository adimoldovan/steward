import Foundation

/// Reads a repo's open pull requests with their GitHub Actions CI status keyed by head branch (f-118),
/// so a worktree row can show a colored dot after its `PR #NNN` line. One `gh pr list` per repo — not
/// per worktree — via `LoginShellCLI`, the shared runner used by the other GitHub readers.
///
/// Separate from `WorktreePullRequestsReader` on purpose: the PR line is a rarely-changing fact read
/// only at lifecycle points, while CI status changes *during a run* and is polled (see
/// `WorktreeCIStatusDetector`). Splitting them keeps that reader's "no timer" design intact and lets the
/// poll fetch only what it needs.
///
/// Scope is `--state open`: CI on a merged/closed PR is historical and not actionable, and those rows
/// already carry a Merged/Closed badge — so only open PRs get the polled dot.
enum WorktreeCIStatusReader {
    /// The fields the list requests. `statusCheckRollup` is `gh`'s per-PR array of check runs and legacy
    /// statuses; `headRefName` is the key a worktree's branch is matched on. `--json` makes `gh` emit the
    /// machine-readable array `parse` decodes.
    static let jsonFields = "number,headRefName,statusCheckRollup"

    /// The open PRs on this repo with each one's check rollup. `--state open` scopes to actionable PRs
    /// (f-118); `--limit 100` is a recency window, far above the realistic open-PR count on one repo.
    /// `gh` is the per-workspace `resolvedGhCommand` (e.g. `ghe` for enterprise). Pure, so it's
    /// unit-testable without shelling out.
    static func listCommand(gh: String) -> String {
        "\(gh) pr list --state open --json \(jsonFields) --limit 100"
    }

    /// List `repoRoot`'s open PRs and fold them into a `[headRefName: WorktreeCIStatus]` map the detector
    /// looks a worktree's branch up in. Only PRs with GitHub Actions checks appear (others reduce to nil).
    /// Any failure (not a GitHub repo, `gh` missing/unauthenticated, timeout, unparseable output) yields
    /// an empty map — the row simply shows no dot, never an error. Runs `gh` off the main thread.
    static func read(repoRoot: URL, gh: String) async -> [String: WorktreeCIStatus] {
        switch await LoginShellCLI.run(listCommand(gh: gh), workingDirectory: repoRoot) {
        case .launchFailed, .timedOut:
            return [:]
        case .completed(let status, let stdout, _):
            guard status == 0 else { return [:] }
            // Raw stdout first (the clean case), then a bracket-slice fallback for a login-interactive
            // shell that prepends rc-file chatter on stdout (see `LoginShellCLI.jsonSlice`).
            let prs = parse(stdout) ?? parse(LoginShellCLI.jsonSlice(of: stdout)) ?? []
            return mapByHead(prs)
        }
    }

    /// Fold PRs into the `[headRefName: WorktreeCIStatus]` map, dropping any with no GitHub Actions checks
    /// (nil status → no dot). GitHub allows only one open PR per head branch, so no tiebreak is needed;
    /// on the off chance of a duplicate the last wins. Pure, so it's unit-testable.
    static func mapByHead(_ prs: [PullRequestChecks]) -> [String: WorktreeCIStatus] {
        var map: [String: WorktreeCIStatus] = [:]
        for pr in prs {
            if let status = pr.ciStatus { map[pr.headRefName] = status }
        }
        return map
    }

    /// Parse `gh`'s JSON array. Returns the decoded PRs, or `nil` if the bytes weren't the expected JSON
    /// (so `read` can fall back to the bracket-slice before giving up). Lenient per element (via
    /// `Lenient`, shared with the pane parsers): one malformed PR is dropped, not fatal to the rest.
    static func parse(_ output: Data) -> [PullRequestChecks]? {
        guard let lenient = try? JSONDecoder()
            .decode([Lenient<PullRequestChecks>].self, from: output) else {
            return nil
        }
        return lenient.decodedValues(of: "pull request checks")
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [PullRequestChecks]? {
        parse(Data(output.utf8))
    }
}

/// One open PR's head branch and its check rollup, decoded from `gh pr list --json`. The rollup elements
/// are decoded per-element-lenient (`Lenient`) so a single malformed check can't drop the whole PR — it
/// just doesn't count toward the status.
struct PullRequestChecks: Decodable {
    let headRefName: String
    let statusCheckRollup: [Lenient<CIStatusCheck>]

    /// The GitHub Actions CI status for this PR, or nil when it has no Actions checks (no dot).
    var ciStatus: WorktreeCIStatus? {
        WorktreeCIStatus.reduce(statusCheckRollup.decodedValues(of: "CI check"))
    }
}
