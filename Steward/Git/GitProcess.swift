import Foundation

/// Runs the system `git` for the read-only git features (the changed-files pane #28 and the diff
/// viewer #37).
///
/// The app isn't sandboxed (see `Steward.entitlements`), so it shells out to the system `git` at
/// `/usr/bin/git` — the standard macOS shim that dispatches to the active developer-dir git, present
/// on any Mac set up to build this project. Shared by `GitStatusReader` and `GitDiffReader` so both
/// launch git the same way.
enum GitProcess {
    /// Run `/usr/bin/git` with `arguments` in `directory`, returning its exit status and stdout, or
    /// `nil` if the process couldn't be launched. Runs on a background queue (git I/O blocks) and
    /// bridges back via a continuation; stderr is discarded since callers only act on the exit code.
    ///
    /// Cancellation-aware: if the awaiting `Task` is cancelled (e.g. the changed-files pane #28
    /// supersedes a slow `git status` when a newer FSEvents batch arrives), the running git process
    /// is signalled to terminate so it doesn't keep churning to completion only to have its result
    /// discarded. The continuation still resumes — with whatever the killed process produced — so the
    /// `async` call always returns; callers guard on `Task.isCancelled` to drop the stale result.
    ///
    /// `environment`, when non-nil, is layered *onto* the inherited process environment (so PATH and
    /// the like survive) rather than replacing it. The auto-pull (#f-103) uses it to force
    /// non-interactive git — a network `git pull` that needs credentials must fail fast instead of
    /// blocking on a passphrase/askpass prompt the app can never answer.
    static func run(
        _ arguments: [String],
        in directory: URL,
        mergingStandardError: Bool = false,
        environment: [String: String]? = nil
    ) async -> (status: Int32, stdout: Data)? {
        let handle = ProcessHandle()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                DispatchQueue.global(qos: .userInitiated).async {
                    let process = Process()
                    process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
                    process.arguments = arguments
                    process.currentDirectoryURL = directory
                    if let environment {
                        process.environment = ProcessInfo.processInfo.environment.merging(
                            environment) { _, new in new }
                    }
                    let output = Pipe()
                    process.standardOutput = output
                    if mergingStandardError {
                        // Fold stderr into the same pipe as stdout so a failing command's message
                        // (e.g. "worktree contains modified files" #55) comes back in `stdout` for
                        // the caller to show. Sharing the one pipe keeps this deadlock-proof — the
                        // single `readDataToEndOfFile` below drains both streams — where a second,
                        // separately-read pipe would need concurrent draining. Only used for the
                        // short, human-facing output of the worktree commands, not the streaming
                        // status/diff reads.
                        process.standardError = output
                    } else {
                        // Send stderr to /dev/null rather than an unread `Pipe`: only stdout is drained
                        // below, so a git command that wrote more than the ~64KB stderr pipe buffer
                        // (advice, warnings) would block on the write and never close stdout, deadlocking
                        // the `readDataToEndOfFile` here. We discard stderr anyway, so the null device is
                        // both safe and deadlock-proof.
                        process.standardError = FileHandle.nullDevice
                    }
                    do {
                        try process.run()
                    } catch {
                        continuation.resume(returning: nil)
                        return
                    }
                    // Hand the launched process's pid to the cancellation handler. If cancellation
                    // already fired before we got here, `adopt` signals it straight away so we don't
                    // wait on a process the caller no longer cares about.
                    handle.adopt(pid: process.processIdentifier)
                    // Read before waiting: draining the pipe lets git finish writing without filling
                    // and blocking on the (bounded) pipe buffer. A diff can be large, so this matters
                    // — a process whose output overran the buffer would deadlock on `waitUntilExit`.
                    let data = output.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    // Clear the pid now that the child is reaped, so a late `cancel()` can't `kill`
                    // it — and, more importantly, can't `kill` a *different* process the OS may have
                    // since recycled that pid onto. This shrinks the reuse window from "forever after
                    // exit" to the few instructions between here and the continuation resuming.
                    handle.finished()
                    continuation.resume(returning: (process.terminationStatus, data))
                }
            }
        } onCancel: {
            handle.cancel()
        }
    }
}

/// Thread-safe holder for a launched git process's pid, letting a task-cancellation handler signal
/// the process to stop. The handler and the background runner touch this from different threads, so
/// a lock guards the pid and a one-shot `cancelled` flag.
///
/// Signals with `kill(pid, SIGTERM)` rather than `Process.terminate()`: `terminate()` raises an
/// (uncatchable in Swift) `NSInvalidArgumentException` if the process has already exited, and the
/// cancel/exit race is unavoidable here. `kill` to an already-reaped pid simply returns `ESRCH`,
/// which we ignore — crash-free. (This is what `terminate()` does internally anyway.)
private final class ProcessHandle: @unchecked Sendable {
    private let lock = NSLock()
    private var pid: pid_t?
    private var cancelled = false

    /// Record the launched process's pid. If cancellation already happened, signal immediately
    /// instead of storing, so a process launched after the cancel still gets torn down.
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

    /// The process exited normally: forget its pid so a later `cancel()` can't signal a pid the OS
    /// may have recycled. Leaves `cancelled` untouched — this is the success path, not a cancel.
    func finished() {
        lock.lock()
        pid = nil
        lock.unlock()
    }
}
