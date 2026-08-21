import Foundation

/// The pull request tracked by a worktree's branch, shown as the first line of that worktree's
/// sidebar row (f-116): `#NNN <title>` (f-191), above the branch and directory lines, led by a CI dot
/// or — once the PR is no longer open — a `Merged`/`Closed` state badge (f-118, f-119).
///
/// Decoded from `gh pr list --state all --head <branch> --json number,title,url,headRefName,state` —
/// the field names match `gh`'s JSON keys so a plain `JSONDecoder` maps them. `headRefName` is the PR's
/// head branch (the worktree's checked-out branch). Kept a plain, `Sendable` value (no view or
/// process coupling) so the off-main detector can carry it across actors and the parser tests can
/// assert on it.
struct WorktreePullRequest: Equatable, Decodable, Sendable {
    /// The PR's number — the `#NNN` shown on the row and opened via the row's context menu.
    let number: Int

    /// The PR's title, shown after the number on the same line (f-191) so a worktree is identifiable by
    /// what its PR is *for*, not just by branch. Re-read on every CI poll, so an edited title follows.
    let title: String

    /// The `https://github.com/…/pull/<number>` URL, opened in the browser from the row's
    /// "Open Pull Request" menu item and copied as a markdown link by "Copy Pull Request Link".
    let url: URL

    /// The PR's head branch. Not shown — it's the key the detector matches against a worktree's
    /// checked-out branch to decide which worktree (if any) this PR belongs to.
    let headRefName: String

    /// Whether the PR is open, merged, or closed — drives the state badge leading the PR line
    /// (none for open, `Merged`, or `Closed`) so a merged PR is marked rather than hidden (f-119).
    let state: WorktreePullRequestState

    /// Who opened the PR (f-237), shown on the row's caption line beside the directory — so a worktree
    /// checked out on someone else's PR says whose. Nil for a ghost/deleted user (`gh` emits a null
    /// author then). Reuses the pane model's `Author` — same `gh` JSON shape, same one decoded key. A
    /// `var` so the memberwise init defaults it to nil for callers that don't carry an author.
    var author: GitHubPullRequest.Author?

    /// The `[repo#number](url)` markdown link the worktree row's "Copy Pull Request Link" writes
    /// (f-256), for pasting a PR reference into a card, an issue, or notes. The repo name is taken from
    /// the URL's `…/owner/repo/pull/<number>` tail rather than from the workspace's `origin`, so copying
    /// needs no `git` call — and a PR opened from a fork names the upstream repo it lives in, which is
    /// what a pasted reference should point at.
    var markdownLink: String {
        let repo = url.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent
        return MarkdownLinkPaste.markdownLink(text: "\(repo)#\(number)", url: url.absoluteString)
    }
}

/// A worktree PR's lifecycle state, decoded from `gh`'s uppercase `state` key. An open PR needs no
/// badge; merged/closed each get a tinted one on the row (f-119).
enum WorktreePullRequestState: String, Decodable, Sendable {
    case open = "OPEN"
    case merged = "MERGED"
    case closed = "CLOSED"

    /// The badge text leading the PR line for a non-open PR, or nil for an open one (which needs
    /// none). The row picks the tint from the state; only the words live here so it stays view-free.
    var badgeLabel: String? {
        switch self {
        case .open: return nil
        case .merged: return "Merged"
        case .closed: return "Closed"
        }
    }
}
