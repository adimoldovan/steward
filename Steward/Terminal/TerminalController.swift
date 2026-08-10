import SwiftUI
import SwiftTerm

/// Owns a single `LocalProcessTerminalView` and its shell process.
///
/// The terminal view is retained here, *outside* the SwiftUI view tree — the controller
/// itself is held by a `WorkspaceSession` in `TerminalSessionManager` — so the terminal,
/// and any running command such as `claude`, survives SwiftUI recreating its views (and
/// the whole detail view) on a workspace switch. See PLAN.md, "Critical design point —
/// terminal session lifetime".
@MainActor
final class TerminalController: ObservableObject {
    /// The AppKit terminal view rendered by `TerminalPaneView`.
    let terminalView: ReadyDetectingTerminalView

    /// Directory the shell is rooted at (already tilde-expanded).
    let path: String
    /// Optional provider for the command sent once the shell is ready (e.g. `claude`).
    /// Evaluated on **every** `spawn()`, not stored once, so a value that depends on
    /// external state — such as whether a resumable Claude session now exists on disk
    /// (#83) — is re-resolved on each app-restart / idle-restart / manual restart. Returns
    /// nil (or is itself nil) for a free shell that runs no command.
    let commandProvider: (() -> String?)?
    /// The login shell to spawn.
    let shell: String

    /// Root used for `runInWorkspaceRoot` when it must differ from the spawn cwd. Remote
    /// workspaces set this to the translated VM path: their command buttons type into a VM shell,
    /// where the Mac-side bridge `path` (which must stay the spawn cwd) doesn't exist. Nil — every
    /// local workspace — falls back to `path`.
    let commandRoot: String?

    /// The root command buttons cd to: the injected VM path for a remote workspace, else `path`.
    var workspaceRootForCommands: String { commandRoot ?? path }

    /// Called on the main actor each time the running program rings the terminal bell
    /// (BEL, `0x07`). Claude Code rings it when a turn finishes or it needs input, which
    /// `TerminalSessionManager` turns into the sidebar "needs attention" highlight (#33) for
    /// the claude pane. The shell pane forwards bells too; only the claude pane is wired to
    /// attention. Set by the owner after init.
    var onBell: (() -> Void)?

    /// Called on the main actor each time the running program produces output. Forwarded from
    /// the terminal view's `onOutput`; the session manager uses it as the workspace's "last pty
    /// activity" timestamp for idle-eviction (#17). Set by the owner after init.
    var onActivity: (() -> Void)?

    /// True while the shell process is alive.
    ///
    /// `terminate()` is synchronous and, in SwiftTerm 1.13, cancels the process
    /// monitor — so an explicit stop/restart fires no `processTerminated` callback
    /// (only a *natural* exit does). `isRunning` is therefore set directly on
    /// start/stop and cleared by `processTerminated` for the natural-exit case.
    @Published private(set) var isRunning = false
    /// Set when the shell can't start — the workspace path is missing/not a directory, the
    /// login shell isn't executable, or the shell launched but exited at once (a spawn
    /// failure); nil otherwise. Surfaced inline in the pane (#15).
    @Published private(set) var startupError: String?

    /// The title the running program last set via an OSC 0/2 escape (f-184) — e.g. the shell reporting
    /// its cwd, or `claude` naming itself — surfaced as secondary text in the pane header. Nil until a
    /// program sets one (and reset to nil when it clears it). Not persisted; a fresh spawn re-earns it.
    @Published private(set) var osTitle: String?

    /// True between an explicit `stop()`/`restart()` and the next `spawn()`. Our own
    /// `terminate()` shouldn't be mistaken for a spawn failure if it happens to deliver a
    /// `processTerminated` callback, so that handler skips the failure path while this is set.
    private var isStopping = false

    /// Set once the shell produces its first output after a spawn. Distinguishes a shell that
    /// started (printed a prompt) from one that died before any output — i.e. a spawn failure
    /// vs. a normal exit (#15). Reset at the start of each `spawn()`.
    private var didProduceOutput = false

    /// Lines queued by `run(_:)` while the shell wasn't ready yet, flushed in order once the shell
    /// produces its first output. Drained when flushed so a later `run(_:)` on the live shell doesn't
    /// re-fire them, and cleared on a spawn failure so a command can't fire against a never-started
    /// shell on a later restart. Empty when nothing is pending (#29).
    private var pendingCommands: [String] = []

    /// Text to seed into the running program's input *without submitting it*, once its full-screen
    /// TUI is up (f-104). Set by `seedInput(_:)` for a prompt-sourced worktree: the prompt is placed
    /// in Claude's input box, wrapped as a bracketed paste so interior newlines insert instead of
    /// running, and the user presses Enter to send it. Unlike `pendingCommands` (which auto-submit),
    /// this is delivered on the *TUI-ready* signal (`onTUIReady`) rather than first shell output,
    /// because typing into a half-initialised TUI would be eaten. Cleared once delivered and on a
    /// spawn failure, and re-armed on each spawn so a restart re-seeds. Nil when nothing is pending.
    private var pendingSeedText: String?

    init(
        path: String, commandProvider: (() -> String?)? = nil, shell: String? = nil,
        commandRoot: String? = nil
    ) {
        self.path = (path as NSString).expandingTildeInPath
        self.commandProvider = commandProvider
        self.shell = shell ?? ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        self.commandRoot = commandRoot
        self.terminalView = ReadyDetectingTerminalView(frame: .zero)
        // Don't forward mouse events to the running program. Full-screen TUIs like Claude
        // Code enable any-event mouse tracking (DEC 1003) to highlight the item under the
        // pointer, but SwiftTerm 1.13 mis-encodes a button-less hover as a *left-button*
        // motion: `encodeButton(button: 0, release: true)` returns `3`, `sendMotion` adds the
        // motion bit → `Cb=35`, then `sendEvent`'s SGR branch collapses `(Cb & 3) == 3` back to
        // `Cb=32` (button 0) with an `m` terminator — so the program gets `CSI<32;x;y m` and
        // reads it as a left-button event, committing the hovered menu option. (iTerm keeps the
        // no-button form `Cb=35`, so there hover only highlights.)
        //
        // `mouseMoved`/`sendEvent` are `public`, not `open`, so the bad encoding can't be
        // overridden from here, and the bug is specific to motion-reporting modes. We can't
        // disable *only* motion reporting either, so this turns off all mouse reporting — a
        // deliberately broad fix: plain click/drag interaction (DEC 1000 press/release, 1002
        // drag) in vim, tmux, htop, less, etc. also stops reaching the program. Acceptable for
        // this keyboard-driven, Claude-Code-centric app. In return SwiftTerm handles the mouse
        // itself, enabling click-drag text selection *inside* such programs (and selections survive
        // streaming output). Wheel scrolling is still forwarded manually (see `forwardWheel`),
        // independent of this flag.
        self.terminalView.allowMouseReporting = false
        self.terminalView.processDelegate = self
        // Forward the view's BEL callback through this controller's `onBell`, so the owner
        // wires attention against the controller rather than reaching into its terminal view.
        self.terminalView.onBell = { [weak self] in self?.onBell?() }
        // Forward the view's output callback through this controller's `onActivity`, so the
        // owner tracks activity against the controller rather than the terminal view.
        self.terminalView.onOutput = { [weak self] in self?.onActivity?() }
        // Drop SwiftTerm's default black background for the app's text colors so the terminal
        // blends with the editor instead of standing out as a black box (#43). The view re-applies
        // these whenever its effective appearance changes, so it tracks light/dark.
        self.terminalView.applyAppColors()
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
        spawn()
    }

    /// Restart the shell from scratch: terminate the current process, then relaunch.
    ///
    /// `terminate()` synchronously kills the old shell (firing no callback), so the
    /// new process is spawned immediately and `isRunning` stays `true` throughout —
    /// no flicker to `false`.
    func restart() {
        if isRunning {
            isStopping = true
            terminalView.terminate()
        }
        spawn()
    }

    /// Terminate the shell, releasing the pty and child process to reclaim resources.
    func stop() {
        guard isRunning else { return }
        isStopping = true
        terminalView.terminate()
        isRunning = false
    }

    /// Clear the terminal's scrollback history (f-184), the pane header's "Clear Scrollback" — ⌘K,
    /// the usual clear shortcut, is taken by the command palette. Feeds `CSI 3J` straight to the
    /// emulator rather than the pty, so it wipes the off-screen history without sending a keystroke to
    /// the shell or disturbing the visible screen (a full-screen program's alt buffer has no scrollback).
    func clearScrollback() {
        terminalView.feed(text: "\u{1b}[3J")
    }

    /// Run `command` in this terminal from the workspace root (#29) — the action behind a custom
    /// command button. Wrapped in a subshell `( cd '<path>' && <command> )` so the command always
    /// runs from the workspace root even if the shell was left in a subdirectory, *without*
    /// permanently relocating the interactive shell's own cwd — the shell pane doubles as a place the
    /// user works by hand, so a button press shouldn't move them. The command targets whichever shell
    /// this controller drives (the shell pane for command buttons).
    func runInWorkspaceRoot(_ command: String) {
        run(Self.rootedCommand(command, workspaceRoot: workspaceRootForCommands))
    }

    /// Send `line` to the shell as if typed, followed by a newline so it executes. If the shell isn't
    /// ready yet — stopped, or spawned but not past its first output — the line is queued and flushed
    /// once the shell is ready (its first output), so a command button works even right after a
    /// start/restart and doesn't race shell initialization (#29). Multiple queued lines are sent in
    /// click order.
    func run(_ line: String) {
        // `isRunning` flips true in `spawn()` *before* the shell has produced output, so gate the
        // direct send on `didProduceOutput` too: sending into a shell that's still initializing races
        // its startup (the same race the auto-run `command` avoids via `onFirstOutput`). Until then,
        // queue and let the armed first-output handler flush.
        if isRunning && didProduceOutput {
            terminalView.send(txt: line + "\n")
        } else {
            pendingCommands.append(line)
            if !isRunning { start() }
        }
    }

    /// Place `text` in the running program's input **without submitting it** (f-104), so a
    /// prompt-sourced worktree drops the user into Claude with the prompt pre-typed and they press
    /// Enter to run it. Delivered once the program's TUI has finished coming up — Claude Code enables
    /// mouse tracking as part of startup, which is the readiness signal `onTUIReady` watches — because
    /// bytes typed into a half-initialised TUI are dropped. The seed is wrapped as a bracketed paste
    /// (see `seedBytes`) so a multi-line prompt's own newlines insert rather than submitting early.
    /// A no-op for empty/whitespace-only text. If the TUI is already up (a rare race where the pane
    /// spawned and Claude initialised before this call), it's delivered immediately.
    func seedInput(_ text: String) {
        let cleaned = Self.strippingTrailingNewlines(text)
        guard !cleaned.isEmpty else { return }
        pendingSeedText = cleaned
        let terminal = terminalView.getTerminal()
        if isRunning, didProduceOutput, terminal.mouseMode != .off, terminal.bracketedPasteMode {
            deliverSeed()
        } else {
            terminalView.onTUIReady = { [weak self] in self?.deliverSeed() }
        }
    }

    /// Send the pending seed to the pty as a bracketed paste (or a newline-collapsed fallback when the
    /// program hasn't enabled bracketed paste), then clear it so it fires once. Private; driven by
    /// `onTUIReady` or the immediate path in `seedInput`.
    private func deliverSeed() {
        guard let text = pendingSeedText else { return }
        pendingSeedText = nil
        let bytes = Self.seedBytes(
            for: text, bracketedPaste: terminalView.getTerminal().bracketedPasteMode)
        terminalView.send(bytes)
    }

    /// Strip trailing newlines/carriage returns from `text` so a seeded prompt sits in the input
    /// unsubmitted (a trailing `\n` would run it). Interior newlines are preserved — `seedBytes`
    /// bracketed-paste-wraps them so they insert rather than submit. Pure/static for unit testing.
    static func strippingTrailingNewlines(_ text: String) -> String {
        // Work at the scalar level: Swift treats a trailing `\r\n` as a *single* grapheme-cluster
        // `Character`, so a `Character`-based trim would miss CRLF-terminated prompts.
        var scalars = text.unicodeScalars
        while let last = scalars.last, last == "\n" || last == "\r" { scalars.removeLast() }
        return String(scalars)
    }

    /// The bytes that seed `text` into a program's input without running it (f-104). When the program
    /// has bracketed paste enabled (Claude Code does), wrap the text in the DEC 2004 start/end markers
    /// so it's treated as a paste — interior newlines insert instead of submitting. When it doesn't,
    /// fall back to collapsing newlines to spaces so a multi-line prompt still can't self-submit. The
    /// caller strips trailing newlines first via `strippingTrailingNewlines`. Pure/static so the byte
    /// framing is unit-testable without a live terminal.
    static func seedBytes(for text: String, bracketedPaste: Bool) -> [UInt8] {
        guard bracketedPaste else {
            let flattened = text
                .replacingOccurrences(of: "\r\n", with: " ")
                .replacingOccurrences(of: "\n", with: " ")
                .replacingOccurrences(of: "\r", with: " ")
            return Array(flattened.utf8)
        }
        // DEC 2004 bracketed-paste markers — `ESC [ 200 ~` … `ESC [ 201 ~`. Hardcoded (a fixed
        // standard) rather than reading SwiftTerm's mutable `EscapeSequences` globals, which aren't
        // concurrency-safe to reference here.
        let pasteStart: [UInt8] = [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e]
        let pasteEnd: [UInt8] = [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e]
        return pasteStart + Array(text.utf8) + pasteEnd
    }

    /// Build the shell line that runs `command` from `workspaceRoot`: `( cd '<root>' && <command> )`.
    /// The subshell keeps the `cd` from leaking into the interactive shell's cwd. Pure and static so
    /// the quoting/wrapping is unit-testable without spawning a shell (#29).
    static func rootedCommand(_ command: String, workspaceRoot: String) -> String {
        "( cd \(ShellQuoting.singleQuoted(workspaceRoot)) && \(command) )"
    }

    /// Build the line that runs `command` at `workspaceRoot` on the far side of `remote`:
    /// `<remote> sh -c 'cd '\''<root>'\'' && exec <command>'`.
    ///
    /// The `cd` has to happen *inside* the VM. `orb` ignores the caller's working directory — it lands
    /// in the VM user's home whatever the Mac-side cwd is, even when that cwd is the bridge path into
    /// the very same VM — so a bare `<remote> claude` would run the agent against the wrong tree, and
    /// a bare `<remote>` would drop the shell pane in `$HOME`. The whole far-side script is one
    /// single-quoted word, so the Mac shell passes it through untouched; `exec` leaves the pane
    /// talking to the program rather than to a `sh` wrapping it.
    ///
    /// Pure and static so the two levels of quoting are unit-testable, like `rootedCommand`.
    static func remoteRootedCommand(
        _ command: String, remote: String, workspaceRoot: String
    ) -> String {
        let script = "cd \(ShellQuoting.singleQuoted(workspaceRoot)) && exec \(command)"
        return "\(remote) sh -c \(ShellQuoting.singleQuoted(script))"
    }

    /// Translate an OrbStack bridge path — `/Users/<user>/OrbStack/<machine>/<vmPath>` — to the
    /// path the same directory has *inside* the VM (`/<vmPath>`), or nil when `path` isn't a
    /// bridge path. Remote workspaces root their command buttons at the translated path: the
    /// buttons type into a VM shell, where the Mac-side bridge path doesn't exist. Expects an
    /// already-expanded path (both `TerminalController.path` and `Workspace.expandedPath` are).
    /// Pure and static so the string surgery is unit-testable, like `rootedCommand`.
    static func vmWorkspaceRoot(forBridgePath path: String) -> String? {
        let components = (path as NSString).pathComponents
        // ["/", "Users", "<user>", "OrbStack", "<machine>", <vmPath components...>]
        guard components.count >= 5, components.first == "/",
            components[1] == "Users", components[3] == "OrbStack"
        else { return nil }
        return "/" + components.dropFirst(5).joined(separator: "/")
    }

    /// Validate the path and shell, arm the first-output one-shot, and spawn the shell.
    private func spawn() {
        // A fresh spawn is under way: this is no longer an explicit-stop, and the shell hasn't
        // produced output yet. Reset before the guards so a failed spawn leaves a clean state.
        isStopping = false
        didProduceOutput = false
        // Drop the old program's OSC title (f-184) so a restart doesn't carry a stale one until the
        // fresh program sets its own.
        osTitle = nil

        var isDirectory: ObjCBool = false
        let exists = FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory)
        guard exists, isDirectory.boolValue else {
            startupError = "Workspace path is not an existing directory: \(path)"
            // Clear the flag so both spawn paths agree on failure: `restart()` terminates
            // the old process without pre-clearing `isRunning`, so without this a failed
            // re-spawn (e.g. the directory was deleted at runtime) would leave `isRunning`
            // true for a process that is already dead — a "Stop" button for nothing.
            isRunning = false
            // Drop any queued command: this shell won't produce output to flush it, so keeping it
            // would fire it against a later, unrelated restart (#29). Same for a pending seed (f-104).
            pendingCommands.removeAll()
            pendingSeedText = nil
            return
        }
        // Pre-flight the login shell too. A bad `$SHELL` (or an absolute shell override that
        // doesn't exist) would otherwise spawn-fail asynchronously and leave a blank pane;
        // catching it here surfaces *why* synchronously, mirroring the path check (#15).
        guard FileManager.default.isExecutableFile(atPath: shell) else {
            startupError = "Login shell is not executable: \(shell)"
            isRunning = false
            pendingCommands.removeAll()
            pendingSeedText = nil
            return
        }
        startupError = nil

        // Re-arm the first-output one-shot on every spawn (setting it non-nil resets the
        // view's fired flag). It both records that the shell started producing output — so a
        // later termination can be told from a spawn failure (#15) — and, when a `command` is
        // set, sends it once the shell is ready. The provider is evaluated here, per spawn, so
        // a respawn re-resolves it — e.g. picking up a now-resumable Claude session (#83).
        let command = commandProvider?()
        terminalView.onFirstOutput = { [weak self, weak terminalView] in
            guard let self else { return }
            self.didProduceOutput = true
            if let command { terminalView?.send(txt: command + "\n") }
            // Flush any commands queued via `run(_:)` before the shell was ready (#29), in click
            // order and after the auto-run command so ordering matches what the user requested.
            for pending in self.pendingCommands {
                terminalView?.send(txt: pending + "\n")
            }
            self.pendingCommands.removeAll()
        }

        // Re-arm the seed one-shot on every spawn so a restart re-seeds a still-pending prompt
        // (f-104). Independent of `onFirstOutput`: the seed fires later, on the TUI-ready signal,
        // not on first shell output. `deliverSeed` is a no-op if nothing is pending.
        if pendingSeedText != nil {
            terminalView.onTUIReady = { [weak self] in self?.deliverSeed() }
        }

        isRunning = true
        terminalView.startProcess(
            executable: shell,
            args: ["-l", "-i"],
            currentDirectory: path
        )
    }
}

// The delegate protocol is not actor-isolated, so the conformance methods are
// `nonisolated`; the one that touches main-actor state hops back onto the actor.
extension TerminalController: LocalProcessTerminalViewDelegate {
    // Reached only when the shell exits on its own (e.g. the user types `exit`);
    // an explicit `terminate()` cancels the monitor and fires no callback.
    //
    // SwiftTerm delivers this on `DispatchQueue.main` (its `LocalProcess` is created
    // with the default queue), so we update synchronously via `assumeIsolated`.
    // Deferring with `Task { @MainActor }` would push the `isRunning = false` to a
    // later main-actor turn, letting a Restart/Start click that lands in between
    // desync the flag against a freshly-spawned shell.
    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        MainActor.assumeIsolated {
            isRunning = false
            // A termination that wasn't an explicit stop and produced no output means the
            // shell never got going — a spawn failure that slipped past the synchronous
            // pre-flight checks (e.g. the shell exec'd but died before its first read).
            // Surface it instead of leaving the pane silently blank (#15). A normal `exit`
            // always follows a prompt (output), so it stays a plain stop with no error.
            if !isStopping && !didProduceOutput {
                startupError = "The login shell exited immediately: \(shell)"
                // This shell died before its first output, so `onFirstOutput` will never flush the
                // queue — drop it here too, matching the synchronous spawn-failure guards, so a line
                // queued at startup can't fire against a later unrelated restart (#29). Same for a
                // pending seed, keeping this consistent with the guards and `pendingSeedText`'s doc (f-104).
                pendingCommands.removeAll()
                pendingSeedText = nil
            }
        }
    }

    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}

    // Forward the program's OSC-set window title to the pane header (f-184). Delivered on the main
    // queue like the other callbacks, so update synchronously. A blank title clears it rather than
    // showing an empty secondary line.
    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {
        MainActor.assumeIsolated {
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            osTitle = trimmed.isEmpty ? nil : trimmed
        }
    }
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
}
