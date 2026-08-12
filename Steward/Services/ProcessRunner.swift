import Foundation

/// The one place the app launches an external process and waits for it. Every subprocess feature —
/// the read-only git reads (#28, #37), the login-shell CLI runners for `gh`/`git`/`fizzy` (#34, #76,
/// #95), and the external-app launchers (#12) — funnels through here so the crash-prone lifecycle
/// logic (pid recycling, pipe-buffer deadlocks, the timeout/cancel kill race) lives in a single,
/// tested implementation rather than being copy-pasted and drifting between three call sites (f-185).
///
/// The type-specific behaviour those callers used to hand-roll — what to capture, whether to time
/// out, how the result maps to their own return type — is expressed through `Configuration` and read
/// off `Outcome`. `GitProcess`, `LoginShellCLI`, and `ExternalApps` are now thin front-ends over this.
enum ProcessRunner {
    /// What the process reads on stdin.
    enum StandardInput {
        /// Inherit the app's stdin (the git reads don't read stdin, so it never matters for them).
        case inherit
        /// `/dev/null` — a command that unexpectedly tries to read stdin gets EOF instead of blocking
        /// on a console that a GUI-launched app doesn't have.
        case null
    }

    /// What to do with the process's stdout.
    enum StandardOutput {
        /// Drain the pipe and return the bytes in `Outcome.completed.stdout`.
        case capture
        /// `/dev/null` — for a launcher whose stdout is irrelevant (only its exit code/stderr matter).
        case discard
    }

    /// What to do with the process's stderr.
    enum StandardError {
        /// Drain the pipe and return the bytes in `Outcome.completed.stderr`.
        case capture
        /// `/dev/null`. Chosen over an unread `Pipe` so a command that writes past the ~64KB pipe
        /// buffer can't block on the write and deadlock the wait.
        case discard
        /// Fold stderr into the same pipe as stdout, so a failing command's message comes back in
        /// `stdout`. Sharing the one pipe keeps this deadlock-proof — the single stdout drain empties
        /// both streams. `stderr` is left empty in the outcome. Requires `standardOutput == .capture`.
        case mergeIntoStdout
    }

    /// A fully-specified process launch. Value type so a front-end can build one declaratively and the
    /// runner is the only code that touches `Process`.
    struct Configuration {
        var executableURL: URL
        var arguments: [String]
        /// Working directory, or `nil` to inherit the app's.
        var directory: URL?
        /// Workspace the launch is *recorded against* in the Activity pane (f-250) when that isn't
        /// where it runs — the canonical statement of this rule; elsewhere points here. `nil`, the
        /// default, files it under `directory`, which for almost every command is the workspace root
        /// the work was done for. The exceptions run in the **repository** root instead: `GitDiffReader`
        /// and `GitStageService` have to (their pathspecs come from `git status`, and git resolves those
        /// against the repository root), and `GitSyncService` is handed the same root by the
        /// changed-files pane. For a workspace that is a subdirectory of a larger repo the repository
        /// root and the workspace root are different directories, and filing under the former hides
        /// those commands from the only pane that would show them — leaving one that looks like it
        /// works and just omits a category. Affects the recording only; the process still runs in
        /// `directory`.
        var attributionDirectory: URL?
        /// Extra environment layered *onto* the inherited process environment (so PATH and the like
        /// survive) rather than replacing it. `nil` inherits unchanged.
        var environment: [String: String]?
        /// Kill the process and report `.timedOut` if it hasn't exited after this long. `nil` waits
        /// indefinitely (relying on the command to finish or on task cancellation).
        var timeout: TimeInterval?
        var standardInput: StandardInput = .inherit
        var standardOutput: StandardOutput = .capture
        var standardError: StandardError = .capture
        /// Priority for the launch: the queue the process is spawned/awaited on, its pipe drains, and the
        /// child's own `qualityOfService`. Defaults to `.userInitiated` (a user is usually waiting on a git
        /// read); the background discovery fan-out passes `.utility` so its many `gh` spawns yield to the
        /// main-thread terminal rather than starving it (f-227).
        var qos: DispatchQoS.QoSClass = .userInitiated

        init(
            executableURL: URL,
            arguments: [String],
            directory: URL? = nil,
            attributionDirectory: URL? = nil,
            environment: [String: String]? = nil,
            timeout: TimeInterval? = nil,
            standardInput: StandardInput = .inherit,
            standardOutput: StandardOutput = .capture,
            standardError: StandardError = .capture,
            qos: DispatchQoS.QoSClass = .userInitiated
        ) {
            self.executableURL = executableURL
            self.arguments = arguments
            self.directory = directory
            self.attributionDirectory = attributionDirectory
            self.environment = environment
            self.timeout = timeout
            self.standardInput = standardInput
            self.standardOutput = standardOutput
            self.standardError = standardError
            self.qos = qos
        }
    }

    /// The result of a launch. `.completed` carries whatever was captured; `stdout`/`stderr` are empty
    /// for streams the configuration discarded (or, for `stderr`, merged into stdout).
    enum Outcome {
        /// The process couldn't be launched at all (`Process.run()` threw).
        case launchFailed(Error)
        /// A `timeout` was set and elapsed before the process exited; it was signalled to stop.
        case timedOut
        case completed(status: Int32, stdout: Data, stderr: Data)
    }

    /// How long to keep waiting for the output pipes *after* the process has exited. They normally EOF
    /// at once (the child is gone), so this only backstops an orphaned grandchild that outlived the
    /// process while holding a pipe open — better a missing detail than a stuck `Task`.
    private static let drainGrace: TimeInterval = 2

    /// Launch `configuration` on a background queue and await its exit. Runs off the main thread
    /// (subprocess I/O blocks) and resumes on the caller's actor, so the result can drive UI directly.
    ///
    /// Cancellation-aware: if the awaiting `Task` is cancelled, the process is signalled to stop so an
    /// abandoned read/launch doesn't keep running. The continuation still resumes (with whatever was
    /// collected), so the `async` call always returns; a caller that cares guards on `Task.isCancelled`.
    static func run(_ configuration: Configuration) async -> Outcome {
        let handle = ProcessHandle()
        let startedAt = Date()
        let outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Outcome, Never>) in
                DispatchQueue.global(qos: configuration.qos).async {
                    continuation.resume(returning: execute(configuration, handle: handle))
                }
            }
        } onCancel: {
            handle.cancel()
        }
        // The one chokepoint every background command funnels through, so the Activity pane's record
        // (f-242) is taken here rather than at the ~18 call sites. It doesn't await the main actor, so
        // the caller isn't held behind a UI hop.
        //
        // A cancelled run is skipped. Cancellation signals the process, and a signalled git comes back
        // as a *completed non-zero* status (see `GitWorktreeService`), so recording it would file the
        // routine superseding of a `git status` — one per FSEvents batch, so constant while an agent
        // writes files — as a red failure. A pane meant to make a quietly-broken auto-pull stand out is
        // no use if red is its normal colour.
        if !Task.isCancelled {
            ActivityLog.record(configuration: configuration, outcome: outcome, startedAt: startedAt)
        }
        return outcome
    }

    /// The blocking body, already on a background queue. Split out only to keep the async plumbing
    /// above readable; it computes the outcome and the caller resumes the continuation with it.
    private static func execute(
        _ configuration: Configuration,
        handle: ProcessHandle
    ) -> Outcome {
        let process = Process()
        process.executableURL = configuration.executableURL
        process.arguments = configuration.arguments
        process.currentDirectoryURL = configuration.directory
        // Hint the child's scheduling priority so a `.utility` discovery spawn's CPU (a login shell
        // sourcing `.zshrc` is ~0.2s) is scheduled below the main-thread terminal, not level with it.
        process.qualityOfService = serviceLevel(for: configuration.qos)
        if let environment = configuration.environment {
            process.environment = ProcessInfo.processInfo.environment.merging(environment) { _, new in new }
        }

        switch configuration.standardInput {
        case .inherit: break
        case .null: process.standardInput = FileHandle.nullDevice
        }

        // Wire up stdout/stderr and note which pipes to drain. Merge points stderr at the stdout pipe;
        // discard sends a stream to the null device so nothing needs draining.
        var outPipe: Pipe?
        var errPipe: Pipe?
        switch configuration.standardOutput {
        case .capture:
            let pipe = Pipe()
            outPipe = pipe
            process.standardOutput = pipe
        case .discard:
            process.standardOutput = FileHandle.nullDevice
        }
        switch configuration.standardError {
        case .capture:
            let pipe = Pipe()
            errPipe = pipe
            process.standardError = pipe
        case .discard:
            process.standardError = FileHandle.nullDevice
        case .mergeIntoStdout:
            // Folding stderr into stdout is only meaningful when stdout is captured; a `.discard`
            // stdout would silently drop the merged stderr too. Assert rather than fail silently so a
            // future miscombination is caught in development; fall back to the null device in release.
            assert(outPipe != nil, "standardError == .mergeIntoStdout requires standardOutput == .capture")
            process.standardError = outPipe ?? FileHandle.nullDevice
        }

        // Bracket the whole launch→reap in a signpost interval and log start/end (f-227), so the log
        // timeline shows how many git/gh spawns overlap a main-thread stall and how long each takes.
        // `debug` level, so it's collected only when someone's watching — free in normal running.
        let exe = configuration.executableURL.lastPathComponent
        let arg = configuration.arguments.first ?? ""
        let spawnState = Diag.signposter.beginInterval(
            "spawn", id: Diag.signposter.makeSignpostID(), "\(exe) \(arg, privacy: .public)")
        let startedAt = DispatchTime.now()
        Diag.log.debug("spawn+ \(exe, privacy: .public) \(arg, privacy: .public) qos=\(String(describing: configuration.qos), privacy: .public)")
        defer {
            let ms = Double(DispatchTime.now().uptimeNanoseconds &- startedAt.uptimeNanoseconds) / 1_000_000
            Diag.log.debug("spawn- \(exe, privacy: .public) \(arg, privacy: .public) \(ms, format: .fixed(precision: 0), privacy: .public)ms")
            Diag.signposter.endInterval("spawn", spawnState)
        }

        do {
            try process.run()
        } catch {
            return .launchFailed(error)
        }
        // Hand the launched pid to the cancel/timeout handler. If cancellation already fired, `adopt`
        // signals immediately so a just-launched process still gets torn down.
        handle.adopt(pid: process.processIdentifier)

        // Drain each captured pipe on its own queue so neither a large stdout nor a chatty stderr can
        // fill its (bounded) buffer and block the other read or the wait. Bytes travel through
        // `Sendable` boxes rather than captured `var`s (Swift 6 `#SendableClosureCaptures`).
        let outDrain = outPipe.map { drain($0, qos: configuration.qos) }
        let errDrain = errPipe.map { drain($0, qos: configuration.qos) }

        // Arm the timeout, if any. The kill goes through `handle`, sharing the one lock with
        // cancellation and reap so it can't signal a pid the OS may have recycled after exit.
        let timeoutItem: DispatchWorkItem?
        if let timeout = configuration.timeout {
            let item = DispatchWorkItem { handle.timeoutFired() }
            timeoutItem = item
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: item)
        } else {
            timeoutItem = nil
        }

        process.waitUntilExit()
        timeoutItem?.cancel()
        // Child reaped: forget its pid so a late cancel/timeout can't signal a recycled pid, and learn
        // whether the timeout is what killed it.
        let didTimeOut = handle.finish()

        if didTimeOut {
            return .timedOut
        }

        // The process exited and closed its pipes, so the drains normally EOF at once; wait only the
        // short grace. If an orphaned grandchild still holds a pipe, proceed with whatever was
        // collected rather than blocking the continuation forever.
        let stdout = outDrain?.take(within: drainGrace) ?? Data()
        let stderr = errDrain?.take(within: drainGrace) ?? Data()
        return .completed(status: process.terminationStatus, stdout: stdout, stderr: stderr)
    }

    /// Start reading `pipe` to EOF on a background queue, returning a handle whose `take(within:)`
    /// yields the collected bytes once the read finishes (or `Data()` if it hasn't within the grace).
    private static func drain(_ pipe: Pipe, qos: DispatchQoS.QoSClass) -> Drain {
        let box = ByteBox()
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: qos).async {
            box.set(pipe.fileHandleForReading.readDataToEndOfFile())
            done.signal()
        }
        return Drain(box: box, done: done)
    }

    /// Map the launch's `DispatchQoS.QoSClass` to the `QualityOfService` a `Process` accepts, so the child
    /// inherits the same priority band as the queue that spawns it.
    private static func serviceLevel(for qos: DispatchQoS.QoSClass) -> QualityOfService {
        switch qos {
        case .userInteractive: return .userInteractive
        case .userInitiated: return .userInitiated
        case .utility: return .utility
        case .background: return .background
        default: return .default // `.unspecified` and any future case
        }
    }

    /// A pipe read in progress on a background queue.
    private struct Drain {
        let box: ByteBox
        let done: DispatchSemaphore

        /// Wait up to `grace` for the read to finish, then return the bytes. On the success branch the
        /// semaphore signal happens-before this read, so `box.get()` is safe; a timeout means an
        /// orphaned holder lingers, so return empty rather than block.
        func take(within grace: TimeInterval) -> Data {
            done.wait(timeout: .now() + grace) == .success ? box.get() : Data()
        }
    }
}

/// Thread-safe holder for a launched process's pid, coordinating the three ways it can be signalled to
/// stop — task cancellation, a timeout, and normal reap — under one lock so none of them ever `kill`s a
/// pid the OS may have recycled after the child exited.
///
/// Signals with `kill(pid, SIGTERM)` rather than `Process.terminate()`: `terminate()` raises an
/// (uncatchable in Swift) `NSInvalidArgumentException` if the process has already exited, and the
/// cancel/timeout-vs-exit race is unavoidable here. `kill` to an already-reaped pid simply returns
/// `ESRCH`, which we ignore — crash-free. (This is what `terminate()` does internally anyway.)
private final class ProcessHandle: @unchecked Sendable {
    private let lock = NSLock()
    private var pid: pid_t?
    private var cancelled = false
    private var timedOut = false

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

    /// Task cancellation: signal the live process and clear the pid so nothing signals it twice. Does
    /// not mark `timedOut` — a cancel returns whatever the killed process produced, not `.timedOut`.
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

    /// The timeout elapsed: signal the live process, record it, and clear the pid. A no-op if the
    /// process has already been reaped or cancelled (pid cleared), so it never signals a recycled pid.
    func timeoutFired() {
        lock.lock()
        guard let pid = self.pid else {
            lock.unlock()
            return
        }
        self.pid = nil
        timedOut = true
        lock.unlock()
        kill(pid, SIGTERM)
    }

    /// The process exited normally: forget its pid so a later cancel/timeout can't signal a recycled
    /// pid. Returns whether the timeout was what killed it, for the runner to report `.timedOut`.
    func finish() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        pid = nil
        return timedOut
    }
}

/// Thread-safe holder for the bytes a drain queue collects, so handing them to the waiter goes through
/// a `Sendable` reference instead of a captured `var` mutated across concurrent closures (a Swift 6
/// `#SendableClosureCaptures` warning).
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
