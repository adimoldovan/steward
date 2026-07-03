import Foundation

/// The outcome of loading a workspace's issues, whatever the source (GitHub issues #34, Fizzy cards
/// #95): the issues, or a human-readable reason the pane has none to show (not a GitHub repo, a CLI
/// missing/unauthenticated, an unknown board id, a network failure). The per-source readers map their
/// own DTOs into this one type so `IssuesView` renders them identically. Replaces the source-specific
/// `GitHubIssuesResult`/`FizzyCardsResult` (#96).
enum IssuesResult: Equatable {
    /// The issues the source returned, in the source's own order. May be empty (a repo/board with no
    /// open items) — the pane shows a "nothing open" state, distinct from `.unavailable`.
    case issues([Issue])
    /// Issues couldn't be listed; the string is a short explanation for the empty state. Never a raw
    /// multi-line CLI dump.
    case unavailable(String)
}
