import Foundation

/// The lines a worktree sidebar row shows: its branch and — only when they differ — its directory name
/// (#72), with a `#NNN <title>` line above them when the branch has a pull request (f-116, f-191). The
/// row leads that line with the CI dot or the merged/closed badge (f-118, f-119); this type only builds
/// the text.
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

    /// - Parameters:
    ///   - pullRequestNumber: the PR number on this worktree's branch, or nil when there's none.
    ///   - pullRequestTitle: that PR's title (f-191). Ignored without a number — the title alone has no
    ///     line to sit on.
    ///   - branch: the worktree's live git branch, or nil when detached / not yet read.
    ///   - directory: the worktree's directory name (its stable identity).
    init(
        pullRequestNumber: Int? = nil, pullRequestTitle: String? = nil, branch: String?,
        directory: String
    ) {
        pullRequest = pullRequestNumber.map { "#\($0)" }
        let trimmedTitle = pullRequestTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.pullRequestTitle = pullRequestNumber == nil ? nil : trimmedTitle.flatMap {
            $0.isEmpty ? nil : $0
        }
        primary = branch ?? directory
        secondary = (branch != nil && branch != directory) ? directory : nil
    }
}
