import Foundation

/// A source-agnostic issue shown in the issues pane. GitHub issues (#34) and Fizzy cards (#95) both map
/// into this via their DTOs' `toIssue()`, so the pane view (`IssuesView`) and the "open in a new
/// worktree" action (#80, #96) work over one type regardless of which service backs the workspace's
/// issue source. Adding another issue manager means a new DTO + `toIssue()` and an `IssuesView.Source`
/// factory — no new model, view, or worktree action.
struct Issue: Identifiable, Equatable {
    /// The issue's number (the `#34`/`#37` a person recognises). Unique within one source (a repo or a
    /// board), so it doubles as the `Identifiable` id for the `List` — a pane only ever shows a single
    /// source at a time, so numbers can't collide across sources within one list.
    let number: Int
    let title: String
    /// Whether the issue is open. GitHub maps this from its `OPEN`/`CLOSED` state; Fizzy from `!closed`.
    /// Drives the row's state dot (green when open).
    let isOpen: Bool
    /// The web URL opened in the browser on a single click.
    let url: URL
    /// Any labels on the issue, shown as colour-tinted chips. Empty for a source without labels (Fizzy
    /// cards, #95) — the row then renders just the title line.
    let labels: [Label]
    /// The branch and leaf-folder name for the "open in a new worktree" action (#80, #96): `issue-gh-<n>`
    /// for GitHub, `card-fz-<n>` for Fizzy — the middle token marks the source (#f-70). The number is
    /// always a positive integer, so this is lowercase ASCII with single hyphens — a valid git branch
    /// *and* folder name, usable verbatim as both
    /// `-b <branch>` and the worktree directory (the shape `WorktreeNameGenerator` also guarantees).
    let worktreeName: String

    var id: Int { number }

    /// A label on an issue. `Decodable` so a source whose JSON matches (`{name, color}`) decodes
    /// straight into it (GitHub); a source without labels just yields `[]`. Only `name` and `color` are
    /// modelled — the extra keys `gh` emits (id, description) are ignored by `Decodable`.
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
