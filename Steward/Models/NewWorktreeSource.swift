import Foundation

/// The source a new worktree comes from in the "New Worktree" sheet (f-104). The sheet emits one of
/// these on Create; `WorkspaceListView` switches on it to dispatch to the matching path — three of which
/// (`blank`/`issue`/`pullRequest`) already existed as the "+" button and the issues/PRs context menus,
/// unified here behind one front door, plus `prompt` and `existing`. All but the last *create* a
/// worktree; `existing` adopts one that's already there.
enum NewWorktreeSource: Equatable {
    /// A blank worktree with a user-chosen (or generator-suggested) branch/folder `name` — the old "+"
    /// behaviour, now with an editable name instead of a forced random one.
    case blank(name: String)
    /// A worktree named after an issue (GitHub issue or Fizzy card); reuses `openIssueInWorktree`.
    case issue(Issue)
    /// A worktree that checks out a pull request (`pr-N` folder, PR's head branch); reuses
    /// `openPullRequestInWorktree`.
    case pullRequest(GitHubPullRequest)
    /// A blank worktree seeded from a prompt: `name` is the branch/folder, `contents` is the prompt
    /// text (pre-typed into the Claude pane, unsubmitted).
    case prompt(name: String, contents: String)
    /// A worktree that already exists on disk but has no sidebar row — made in a terminal, or left
    /// behind when its row was deleted. Nothing is created: it's adopted as a nested `Workspace`.
    case existing(ExistingWorktree)
}
