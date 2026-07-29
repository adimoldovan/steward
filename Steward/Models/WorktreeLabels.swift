import Foundation

/// The lines a worktree sidebar row shows: its branch and — only when they differ — its directory name
/// (#72), with a `#NNN <title>` line above them when the branch has a pull request (f-116, f-191). The
/// row leads that line with the CI dot or the merged/closed badge (f-118, f-119); this type only builds
/// the text. A PR opened by someone else adds its author to the directory caption (f-237).
///
/// A worktree's directory is its fixed identity (the live root for its terminals/browser/viewer),
/// while its branch can be renamed out from under that folder. So the row labels by branch but keeps
/// the folder name visible *when it no longer matches*, so a renamed worktree is still findable on
/// disk. A fresh worktree (branch == directory) drops the redundant directory line — collapsing to a
/// single line, or, with a PR, to just the PR and branch lines (the directory would only repeat the branch).
///
/// The PR line renders in the same style as the branch line (f-116): only the directory line is the
/// smaller caption. When present it stacks as PR → branch → directory (the last two per the rules above).
struct WorktreeLabels: Equatable {
    /// The pull-request number: `#NNN` when the branch has a PR, else nil. Shown above `primary` in the
    /// branch line's style (the CI dot or merged/closed badge, if any, is added by the row alongside it).
    /// Kept separate from `pullRequestTitle` so the row can truncate the long title without eating the
    /// number, which is the line's anchor.
    let pullRequest: String?

    /// The PR's title, shown right after `pullRequest` (f-191), or nil when there's no PR — or when the
    /// title is blank, which `gh` shouldn't return but which would otherwise render as a stray gap.
    let pullRequestTitle: String?

    /// The primary line: the live branch when known, else the directory name (a detached HEAD or a
    /// not-yet-read branch, where there's no branch to show).
    let primary: String

    /// The secondary caption: the directory name, shown *only* when it differs from the branch.
    /// Nil when they match, or when the branch is unknown (the primary line is already the directory
    /// name, so repeating it would be noise).
    let secondary: String?

    /// The PR's author (f-237), shown on the caption line beside `secondary` — or alone when the
    /// directory line collapsed. Nil for my own PR, for no PR, and until the viewer login is known (see
    /// the init). Kept separate from `secondary` rather than joined into it so the row can truncate a
    /// long folder name without cutting through the login.
    let pullRequestAuthor: String?

    /// - Parameters:
    ///   - pullRequestNumber: the PR number on this worktree's branch, or nil when there's none.
    ///   - pullRequestTitle: that PR's title (f-191). Ignored without a number — the title alone has no
    ///     line to sit on.
    ///   - pullRequestAuthor: that PR's author login (f-237). Ignored without a number, and dropped when
    ///     it's `viewerLogin` — nearly every worktree carries my own PR, so naming me on all of them would
    ///     be noise; the author is worth a caption exactly when it's *someone else's* PR.
    ///   - viewerLogin: the authenticated GitHub login, or nil while it's unresolved — in which case the
    ///     author is withheld rather than shown. "Is this me?" is unanswerable then, and the login resolves
    ///     a beat after launch: showing every author first and retracting my own on the next tick would
    ///     flicker a name onto every row. A host that never resolves has a `gh` that can't authenticate,
    ///     which has no PR line to caption anyway.
    ///   - branch: the worktree's live git branch, or nil when detached / not yet read.
    ///   - directory: the worktree's directory name (its stable identity).
    init(
        pullRequestNumber: Int? = nil, pullRequestTitle: String? = nil,
        pullRequestAuthor: String? = nil, viewerLogin: String? = nil, branch: String?,
        directory: String
    ) {
        pullRequest = pullRequestNumber.map { "#\($0)" }
        self.pullRequestTitle = pullRequestNumber == nil ? nil : Self.cleaned(pullRequestTitle)
        primary = branch ?? directory
        secondary = (branch != nil && branch != directory) ? directory : nil
        if let author = Self.cleaned(pullRequestAuthor), pullRequestNumber != nil,
           let viewerLogin = Self.cleaned(viewerLogin),
           // GitHub logins are case-insensitive, so `Adi` and `adi` are the same person.
           author.caseInsensitiveCompare(viewerLogin) != .orderedSame {
            self.pullRequestAuthor = author
        } else {
            self.pullRequestAuthor = nil
        }
    }

    /// A trimmed non-empty string, or nil — so a blank field `gh` shouldn't return can't render as a
    /// stray gap (or a dangling separator) in the caption.
    private static func cleaned(_ text: String?) -> String? {
        let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty ?? true) ? nil : trimmed
    }
}
