import Foundation

/// Fast-forward-pulls a workspace's current branch from origin (f-103). Triggered when a workspace
/// becomes active (see `AutoPullCoordinator`), it keeps a branch that tracks an upstream — typically
/// the main worktree on the main branch — current without a manual `git pull`.
///
/// Shells out to the system `git` via `GitProcess`, the same launcher every other git operation uses.
/// The pull is deliberately conservative:
///
/// - **Only a branch with an upstream is pulled.** A preflight `rev-parse @{u}` returns non-zero for a
///   detached HEAD or a branch with no tracking information, which maps to `.skipped` — there is
///   nothing to pull, and it isn't an error.
/// - **`--ff-only`**, so the pull only ever advances HEAD to the upstream. It never creates a merge
///   commit and never rewrites; a diverged branch (or one where a fast-forward would clobber local
///   work) makes git exit non-zero *without touching the tree*, which maps to `.failed`.
///
/// The pull runs **non-interactively**: it's the app's only git command that reaches the network, and
/// the app can't answer a credential/passphrase prompt — without this, a repo whose credentials aren't
/// cached would hang git forever, wedging the workspace (see `nonInteractiveEnvironment`). A normally
/// working setup (ssh-agent keys, an osxkeychain credential helper) is unaffected; only the
/// prompt-and-block paths are turned into a fast failure that maps to `.failed`.
///
/// The caller runs this in the background and surfaces nothing on failure (an alert on every window
/// focus would be intolerable) — a successful pull moves HEAD, which the `.git` `FileSystemWatcher`
/// already picks up to refresh branch/status badges.
enum GitPullService {
    /// A `git pull` that ran but failed, carrying a human-readable message (git's own merged output,
    /// or a launch-failure note). Mirrors `GitStageService.Failure`.
    struct Failure: Error, Equatable {
        let message: String
    }

    /// The result of an auto-pull attempt: `.pulled` on a successful `git pull --ff-only` (including
    /// an already-up-to-date no-op), `.skipped` when the branch has no upstream / HEAD is detached
    /// (not eligible, not an error), and `.failed` when the pull ran but git refused (diverged tree,
    /// no network, auth, …).
    enum Outcome: Equatable {
        case pulled
        case skipped
        case failed(Failure)
    }

    /// Fast-forward-pull `repo`'s current branch from its upstream. See the type doc for the
    /// eligibility rules and why each maps to a given `Outcome`.
    static func pull(in repo: URL) async -> Outcome {
        // Preflight: does the current branch track an upstream? A non-zero exit means detached HEAD or
        // no tracking information — either way there's nothing to fast-forward, so skip silently rather
        // than letting `git pull` emit its own "no tracking information" error.
        let upstream = await GitProcess.run(
            ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], in: repo)
        guard let upstream, upstream.status == 0 else { return .skipped }

        // The `-c http.lowSpeed*` globals cap an HTTPS transfer that stalls below 1 byte/s for 15s, the
        // SSH `ConnectTimeout` (in the env below) caps an unreachable SSH host — together they bound a
        // dead-network pull to a fast failure instead of a `waitUntilExit` that never returns and leaves
        // the workspace stuck in-flight. (Interactive prompts are separately defeated by the env.)
        let result = await GitProcess.run(
            ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=15", "pull", "--ff-only"],
            in: repo, mergingStandardError: true, environment: Self.nonInteractiveEnvironment())
        guard let result else {
            return .failed(Failure(message: "Could not pull: could not launch git."))
        }
        if result.status == 0 { return .pulled }
        let output = String(decoding: result.stdout, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = output.isEmpty ? "git exited with status \(result.status)." : output
        // Neutral "Could not pull" framing (not "auto-pull"): this message is surfaced both by the
        // auto-pull's sidebar tooltip and, verbatim, by the manual Pull's alert (f-176). The auto-pull
        // indicator already conveys the "automatic" context on its own.
        return .failed(Failure(message: "Could not pull:\n\(detail)"))
    }

    /// Environment overlay that forces git to fail fast instead of blocking on a prompt the app can't
    /// answer: `GIT_TERMINAL_PROMPT=0` disables git's own username/password prompt (HTTPS), and the
    /// `GIT_SSH_COMMAND` options stop ssh from prompting for a passphrase (`BatchMode=yes`) and cap an
    /// unreachable-host connect (`ConnectTimeout=10`). Neither disables working auth — cached credential
    /// helpers and loaded ssh-agent keys still authenticate; only the interactive prompt-and-hang paths
    /// become an immediate error.
    ///
    /// A user's own `GIT_SSH_COMMAND` (a custom ssh program / key / proxy) is preserved — we append to
    /// it rather than replace it, and ssh honours the first value it sees for a repeated option, so an
    /// explicit `BatchMode`/`ConnectTimeout` the user set still wins. (This env var does still override a
    /// repo's `core.sshCommand` git config, an accepted edge for this personal-use auto-pull.)
    ///
    /// Shared with `GitSyncService`'s manual fetch/push (f-176), which reach the network the same way and
    /// must fail fast on a credential prompt rather than hang.
    static func nonInteractiveEnvironment() -> [String: String] {
        // Fall back to plain `ssh` for both an unset *and* an empty inherited value — an empty string
        // would compose a command starting at `-o`, which `sh -c` can't run.
        let inheritedSSH = ProcessInfo.processInfo.environment["GIT_SSH_COMMAND"]
        let baseSSH = (inheritedSSH?.isEmpty ?? true) ? "ssh" : inheritedSSH!
        return [
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_SSH_COMMAND": "\(baseSSH) -o BatchMode=yes -o ConnectTimeout=10",
        ]
    }
}
