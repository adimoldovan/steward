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
    static func isValid(_ identifier: String) -> Bool {
        let value = normalized(identifier)
        guard let hyphen = value.firstIndex(of: "-") else { return false }
        let key = value[value.startIndex..<hyphen]
        let number = value[value.index(after: hyphen)...]
        guard !key.isEmpty, !number.isEmpty else { return false }
        // ASCII-only, matching real Linear team keys (and the ASCII-digit number check below) — so a
        // non-ASCII letter/digit doesn't slip through this pre-filter.
        guard key.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) else { return false }
        // The number segment must be all digits — which also rules out a second hyphen landing here.
        return number.allSatisfy { $0.isASCII && $0.isNumber }
    }
}
