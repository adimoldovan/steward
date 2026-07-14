import XCTest
@testable import Steward

/// Tests for `ProcessRunner` — the single process-lifecycle implementation the git reads, the
/// login-shell CLI runners, and the external-app launchers now share (f-185). These exercise the
/// behaviours that were previously untested because they lived inline in three call sites: stream
/// capture/merge/discard, environment merging, launch failure, the timeout kill, and cancellation.
/// They spawn tiny real commands (`/bin/sh`, `/bin/sleep`), which are present on any macOS.
final class ProcessRunnerTests: XCTestCase {
    private func sh(_ script: String, environment: [String: String]? = nil,
                    timeout: TimeInterval? = nil,
                    standardOutput: ProcessRunner.StandardOutput = .capture,
                    standardError: ProcessRunner.StandardError = .capture) -> ProcessRunner.Configuration {
        ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", script],
            environment: environment,
            timeout: timeout,
            standardOutput: standardOutput,
            standardError: standardError)
    }

    private func string(_ data: Data) -> String { String(decoding: data, as: UTF8.self) }

    // MARK: - Capture

    func testCapturesStdoutAndExitStatus() async {
        let outcome = await ProcessRunner.run(sh("printf 'hello'"))

        guard case let .completed(status, stdout, stderr) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(string(stdout), "hello")
        XCTAssertEqual(stderr, Data())
    }

    func testCapturesStderrSeparatelyFromStdout() async {
        let outcome = await ProcessRunner.run(sh("printf 'out'; printf 'err' 1>&2"))

        guard case let .completed(_, stdout, stderr) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(string(stdout), "out")
        XCTAssertEqual(string(stderr), "err")
    }

    func testReportsNonZeroExitStatus() async {
        let outcome = await ProcessRunner.run(sh("exit 3"))

        guard case let .completed(status, _, _) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 3)
    }

    // MARK: - stderr disposition

    func testMergeIntoStdoutFoldsStderrIntoStdout() async {
        let outcome = await ProcessRunner.run(
            sh("printf 'out'; printf 'err' 1>&2", standardError: .mergeIntoStdout))

        guard case let .completed(_, stdout, stderr) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        // Both streams land in stdout; the separate stderr is left empty.
        XCTAssertTrue(string(stdout).contains("out"))
        XCTAssertTrue(string(stdout).contains("err"))
        XCTAssertEqual(stderr, Data())
    }

    func testDiscardStdoutLeavesStdoutEmptyButKeepsStderr() async {
        let outcome = await ProcessRunner.run(
            sh("printf 'out'; printf 'err' 1>&2", standardOutput: .discard, standardError: .capture))

        guard case let .completed(_, stdout, stderr) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(stdout, Data())
        XCTAssertEqual(string(stderr), "err")
    }

    /// A command that writes far more than the ~64KB pipe buffer must not deadlock — the concurrent
    /// drains empty both pipes while the process runs.
    func testLargeOutputDoesNotDeadlock() async {
        // ~200KB of stdout, well past a single pipe buffer.
        let outcome = await ProcessRunner.run(sh("yes x | head -c 200000"))

        guard case let .completed(status, stdout, _) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(stdout.count, 200000)
    }

    /// The core guarantee `LoginShellCLI` relies on: a command flooding *both* stdout and stderr past
    /// the pipe buffer at once must not deadlock — a single-threaded read of one pipe would block the
    /// other. Each stream gets its own drain queue, so both empty concurrently.
    func testConcurrentLargeStdoutAndStderrDoNotDeadlock() async {
        let outcome = await ProcessRunner.run(
            sh("yes o | head -c 100000 & yes e | head -c 100000 >&2 & wait"))

        guard case let .completed(status, stdout, stderr) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(stdout.count, 100000)
        XCTAssertEqual(stderr.count, 100000)
    }

    /// Discarding stderr (the `GitProcess` non-merge path) still completes for a chatty command and
    /// returns empty stderr — the null device can't fill and block the wait.
    func testDiscardStderrCompletesAndReturnsEmptyStderr() async {
        let outcome = await ProcessRunner.run(
            sh("printf 'out'; yes noise | head -c 100000 >&2", standardError: .discard))

        guard case let .completed(status, stdout, stderr) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(string(stdout), "out")
        XCTAssertEqual(stderr, Data())
    }

    /// With stdin routed to `/dev/null` (the CLI/launcher path), a command that reads stdin sees EOF
    /// immediately rather than blocking on a console the GUI app doesn't have.
    func testNullStdinGivesEOFInsteadOfBlocking() async {
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "cat; printf 'done'"],
            timeout: 5,
            standardInput: .null))

        guard case let .completed(status, stdout, _) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(string(stdout), "done")
    }

    /// The process runs in the configured working directory (how `GitProcess`/`LoginShellCLI` target
    /// the workspace root).
    func testRunsInConfiguredDirectory() async throws {
        let dir = FileManager.default.temporaryDirectory
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/bin/pwd"),
            arguments: [],
            directory: dir))

        guard case let .completed(_, stdout, _) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        let reported = string(stdout).trimmingCharacters(in: .whitespacesAndNewlines)
        // Resolve both sides: `pwd` reports the physical path (/private/var/…) while the temp-dir URL
        // is the /var/… symlink, so compare canonical forms rather than raw strings.
        XCTAssertEqual(
            URL(fileURLWithPath: reported).resolvingSymlinksInPath().path,
            dir.resolvingSymlinksInPath().path)
    }

    // MARK: - Environment

    func testEnvironmentIsLayeredOntoInheritedEnvironment() async {
        let outcome = await ProcessRunner.run(
            sh(#"printf '%s|%s' "$STEWARD_TEST_VAR" "$HOME""#, environment: ["STEWARD_TEST_VAR": "custom"]))

        guard case let .completed(_, stdout, _) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        let parts = string(stdout).split(separator: "|", omittingEmptySubsequences: false)
        XCTAssertEqual(parts.first.map(String.init), "custom")
        // HOME is inherited, proving the extra var is merged onto the process environment, not
        // replacing it.
        XCTAssertFalse((parts.last.map(String.init) ?? "").isEmpty)
    }

    // MARK: - Launch failure

    func testLaunchFailureForMissingExecutable() async {
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/nonexistent/steward-not-a-real-binary"),
            arguments: []))

        guard case .launchFailed = outcome else {
            return XCTFail("expected launchFailed, got \(outcome)")
        }
    }

    // MARK: - Timeout

    func testTimeoutKillsALongRunningProcess() async {
        let start = Date()
        let outcome = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/bin/sleep"),
            arguments: ["10"],
            timeout: 0.3))
        let elapsed = Date().timeIntervalSince(start)

        guard case .timedOut = outcome else {
            return XCTFail("expected timedOut, got \(outcome)")
        }
        XCTAssertLessThan(elapsed, 5, "timeout should kill the process, not wait out its 10s sleep")
    }

    func testFastProcessBeatsTimeout() async {
        let outcome = await ProcessRunner.run(sh("printf 'quick'", timeout: 5))

        guard case let .completed(status, stdout, _) = outcome else {
            return XCTFail("expected completed, got \(outcome)")
        }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(string(stdout), "quick")
    }

    // MARK: - Cancellation

    func testCancellationTerminatesTheProcess() async {
        let start = Date()
        let task = Task { () -> ProcessRunner.Outcome in
            await ProcessRunner.run(ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/bin/sleep"),
                arguments: ["10"]))
        }
        // Let the process launch, then cancel the awaiting task.
        try? await Task.sleep(nanoseconds: 300_000_000)
        task.cancel()
        let outcome = await task.value
        let elapsed = Date().timeIntervalSince(start)

        // A cancelled run still returns (with whatever the killed process produced), and returns
        // promptly rather than waiting out the 10s sleep.
        guard case .completed = outcome else {
            return XCTFail("expected completed from a killed process, got \(outcome)")
        }
        XCTAssertLessThan(elapsed, 5, "cancellation should terminate the process, not wait out its sleep")
    }

    /// Cancelling before the process has launched exercises the `adopt`-sees-cancelled branch: the
    /// process is signalled the instant it launches instead of being waited on. It still returns
    /// promptly.
    func testCancellationBeforeLaunchTearsDownImmediately() async {
        let start = Date()
        let task = Task { () -> ProcessRunner.Outcome in
            await ProcessRunner.run(ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/bin/sleep"),
                arguments: ["10"]))
        }
        // Cancel right away, before the background launch has a chance to run.
        task.cancel()
        let outcome = await task.value
        let elapsed = Date().timeIntervalSince(start)

        guard case .completed = outcome else {
            return XCTFail("expected completed from a killed process, got \(outcome)")
        }
        XCTAssertLessThan(elapsed, 5, "an already-cancelled run should not wait out the sleep")
    }
}
