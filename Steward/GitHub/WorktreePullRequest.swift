import Foundation

/// The pull request tracked by a worktree's branch, shown as the first line of that worktree's
/// sidebar row (f-116): `PR #NNN`, above the branch and directory lines, with a `Merged`/`Closed`
/// state badge once the PR is no longer open (f-119).
///
/// Decoded from `gh pr list --state all --json number,url,headRefName,state` — the field names match
/// `gh`'s JSON keys so a plain `JSONDecoder` maps them. `headRefName` is the PR's head branch, the key
/// a worktree is matched on (its checked-out branch). Kept a plain, `Sendable` value (no view or
/// process coupling) so the off-main detector can carry it across actors and the parser tests can
/// assert on it.
struct WorktreePullRequest: Equatable, Decodable, Sendable {
    /// The PR's number — the `#NNN` shown on the row and opened via the row's context menu.
    let number: Int

    /// The `https://github.com/…/pull/<number>` URL, opened in the browser from the row's
    /// "Open Pull Request" menu item.
    let url: URL

    /// The PR's head branch. Not shown — it's the key the detector matches against a worktree's
    /// checked-out branch to decide which worktree (if any) this PR belongs to.
    let headRefName: String

    /// Whether the PR is open, merged, or closed — drives the state badge next to the `PR #NNN` line
    /// (none for open, `Merged`, or `Closed`) so a merged PR is marked rather than hidden (f-119).
    let state: WorktreePullRequestState
}

/// A worktree PR's lifecycle state, decoded from `gh`'s uppercase `state` key. An open PR needs no
/// badge; merged/closed each get a tinted one on the row (f-119).
enum WorktreePullRequestState: String, Decodable, Sendable {
    case open = "OPEN"
    case merged = "MERGED"
    case closed = "CLOSED"

    /// The badge text shown next to `PR #NNN` for a non-open PR, or nil for an open one (which needs
    /// none). The row picks the tint from the state; only the words live here so it stays view-free.
    var badgeLabel: String? {
        switch self {
        case .open: return nil
        case .merged: return "Merged"
        case .closed: return "Closed"
        }
    }
}
