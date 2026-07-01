import Foundation

/// The two lines a worktree sidebar row shows (#72): its branch and — only when they differ — its
/// directory name.
///
/// A worktree's directory is its fixed identity (the live root for its terminals/browser/viewer),
/// while its branch can be renamed out from under that folder. So the row labels by branch but keeps
/// the folder name visible *when it no longer matches*, so a renamed worktree is still findable on
/// disk. A fresh worktree (branch == directory) collapses to a single line.
struct WorktreeLabels: Equatable {
    /// The primary line: the live branch when known, else the directory name (a detached HEAD or a
    /// not-yet-read branch, where there's no branch to show).
    let primary: String

    /// The secondary caption: the directory name, shown *only* when it differs from the branch.
    /// Nil when they match, or when the branch is unknown (the primary line is already the directory
    /// name, so repeating it would be noise).
    let secondary: String?

    /// - Parameters:
    ///   - branch: the worktree's live git branch, or nil when detached / not yet read.
    ///   - directory: the worktree's directory name (its stable identity).
    init(branch: String?, directory: String) {
        primary = branch ?? directory
        secondary = (branch != nil && branch != directory) ? directory : nil
    }
}
