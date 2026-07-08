import Foundation

/// Derives the branch/folder name for a worktree created from a Linear issue (f-117).
///
/// Linear suggests a git branch name per issue (its `branchName`, e.g. `adi/eng-123-fix-login-bug`),
/// which the user asked to reuse. But that name carries a `<user>/` prefix, and Steward uses a worktree
/// name verbatim as *both* a git branch and a single-component folder — interior `/` is forbidden
/// (`WorktreeName.isValid`). So this takes the last `/`-segment (`eng-123-fix-login-bug`), which keeps
/// the identifier and title slug, and falls back to the lowercased issue identifier (`eng-123`) when the
/// suggested name is missing or wouldn't be a legal worktree name.
///
/// Unlike GitHub/Fizzy's number-only names (`issue-gh-N`, `card-fz-N`, #f-70), there's deliberately no
/// `issue-ln-` prefix — the `eng-123` stem already reads as a Linear issue at a glance. A consequence of
/// preferring Linear's slug: if the issue's title is edited in Linear between two fetches the derived
/// name changes, so re-creating yields a differently-named second worktree rather than re-selecting the
/// first (accepted — reusing the suggested name was the explicit ask; GitHub/Fizzy's number-only names
/// don't have this drift).
///
/// Pure so the derivation is unit-testable without a network call or a view.
enum LinearWorktreeName {
    /// The worktree name for an issue with the given Linear-suggested `branchName` (may be nil/blank) and
    /// `identifier` (e.g. `ENG-123`). Prefers the last `/`-segment of `branchName` when it's a legal
    /// worktree name; otherwise the lowercased identifier, which — being alphanumeric plus a single
    /// hyphen — is always legal. The result always satisfies `WorktreeName.isValid`.
    static func derive(branchName: String?, identifier: String) -> String {
        if let branchName {
            let segment = String(branchName.split(separator: "/").last ?? "")
            if WorktreeName.isValid(segment) {
                return segment
            }
        }
        return identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}
