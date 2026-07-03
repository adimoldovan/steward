import Foundation

/// One GitHub issue as decoded from `gh issue list --json number,title,state,url,labels` output (#34) —
/// a thin JSON DTO. The field names match `gh`'s JSON keys so a plain `JSONDecoder` maps them with no
/// `CodingKeys`. `toIssue()` lifts it into the source-agnostic `Issue` the pane (`IssuesView`) and the
/// worktree action consume (#96). Kept a plain value (no view or process coupling) so
/// `GitHubIssuesParser` builds it from raw JSON and the parser tests assert on it directly.
struct GitHubIssue: Identifiable, Equatable, Decodable {
    /// The issue's number (the `#34` a person recognises). Unique within a repo, so it doubles as the
    /// `Identifiable` id.
    let number: Int
    let title: String
    /// The issue's state as `gh` reports it — `"OPEN"` or `"CLOSED"` (see `isOpen`).
    let state: String
    /// The `https://github.com/…/issues/<number>` URL, opened in the browser on click.
    let url: URL
    /// Labels decode straight into the shared `Issue.Label` (`{name, color}`); extra keys `gh` emits
    /// (id, description) are ignored by `Decodable`.
    let labels: [Issue.Label]

    var id: Int { number }

    /// Whether the issue is open. `gh` upper-cases the state (`OPEN`/`CLOSED`); compared
    /// case-insensitively so a future lower-cased payload still reads correctly.
    var isOpen: Bool { state.caseInsensitiveCompare("open") == .orderedSame }

    /// Lift into the source-agnostic `Issue` (#96). The worktree name is `issue-gh-<number>` — the
    /// branch and leaf-folder created by the "open in a new worktree" action (#80). The `gh` token labels
    /// the source (#f-70) so the branch reads as a GitHub issue at a glance in the sidebar and in git.
    func toIssue() -> Issue {
        Issue(
            number: number,
            title: title,
            isOpen: isOpen,
            url: url,
            labels: labels,
            worktreeName: "issue-gh-\(number)"
        )
    }
}
