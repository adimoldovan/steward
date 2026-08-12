import Foundation

/// Runs the system `git` for the read-only git features (the changed-files pane #28 and the diff
/// viewer #37).
///
/// The app isn't sandboxed (see `Steward.entitlements`), so it shells out to the system `git` at
/// `/usr/bin/git` — the standard macOS shim that dispatches to the active developer-dir git, present
/// on any Mac set up to build this project. Shared by `GitStatusReader` and `GitDiffReader` so both
/// launch git the same way. A thin front-end over `ProcessRunner` (f-185).
enum GitProcess {
    /// Run `/usr/bin/git` with `arguments` in `directory`, returning its exit status and stdout, or
    /// `nil` if the process couldn't be launched. Runs off the main thread (git I/O blocks) and
    /// resumes on the caller's actor; stderr is discarded (or merged, below) since callers act on the
    /// exit code and stdout.
    ///
    /// Cancellation-aware: if the awaiting `Task` is cancelled (e.g. the changed-files pane #28
    /// supersedes a slow `git status` when a newer FSEvents batch arrives), the running git process
    /// is signalled to terminate so it doesn't keep churning to completion only to have its result
    /// discarded. The call still returns — with whatever the killed process produced — so callers
    /// guard on `Task.isCancelled` to drop the stale result.
    ///
    /// `environment`, when non-nil, is layered *onto* the inherited process environment (so PATH and
    /// the like survive) rather than replacing it. The auto-pull (#f-103) uses it to force
    /// non-interactive git — a network `git pull` that needs credentials must fail fast instead of
    /// blocking on a passphrase/askpass prompt the app can never answer.
    ///
    /// `mergingStandardError` folds stderr into stdout so a failing command's message (e.g. "worktree
    /// contains modified files" #55) comes back in `stdout` for the caller to show; otherwise stderr
    /// is discarded. There's no timeout — a git read either finishes or is dropped by cancellation.
    ///
    /// Note the shared runner drains stdout concurrently and, once git exits, waits only a short grace
    /// for the drain to finish (`ProcessRunner.drainGrace`) rather than blocking to true EOF. For the
    /// read-only commands here that's equivalent — git closes stdout on exit, so the final bytes arrive
    /// at once — trading the old unbounded-hang risk for a bounded one that only an fd-inheriting git
    /// child (an external diff/textconv driver outliving git while holding the pipe) could ever hit.
    ///
    /// `attributedTo`, when non-nil, is the workspace the Activity pane files this launch under rather
    /// than `directory` — see `ProcessRunner.Configuration.attributionDirectory`. It changes nothing
    /// about the launch itself.
    static func run(
        _ arguments: [String],
        in directory: URL,
        attributedTo workspaceRoot: URL? = nil,
        mergingStandardError: Bool = false,
        environment: [String: String]? = nil
    ) async -> (status: Int32, stdout: Data)? {
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/usr/bin/git"),
            arguments: arguments,
            directory: directory,
            attributionDirectory: workspaceRoot,
            environment: environment,
            standardError: mergingStandardError ? .mergeIntoStdout : .discard
        ))
        switch outcome {
        case let .completed(status, stdout, _):
            return (status, stdout)
        case .launchFailed, .timedOut:
            // `.timedOut` can't happen (no timeout is set); both mean "no usable git result", which
            // callers treat as `nil`.
            return nil
        }
    }
}
