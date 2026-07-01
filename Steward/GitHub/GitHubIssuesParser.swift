import Foundation

/// Decodes `gh issue list --json …` output into `[GitHubIssue]` for the issues pane (#34).
///
/// Kept as plain, isolation-free static logic so it's unit-testable without spawning `gh` or a view
/// (mirrors `GitStatusParser`). `GitHubIssuesReader` runs `gh` and feeds the raw stdout here.
///
/// `gh` emits a top-level JSON *array* of issue objects; a repo with no issues yields `[]`. Field
/// names match `GitHubIssue`'s stored properties, so a stock `JSONDecoder` maps them directly.
enum GitHubIssuesParser {
    /// Parse `gh`'s JSON array. Returns the decoded issues, or `nil` if the bytes weren't the expected
    /// JSON (so the caller can distinguish a genuine empty list, `[]` → `[]`, from malformed output).
    static func parse(_ output: Data) -> [GitHubIssue]? {
        try? JSONDecoder().decode([GitHubIssue].self, from: output)
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [GitHubIssue]? {
        parse(Data(output.utf8))
    }
}
