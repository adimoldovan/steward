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
    ///
    /// Decoding is *lenient per element* (via `Lenient`, shared with the PR and Fizzy parsers): a single
    /// issue that fails to decode is dropped rather than collapsing the whole pane to a parse-error.
    /// `gh --json number,title,…` pins the field set, so this is unlikely — but one odd element shouldn't
    /// erase every issue. A non-array top level (`"not json"`, `""`) still fails to `nil`, keeping the
    /// "malformed output" contract the caller relies on.
    static func parse(_ output: Data) -> [GitHubIssue]? {
        guard let lenient = try? JSONDecoder().decode([Lenient<GitHubIssue>].self, from: output) else { return nil }
        return lenient.decodedValues(of: "issue")
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [GitHubIssue]? {
        parse(Data(output.utf8))
    }
}
