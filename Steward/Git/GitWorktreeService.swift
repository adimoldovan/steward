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
    /// Create a worktree at `worktreePath` on branch `branch`, from the repo at `repo`. When
    /// `newBranch` is true (the default) it runs `git worktree add -b <branch> <path>`, making a fresh
    /// branch — so `branch` must not already exist (the caller picks an unused name). When false it
    /// runs `git worktree add <path> <branch>`, *attaching* the worktree to an already-existing branch
    /// — the #80 case where the `issue-gh-N` branch outlived a prior worktree that was removed (or was
    /// created outside Steward). The sibling container directory (`<repo>-worktrees/`) is created first
    /// — git makes the leaf worktree directory itself but not necessarily its missing parent.
    static func addWorktree(
        branch: String,
        at worktreePath: URL,
        in repo: URL,
        newBranch: Bool = true
    ) async -> Result<Void, GitActionError> {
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
        let outcome = GitActionError.outcome(of: result, context: "Could not create worktree")
        // On failure (e.g. an unborn HEAD in a freshly `git init`-ed repo), drop the container we
        // just made if it's still empty, so a repeatedly-failing "+" doesn't leave stray
        // `<repo>-worktrees/` dirs behind. Never touches a container that already holds worktrees.
        if case .failure = outcome {
            removeContainerIfEmpty(container)
        }
        return outcome
    }

    /// The `gh pr checkout` command that switches a detached worktree to PR `number`'s own head
    /// branch. Deliberately carries no `--branch`, so `gh` names the local branch after the PR's head
    /// ref — the PR's *actual* branch — rather than a synthetic `pr-N` (#82: the folder is `pr-N`, but
    /// the branch is the PR's). Run through a shell (`LoginShellCLI` uses `zsh -l -i -c`), so injection
    /// safety matters: `number` (an `Int`) can't carry shell metacharacters, and `gh` — the workspace's
    /// `resolvedGhCommand` — is a trusted command token the user authored in their own config,
    /// interpolated *unquoted by design* so a shell alias like `ghe` resolves (quoting would break it),
    /// the same trust level as `claudeCommand`. Keep the `number` integer-only — never interpolate a
    /// *user-data* string (a branch name, a title) here without quoting/escaping it first.
    static func pullRequestCheckoutCommand(number: Int, gh: String) -> String {
        "\(gh) pr checkout \(number)"
    }

    /// Create a worktree at `worktreePath` (the `pr-N` folder) that checks out GitHub PR `number` from
    /// the repo at `repo` — the #82 pull-requests-pane action. The checked-out branch is the PR's own
    /// head branch, not the `pr-N` folder name.
    ///
    /// Two steps, because "check out a PR" means the PR's *actual* code, not a branch off local HEAD:
    /// first `git worktree add --detach <path>` makes the worktree at the current commit without a
    /// branch and *without moving the main repo's checkout*, then `gh pr checkout <number>` (see
    /// `pullRequestCheckoutCommand`) inside that worktree fetches the PR and switches the worktree to
    /// its head branch. `gh` is used (like the PRs pane that lists them) rather than a bare `git fetch
    /// pull/N/head` so a PR from a fork resolves and the local branch is set up to push back — the case
    /// a raw ref fetch wouldn't handle. Runs `gh` in the *worktree* dir so only its HEAD moves. If the
    /// `gh` step fails, the just-created worktree is rolled back so a half-checked-out `pr-N` folder
    /// isn't left behind. When the PR's branch already exists locally (a prior checkout), `gh` reuses
    /// and updates it — so no separate attach path is needed.
    static func addPullRequestWorktree(
        number: Int,
        at worktreePath: URL,
        in repo: URL,
        gh: String
    ) async -> Result<Void, GitActionError> {
        let container = worktreePath.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: container, withIntermediateDirectories: true)

        // Detached so no branch is created here (`gh pr checkout` switches to the PR's head branch) and
        // the main repo's HEAD is untouched.
        let addResult = await GitProcess.run(
            ["worktree", "add", "--detach", worktreePath.path],
            in: repo,
            mergingStandardError: true
        )
        let added = GitActionError.outcome(of: addResult, context: "Could not create worktree")
        if case .failure = added {
            removeContainerIfEmpty(container)
            return added
        }

        // Always Mac-side (f-243): this pairs `gh pr checkout` with a local `git worktree add`, and the
        // whole New Worktree flow is disabled for a remote workspace, so there's no VM to route to.
        let checkout = await LoginShellCLI.run(
            pullRequestCheckoutCommand(number: number, gh: gh),
            workingDirectory: worktreePath,
            remote: nil
        )
        switch checkout {
        case .completed(let status, _, _) where status == 0:
            return .success(())
        case .completed(_, _, let stderr):
            await rollBackWorktree(at: worktreePath, in: repo)
            let detail = LoginShellCLI.failureMessage(
                stderr: stderr, fallback: "gh pr checkout exited with an error.")
            return .failure(GitActionError(message: "Could not check out PR #\(number):\n\(detail)"))
        case .launchFailed:
            await rollBackWorktree(at: worktreePath, in: repo)
            return .failure(GitActionError(message: "Could not check out PR #\(number): could not launch gh."))
        case .timedOut:
            await rollBackWorktree(at: worktreePath, in: repo)
            return .failure(GitActionError(message: "Could not check out PR #\(number): gh timed out."))
        }
    }

    /// Remove the worktree at `worktreePath` via `git worktree remove <path>` run in `repo`. By
    /// default (`force: false`) there's no `--force`, so git refuses when the worktree has uncommitted
    /// or untracked changes; that refusal comes back as a `.failure` carrying git's explanation, which
    /// the sidebar shows so the user can decide what to do rather than silently losing work. Pass
    /// `force: true` for the archive auto-purge (#89): a worktree archived over a week ago is being
    /// disposed of deliberately, so `--force` discards any uncommitted changes rather than letting a
    /// dirty tree linger in the archive forever.
    static func removeWorktree(
        at worktreePath: URL,
        in repo: URL,
        force: Bool = false
    ) async -> Result<Void, GitActionError> {
        let arguments = force
            ? ["worktree", "remove", "--force", worktreePath.path]
            : ["worktree", "remove", worktreePath.path]
        let result = await GitProcess.run(
            arguments,
            in: repo,
            mergingStandardError: true
        )
        return GitActionError.outcome(of: result, context: "Could not remove worktree")
    }

    /// Whether the worktree at `worktreePath` has uncommitted work — any staged, unstaged, or
    /// untracked change (`git status --porcelain` prints at least one line). Used to warn before
    /// archiving (#89): archiving loses nothing *now*, but the archived worktree is force-removed a
    /// week later, so a dirty tree means uncommitted work will eventually be discarded — worth a
    /// confirmation. `--no-optional-locks` so the check can't rewrite `.git/index` and wake the
    /// workspace's FSEvents watcher. A launch/read failure returns false (treat as clean): the worst
    /// case is skipping the warning, and the real force-delete is still a week away and visible in the
    /// archive modal — never a silent immediate data loss.
    static func hasUncommittedChanges(at worktreePath: URL) async -> Bool {
        guard let result = await GitProcess.run(
            ["--no-optional-locks", "status", "--porcelain"],
            in: worktreePath
        ), result.status == 0 else { return false }
        let output = String(decoding: result.stdout, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return !output.isEmpty
    }

    /// Rename the branch currently named `oldName` to `newName` in `repo` via `git branch -m`. The
    /// worktree that has the branch checked out follows the rename automatically (its `HEAD` is a
    /// symbolic ref), so any WIP commits are preserved and the directory is untouched — this is why
    /// #72 renames the ref rather than creating a fresh branch or moving the worktree.
    ///
    /// Guarded before shelling out: a `newName` that is empty (once trimmed), unchanged, or already an
    /// existing local branch is rejected with a friendly message rather than relying on git's error.
    /// Anything git itself rejects (an invalid ref name like `foo bar`) still comes back as a
    /// `.failure` carrying git's own explanation.
    static func renameBranch(
        from oldName: String,
        to newName: String,
        in repo: URL
    ) async -> Result<Void, GitActionError> {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return .failure(GitActionError(message: "The branch name can't be empty."))
        }
        if trimmed == oldName {
            return .success(())
        }
        if await existingBranchNames(in: repo).contains(trimmed) {
            return .failure(GitActionError(message: "A branch named \"\(trimmed)\" already exists."))
        }
        let result = await GitProcess.run(
            ["branch", "-m", oldName, trimmed],
            in: repo,
            mergingStandardError: true
        )
        return GitActionError.outcome(of: result, context: "Could not rename branch")
    }

    /// The outcome of reading a worktree's checked-out branch. Mirrors
    /// `WorktreePullRequestsReader.ReadResult`: a caller that *caches* the answer needs "there is no
    /// branch" and "I couldn't find out" kept apart, so a definitive answer clears a stale entry while an
    /// unreadable one keeps it (`WorktreeBranchDetector.merge`).
    enum BranchRead: Equatable, Sendable {
        case found(String)
        /// A definitive "no branch": git answered and had none to name (a detached HEAD — mid-rebase,
        /// mid-bisect, a checked-out tag), or the worktree's directory is gone, so there's nothing left
        /// to answer for.
        case absent
        /// git couldn't be run at all while the directory is still there — the branch is unknown *this
        /// tick*, not gone.
        case failed
    }

    /// The branch checked out in the worktree at `worktreePath` (`git symbolic-ref --short HEAD`), as the
    /// three-way `BranchRead`. `symbolic-ref` exits non-zero on a detached HEAD, which is a definitive
    /// "no branch"; only a *launch* failure is transient — and a launch failure whose directory no longer
    /// exists (a `git worktree remove` run in a terminal, an unmounted volume) is definitive too, so a
    /// dead worktree's cached branch isn't retained forever.
    static func readBranch(at worktreePath: URL) async -> BranchRead {
        guard let result = await GitProcess.run(
            ["symbolic-ref", "--short", "HEAD"],
            in: worktreePath
        ) else {
            // git couldn't be launched. That's transient only while the worktree is still a directory —
            // if the path is gone (or has been replaced by a file), the worktree is, so say so definitively
            // rather than pinning its last-known branch for the life of the process.
            var isDirectory: ObjCBool = false
            let exists = FileManager.default.fileExists(
                atPath: worktreePath.path, isDirectory: &isDirectory)
            return exists && isDirectory.boolValue ? .failed : .absent
        }
        // Any non-zero exit is git *answering*. That's true of every reachable caller today; were this ever
        // awaited inside a cancellable task, note `GitProcess.run` reports a signalled git as a completed
        // non-zero status, which would read here as a definitive "no branch".
        guard result.status == 0 else { return .absent }
        let name = String(decoding: result.stdout, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? .absent : .found(name)
    }

    /// The short name of the branch checked out at `worktreePath`, or nil when there's no branch — a
    /// detached HEAD, or a launch/parse failure. For callers that act on the branch once (the rename
    /// guard) rather than caching it; `readBranch` keeps the two nil cases apart for those that cache.
    static func currentBranch(at worktreePath: URL) async -> String? {
        guard case .found(let name) = await readBranch(at: worktreePath) else { return nil }
        return name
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

    /// Best-effort teardown of a worktree that was just created but whose follow-up step then failed,
    /// so a half-set-up folder (e.g. a `pr-N` worktree whose `gh pr checkout` errored) isn't left
    /// behind. `--force` because the failed step may have left the worktree dirty or mid-checkout;
    /// this is a rollback of something we made moments ago, not a user's populated worktree. Then
    /// prunes the container if it's now empty, matching the `addWorktree` cleanup.
    private static func rollBackWorktree(at worktreePath: URL, in repo: URL) async {
        _ = await GitProcess.run(
            ["worktree", "remove", "--force", worktreePath.path],
            in: repo,
            mergingStandardError: true
        )
        removeContainerIfEmpty(worktreePath.deletingLastPathComponent())
    }

    /// Delete `container` (`<repo>-worktrees/`) only if it holds no entries — so a failed creation
    /// that made the container but no worktree doesn't leave a stray dir, while a container already
    /// holding other worktrees is never touched. Shared by the create and rollback paths.
    private static func removeContainerIfEmpty(_ container: URL) {
        if let entries = try? FileManager.default.contentsOfDirectory(atPath: container.path),
           entries.isEmpty {
            try? FileManager.default.removeItem(at: container)
        }
    }
}
