import Foundation

/// The manual remote-sync operations behind the changed-files pane's branch-header context menu
/// (f-176): **Fetch**, **Pull** (fast-forward), and **Push**. Where `GitPullService` drives the
/// *automatic* pull-on-activate (with its `.skipped`/`.pulled`/`.failed` policy), this is the
/// *user-initiated* counterpart — each operation maps to the same `Result<Void, GitActionError>` the pane's
/// stage/unstage/discard actions use, so failures surface in the pane's existing "Operation Failed"
/// alert and a success triggers a status re-read.
///
/// All three reach the network, so they run **non-interactively** via
/// `GitPullService.nonInteractiveEnvironment()` — a remote whose credentials aren't cached fails fast
/// instead of blocking on a passphrase/askpass prompt the app can't answer. Fetch and push also carry
/// the same `http.lowSpeed*` caps as the auto-pull so a stalled transfer errors out rather than hanging.
///
/// Pull is delegated wholesale to `GitPullService.pull` (the `--ff-only` logic and its eligibility
/// preflight), with its `Outcome` mapped to a `Result`: a `.skipped` (no upstream) becomes an
/// informative failure here — unlike the silent auto-pull skip — because the user asked for it and a
/// silent no-op would read as a bug.
///
/// Each takes `attributedTo` — the workspace whose branch header asked for it, which is the repository
/// root these run in only when the workspace is the whole repository. See
/// `ProcessRunner.Configuration.attributionDirectory`.
enum GitSyncService {
    /// `git fetch` — update the remote-tracking refs so the branch header's behind-count reflects
    /// what's actually on the remote (a plain `git status` never reaches the network, so the count is
    /// stale until something fetches — f-176). Fetches from the current branch's remote (or `origin`).
    static func fetch(in repo: URL, attributedTo workspaceRoot: URL) async -> Result<Void, GitActionError> {
        await runNetwork(["fetch"], context: "Could not fetch", in: repo, attributedTo: workspaceRoot)
    }

    /// Fast-forward `git pull`, reusing `GitPullService.pull`. `.pulled` is success; `.skipped` (no
    /// upstream) becomes an informative failure since the user explicitly asked to pull; `.failed`
    /// carries git's own message (diverged tree, network, auth, …).
    static func pull(in repo: URL, attributedTo workspaceRoot: URL) async -> Result<Void, GitActionError> {
        switch await GitPullService.pull(in: repo, attributedTo: workspaceRoot) {
        case .pulled:
            return .success(())
        case .skipped:
            return .failure(GitActionError(
                message: "Nothing to pull: the current branch has no upstream configured."))
        case .failed(let failure):
            return .failure(failure)
        }
    }

    /// `git push` — publish the branch's un-pushed commits to its upstream. A branch with no upstream,
    /// or a non-fast-forward rejection, exits non-zero and its message is surfaced.
    static func push(in repo: URL, attributedTo workspaceRoot: URL) async -> Result<Void, GitActionError> {
        await runNetwork(["push"], context: "Could not push", in: repo, attributedTo: workspaceRoot)
    }

    /// Run a network git command non-interactively with the shared low-speed caps, mapped to
    /// success/failure by `GitActionError.outcome`.
    private static func runNetwork(
        _ arguments: [String],
        context: String,
        in repo: URL,
        attributedTo workspaceRoot: URL
    ) async -> Result<Void, GitActionError> {
        let result = await GitProcess.run(
            ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=15"] + arguments,
            in: repo,
            attributedTo: workspaceRoot,
            mergingStandardError: true,
            environment: GitPullService.nonInteractiveEnvironment())
        return GitActionError.outcome(of: result, context: context)
    }
}
