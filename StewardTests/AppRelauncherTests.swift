import XCTest
@testable import Steward

/// Unit tests for `AppRelauncher.relaunchCommand` — the restart shell (card-#115). The relaunch
/// itself terminates the app, so only the pure command builder is exercised here: that it polls the
/// right PID and quotes the bundle path safely for `/bin/sh`.
///
/// `@MainActor` to match `AppRelauncher`'s isolation.
@MainActor
final class AppRelauncherTests: XCTestCase {
    override func tearDown() {
        // A leaked `relaunchPending` would make a later test (or the running app) relaunch on quit.
        AppRelauncher.relaunchPending = false
        super.tearDown()
    }

    /// The command waits on the given PID, then reopens the given bundle.
    func testCommandWaitsForPidThenOpensBundle() {
        let command = AppRelauncher.relaunchCommand(pid: 4321, bundlePath: "/Applications/Steward.app")

        XCTAssertTrue(command.contains("/bin/kill -0 4321"), "should poll the passed PID")
        XCTAssertTrue(command.contains("/usr/bin/open '/Applications/Steward.app'"),
                      "should reopen the quoted bundle path once the PID is gone")
    }

    /// With no restart pending, spawning is skipped — the guard that stops a plain quit from
    /// relaunching. (The pending=true branch spawns a real relauncher, so it isn't exercised here.)
    func testPerformRelaunchNoOpsWhenNotPending() {
        AppRelauncher.relaunchPending = false
        AppRelauncher.performRelaunchIfPending()
        XCTAssertFalse(AppRelauncher.relaunchPending, "a no-op must not flip the flag on")
    }

    /// A path with spaces is single-quoted as one argument, so `open` doesn't see two paths.
    func testPathWithSpacesIsQuotedAsOneArgument() {
        let command = AppRelauncher.relaunchCommand(
            pid: 1, bundlePath: "/Users/me/My Apps/Steward.app")

        XCTAssertTrue(command.contains("'/Users/me/My Apps/Steward.app'"),
                      "a path with spaces must stay a single quoted argument")
    }

    /// An embedded single quote is escaped so it can't terminate the quoting or inject shell syntax.
    func testEmbeddedSingleQuoteIsEscaped() {
        let command = AppRelauncher.relaunchCommand(
            pid: 1, bundlePath: "/Users/o'brien/Steward.app")

        XCTAssertTrue(command.contains("'/Users/o'\\''brien/Steward.app'"),
                      "a single quote in the path must be escaped, not left to break the quoting")
        XCTAssertFalse(command.contains("; rm"), "sanity: no accidental command break")
    }
}
