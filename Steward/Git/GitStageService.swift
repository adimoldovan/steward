import Foundation

/// The write side of the changed-files pane (#64): staging, unstaging, and discarding individual
/// changed files from the pane's right-click context menu. Paired with the read-only
/// `GitStatusReader`/`GitStatusParser` that populate the pane.
///
/// Shells out to the system `git` via `GitProcess`, running each command in the repository's working
/// tree with `mergingStandardError` so a failure comes back with git's own message for the UI to
/// surface, rather than a bare exit code — the same pattern `GitWorktreeService` uses.
///
/// Paths reach git as separate `arguments` elements (never through a shell), and every command ends
/// with a `--` guard, so a path that begins with `-` can't be read as an option and there's no shell
/// metacharacter to escape.
///
/// `attributedTo` names the workspace each write belongs to, which is the repository root it runs in
/// only when the workspace *is* the repository — see
/// `ProcessRunner.Configuration.attributionDirectory`.
enum GitStageService {
    /// Stage `path` — `git add -- <path>`. Handles every unstaged kind the pane offers this on:
    /// a modification, an addition, a deletion (modern `git add` stages deletions of tracked files),
    /// an untracked file, and a type change.
    static func stage(
        path: String, in repo: URL, attributedTo workspaceRoot: URL
    ) async -> Result<Void, GitActionError> {
        await run(
            ["add", "--", path], context: "Could not stage file", in: repo,
            attributedTo: workspaceRoot)
    }

    /// Unstage `path` — `git restore --staged -- <path>`. Removes the entry from the index while
    /// leaving the working tree untouched, so nothing on disk changes; the file simply moves back to
    /// the Unstaged group (or disappears from the pane if the index now matches HEAD).
    static func unstage(
        path: String, in repo: URL, attributedTo workspaceRoot: URL
    ) async -> Result<Void, GitActionError> {
        await run(
            ["restore", "--staged", "--", path], context: "Could not unstage file", in: repo,
            attributedTo: workspaceRoot)
    }

    /// Discard `status`'s changes, choosing the right git command from the file's kind and which group
    /// (staged/unstaged) it was listed under. **Destructive and, for some cases, irreversible** — the
    /// caller confirms first (see `ChangedFilesView`). Behaviour by case (all verified against real
    /// git):
    ///
    /// - **Staged, newly added** (`A`): `git rm -f` — the file isn't in HEAD, so there's nothing to
    ///   restore *to*; it's removed from the index and deleted from disk.
    /// - **Staged, anything else** (modified/deleted/type-changed/renamed/copied): `git restore
    ///   --source=HEAD --staged --worktree` restores both the index and the working tree to their HEAD
    ///   state. A rename/copy also passes its source path, so the destination is removed *and* the
    ///   original brought back — a full revert of the move.
    /// - **Unstaged, untracked** (`?`): `git clean -f -d` permanently deletes the new file or
    ///   directory (there's no index content to restore); `-d` covers an untracked-directory entry.
    /// - **Unstaged, conflicted** (`U`/`AA`/`DD`): `git restore --source=HEAD --staged --worktree`
    ///   resolves the conflict by resetting the path to HEAD.
    /// - **Unstaged, anything else**: `git restore -- <path>` restores the working tree from the
    ///   index, dropping the unstaged edits while *keeping* any staged changes (the `MM` case).
    static func discard(
        _ status: GitFileStatus, staged: Bool, in repo: URL, attributedTo workspaceRoot: URL
    ) async -> Result<Void, GitActionError> {
        let context = "Could not discard changes"
        let path = status.path

        if staged {
            if status.kind == .added {
                return await run(
                    ["rm", "-f", "--", path], context: context, in: repo, attributedTo: workspaceRoot)
            }
            // Restore index and working tree to HEAD. For a rename/copy, restoring the source path too
            // brings the original file back while the destination (absent from HEAD) is removed.
            var arguments = ["restore", "--source=HEAD", "--staged", "--worktree", "--", path]
            if let originalPath = status.originalPath {
                arguments.append(originalPath)
            }
            return await run(arguments, context: context, in: repo, attributedTo: workspaceRoot)
        }

        switch status.kind {
        case .untracked:
            return await run(
                ["clean", "-f", "-d", "--", path], context: context, in: repo, attributedTo: workspaceRoot)
        case .conflicted:
            return await run(
                ["restore", "--source=HEAD", "--staged", "--worktree", "--", path],
                context: context, in: repo, attributedTo: workspaceRoot)
        default:
            // Restore the working tree from the index. `originalPath` is intentionally unused here:
            // git detects renames only in the *index*, so an unstaged entry is never a rename/copy —
            // it has no source path to also restore.
            return await run(
                ["restore", "--", path], context: context, in: repo, attributedTo: workspaceRoot)
        }
    }

    /// Run a git command in `repo` with stderr merged into stdout, mapped to success/failure by
    /// `GitActionError.outcome`.
    private static func run(
        _ arguments: [String],
        context: String,
        in repo: URL,
        attributedTo workspaceRoot: URL
    ) async -> Result<Void, GitActionError> {
        GitActionError.outcome(
            of: await GitProcess.run(
                arguments, in: repo, attributedTo: workspaceRoot, mergingStandardError: true),
            context: context)
    }
}
