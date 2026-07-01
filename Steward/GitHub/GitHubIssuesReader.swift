import Foundation

/// The outcome of loading a workspace's GitHub issues (#34): the issues, or a human-readable reason
/// the pane has none to show (not a GitHub repo, `gh` missing/unauthenticated, a network failure).
enum GitHubIssuesResult: Equatable {
    /// The issues `gh` returned, newest first as `gh` orders them. May be empty for a repo with no
    /// open-or-closed issues — the pane shows a "no issues" state, distinct from `.unavailable`.
    case issues([GitHubIssue])
    /// Issues couldn't be listed; the string is a short explanation for the empty state (e.g. the
    /// repo isn't on GitHub, or `gh` isn't installed). Never the raw multi-line CLI dump.
    case unavailable(String)
}

/// Loads a workspace's GitHub issues by shelling out to the `gh` CLI (#34).
///
/// The app isn't sandboxed, so — like the git helpers shelling to `/usr/bin/git` — it runs `gh`
/// rather than reimplementing the GitHub REST API: `gh` already knows the repo (it reads the git
/// remote in the working directory), carries the user's auth (so private repos work), and paginates.
/// It's run through a **login interactive** shell (`-l -i -c`) so `gh` resolves on the user's `PATH`,
/// the same reason and mechanism `ExternalApps` launches `code` that way — a GUI-launched macOS app
/// otherwise inherits only a minimal `PATH` that excludes Homebrew's `/opt/homebrew/bin`.
///
/// `gh` runs with the workspace as its working directory, so it discovers the repo itself — no remote
/// URL parsing here. `--state all` lists open and closed issues; `--limit` caps the fetch.
enum GitHubIssuesReader {
    /// The `gh` subcommand run to list issues. `--json` makes `gh` emit the machine-readable array
    /// `GitHubIssuesParser` decodes; without it `gh` prints a human table instead.
    static let command =
        "gh issue list --json number,title,state,url,labels --state all --limit 200"

    /// How long to wait for `gh` before giving up. `gh` makes a network round-trip, so this is
    /// generous; it only trips on a genuinely stuck call, not a merely slow one.
    private static let timeout: TimeInterval = 30

    /// How long to keep waiting for the output pipes *after* the shell has exited. They normally close
    /// at once (the shell's `-c` command finished), so this only backstops an orphaned `gh` that
    /// outlived the shell holding a pipe open — better a missing detail than a stuck `Task`. Mirrors
    /// `ExternalApps`'s `stderrGrace`.
    private static let drainGrace: TimeInterval = 2

    /// The result of running `gh`, before it's turned into a `GitHubIssuesResult`. Separated so
    /// `read` can tell a launch failure ("is gh installed?") apart from a timeout ("gh didn't respond")
    /// — collapsing both to one signal is what produced a misleading message before.
    private enum Run {
        case completed(status: Int32, stdout: Data, stderr: String)
        /// The shell itself couldn't be launched.
        case launchFailed
        /// `gh` was still running when `timeout` elapsed and was signalled to stop.
        case timedOut
    }

    /// List the issues for the repo `workspaceRoot` belongs to. Runs `gh` off the main thread and
    /// resumes on the caller's actor, so the result can drive UI directly.
    static func read(workspaceRoot: URL) async -> GitHubIssuesResult {
        let shell = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"

        switch await runGH(shell: shell, workingDirectory: workspaceRoot) {
        case .launchFailed:
            return .unavailable("Couldn't run gh. Is the GitHub CLI installed?")
        case .timedOut:
            return .unavailable("gh didn't respond within \(Int(timeout)) seconds.")
        case .completed(let status, let stdout, let stderr):
            guard status == 0 else {
                return .unavailable(failureMessage(stderr: stderr))
            }
            // Try the raw stdout first (the clean, common case), then a bracket-slice fallback for the
            // rare login-interactive shell that prepends rc-file chatter on stdout (see `jsonSlice`).
            guard let issues = GitHubIssuesParser.parse(stdout) ?? GitHubIssuesParser.parse(jsonSlice(of: stdout)) else {
                return .unavailable("Couldn't read the issues gh returned.")
            }
            return .issues(issues)
        }
    }

    /// Turn `gh`'s stderr (on a non-zero exit) into a one-line empty-state message. `gh` writes a
    /// readable first line for the common failures — not a GitHub repo, not authenticated, no network
    /// — so the first non-empty line is used; a silent failure falls back to a generic message.
    static func failureMessage(stderr: String) -> String {
        let firstLine = stderr
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first(where: { !$0.isEmpty })
        return firstLine ?? "No GitHub issues available for this workspace."
    }

    /// Extract the JSON array from `gh`'s stdout. `gh`'s `--json` output is the array alone, but a
    /// login-interactive shell can prepend rc-file noise on stdout, so this slices from the first `[`
    /// to the last `]`. Returns the input unchanged when no bracket pair is found, letting the parser
    /// fail (and the caller show the parse-error state).
    ///
    /// Only a fallback: `read` parses the raw stdout first, so clean output never reaches here.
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

    // MARK: - Process

    /// Run the `gh` list command through a login-interactive shell in `workingDirectory`, returning
    /// its exit status and captured streams, or a launch/timeout signal. Runs on a background queue
    /// (network I/O blocks) and bridges back via a continuation.
    ///
    /// Cancellation-aware like `GitProcess`: if the awaiting `Task` is cancelled (the pane disappears,
    /// the workspace switches, or a refresh supersedes this read), the shell is signalled to stop so
    /// an abandoned `gh` network call doesn't keep running. The stream drains are bounded by
    /// `drainGrace` (as in `ExternalApps`) so a `gh` that outlives the shell holding a pipe open can't
    /// deadlock the continuation — on the grace timeout we resume with whatever was collected.
    private static func runGH(
        shell: String,
        workingDirectory: URL
    ) async -> Run {
        let handle = ProcessHandle()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Run, Never>) in
                DispatchQueue.global(qos: .userInitiated).async {
                    let process = Process()
                    process.executableURL = URL(fileURLWithPath: shell)
                    process.arguments = ["-l", "-i", "-c", command]
                    process.currentDirectoryURL = workingDirectory
                    process.standardInput = FileHandle.nullDevice
                    let outPipe = Pipe()
                    let errPipe = Pipe()
                    process.standardOutput = outPipe
                    process.standardError = errPipe
                    do {
                        try process.run()
                    } catch {
                        continuation.resume(returning: .launchFailed)
                        return
                    }
                    // Hand the pid to the cancellation handler; if cancellation already fired, `adopt`
                    // signals immediately so a just-launched shell still gets torn down.
                    handle.adopt(pid: process.processIdentifier)

                    // Drain both pipes concurrently so neither a large stdout nor a chatty stderr can
                    // fill its (bounded) buffer and block the other read or the wait. Bytes go through
                    // `Sendable` boxes rather than captured `var`s (Swift 6 `#SendableClosureCaptures`),
                    // mirroring `ExternalApps`. Each drain signals its semaphore at EOF.
                    let outBox = ByteBox()
                    let errBox = ByteBox()
                    let outDrained = DispatchSemaphore(value: 0)
                    let errDrained = DispatchSemaphore(value: 0)
                    DispatchQueue.global(qos: .userInitiated).async {
                        outBox.set(outPipe.fileHandleForReading.readDataToEndOfFile())
                        outDrained.signal()
                    }
                    DispatchQueue.global(qos: .userInitiated).async {
                        errBox.set(errPipe.fileHandleForReading.readDataToEndOfFile())
                        errDrained.signal()
                    }

                    let lock = NSLock()
                    var settled = false
                    var timedOut = false
                    let killer = DispatchWorkItem {
                        lock.lock()
                        defer { lock.unlock() }
                        guard !settled else { return }
                        timedOut = true
                        // `kill(SIGTERM)` rather than `Process.terminate()`, which throws an uncatchable
                        // ObjC exception on an already-exited process (same reasoning as `GitProcess`).
                        kill(process.processIdentifier, SIGTERM)
                    }
                    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: killer)

                    process.waitUntilExit()
                    lock.lock()
                    settled = true
                    let didTimeOut = timedOut
                    lock.unlock()
                    killer.cancel()
                    // Child reaped: forget its pid so a late `cancel()` can't signal a recycled pid.
                    handle.finished()

                    if didTimeOut {
                        continuation.resume(returning: .timedOut)
                        return
                    }
                    // The shell exited, so its `-c` command (`gh`) has too and the pipes normally EOF at
                    // once; wait only the short grace. If an orphaned `gh` still holds a pipe, proceed
                    // with whatever was collected rather than blocking the continuation forever — the
                    // hang `ExternalApps` is designed around.
                    let stdout = outDrained.wait(timeout: .now() + drainGrace) == .success ? outBox.get() : Data()
                    let stderr = errDrained.wait(timeout: .now() + drainGrace) == .success
                        ? String(decoding: errBox.get(), as: UTF8.self)
                        : ""
                    continuation.resume(returning: .completed(status: process.terminationStatus, stdout: stdout, stderr: stderr))
                }
            }
        } onCancel: {
            handle.cancel()
        }
    }
}

/// Thread-safe holder for a launched shell's pid, letting the task-cancellation handler signal it to
/// stop. Mirrors `GitProcess`'s `ProcessHandle`: a lock guards the pid and a one-shot `cancelled`
/// flag, touched from the cancel handler and the background runner on different threads.
private final class ProcessHandle: @unchecked Sendable {
    private let lock = NSLock()
    private var pid: pid_t?
    private var cancelled = false

    /// Record the launched pid. If cancellation already happened, signal immediately instead of
    /// storing, so a process launched after the cancel still gets torn down.
    func adopt(pid: pid_t) {
        lock.lock()
        if cancelled {
            lock.unlock()
            kill(pid, SIGTERM)
            return
        }
        self.pid = pid
        lock.unlock()
    }

    /// Mark cancelled and signal the process if one has been adopted. Idempotent: the pid is cleared
    /// so a second call (or one racing `adopt`) won't double-signal.
    func cancel() {
        lock.lock()
        let pid = self.pid
        self.pid = nil
        cancelled = true
        lock.unlock()
        if let pid {
            kill(pid, SIGTERM)
        }
    }

    /// The process exited normally: forget its pid so a later `cancel()` can't signal a pid the OS may
    /// have recycled. Leaves `cancelled` untouched — this is the success path.
    func finished() {
        lock.lock()
        pid = nil
        lock.unlock()
    }
}

/// Thread-safe holder for bytes a drain queue collects, so handing them to the waiter goes through a
/// `Sendable` reference instead of a captured `var` mutated across concurrent closures (a Swift 6
/// `#SendableClosureCaptures` warning). Mirrors `ExternalApps`'s `DataBox`.
private final class ByteBox: @unchecked Sendable {
    private let lock = NSLock()
    private var data = Data()

    func set(_ value: Data) {
        lock.lock()
        data = value
        lock.unlock()
    }

    func get() -> Data {
        lock.lock()
        defer { lock.unlock() }
        return data
    }
}
