import Foundation

/// One GitHub issue as shown in the issues pane (#34).
///
/// Decoded straight from `gh issue list --json number,title,state,url,labels` output — the field
/// names match `gh`'s JSON keys so a plain `JSONDecoder` maps them with no `CodingKeys`. Kept a plain
/// value (no view or process coupling) so `GitHubIssuesParser` can build it from raw JSON and the
/// parser tests can assert on it directly.
struct GitHubIssue: Identifiable, Equatable, Decodable {
    /// The issue's number (the `#34` a person recognises). Unique within a repo, so it doubles as the
    /// `Identifiable` id for the `List`.
    let number: Int
    let title: String
    /// The issue's state as `gh` reports it — `"OPEN"` or `"CLOSED"` (see `isOpen`).
    let state: String
    /// The `https://github.com/…/issues/<number>` URL, opened in the browser on click.
    let url: URL
    let labels: [Label]

    var id: Int { number }

    /// Whether the issue is open. `gh` upper-cases the state (`OPEN`/`CLOSED`); compared
    /// case-insensitively so a future lower-cased payload still reads correctly.
    var isOpen: Bool { state.caseInsensitiveCompare("open") == .orderedSame }

    /// The branch and leaf-folder name for the "open in a new worktree" action (#80): `issue-<number>`.
    /// The number is always a positive integer, so this is lowercase ASCII with a single hyphen — a
    /// valid git branch name *and* folder name, usable verbatim as both `-b <branch>` and the
    /// worktree's directory (the shape `WorktreeNameGenerator` also guarantees for its random names).
    var worktreeName: String { "issue-\(number)" }

    /// A label on an issue. Only `name` and `color` are decoded — the id and description `gh` also
    /// emits aren't shown, and extra JSON keys are ignored by `Decodable`.
    struct Label: Identifiable, Equatable, Decodable {
        let name: String
        /// Six-hex-digit RGB with no leading `#`, as GitHub stores it (e.g. `"0dd8ac"`). May be empty
        /// for a label with no colour set.
        let color: String

        /// `name` is unique per issue, so it identifies the label within one issue's chip row.
        var id: String { name }

        /// `color` parsed into RGB components in `0...1` for tinting the label chip, or `nil` when it
        /// isn't the expected six hex digits (including the empty "no colour" case) so the view can
        /// fall back to a neutral tint. Kept here (pure) so it's unit-testable without a view.
        var rgb: (red: Double, green: Double, blue: Double)? {
            guard color.count == 6, let value = Int(color, radix: 16) else { return nil }
            return (
                red: Double((value >> 16) & 0xFF) / 255,
                green: Double((value >> 8) & 0xFF) / 255,
                blue: Double(value & 0xFF) / 255
            )
        }
    }
}
