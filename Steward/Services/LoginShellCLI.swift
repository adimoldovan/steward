import Foundation

/// Runs a command-line tool on the user's behalf through a **login interactive** shell, shared by the
/// GitHub readers (issues #34, PRs #76), the worktree PR checkout (#82), and the Fizzy cards reader
/// (#95).
///
/// The app isn't sandboxed, so — like the git helpers shelling to `/usr/bin/git` — it runs the real
/// CLIs (`gh`, `git`, `fizzy`) rather than reimplementing their APIs: each tool already knows the repo
/// or account, carries the user's auth (so private repos and Fizzy accounts work), and paginates. The
/// command runs through a **login interactive** shell (`-l -i -c`) so the tool resolves on the user's
/// `PATH`, the same reason and mechanism `ExternalApps` launches `code` that way — a GUI-launched macOS
/// app otherwise inherits only a minimal `PATH` that excludes Homebrew's `/opt/homebrew/bin`.
///
/// The interactive flag (`-i`) is load-bearing and can't be dropped: many setups add Homebrew to `PATH`
/// (`brew shellenv`) — or define a tool as a shell function/alias (`fizzy`, an aliased `gh`) — only in
/// `.zshrc`, which a non-interactive login shell doesn't source, so without `-i` the tool comes back
/// "command not found" (f-227). Sourcing `.zshrc` is the cost that made this the "entering a worktree
/// lags typing" hot path: ~0.2s of CPU per spawn, fanned out one process per worktree. Rather than trim
/// the shell, three things bound that cost so it can't starve the main-thread terminal: the per-worktree
/// freshness guard (`StewardSettings.worktreeScanFreshnessSeconds`) stops a worktree add / app-refocus
/// from re-spawning for every worktree; `limiter` caps how many spawn at once (the first scan, where the
/// guard can't help because nothing is fresh yet); and each runs at `.utility` so it yields to the UI.
/// (The rc chatter `-i` can print on stdout is why `jsonSlice` exists.)
///
/// The command runs with the workspace as its working directory, so a repo-aware tool (`gh`) discovers
/// the repo itself — no remote URL parsing here. A *remote* workspace runs it inside its VM instead
/// (f-243, see `run`), rooted at the translated path so the discovery still works; the far side is a
/// plain non-interactive `sh -c`, so it adds no rc chatter of its own to the stdout `jsonSlice` guards
/// against. Nothing in this type is GitHub-specific; it's a plain login-shell runner (formerly
/// `GitHubCLI`, generalized in #95).
enum LoginShellCLI {
    /// The result of running the shell command, before it's turned into a reader's own result type.
    /// Separated so a reader can tell a launch failure ("is the tool installed?") apart from a timeout
    /// ("the tool didn't respond") — collapsing both to one signal is what produced a misleading
    /// message before.
    enum Run: Equatable {
        case completed(status: Int32, stdout: Data, stderr: String)
        /// The shell itself couldn't be launched.
        case launchFailed
        /// The command was still running when `timeout` elapsed and was signalled to stop.
        case timedOut
    }

    /// How long to wait for the command before giving up. The CLIs make a network round-trip, so this
    /// is generous; it only trips on a genuinely stuck call, not a merely slow one. Exposed so a
    /// reader's timeout message can name the same figure.
    static let timeout: TimeInterval = 30

    /// Caps how many login shells run concurrently across all callers, sized from `StewardSettings`
    /// (f-227). The sidebar detectors fan out one `gh` per worktree, and each spawn is a login-interactive
    /// shell that sources `.zshrc` (~0.2s CPU); without a cap the first scan after launch starts one for
    /// every worktree at once and starves the main-thread terminal. Read once — a setting change needs a
    /// relaunch, like the other tunables.
    ///
    /// The budget is shared by *every* caller, including the user-facing issues/PR panes — so opening a
    /// pane mid-first-scan can queue its `gh` read behind a few detector reads (a sub-second wait at the
    /// default cap). That's deliberate: a single global cap is what bounds total CPU; a pane read jumping
    /// the queue would need a priority tier that isn't worth the complexity here.
    private static let limiter = AsyncSemaphore(StewardSettings.current.maxConcurrentShellQueries)

    /// Run `command` through a login-interactive shell in `workingDirectory`, holding one of the limited
    /// concurrency slots for the duration. Runs off the main thread and resumes on the caller's actor, so
    /// the result can drive UI directly.
    ///
    /// `remote` is the workspace's remote prefix (`Workspace.resolvedRemoteCommand`), or nil for a local
    /// workspace. When set, the command runs *inside* that machine instead of on the Mac (f-243) — one
    /// blanket rule for every tool this runs, so `gh` queries the VM's repo with the VM's account rather
    /// than attributing the personal repo's traffic to the work identity the remote workspace exists to
    /// keep separate. `workingDirectory` still applies to the Mac-side shell (harmless: `orb` ignores it),
    /// while the far side `cd`s to the translated VM path — see `RemoteShell`.
    ///
    /// The extra hop costs ~50ms of wall clock per call and no measurable Mac CPU, so it doesn't change
    /// what `limiter` has to bound (f-227's login-shell spawn is still the expensive part).
    ///
    /// The far side is a plain `sh -c`, not a login-interactive shell, so the `-l -i` reasoning above
    /// doesn't carry across: on the remote machine the tool has to be a real executable on `PATH`, not
    /// an rc-file alias or function. A far-side login shell wouldn't help anyway (`bash -l` sources
    /// `.bash_profile`, not the `.bashrc` where aliases live), so this is documented in the settings
    /// sheet rather than worked around.
    static func run(_ command: String, workingDirectory: URL, remote: String?) async -> Run {
        let line = remote.map {
            RemoteShell.command(command, remote: $0, workspaceRoot: workingDirectory.path)
        } ?? command
        return await limiter.withSlot {
            let shell = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
            return await runShell(shell: shell, command: line, workingDirectory: workingDirectory)
        }
    }

    /// Turn a CLI's stderr (on a non-zero exit) into a one-line empty-state message. The tools write a
    /// readable first line for the common failures — not a GitHub repo, not authenticated, no network —
    /// so the first non-empty line is used; a silent failure falls back to the caller's message.
    static func failureMessage(stderr: String, fallback: String) -> String {
        let firstLine = stderr
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first(where: { !$0.isEmpty })
        return firstLine ?? fallback
    }

    /// Extract the JSON array from a tool's stdout. `gh`'s `--json` output is the array alone, but a
    /// login-interactive shell can prepend rc-file noise on stdout, so this slices from the first `[`
    /// to the last `]`. Returns the input unchanged when no bracket pair is found, letting the parser
    /// fail (and the caller show the parse-error state).
    ///
    /// Only a fallback: readers parse the raw stdout first, so clean output never reaches here.
    /// Bracket-bearing noise *before* the array (e.g. an `[oh-my-zsh]` banner echoed to stdout) would
    /// still start the slice too early and fail to decode — an accepted narrow limitation, since rc
    /// chatter normally goes to the tty/stderr, not a non-prompt `-c` invocation's stdout.
    static func jsonSlice(of data: Data) -> Data {
        guard let open = data.firstIndex(of: UInt8(ascii: "[")),
              let close = data.lastIndex(of: UInt8(ascii: "]")),
              open <= close else {
            return data
        }
        return data.subdata(in: open..<(close + 1))
    }

    /// Extract the JSON object from a tool's stdout — the `{`…`}` counterpart to `jsonSlice`, for CLIs
    /// (like `fizzy`) that wrap their payload in an object (`{"success":…,"data":[…]}`) rather than
    /// emitting a bare array. Slices from the first `{` to the last `}`; returns the input unchanged
    /// when no brace pair is found, so the parser fails and the caller shows the parse-error state. Same
    /// fallback-only role and narrow leading-noise limitation as `jsonSlice`.
    static func jsonObjectSlice(of data: Data) -> Data {
        guard let open = data.firstIndex(of: UInt8(ascii: "{")),
              let close = data.lastIndex(of: UInt8(ascii: "}")),
              open <= close else {
            return data
        }
        return data.subdata(in: open..<(close + 1))
    }

    // MARK: - Process

    /// Run `command` through a login-interactive shell in `workingDirectory`, returning its exit
    /// status and captured streams, or a launch/timeout signal. A thin front-end over `ProcessRunner`
    /// (f-185): stdin is `/dev/null`, both streams are captured, and the shared runner handles the
    /// timeout kill, cancellation, and deadlock-proof draining.
    private static func runShell(
        shell: String,
        command: String,
        workingDirectory: URL
    ) async -> Run {
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: shell),
            arguments: ["-l", "-i", "-c", command],
            directory: workingDirectory,
            timeout: timeout,
            standardInput: .null,
            // Background sidebar decoration — spawn below the UI so the shell's `.zshrc` CPU yields to the
            // main-thread terminal rather than competing with it (f-227).
            qos: .utility
        ))
        switch outcome {
        case .launchFailed:
            return .launchFailed
        case .timedOut:
            return .timedOut
        case let .completed(status, stdout, stderr):
            return .completed(status: status, stdout: stdout, stderr: String(decoding: stderr, as: UTF8.self))
        }
    }
}
