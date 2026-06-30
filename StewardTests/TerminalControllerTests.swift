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

    /// Holds the one controller that spawns a real shell so a thrown assertion can't leak it.
    private var controllerCleanup: TerminalController?
}
