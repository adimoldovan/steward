import AppKit

/// Restarts the app (card-#115): quit through the normal termination path, then start a fresh
/// instance. Restart deliberately reuses `NSApp.terminate` rather than exiting directly, so the
/// unsaved-edits guard in `applicationShouldTerminate` (#47) still runs — cancelling the
/// Save-changes prompt cancels the restart too, and no edits are dropped.
///
/// The relaunch has to outlive this process, so it's a detached shell that waits for our PID to
/// exit and then re-`open`s the bundle. That helper is spawned from `applicationWillTerminate`,
/// which AppKit calls only *after* the guard has approved termination — so a vetoed quit never
/// leaves a stray relauncher waiting to reopen the app.
///
/// `@MainActor` because it touches `NSApp` and pairs with the main-thread `AppDelegate`.
@MainActor
enum AppRelauncher {
    /// Set by `requestRestart`, read in `applicationWillTerminate`: whether the in-flight
    /// termination is a restart (spawn the relauncher) or a plain quit (don't). Reset by the quit
    /// guard when a termination is vetoed, so a Restart the user cancelled can't relaunch on a later
    /// normal quit.
    static var relaunchPending = false

    /// Begin a restart: remember the intent, then ask the app to terminate. The termination runs the
    /// same unsaved-edits guard as ⌘Q; if the user cancels there, the guard clears `relaunchPending`
    /// and the app stays open.
    static func requestRestart() {
        relaunchPending = true
        NSApp.terminate(nil)
    }

    /// If a restart is pending, spawn the detached relauncher. Called from `applicationWillTerminate`,
    /// i.e. once termination is guaranteed. The child is left running (not awaited): the parent is
    /// about to exit, so its wait-for-PID loop resolves immediately and reopens the bundle.
    static func performRelaunchIfPending() {
        guard relaunchPending else { return }
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", relaunchCommand(pid: ProcessInfo.processInfo.processIdentifier,
                                                 bundlePath: Bundle.main.bundlePath)]
        // We're inside `applicationWillTerminate`, past the point of showing UI — so a spawn failure
        // can't be surfaced to the user (restart just becomes a quit). Log it so that outcome is at
        // least diagnosable from Console rather than a silent no-relaunch.
        do {
            try task.run()
        } catch {
            NSLog("Steward: restart relauncher failed to spawn — the app quit without relaunching: \(error)")
        }
    }

    /// The shell that waits for `pid` to die, then reopens the bundle. Factored out and pure so the
    /// PID poll and path quoting are unit-testable without actually terminating the app.
    ///
    /// `open` (not `open -n`) reopens the single instance once it's gone — the wait loop guarantees
    /// LaunchServices no longer sees us running, so this starts a fresh process rather than
    /// activating the dying one.
    static func relaunchCommand(pid: Int32, bundlePath: String) -> String {
        "while /bin/kill -0 \(pid) 2>/dev/null; do /bin/sleep 0.2; done; /usr/bin/open \(shellQuote(bundlePath))"
    }

    /// Single-quote a string for `/bin/sh`, escaping any embedded single quotes, so a bundle path
    /// with spaces or shell metacharacters can't break or inject into the command.
    private static func shellQuote(_ string: String) -> String {
        "'" + string.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
