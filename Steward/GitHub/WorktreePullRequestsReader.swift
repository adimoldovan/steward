import Foundation

/// Lists a repo's open pull requests keyed by head branch (f-116), so a worktree row can show the PR
/// its checked-out branch belongs to. One `gh pr list` per repo — not per worktree — via `LoginShellCLI`,
/// the shared runner used by the other GitHub readers.
///
/// The pure pieces (`listCommand`, `parse`) are static and isolation-free so they're unit-testable
/// without spawning `gh`; `read` shells out and folds the result into a `[headRefName: PR]` map.
///
/// Scope is the repo's *own* open PRs (`gh` auto-detects it from the git remote in the working
/// directory), all authors — so a worktree checked out on any branch with an open PR is matched, not
/// only PRs I'm involved in. Head-branch matching means a fork PR whose local branch was renamed on
/// `gh pr checkout` (e.g. `author-branch`) won't match its upstream `headRefName`; that edge just shows
/// no PR line rather than a wrong one.
enum WorktreePullRequestsReader {
    /// The fields the list requests. `--json` makes `gh` emit the machine-readable array
    /// `WorktreePullRequestsParser` decodes; without it `gh` prints a human table instead.
    static let jsonFields = "number,url,headRefName"

    /// Every open PR on this repo, with the head branch each is on. `--state open` scopes it to the
    /// "have a PR open" case (f-116); `gh` is the per-workspace `resolvedGhCommand` (e.g. `ghe` for
    /// enterprise). Pure, so it's unit-testable without shelling out.
    static func listCommand(gh: String) -> String {
        "\(gh) pr list --state open --json \(jsonFields) --limit 100"
    }

    /// List `repoRoot`'s open PRs and fold them into a `[headRefName: PR]` map the detector looks a
    /// worktree's branch up in. Any failure (not a GitHub repo, `gh` missing/unauthenticated, timeout,
    /// unparseable output) yields an empty map — the row simply shows no PR line, never an error. Runs
    /// `gh` off the main thread and resumes on the caller's actor.
    static func read(repoRoot: URL, gh: String) async -> [String: WorktreePullRequest] {
        switch await LoginShellCLI.run(listCommand(gh: gh), workingDirectory: repoRoot) {
        case .launchFailed, .timedOut:
            return [:]
        case .completed(let status, let stdout, _):
            guard status == 0 else { return [:] }
            // Raw stdout first (the clean case), then a bracket-slice fallback for a login-interactive
            // shell that prepends rc-file chatter on stdout (see `LoginShellCLI.jsonSlice`).
            let prs = parse(stdout) ?? parse(LoginShellCLI.jsonSlice(of: stdout)) ?? []
            // Two open PRs on one head branch is degenerate; keep the first for a stable pick.
            return Dictionary(prs.map { ($0.headRefName, $0) }) { first, _ in first }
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
