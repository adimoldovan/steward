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
            arguments: ["-l", "-i", "-c", "code \(ShellQuoting.singleQuoted(directory))"]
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

    /// Launch `command` and await its exit, returning `nil` on a clean exit or a
    /// `"Couldn't <action>: <detail>"` message otherwise. A thin front-end over `ProcessRunner`
    /// (f-185): stdin/stdout are `/dev/null`; only stderr is captured, for the message. The runner
    /// bounds the wait with `launchTimeout` (a launcher whose rc stalls would otherwise hang the
    /// `Task` forever) and — unlike this launcher's previous hand-rolled version — is cancellation-
    /// aware, so an abandoned launch is torn down too.
    private static func run(_ command: LaunchCommand, describing action: String) async -> String? {
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: command.executableURL,
            arguments: command.arguments,
            timeout: launchTimeout,
            standardInput: .null,
            standardOutput: .discard,
            standardError: .capture
        ))
        switch outcome {
        case let .launchFailed(error):
            return "Couldn't \(action): \(error.localizedDescription)"
        case .timedOut:
            return "Couldn't \(action): it didn't respond within \(Int(launchTimeout)) seconds."
        case let .completed(status, _, stderr):
            guard status == 0 else {
                return failureMessage(
                    action: action, stderr: String(decoding: stderr, as: UTF8.self), exitCode: status)
            }
            return nil
        }
    }
}
