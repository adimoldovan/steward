import Foundation

/// Lists a repo's pull requests keyed by head branch (f-116), so a worktree row can show the PR its
/// checked-out branch belongs to — open, or merged/closed with a state badge (f-119). One `gh pr list`
/// per repo — not per worktree — via `LoginShellCLI`, the shared runner used by the other GitHub readers.
///
/// The pure pieces (`listCommand`, `parse`) are static and isolation-free so they're unit-testable
/// without spawning `gh`; `read` shells out and folds the result into a `[headRefName: PR]` map.
///
/// Scope is the repo's *own* PRs (`gh` auto-detects it from the git remote in the working directory),
/// all authors — so a worktree checked out on any branch with a PR is matched, not only PRs I'm
/// involved in. Head-branch matching means a fork PR whose local branch was renamed on `gh pr checkout`
/// (e.g. `author-branch`) won't match its upstream `headRefName`; that edge just shows no PR line
/// rather than a wrong one.
enum WorktreePullRequestsReader {
    /// The fields the list requests. `--json` makes `gh` emit the machine-readable array
    /// `WorktreePullRequestsParser` decodes; without it `gh` prints a human table instead. `state` drives
    /// the row's merged/closed badge (f-119); `title` is shown after the number on the PR line (f-191).
    static let jsonFields = "number,title,url,headRefName,state"

    /// Every PR on this repo, with the head branch and state each is on. `--state all` (rather than
    /// `open`) keeps a merged/closed PR in the result so its worktree row shows a state badge instead of
    /// dropping the line (f-119); `gh` is the per-workspace `resolvedGhCommand` (e.g. `ghe` for
    /// enterprise). Pure, so it's unit-testable without shelling out.
    ///
    /// `--limit 100` is a *recency* window, not a cap on open PRs (which it effectively was under
    /// `--state open`, where 100 open PRs on one repo is unheard of). Across all states it's the 100
    /// most recent PRs, so a long-lived worktree whose merged/closed PR has scrolled past that window
    /// simply shows no PR line again — the pre-f-119 behavior, and an acceptable, graceful fade for a
    /// stale branch. A just-merged PR on a live worktree is high-numbered, so it stays well inside it.
    static func listCommand(gh: String) -> String {
        "\(gh) pr list --state all --json \(jsonFields) --limit 100"
    }

    /// List `repoRoot`'s PRs and fold them into a `[headRefName: PR]` map the detector looks a worktree's
    /// branch up in. Any failure (not a GitHub repo, `gh` missing/unauthenticated, timeout, unparseable
    /// output) yields an empty map — the row simply shows no PR line, never an error. Runs `gh` off the
    /// main thread and resumes on the caller's actor.
    static func read(repoRoot: URL, gh: String) async -> [String: WorktreePullRequest] {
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

    /// Fold PRs into the `[headRefName: PR]` map the detector matches a worktree's branch in. A reused
    /// branch can carry several PRs across states (GitHub allows only one *open* PR per head branch, but
    /// an open one can predate a later closed/merged one), so per branch prefer the open PR — the live
    /// one the row should link — else the highest-numbered (most recent). Deterministic, so it doesn't
    /// lean on `gh`'s undocumented result ordering. Pure, so the tiebreak is unit-testable.
    static func mapByHead(_ prs: [WorktreePullRequest]) -> [String: WorktreePullRequest] {
        Dictionary(prs.map { ($0.headRefName, $0) }) { existing, next in
            if existing.state == .open { return existing }
            if next.state == .open { return next }
            return next.number > existing.number ? next : existing
        }
    }

    /// Parse `gh`'s JSON array. Returns the decoded PRs, or `nil` if the bytes weren't the expected JSON
    /// (so `read` can fall back to the bracket-slice before giving up). Lenient per element (via
    /// `Lenient`, shared with the pane parsers): one malformed PR is dropped, not fatal to the rest.
    static func parse(_ output: Data) -> [WorktreePullRequest]? {
        guard let lenient = try? JSONDecoder()
            .decode([Lenient<WorktreePullRequest>].self, from: output) else {
            return nil
        }
        return lenient.decodedValues(of: "worktree pull request")
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [WorktreePullRequest]? {
        parse(Data(output.utf8))
    }
}
