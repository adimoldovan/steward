import Foundation

/// The source a new worktree is created from in the "New Worktree" sheet (f-104). The sheet emits one
/// of these on Create; `WorkspaceListView` switches on it to dispatch to the matching creation path —
/// three of which (`blank`/`issue`/`pullRequest`) already existed as the "+" button and the issues/PRs
/// context menus, unified here behind one front door, plus the new `prompt` path.
enum NewWorktreeSource: Equatable {
    /// A blank worktree with a user-chosen (or generator-suggested) branch/folder `name` — the old "+"
    /// behaviour, now with an editable name instead of a forced random one.
    case blank(name: String)
    /// A worktree named after an issue (GitHub issue or Fizzy card); reuses `openIssueInWorktree`.
    case issue(Issue)
    /// A worktree that checks out a pull request (`pr-N` folder, PR's head branch); reuses
    /// `openPullRequestInWorktree`.
    case pullRequest(GitHubPullRequest)
    /// A blank worktree seeded from a prompt file: `name` is the branch/folder, `contents` is the
    /// prompt text (staged into the worktree and pre-typed into the Claude pane, unsubmitted).
    case prompt(name: String, contents: String)
}
