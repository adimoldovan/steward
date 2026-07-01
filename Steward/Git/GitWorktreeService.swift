import Foundation

/// Creates and removes git worktrees for a workspace (#55). A code workspace (a git repo) can spawn
/// linked worktrees the user runs Claude in on isolated branches; this is the write side of that,
/// paired with the read-only `GitStatusReader`/`GitRepositoryDetector`.
///
/// Shells out to the system `git` via `GitProcess`, running each command in the parent repository's
/// working tree. Commands run with `mergingStandardError` so a failure (the common one being
/// `git worktree remove` refusing a worktree with uncommitted changes) comes back with git's own
/// message for the UI to show rather than a bare exit code.
enum GitWorktreeService {
    /// A git command that ran but failed, carrying a human-readable message (git's own output, or a
    /// launch-failure note) for the sidebar to surface in an alert.
    struct Failure: Error, Equatable {
        let message: String
    }

    /// Create a worktree at `worktreePath` on branch `branch`, from the repo at `repo`. When
    /// `newBranch` is true (the default) it runs `git worktree add -b <branch> <path>`, making a fresh
    /// branch — so `branch` must not already exist (the caller picks an unused name). When false it
    /// runs `git worktree add <path> <branch>`, *attaching* the worktree to an already-existing branch
    /// — the #80 case where the `issue-N` branch outlived a prior worktree that was removed (or was
    /// created outside Steward). The sibling container directory (`<repo>-worktrees/`) is created first
    /// — git makes the leaf worktree directory itself but not necessarily its missing parent.
    static func addWorktree(
        branch: String,
        at worktreePath: URL,
        in repo: URL,
        newBranch: Bool = true
    ) async -> Result<Void, Failure> {
        let container = worktreePath.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: container, withIntermediateDirectories: true)
        let arguments = newBranch
            ? ["worktree", "add", "-b", branch, worktreePath.path]
            : ["worktree", "add", worktreePath.path, branch]
        let result = await GitProcess.run(
            arguments,
            in: repo,
            mergingStandardError: true
        )
        let outcome = outcome(result, context: "Could not create worktree")
        // On failure (e.g. an unborn HEAD in a freshly `git init`-ed repo), drop the container we
        // just made if it's still empty, so a repeatedly-failing "+" doesn't leave stray
        // `<repo>-worktrees/` dirs behind. Never touches a container that already holds worktrees.
        if case .failure = outcome,
           let entries = try? FileManager.default.contentsOfDirectory(atPath: container.path),
           entries.isEmpty {
            try? FileManager.default.removeItem(at: container)
        }
        return outcome
    }

    /// Remove the worktree at `worktreePath` via `git worktree remove <path>` run in `repo`. No
    /// `--force`, so git refuses when the worktree has uncommitted or untracked changes; that refusal
    /// comes back as a `.failure` carrying git's explanation, which the sidebar shows so the user can
    /// decide what to do rather than silently losing work.
    static func removeWorktree(
        at worktreePath: URL,
        in repo: URL
    ) async -> Result<Void, Failure> {
        let result = await GitProcess.run(
            ["worktree", "remove", worktreePath.path],
            in: repo,
            mergingStandardError: true
        )
        return outcome(result, context: "Could not remove worktree")
    }

    /// The short names of every local branch in `repo` (`refs/heads`), used to keep a generated
    /// worktree name from colliding with an existing branch (which would make `git worktree add -b`
    /// fail). A launch failure or non-repo yields an empty set — the caller just gets fewer
    /// exclusions, not an error.
    static func existingBranchNames(in repo: URL) async -> Set<String> {
        guard let result = await GitProcess.run(
            ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
            in: repo
        ), result.status == 0 else { return [] }
        let text = String(decoding: result.stdout, as: UTF8.self)
        return Set(text.split(whereSeparator: \.isNewline).map(String.init))
    }

    /// Map a `GitProcess` result to success/failure: a nil result is a launch failure, a non-zero
    /// status is a git error whose merged output becomes the message (falling back to the exit code
    /// when git said nothing).
    private static func outcome(
        _ result: (status: Int32, stdout: Data)?,
        context: String
    ) -> Result<Void, Failure> {
        guard let result else {
            return .failure(Failure(message: "\(context): could not launch git."))
        }
        if result.status == 0 { return .success(()) }
        let output = String(decoding: result.stdout, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = output.isEmpty ? "git exited with status \(result.status)." : output
        return .failure(Failure(message: "\(context):\n\(detail)"))
    }
}
