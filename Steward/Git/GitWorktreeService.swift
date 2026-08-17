import Foundation

/// A linked git worktree that already exists on disk, as read from `git worktree list` — what the New
/// Worktree sheet's Existing tab offers to open (a worktree created in a terminal, or one whose sidebar
/// row was deleted while the worktree stayed).
struct ExistingWorktree: Equatable, Identifiable {
    /// The worktree's directory, absolute, as git reports it.
    let path: String
    /// The short name of the checked-out branch, or nil on a detached HEAD.
    let branch: String?

    var id: String { path }

    /// The folder name, used as the sidebar row's label — matching what a Steward-created worktree gets.
    var name: String { (path as NSString).lastPathComponent }

    /// This worktree's key for "is it already open?" comparisons against a `Workspace`'s path. git
    /// reports a *resolved* path (`/private/var/…`, `/Volumes/Data/code/…`) where a workspace's stored
    /// path is only tilde-expanded, so comparing the two raw misses the match for any repo reached
    /// through a symlink: the tab would offer worktrees that already have rows, and adding one would put
    /// a second row on the same directory (two Claude panes cross-loading one cwd, and either row's
    /// purge `git worktree remove --force`-ing the other's folder).
    var comparisonKey: String { Self.comparisonKey(path) }

    static func comparisonKey(_ path: String) -> String { Workspace.pathKey(path) }
}

/// The outcome of listing a repo's existing worktrees — the worktrees, or why there are none to show.
/// Mirrors `GitHubPullRequestsResult`, so the sheet's Existing tab renders failures the way its issue
/// and PR tabs do (a message plus Retry) instead of as an empty list.
enum ExistingWorktreesResult: Equatable {
    case worktrees([ExistingWorktree])
    case unavailable(String)
}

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

    /// What a bridge probe learned (f-244). Only `.ready` lets a worktree be created; `.missing` and
    /// `.unreachable` both refuse it but call for different words — `.missing` hands the user a `ln -s`
    /// to run, while `.unreachable` means the probe never got an answer, so naming the symlink would be
    /// a guess (and a misleading one for a machine that's asleep, renamed, or gone). Its payload is the
    /// far side's own first line of stderr, when there was one.
    enum BridgeProbe: Equatable {
        case ready
        case missing
        case unreachable(detail: String?)
    }

    /// What the far side echoes for each answer. Distinctive enough not to collide with shell chatter,
    /// and neither is a substring of the other. Shared by the script and its reader so they can't drift.
    private static let bridgeReadyToken = "steward-bridge-ok"
    private static let bridgeMissingToken = "steward-bridge-absent"

    /// The far-side script that answers whether the repo at `macPath` is visible inside the remote
    /// machine. Pure, so both the quoting and the shape are unit-testable (`pullRequestCheckoutCommand`'s
    /// reason).
    ///
    /// It answers on **stdout** and lets the exit status fall where it may, because the status can't
    /// carry the answer: `orb` exits 1 for a machine that doesn't exist, which is the same 1 a false
    /// `test` produces — so a status-based reading tells a user whose VM was renamed to go create a
    /// symlink that already exists. A token that only the far side can print has no such ambiguity: no
    /// token at all means the script never ran.
    ///
    /// What it looks for is the repo's `.git`, not merely a directory at `macPath`: that proves the far
    /// side is seeing *this repository* through the symlink, where a bare directory test also passes for
    /// a half-done setup (the `sudo mkdir -p` run with the full path, so the machine holds a real, empty
    /// `…/OrbStack/<machine>/…` tree and no symlink at all).
    ///
    /// `macPath` is single-quoted, so a path carrying a quote or a space can't break out of the script.
    static func bridgeProbeCommand(macPath: String) -> String {
        let gitPath = (macPath as NSString).appendingPathComponent(".git")
        return "if test -e \(ShellQuoting.singleQuoted(gitPath)); then echo \(bridgeReadyToken); "
            + "else echo \(bridgeMissingToken); fi"
    }

    /// Read a probe run's answer: the token the far side printed, or `.unreachable` when neither is
    /// there — the transport failed, the shell couldn't be launched, or the 30s timeout elapsed. Split
    /// out from `remoteBridgeProbe` so the classification is testable without a machine to talk to.
    ///
    /// Matched against whole *lines* — a line that merely contains a token isn't an answer. The probe's
    /// own command line carries both tokens, so a login shell that echoes what it runs (a `preexec`
    /// hook, a wrapper) would otherwise hand back `.ready`, the one answer that lets a broken worktree
    /// be created, off nothing but shell chatter. The refusing token is checked first for the same
    /// reason: ambiguity has to land on the refusing side.
    static func bridgeProbeResult(of run: LoginShellCLI.Run) -> BridgeProbe {
        guard case .completed(_, let stdout, let stderr) = run else { return .unreachable(detail: nil) }
        let lines = String(decoding: stdout, as: UTF8.self)
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        if lines.contains(bridgeMissingToken) { return .missing }
        if lines.contains(bridgeReadyToken) { return .ready }
        let detail = LoginShellCLI.failureMessage(stderr: stderr, fallback: "")
        return .unreachable(detail: detail.isEmpty ? nil : detail)
    }

    /// Whether the Mac-side path `macPath` also resolves *inside* the machine `remote` points at — the
    /// precondition for creating a worktree of a remote workspace (f-244).
    ///
    /// `git worktree add` runs Mac-side and writes absolute paths into the worktree's `.git` and the
    /// repo's `.git/worktrees/<name>/gitdir`; the VM's git reads those same files, so the Mac's bridge
    /// path has to mean something there. It does exactly when the VM carries
    /// `/Users/<user>/OrbStack/<machine>` as a symlink to `/` (see `RemoteShell.bridgeRoot`). Probing
    /// for the repo itself is the whole test — the symlink is the only thing that can make it resolve,
    /// since the bridge directory doesn't otherwise exist inside the VM.
    ///
    /// The remote line is built here rather than handed to `LoginShellCLI.run`'s own `remote:` — it
    /// still runs through a login shell, which is how `orb` resolves on `PATH` — because this is a
    /// *script*, and `RemoteShell.rooted` would put it behind an `exec` that a leading `if` is a syntax
    /// error for. Costs one login-shell spawn and a `LoginShellCLI.limiter` slot before each creation,
    /// so a wedged machine leaves the row's "+" spinning until the 30s timeout.
    static func remoteBridgeProbe(macPath: String, remote: String) async -> BridgeProbe {
        let run = await LoginShellCLI.run(
            RemoteShell.script(bridgeProbeCommand(macPath: macPath), remote: remote),
            workingDirectory: URL(fileURLWithPath: macPath, isDirectory: true),
            remote: nil
        )
        return bridgeProbeResult(of: run)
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
    ///
    /// `remote` is the workspace's remote prefix, or nil for a local one. `git worktree add` always runs
    /// Mac-side — it's purely local file surgery, and the worktree has to be readable by the Mac-side
    /// diff/branch panes — while `gh pr checkout` runs wherever f-243 puts every other `gh` call: inside
    /// the VM for a remote workspace, so the PR is fetched with the VM's account rather than attributing
    /// the personal repo's traffic to the work identity. The VM reaches the just-created worktree through
    /// the bridge symlink `WorktreeCoordinator` checks before any of this runs (f-244).
    static func addPullRequestWorktree(
        number: Int,
        at worktreePath: URL,
        in repo: URL,
        gh: String,
        remote: String?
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

        let checkout = await LoginShellCLI.run(
            pullRequestCheckoutCommand(number: number, gh: gh),
            workingDirectory: worktreePath,
            remote: remote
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

    /// The worktrees of `repo` other than `repo` itself (`git worktree list --porcelain`), for the New
    /// Worktree sheet's Existing tab: a worktree made in a terminal, or left behind when its sidebar row
    /// was deleted, is adopted as a row instead of being re-created.
    ///
    /// A failure is reported as `.unavailable` rather than an empty list, because the two mean opposite
    /// things to the reader: "there's nothing left to open" versus "git couldn't answer" (a moved main
    /// repo, a broken index). The tab shows the message with a Retry, the way its issue/PR siblings do.
    static func existingWorktrees(in repo: URL) async -> ExistingWorktreesResult {
        let result = await GitProcess.run(
            ["worktree", "list", "--porcelain"],
            in: repo,
            mergingStandardError: true
        )
        if case .failure(let error) = GitActionError.outcome(
            of: result, context: "Could not list worktrees"
        ) {
            return .unavailable(error.message)
        }
        return .worktrees(
            parseWorktreeList(
                String(decoding: result?.stdout ?? Data(), as: UTF8.self), excluding: repo.path))
    }

    /// Parse `git worktree list --porcelain` into the worktrees that aren't `repoPath` itself. Records
    /// are blank-line separated, and both the leading main-worktree record *and* any record for
    /// `repoPath` are dropped — the position alone isn't enough, since the command may have been run in
    /// a linked worktree (a worktree added to the sidebar as a top-level workspace), where git still
    /// lists the main repo first and the caller's own directory somewhere after it. `bare` and
    /// `prunable` records are skipped, being no directory to open; `locked` ones are kept, since a lock
    /// stops git removing a worktree, not the user working in it. Format-only (its one filesystem touch
    /// is `pathKey`'s symlink resolution), so it's unit-testable without a repo.
    ///
    /// Records with no `worktree` *line* are discarded before the drop, so that git's stderr — merged
    /// into stdout to give a failure its message — can't cost the main worktree its slot by carrying a
    /// blank line of its own and leave the repo itself in the list.
    static func parseWorktreeList(_ output: String, excluding repoPath: String) -> [ExistingWorktree] {
        let repo = ExistingWorktree.comparisonKey(repoPath)
        let records = output.components(separatedBy: "\n\n")
            .map { $0.split(whereSeparator: \.isNewline) }
            .filter { $0.contains { $0.hasPrefix("worktree ") } }
        return records.dropFirst().compactMap { record in
            var path: String?
            var branch: String?
            for line in record {
                if line == "bare" || line.hasPrefix("prunable") { return nil }
                if let value = value(of: line, after: "worktree ") { path = value }
                if let value = value(of: line, after: "branch ") {
                    branch = Self.value(of: value, after: "refs/heads/") ?? value
                }
            }
            guard let path, ExistingWorktree.comparisonKey(path) != repo else { return nil }
            return ExistingWorktree(path: path, branch: branch)
        }
    }

    /// What follows `prefix` in `line`, or nil when it doesn't start with it — the porcelain parser's
    /// one move, applied to `worktree `, `branch `, and `refs/heads/`.
    private static func value<S: StringProtocol>(of line: S, after prefix: String) -> String? {
        line.hasPrefix(prefix) ? String(line.dropFirst(prefix.count)) : nil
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
