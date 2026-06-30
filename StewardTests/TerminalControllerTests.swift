import XCTest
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
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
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

    /// Regression guard: the terminal view must never report mouse events to the running
    /// program. SwiftTerm 1.13 mis-encodes a button-less hover as a left-button click, so a
    /// hover over a Claude Code menu item would commit it; forcing `allowMouseReporting` off
    /// is the fix. Locks the flag down so a refactor or SwiftTerm bump can't silently re-enable
    /// hover-commits. Uses a missing path so no process launches — the view is built in `init`.
    func testMouseReportingDisabled() {
        let controller = TerminalController(path: nonexistentPath())

        XCTAssertFalse(controller.terminalView.allowMouseReporting)
    }

    /// Holds the one controller that spawns a real shell so a thrown assertion can't leak it.
    private var controllerCleanup: TerminalController?
}
