import Foundation

/// Validation and normalization for a user-typed Linear issue identifier (f-117) — the `ENG-123` a
/// person recognises: an alphanumeric team key, a hyphen, and the issue number. It's typed into the New
/// Worktree sheet's Linear tab, so it's normalized (trimmed, upper-cased) before it's used as the GraphQL
/// `issue(id:)` argument, and validated so an obviously malformed entry is rejected in the sheet rather
/// than sent as a doomed query. Kept a pure namespace so the rules are unit-testable without a view or a
/// network call.
enum LinearIssueID {
    /// `identifier` trimmed of surrounding whitespace and upper-cased — the canonical form (`eng-123` →
    /// `ENG-123`). Linear's API is case-tolerant, but normalizing keeps the query, the fetched issue, and
    /// the fallback worktree name consistent regardless of how the user typed it.
    static func normalized(_ identifier: String) -> String {
        identifier.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    }

    /// Whether `identifier` looks like a Linear issue id once normalized: a non-empty alphanumeric team
    /// key, a single hyphen, then one or more digits (`ENG-123`, `ABC2-45`). Rejects blanks, a missing
    /// number, extra hyphens, and stray characters — so the tab's Look Up / Create stays disabled until
    /// the entry is plausibly an id. Not a guarantee the issue exists; only the fetch tells us that.
    /// Both segments stay ASCII-only, matching real Linear team keys — so a non-ASCII letter or digit
    /// doesn't slip through this pre-filter. Hence `[0-9]` and not `\d`, which is Unicode-aware and would
    /// accept `ENG-١٢`; the key is `A-Z` because it's matched against the upper-cased `normalized(_:)`.
    static func isValid(_ identifier: String) -> Bool {
        normalized(identifier).wholeMatch(of: /[A-Z0-9]+-[0-9]+/) != nil
    }
}
