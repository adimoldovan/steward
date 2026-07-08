import Foundation

/// The open pull request tracked by a worktree's branch, shown as the first line of that worktree's
/// sidebar row (f-116): `PR #NNN`, above the branch and directory lines.
///
/// Decoded from `gh pr list --state open --json number,url,headRefName` — the field names match `gh`'s
/// JSON keys so a plain `JSONDecoder` maps them. `headRefName` is the PR's head branch, the key a
/// worktree is matched on (its checked-out branch). Kept a plain, `Sendable` value (no view or process
/// coupling) so the off-main detector can carry it across actors and the parser tests can assert on it.
struct WorktreePullRequest: Equatable, Decodable, Sendable {
    /// The PR's number — the `#NNN` shown on the row and opened via the row's context menu.
    let number: Int

    /// The `https://github.com/…/pull/<number>` URL, opened in the browser from the row's
    /// "Open Pull Request" menu item.
    let url: URL

    /// The PR's head branch. Not shown — it's the key the detector matches against a worktree's
    /// checked-out branch to decide which worktree (if any) this PR belongs to.
    let headRefName: String
}
