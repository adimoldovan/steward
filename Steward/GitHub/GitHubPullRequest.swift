import Foundation

/// One GitHub pull request as shown in the pull-requests pane (#76).
///
/// Decoded from `gh pr list --json number,title,url,author,isDraft,updatedAt` output — the field
/// names match `gh`'s JSON keys so a plain `JSONDecoder` maps them (except `reviewRequested`, see
/// below). Scoped to the workspace's own repo: only PRs I'm involved in (author, assignee, mention,
/// commenter) or have been asked to review. Kept a plain value (no view or process coupling) so
/// `GitHubPullRequestsParser` can build it from raw JSON and the parser tests can assert on it.
struct GitHubPullRequest: Identifiable, Equatable, Decodable {
    /// The PR's number (the `#76` a person recognises).
    let number: Int
    let title: String
    /// The `https://github.com/…/pull/<number>` URL, opened in the browser on click. Also the
    /// `Identifiable` id: it's unique and stable, and is the key the reader dedups two `gh` queries on.
    let url: URL
    /// The PR's author, or `nil` for a ghost/deleted user (`gh` emits a null author then).
    let author: Author?
    /// Whether the PR is a draft — shown as a "Draft" badge and a dimmed state dot.
    let isDraft: Bool
    /// `gh`'s ISO-8601 last-updated timestamp (e.g. `"2026-07-01T16:11:01Z"`). Kept as the raw string:
    /// same-format Zulu timestamps sort chronologically under a plain string compare, which is all the
    /// reader needs to order newest-first.
    let updatedAt: String

    /// Whether *I* have been asked to review this PR. Not part of `gh`'s object — the reader sets it
    /// after merging the `involves:@me` and `review-requested:@me` queries (a PR can match either or
    /// both), so it's excluded from `CodingKeys` and defaults to `false`.
    var reviewRequested = false

    var id: URL { url }

    /// The leaf-folder name for the "open in a new worktree" action (#82): `pr-<number>`. The number
    /// is always a positive integer, so this is lowercase ASCII with hyphens only — a valid folder name
    /// (the same character class `Issue.worktreeName` uses for `issue-gh-N`/`card-fz-N`). This names the worktree
    /// *folder* only; the branch checked out inside it is the PR's own head branch, not `pr-N`.
    var worktreeName: String { "pr-\(number)" }

    /// What the row's "Copy ID" copies (f-180): `#<number>`, GitHub's own convention — the form `gh`
    /// and github.com both resolve, and the one a person pastes into an agent prompt.
    var reference: String { "#\(number)" }

    /// A PR's author. Only `login` is decoded — the id/type/url `gh` also emits aren't shown, and
    /// extra JSON keys are ignored by `Decodable`. `Sendable` because `WorktreePullRequest` reuses it
    /// and is carried across actors by the off-main worktree readers.
    struct Author: Equatable, Decodable, Sendable {
        let login: String
    }

    /// Decoded keys only — `reviewRequested` is derived by the reader, not present in `gh`'s JSON, so
    /// leaving it out keeps `Decodable` from trying (and failing) to read it.
    private enum CodingKeys: String, CodingKey {
        case number, title, url, author, isDraft, updatedAt
    }
}
