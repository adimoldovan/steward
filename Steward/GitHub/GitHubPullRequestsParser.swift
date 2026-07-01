import Foundation

/// Decodes `gh pr list --json …` output into `[GitHubPullRequest]` for the pull-requests pane (#76).
///
/// Kept as plain, isolation-free static logic so it's unit-testable without spawning `gh` or a view
/// (mirrors `GitHubIssuesParser`). `GitHubPullRequestsReader` runs `gh` and feeds the raw stdout here.
///
/// `gh` emits a top-level JSON *array* of PR objects; a repo with no matching PRs yields `[]`. Field
/// names match `GitHubPullRequest`'s decoded properties, so a stock `JSONDecoder` maps them directly.
enum GitHubPullRequestsParser {
    /// Parse `gh`'s JSON array. Returns the decoded PRs, or `nil` if the bytes weren't the expected
    /// JSON (so the caller can distinguish a genuine empty list, `[]` → `[]`, from malformed output).
    static func parse(_ output: Data) -> [GitHubPullRequest]? {
        try? JSONDecoder().decode([GitHubPullRequest].self, from: output)
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [GitHubPullRequest]? {
        parse(Data(output.utf8))
    }
}
