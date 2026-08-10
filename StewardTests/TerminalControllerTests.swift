import Combine
import XCTest
import AppKit
@testable import Steward

/// Unit tests for `TerminalController`'s startup/running-state bookkeeping.
///
/// The invalid-path tests use a temp path that does not exist, so `spawn()` takes its
/// validation-failure branch and launches no process. `testRestartAfterDirectoryRemovedClearsRunning`
/// is the deliberate exception: the bug it guards only occurs when `restart()` is entered
/// with `isRunning == true`, which only the real spawn path produces — so it briefly launches
/// a shell in a temp directory, then removes the directory; `restart()` terminates that shell.
@MainActor
final class TerminalControllerTests: XCTestCase {
    /// A unique path under the temp directory that is guaranteed not to exist.
    private func nonexistentPath() -> String {
        NSTemporaryDirectory() + "steward-tests-missing-\(UUID().uuidString)"
    }

    /// Create a unique, existing temp directory for tests that need `spawn()` to clear the
    /// path check. The caller is responsible for removing it.
    private func makeTempDir() throws -> URL {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Constructing against a missing directory surfaces a startup error and leaves the
    /// controller not running (no process was launched).
    func testInvalidPathYieldsStartupErrorAndNotRunning() {
        let controller = TerminalController(path: nonexistentPath())

        XCTAssertNotNil(controller.startupError)
        XCTAssertFalse(controller.isRunning)
    }

    /// `stop()` is a no-op when nothing is running (the path never resolved), and does not
    /// flip any state or crash.
    func testStopWhenNotRunningIsNoOp() {
        let controller = TerminalController(path: nonexistentPath())
        controller.stop()

        XCTAssertFalse(controller.isRunning)
    }

    /// Regression for the `spawn()` failure-branch fix. Restarting a *running* controller
    /// whose directory has since been removed must end with `isRunning == false`: `restart()`
    /// terminates the live shell (so the flag is still `true` entering `spawn()`), then the
    /// re-spawn fails because the directory is gone — the flag must be cleared, not left
    /// dangling on a dead process. Without the fix this assertion fails (flag stuck `true`).
    func testRestartAfterDirectoryRemovedClearsRunning() throws {
        let dir = try makeTempDir()
        // Best-effort cleanup if an assertion below throws before the shell is torn down.
        defer { controllerCleanup?.stop() }

        let controller = TerminalController(path: dir.path)
        controllerCleanup = controller
        // The real spawn path sets `isRunning` synchronously, before the async `startProcess`.
        XCTAssertTrue(controller.isRunning)
        XCTAssertNil(controller.startupError)

        try FileManager.default.removeItem(at: dir)
        controller.restart()

        XCTAssertFalse(controller.isRunning)
        XCTAssertNotNil(controller.startupError)
    }

    /// A login shell that isn't an executable file is caught synchronously before launch —
    /// the same graceful "startup error, nothing running" path as a missing directory, just
    /// for the common bad-`$SHELL` case (#15, shell spawn failure). The workspace directory is
    /// valid so `spawn()` gets past the path check and reaches the shell check.
    func testNonexecutableShellYieldsStartupErrorAndNotRunning() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let controller = TerminalController(path: dir.path, shell: nonexistentPath())

        XCTAssertNotNil(controller.startupError)
        XCTAssertFalse(controller.isRunning)
    }

    /// A shell that launches but exits immediately without producing output is surfaced as a
    /// startup error rather than leaving a silently blank pane (#15). `/usr/bin/false` passes
    /// the executable pre-check, then exits at once printing nothing — standing in for a shell
    /// that dies on spawn past the synchronous checks. The failure arrives via the async
    /// `processTerminated`, so the test waits for `startupError` to flip.
    func testShellExitingImmediatelySurfacesStartupError() throws {
        let falsePath = "/usr/bin/false"
        try XCTSkipUnless(
            FileManager.default.isExecutableFile(atPath: falsePath),
            "Test needs an immediately-exiting executable at \(falsePath)")
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let controller = TerminalController(path: dir.path, shell: falsePath)
        controllerCleanup = controller
        // The synchronous checks pass, so spawn marks it running; the failure is asynchronous.
        XCTAssertNil(controller.startupError)

        let errored = expectation(description: "startupError set after the shell exits at once")
        let cancellable = controller.$startupError
            .compactMap { $0 }
            .first()
            .sink { _ in errored.fulfill() }
        wait(for: [errored], timeout: 5)
        cancellable.cancel()

        XCTAssertFalse(controller.isRunning)
        // Pin the failure to the async `processTerminated` branch (not the synchronous
        // executable pre-check, which uses a different message), so a refactor that routes
        // an immediate exit through the wrong path is caught.
        XCTAssertEqual(controller.startupError, "The login shell exited immediately: \(falsePath)")
    }

    /// Explicitly stopping a *running* shell must not be mistaken for a spawn failure — the
    /// `isStopping` guard exists exactly so our own `terminate()` doesn't trip the "exited
    /// without output" heuristic. Stops the shell right after spawn (before it produces output,
    /// the worst case for the heuristic) and asserts no startup error is surfaced (#15).
    func testStoppingRunningShellDoesNotSetStartupError() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let controller = TerminalController(path: dir.path)
        controllerCleanup = controller
        XCTAssertTrue(controller.isRunning)

        controller.stop()

        XCTAssertFalse(controller.isRunning)
        XCTAssertNil(controller.startupError)
    }

    /// Regression guard: the terminal view must never report mouse events to the running
    /// program. SwiftTerm 1.13 mis-encodes a button-less hover as a left-button click, so a
    /// hover over a Claude Code menu item would commit it; forcing `allowMouseReporting` off
    /// is the fix. Locks the flag down so a refactor or SwiftTerm bump can't silently re-enable
    /// hover-commits. Uses a missing path so no process launches — the view is built in `init`.
    func testMouseReportingDisabled() {
        let controller = TerminalController(path: nonexistentPath())

        XCTAssertFalse(controller.terminalView.allowMouseReporting)
    }

    /// The terminal view fires `onOutput` each time the child produces output — the signal the
    /// session manager turns into a "last activity" timestamp for idle-eviction (#17). Uses a
    /// missing path so no process launches; `dataReceived` is invoked directly.
    func testTerminalViewFiresOnOutput() {
        let controller = TerminalController(path: nonexistentPath())
        var fired = false
        controller.terminalView.onOutput = { fired = true }

        controller.terminalView.dataReceived(slice: ArraySlice([UInt8(0x41)]))

        XCTAssertTrue(fired)
    }

    /// The controller forwards the view's output signal through its own `onActivity`, so the
    /// owner wires activity against the controller rather than reaching into the view.
    func testControllerForwardsOnActivity() {
        let controller = TerminalController(path: nonexistentPath())
        var fired = false
        controller.onActivity = { fired = true }

        controller.terminalView.onOutput?()

        XCTAssertTrue(fired)
    }

    /// Regression for #43: the terminal must adopt the app's text colors instead of SwiftTerm's
    /// default black background, so it blends with the editor. Built with a missing path so no
    /// process launches — `applyAppColors()` runs in `init`. Asserts the native colors point at the
    /// same system colors the editor uses; comparing the catalog colors avoids resolving RGB.
    func testTerminalUsesAppTextColors() throws {
        let controller = TerminalController(path: nonexistentPath())

        XCTAssertEqual(controller.terminalView.nativeBackgroundColor, NSColor.textBackgroundColor)
        XCTAssertEqual(controller.terminalView.nativeForegroundColor, NSColor.textColor)
        // Also cover the CALayer path `applyAppColors` refreshes: it must no longer be SwiftTerm's
        // default opaque black, otherwise the background flashes black before the first redraw.
        let layerBackground = try XCTUnwrap(controller.terminalView.layer?.backgroundColor)
        XCTAssertNotEqual(layerBackground.components, [0, 0, 0, 1])
    }

    // MARK: - Copy on select (#93)

    /// A non-empty selection is written to the pasteboard, so selecting terminal text copies it
    /// automatically without an explicit Copy (#93).
    func testCopySelectionWritesNonEmptySelection() {
        withScratchPasteboard { pasteboard in
            XCTAssertTrue(ReadyDetectingTerminalView.copySelection("hello world", to: pasteboard))

            XCTAssertEqual(pasteboard.string(forType: .string), "hello world")
        }
    }

    /// A nil selection (SwiftTerm returns nil when the selection isn't active) is a no-op: it
    /// must not clear or overwrite the clipboard, so deselecting never wipes what was copied.
    func testCopySelectionIgnoresNilSelection() {
        withScratchPasteboard { pasteboard in
            pasteboard.clearContents()
            pasteboard.setString("previously copied", forType: .string)

            XCTAssertFalse(ReadyDetectingTerminalView.copySelection(nil, to: pasteboard))

            XCTAssertEqual(pasteboard.string(forType: .string), "previously copied")
        }
    }

    /// An empty-string selection is likewise a no-op and leaves the existing clipboard intact.
    func testCopySelectionIgnoresEmptySelection() {
        withScratchPasteboard { pasteboard in
            pasteboard.clearContents()
            pasteboard.setString("previously copied", forType: .string)

            XCTAssertFalse(ReadyDetectingTerminalView.copySelection("", to: pasteboard))

            XCTAssertEqual(pasteboard.string(forType: .string), "previously copied")
        }
    }

    // MARK: - Shift+Return inserts a newline

    /// Shift+Return (keyCode 36) and Shift+keypad-Enter (76) are the combos that insert a
    /// newline in the terminal, mirroring Option+Return.
    func testShiftReturnRecognizesReturnAndKeypadEnter() {
        XCTAssertTrue(ReadyDetectingTerminalView.isShiftReturn(keyCode: 36, modifiers: [.shift]))
        XCTAssertTrue(ReadyDetectingTerminalView.isShiftReturn(keyCode: 76, modifiers: [.shift]))
    }

    /// Caps lock (or any other non-conflicting flag) riding along with Shift still counts —
    /// the check requires Shift, not *only* Shift.
    func testShiftReturnAllowsExtraNonConflictingFlags() {
        XCTAssertTrue(ReadyDetectingTerminalView.isShiftReturn(keyCode: 36, modifiers: [.shift, .capsLock]))
    }

    /// Return without Shift is a plain submit, not a newline insert — left for SwiftTerm.
    func testShiftReturnRejectsReturnWithoutShift() {
        XCTAssertFalse(ReadyDetectingTerminalView.isShiftReturn(keyCode: 36, modifiers: []))
    }

    /// Command/Control/Option alongside Shift are other bindings we must not steal — Option+Return
    /// in particular is already a newline via SwiftTerm's meta handling, so we'd double-handle it.
    func testShiftReturnRejectsConflictingModifiers() {
        XCTAssertFalse(ReadyDetectingTerminalView.isShiftReturn(keyCode: 36, modifiers: [.shift, .command]))
        XCTAssertFalse(ReadyDetectingTerminalView.isShiftReturn(keyCode: 36, modifiers: [.shift, .control]))
        XCTAssertFalse(ReadyDetectingTerminalView.isShiftReturn(keyCode: 36, modifiers: [.shift, .option]))
    }

    /// A non-Return key with Shift held is not our concern.
    func testShiftReturnRejectsNonReturnKey() {
        // keyCode 0 == "a".
        XCTAssertFalse(ReadyDetectingTerminalView.isShiftReturn(keyCode: 0, modifiers: [.shift]))
    }

    // MARK: - Custom commands (#29)

    /// A custom command button is wrapped in a subshell that `cd`s to the workspace root, so it always
    /// runs from root regardless of where the shell was left — and the subshell keeps that `cd` from
    /// leaking into the interactive shell's own cwd.
    func testRootedCommandRunsInWorkspaceRootSubshell() {
        let line = TerminalController.rootedCommand("make build", workspaceRoot: "/Users/me/proj")

        XCTAssertEqual(line, "( cd '/Users/me/proj' && make build )")
    }

    /// The workspace root is single-quoted, so a path with spaces stays one shell word and can't
    /// break the `cd`.
    func testRootedCommandQuotesPathWithSpaces() {
        let line = TerminalController.rootedCommand("ls", workspaceRoot: "/Users/me/My Project")

        XCTAssertEqual(line, "( cd '/Users/me/My Project' && ls )")
    }

    /// An embedded single quote in the path is escaped with the POSIX `'\''` idiom, so even a
    /// pathological path can't escape the quoting of the `cd`.
    func testRootedCommandEscapesEmbeddedQuote() {
        let line = TerminalController.rootedCommand("ls", workspaceRoot: "/a'b")

        XCTAssertEqual(line, "( cd '/a'\\''b' && ls )")
    }

    /// A remote pane `cd`s on the *far* side of the prefix. `orb` ignores the caller's working
    /// directory — it lands in the VM user's home whatever the Mac cwd, even when that cwd is the
    /// bridge path into the very same VM — so without this the claude pane would run against the
    /// wrong tree entirely. `exec` so the wrapping `sh` doesn't linger between the pane and its
    /// program.
    func testRemoteRootedCommandCDsOnTheFarSideOfThePrefix() {
        let line = TerminalController.remoteRootedCommand(
            "claude", remote: "orb -m dev-vm", workspaceRoot: "/home/x/proj")

        XCTAssertEqual(line, #"orb -m dev-vm sh -c 'cd '\''/home/x/proj'\'' && exec claude'"#)
    }

    /// The whole far-side script is one single-quoted word, so a path with a quote in it can't break
    /// out of either level of quoting — the inner `cd` escape survives being re-quoted.
    func testRemoteRootedCommandEscapesQuotesAtBothLevels() {
        let line = TerminalController.remoteRootedCommand(
            "ls", remote: "orb", workspaceRoot: "/a'b")

        XCTAssertEqual(line, #"orb sh -c 'cd '\''/a'\''\'\'''\''b'\'' && exec ls'"#)
    }

    /// `run(_:)` on a stopped controller (invalid path, so nothing is running) queues the line and
    /// attempts a start rather than dropping it. The start fails on the bad path, but the call must
    /// not crash and must leave the controller not running — the deferred-send bookkeeping is exercised
    /// without spawning a real shell.
    func testRunWhileStoppedDoesNotCrash() {
        let controller = TerminalController(path: nonexistentPath())
        XCTAssertFalse(controller.isRunning)

        controller.run("echo hi")

        XCTAssertFalse(controller.isRunning)
    }

    /// `run(_:)` against a live, ready shell takes the direct-send path (`isRunning && didProduceOutput`)
    /// and neither crashes nor disturbs the running shell. Spawns a real shell, waits for its first
    /// output so `didProduceOutput` is set, then sends a command — covering the send path the pure
    /// `rootedCommand` tests can't reach.
    func testRunAgainstReadyShellSendsWithoutDisturbingIt() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let controller = TerminalController(path: dir.path)
        controllerCleanup = controller
        XCTAssertTrue(controller.isRunning)

        // Wait for the shell to produce its first output, which flips the private `didProduceOutput`
        // and moves `run` onto the direct-send branch. The shell emits output in several chunks, so
        // tolerate more than one fulfilment rather than failing on over-fulfil. Note this replaces the
        // controller's own `onOutput` forwarder (harmless here — this test doesn't assert on
        // `onActivity`).
        let ready = expectation(description: "shell produced first output")
        ready.assertForOverFulfill = false
        controller.terminalView.onOutput = { ready.fulfill() }
        wait(for: [ready], timeout: 5)

        controller.run("echo hi")

        XCTAssertTrue(controller.isRunning)
        XCTAssertNil(controller.startupError)
    }

    func testVMWorkspaceRootTranslatesBridgePath() {
        XCTAssertEqual(
            TerminalController.vmWorkspaceRoot(
                forBridgePath: "/Users/adi/OrbStack/dev-vm/home/adi/code/proj"),
            "/home/adi/code/proj")
    }

    func testVMWorkspaceRootMachineRootTranslatesToVMRoot() {
        XCTAssertEqual(
            TerminalController.vmWorkspaceRoot(forBridgePath: "/Users/adi/OrbStack/dev-vm"), "/")
    }

    func testVMWorkspaceRootNilForNonBridgePaths() {
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: "/Users/adi/code/proj"))
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: "/opt/OrbStack/dev-vm/home"))
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: "/Users/adi/OrbStackX/vm/p"))
        XCTAssertNil(TerminalController.vmWorkspaceRoot(forBridgePath: ""))
    }

    func testCommandRootOverridesWorkspaceRootForCommands() {
        let overridden = TerminalController(path: "/", commandRoot: "/home/adi/proj")
        XCTAssertEqual(overridden.workspaceRootForCommands, "/home/adi/proj")
        overridden.stop()

        let plain = TerminalController(path: "/")
        XCTAssertEqual(plain.workspaceRootForCommands, "/")
        plain.stop()
    }

    /// Holds the one controller that spawns a real shell so a thrown assertion can't leak it.
    private var controllerCleanup: TerminalController?
}
