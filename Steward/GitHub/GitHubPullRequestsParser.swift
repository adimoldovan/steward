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
    ///
    /// Decoding is *lenient per element* (via `Lenient`, shared with the issues and Fizzy parsers): a
    /// single PR that fails to decode is dropped rather than collapsing the whole pane to a parse-error.
    /// `gh --json number,title,…` pins the field set, so this is unlikely — but one odd element shouldn't
    /// erase every PR. A non-array top level (`"not json"`, `""`) still fails to `nil`, keeping the
    /// "malformed output" contract the caller relies on.
    static func parse(_ output: Data) -> [GitHubPullRequest]? {
        guard let lenient = try? JSONDecoder().decode([Lenient<GitHubPullRequest>].self, from: output) else {
            return nil
        }
        return lenient.decodedValues(of: "pull request")
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [GitHubPullRequest]? {
        parse(Data(output.utf8))
    }
}
