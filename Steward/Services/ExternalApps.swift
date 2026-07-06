import AppKit
import Foundation

/// The "jump out to another app" toolbar bridges (#12): open the current workspace folder in an
/// external editor, reveal it in Finder, or open it in a fresh external iTerm2 — for the moments the
/// embedded editor/terminals aren't enough (PLAN.md, "External-app bridges").
///
/// Split like the git helpers: the *pure* command builders (`vscodeCommand` / `itermCommand`) are
/// `Equatable`-testable in isolation, while the side-effecting launchers run the built command off
/// the main thread and hand back a human-readable error string (or `nil`) for the caller to surface.
enum ExternalApps {
    /// A resolved process launch: which executable to run and with what arguments. A plain value so
    /// the argument-building logic can be unit-tested without spawning anything.
    struct LaunchCommand: Equatable, Sendable {
        let executableURL: URL
        let arguments: [String]
    }

    // MARK: - Actions

    /// Open `directory` in VS Code via its `code` CLI, returning `nil` on success or a message
    /// describing the failure (most often the `code` CLI not being installed). Runs off the main
    /// thread; `await` resumes on the caller's actor so the result can drive UI directly.
    static func openInVSCode(_ directory: URL) async -> String? {
        let shell = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        return await run(vscodeCommand(forDirectory: directory.path, shell: shell), describing: "open VS Code")
    }

    /// Open `directory` in a new external iTerm2 window rooted there, returning `nil` on success or a
    /// message describing the failure (most often iTerm2 not being installed).
    static func openInITerm(_ directory: URL) async -> String? {
        await run(itermCommand(forDirectory: directory.path), describing: "open iTerm2")
    }

    /// Reveal `directory` in Finder — select it in its containing folder. Native `NSWorkspace`, so no
    /// subprocess and effectively never fails; `@MainActor` because it touches AppKit.
    @MainActor
    static func revealInFinder(_ directory: URL) {
        NSWorkspace.shared.activateFileViewerSelecting([directory])
    }

    /// Open a *web* URL (a GitHub PR/issue page, a Fizzy board) in the user's default browser, but only
    /// after `isOpenableWebURL` clears its scheme (f-89). The URLs come decoded straight from CLI JSON;
    /// they're service-minted https in practice, so this is defense-in-depth: a `file:///…` or
    /// custom-scheme value would otherwise have `NSWorkspace.shared.open` open a file / hand off to a
    /// scheme handler instead of a browser. A rejected URL is silently ignored — there's no sensible UI
    /// for "this link looks unsafe", and it can't legitimately happen. `@MainActor` because it touches
    /// AppKit.
    @MainActor
    static func openWebURL(_ url: URL) {
        guard isOpenableWebURL(url) else { return }
        NSWorkspace.shared.open(url)
    }

    // MARK: - Pure command builders

    /// Whether `url` is safe to hand to `openWebURL` — true only for `http`/`https`, which is every
    /// legitimate browser link the app surfaces. Everything else (`file`, `mailto`, custom app schemes,
    /// or a scheme-less URL) is rejected. The scheme is lowercased first: URL schemes are
    /// case-insensitive per RFC 3986, and Foundation preserves whatever case the source used. Pure so
    /// the allow-list is unit-testable without touching AppKit.
    static func isOpenableWebURL(_ url: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "https", "http": return true
        default: return false
        }
    }

    /// The command that opens `directory` in VS Code. Run through a **login interactive** shell
    /// (`-l -i`) rather than invoking `code` directly: a GUI-launched macOS app inherits only a
    /// minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), which excludes the `/usr/local/bin/code`
    /// symlink VS Code installs — so a bare `code` would never resolve. Going through the user's
    /// login shell reproduces the same PATH their terminal has, matching how the app spawns its own
    /// terminals (PLAN.md, "Launching processes correctly").
    ///
    /// The path is `'\''`-quoted (POSIX sh/zsh/bash). A `fish` login shell parses that differently, so
    /// a workspace path containing an apostrophe would break under `fish` — a narrow edge that hasn't
    /// been worth special-casing (quote-free paths work in `fish` too).
    static func vscodeCommand(forDirectory directory: String, shell: String) -> LaunchCommand {
        LaunchCommand(
            executableURL: URL(fileURLWithPath: shell),
            arguments: ["-l", "-i", "-c", "code \(singleQuoted(directory))"]
        )
    }

    /// The command that opens `directory` in a new iTerm2 window. `/usr/bin/open -a iTerm <dir>`
    /// launches (or reuses) iTerm2 with the directory as the new session's working directory;
    /// `open` resolves the app through LaunchServices, so no PATH or shell is involved.
    static func itermCommand(forDirectory directory: String) -> LaunchCommand {
        LaunchCommand(
            executableURL: URL(fileURLWithPath: "/usr/bin/open"),
            arguments: ["-a", "iTerm", directory]
        )
    }

    /// Wrap `string` in single quotes for safe interpolation into a shell command, escaping any
    /// embedded single quote as `'\''`. A workspace path can contain spaces (and, rarely, quotes),
    /// so the `code` command line built above must quote it.
    static func singleQuoted(_ string: String) -> String {
        "'" + string.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// The user-facing message for a launcher that exited non-zero. The process's `stderr` carries the
    /// real reason (`zsh: command not found: code`, `Unable to find application named 'iTerm'`), so it
    /// is preferred as the detail; when the process was silent, fall back to the exit `code`. Pure so
    /// the message assembly is unit-testable without spawning a process.
    static func failureMessage(action: String, stderr: String, exitCode: Int32) -> String {
        let trimmed = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = trimmed.isEmpty ? "exit code \(exitCode)" : trimmed
        return "Couldn't \(action): \(detail)"
    }

    // MARK: - Runner

    /// How long to wait for a launcher before giving up on it. Generous — `code`/`open` return in
    /// well under a second — so it only ever trips on a genuinely stuck launcher, not a slow one.
    private static let launchTimeout: TimeInterval = 20

    /// How long to keep waiting for stderr *after* the launcher has exited. Its stderr closes on exit,
    /// so the drain normally completes instantly; this is only a backstop so a lingering inherited copy
    /// of the pipe (a launched GUI app that kept fd 2) can't stall the result — a missing detail is
    /// better than a stuck `Task`.
    private static let stderrGrace: TimeInterval = 2

    /// Launch `command` on a background queue and await its exit, returning `nil` on a clean exit or a
    /// `"Couldn't <action>: <detail>"` message otherwise. stdin/stdout are `/dev/null`; only stderr is
    /// captured, for the message.
    ///
    /// The wait is bounded (`launchTimeout`): a launcher that never exits — e.g. a login-interactive
    /// shell whose rc stalls — would otherwise hang the awaiting `Task` forever. A lock gates the
    /// timeout kill so it can only fire while the process is still being waited on; once the wait
    /// returns (and the pid may be recycled) `settled` disarms it, matching `GitProcess`'s minimized
    /// reuse window. `kill(SIGTERM)` rather than `Process.terminate()`, which throws an uncatchable
    /// ObjC exception on an already-exited process (same reasoning as there).
    ///
    /// stderr is drained on its own queue rather than read-to-EOF before the wait, so this resume is
    /// gated on the *launcher's* exit (which the timeout can force with a kill), never on the stderr
    /// pipe reaching EOF: a launched app that inherited the pipe could hold it open indefinitely, so a
    /// foreground read here could block even after the launcher we can kill has exited.
    private static func run(_ command: LaunchCommand, describing action: String) async -> String? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = command.executableURL
                process.arguments = command.arguments
                process.standardInput = FileHandle.nullDevice
                process.standardOutput = FileHandle.nullDevice
                let errorPipe = Pipe()
                process.standardError = errorPipe
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: "Couldn't \(action): \(error.localizedDescription)")
                    return
                }

                // Drain stderr concurrently (see the method note): the read runs alongside the process
                // so a full pipe buffer can't block it either. The bytes go through a `Sendable` box
                // rather than a captured `var` — mutating a captured var across these concurrent
                // closures is a Swift 6 warning, which `GitProcess` avoids the same way (`ProcessHandle`).
                // `stderrDrained` publishes the write to the waiter, which only reads on `.success`.
                let stderrBox = DataBox()
                let stderrDrained = DispatchSemaphore(value: 0)
                DispatchQueue.global(qos: .userInitiated).async {
                    stderrBox.set(errorPipe.fileHandleForReading.readDataToEndOfFile())
                    stderrDrained.signal()
                }

                let lock = NSLock()
                var settled = false
                var timedOut = false
                let timeout = DispatchWorkItem {
                    lock.lock()
                    defer { lock.unlock() }
                    guard !settled else { return }
                    timedOut = true
                    kill(process.processIdentifier, SIGTERM)
                }
                DispatchQueue.global().asyncAfter(deadline: .now() + Self.launchTimeout, execute: timeout)

                process.waitUntilExit()
                lock.lock()
                settled = true
                let didTimeOut = timedOut
                lock.unlock()
                timeout.cancel()

                if didTimeOut {
                    continuation.resume(
                        returning: "Couldn't \(action): it didn't respond within \(Int(Self.launchTimeout)) seconds.")
                    return
                }
                // The launcher has exited and closed its stderr, so the drain normally completes at
                // once; wait only the short grace for it, then read the collected bytes (safe on this
                // `.success` branch — the signal happens-before this read). Timing out means an
                // inherited pipe lingers, so proceed with no detail rather than block.
                let stderr = stderrDrained.wait(timeout: .now() + Self.stderrGrace) == .success
                    ? String(decoding: stderrBox.get(), as: UTF8.self)
                    : ""
                guard process.terminationStatus == 0 else {
                    continuation.resume(
                        returning: failureMessage(action: action, stderr: stderr, exitCode: process.terminationStatus))
                    return
                }
                continuation.resume(returning: nil)
            }
        }
    }
}

/// Thread-safe holder for the `Data` the stderr drain queue collects, so handing it to the waiter
/// goes through a `Sendable` reference instead of mutating a captured `var` across concurrent closures
/// (a Swift 6 `#SendableClosureCaptures` warning). Mirrors `GitProcess`'s `ProcessHandle` box: a lock
/// guards the value, touched from the drain queue (`set`) and the waiter (`get`) on different threads.
private final class DataBox: @unchecked Sendable {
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
