import SwiftUI
import SwiftTerm

/// Owns a single `LocalProcessTerminalView` and its shell process.
///
/// The terminal view is retained here, *outside* the SwiftUI view tree (held by
/// a `@StateObject` now, or by a session manager later), so the terminal — and
/// any running command such as `claude` — survives SwiftUI recreating its views.
/// See PLAN.md, "Critical design point — terminal session lifetime".
@MainActor
final class TerminalController: ObservableObject {
    /// The AppKit terminal view rendered by `TerminalPaneView`.
    let terminalView: ReadyDetectingTerminalView

    /// Directory the shell is rooted at (already tilde-expanded).
    let path: String
    /// Optional command sent once the shell is ready (e.g. `claude`).
    let command: String?
    /// The login shell to spawn.
    let shell: String

    /// True while the shell process is alive.
    @Published private(set) var isRunning = false
    /// Set when the workspace path is missing or not a directory; nil otherwise.
    @Published private(set) var startupError: String?

    init(path: String, command: String? = nil, shell: String? = nil) {
        self.path = (path as NSString).expandingTildeInPath
        self.command = command
        self.shell = shell ?? ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        self.terminalView = ReadyDetectingTerminalView(frame: .zero)
        self.terminalView.processDelegate = self
        start()
    }

    /// Launch the user's `$SHELL` as a login interactive shell rooted at `path`.
    ///
    /// Login shells inherit this cwd (they don't auto-`cd` to `$HOME`), so no
    /// `cd` keystroke is needed. If a `command` is set it is sent once the shell
    /// produces its first output — not immediately after `startProcess`, which
    /// would race shell initialization (PLAN.md, "Launching processes correctly").
    func start() {
        guard !isRunning else { return }

        var isDirectory: ObjCBool = false
        let exists = FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory)
        guard exists, isDirectory.boolValue else {
            startupError = "Workspace path is not an existing directory: \(path)"
            return
        }
        startupError = nil

        if let command {
            terminalView.onFirstOutput = { [weak terminalView] in
                terminalView?.send(txt: command + "\n")
            }
        } else {
            terminalView.onFirstOutput = nil
        }

        isRunning = true
        terminalView.startProcess(
            executable: shell,
            args: ["-l", "-i"],
            currentDirectory: path
        )
    }

    /// Restart the shell from scratch: terminate the current process, then relaunch.
    func restart() {
        stop()
        start()
    }

    /// Terminate the shell, releasing the pty and child process to reclaim resources.
    func stop() {
        guard isRunning else { return }
        terminalView.terminate()
        isRunning = false
    }
}

// The delegate protocol is not actor-isolated, so the conformance methods are
// `nonisolated`; the one that touches main-actor state hops back onto the actor.
extension TerminalController: LocalProcessTerminalViewDelegate {
    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        Task { @MainActor in self.isRunning = false }
    }

    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}
    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
}

/// A `LocalProcessTerminalView` that fires `onFirstOutput` once — the first time
/// the child process produces output, after which the one-shot re-arms whenever a
/// new callback is installed (e.g. on `restart()`). SwiftTerm 1.13 has no
/// process-launched delegate callback, so first output is used as the "shell is
/// ready for input" signal; sending to the pty before the shell has initialized
/// races with shell startup.
///
/// First output is a heuristic, not a guarantee: a login shell may emit an early
/// escape/OSC sequence before its line editor is ready. In practice the pty input
/// buffer holds the keystrokes until the shell reads them (confirmed working), but
/// if flakiness appears this should move to an OSC-prompt signal or a settle delay.
///
/// `dataReceived` is delivered on `DispatchQueue.main` (the `LocalProcess` default
/// dispatch queue), so the callback runs on the main actor.
final class ReadyDetectingTerminalView: LocalProcessTerminalView {
    /// Invoked once, after the first chunk of shell output. Installing a non-nil
    /// callback re-arms the one-shot so a restarted shell fires again.
    var onFirstOutput: (() -> Void)? {
        didSet { if onFirstOutput != nil { didFireFirstOutput = false } }
    }
    private var didFireFirstOutput = false

    override func dataReceived(slice: ArraySlice<UInt8>) {
        super.dataReceived(slice: slice)
        guard !didFireFirstOutput else { return }
        didFireFirstOutput = true
        let callback = onFirstOutput
        onFirstOutput = nil
        callback?()
    }
}

/// A reusable SwiftUI pane that renders a live terminal rooted at a workspace path.
///
/// The terminal view is owned by `controller` so it is retained across SwiftUI
/// view recreation; `makeNSView` returns that cached instance rather than building
/// a new one. Resize is handled by SwiftTerm itself via `sizeChanged`.
struct TerminalPaneView: NSViewRepresentable {
    @ObservedObject var controller: TerminalController

    func makeNSView(context: Context) -> ReadyDetectingTerminalView {
        controller.terminalView
    }

    func updateNSView(_ nsView: ReadyDetectingTerminalView, context: Context) {}
}
