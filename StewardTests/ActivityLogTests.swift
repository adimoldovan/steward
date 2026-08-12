import XCTest
@testable import Steward

/// Tests for the Activity pane's recorder (f-242): the bounds that keep the in-memory log from growing
/// without limit, the per-workspace keying the pane reads back by, and the command formatting that
/// decides whether a `gh` call reads as itself or as four tokens of shell plumbing.
///
/// Two isolation rules keep these deterministic in the full suite. The store tests drive their own
/// `ActivityLog()` rather than `ActivityLog.shared`: every other test class that spawns a real process
/// in a temp directory now records into the singleton, asynchronously, and an in-flight record from the
/// class before can land in the middle of one of these. The tests that *must* use the singleton (the
/// `static record` entry point and the `ProcessRunner` hook) get a per-test unique `root`, so a stray
/// record can't be mistaken for theirs and theirs can't be evicted by one.
@MainActor
final class ActivityLogTests: XCTestCase {
    /// Unique per test method — XCTest builds a fresh instance for each — so singleton-backed tests
    /// can identify their own entries among whatever else the suite is recording.
    private let root = URL(fileURLWithPath: NSTemporaryDirectory())
        .appendingPathComponent("steward-activity-\(UUID().uuidString)")

    /// A store of its own, for everything that doesn't have to go through `ActivityLog.shared`.
    private let log = ActivityLog()

    override func setUp() async throws {
        // `root` is a bare key for most tests, but the ones that launch a real process need it to
        // exist — `Process` fails to launch at all against a missing working directory.
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        ActivityLog.shared.removeAll()
        try? FileManager.default.removeItem(at: root)
    }

    /// A directory key of this test's own, distinct from `root` and from any other test's.
    private func directory(_ name: String) -> URL {
        root.deletingLastPathComponent()
            .appendingPathComponent("\(root.lastPathComponent)-\(name)")
    }

    /// Record into this test's private store, converting the directory to a log key the way the
    /// recorder does.
    private func record(_ entry: ActivityEntry, in directory: URL) {
        log.record(entry, forKey: ActivityLog.key(for: directory))
    }

    /// Read back from this test's private store.
    private func entries(in directory: URL) -> [ActivityEntry] {
        log.entries(forKey: ActivityLog.key(for: directory))
    }

    /// Read back from the singleton, for the tests that exercise the static recorder.
    private func sharedEntries(in directory: URL) -> [ActivityEntry] {
        ActivityLog.shared.entries(forKey: ActivityLog.key(for: directory))
    }

    private func entry(_ command: String, at offset: TimeInterval = 0) -> ActivityEntry {
        ActivityEntry(
            startedAt: Date(timeIntervalSince1970: 1_000_000 + offset),
            duration: 0.1,
            command: command,
            outcome: .exited(0),
            output: "")
    }

    // MARK: - Ring

    func testEntriesComeBackNewestFirstRegardlessOfRecordOrder() {
        // Recording hops to the main actor asynchronously, so arrival order isn't start order.
        record(entry("second", at: 20), in: root)
        record(entry("first", at: 10), in: root)
        record(entry("third", at: 30), in: root)

        XCTAssertEqual(
            entries(in: root).map(\.command), ["third", "second", "first"])
    }

    func testRingDropsOldestBeyondTheCap() {
        let cap = ActivityLog.maxEntriesPerWorkspace
        for index in 0..<(cap + 5) {
            record(entry("cmd\(index)", at: TimeInterval(index)), in: root)
        }

        let entries = entries(in: root)
        XCTAssertEqual(entries.count, cap)
        XCTAssertEqual(entries.first?.command, "cmd\(cap + 4)")
        XCTAssertEqual(entries.last?.command, "cmd5")
    }

    func testALateArrivingOldEntryIsTrimmedBeforeNewerOnes() {
        // Recording is asynchronous, so a slow command can land after ones that started later. It has
        // to be evicted by *start* time, or the list ends up missing rows newer than the ones it shows.
        let cap = ActivityLog.maxEntriesPerWorkspace
        for index in 1...cap {
            record(entry("cmd\(index)", at: TimeInterval(index)), in: root)
        }
        record(entry("slow-and-old", at: 0), in: root)

        let entries = entries(in: root)
        XCTAssertEqual(entries.count, cap)
        XCTAssertFalse(entries.contains { $0.command == "slow-and-old" })
        XCTAssertEqual(entries.last?.command, "cmd1")
    }

    // MARK: - Attribution

    func testEntriesAreKeyedPerWorkspace() {
        let other = directory("other")
        record(entry("mine"), in: root)
        record(entry("theirs"), in: other)

        XCTAssertEqual(entries(in: root).map(\.command), ["mine"])
        XCTAssertEqual(entries(in: other).map(\.command), ["theirs"])
    }

    func testUnstandardizedPathReadsBackTheSameEntries() {
        record(entry("git status"), in: root)

        let equivalent = root.appendingPathComponent("sub").appendingPathComponent("..")
        XCTAssertEqual(entries(in: equivalent).map(\.command), ["git status"])
    }

    func testASymlinkedPathSharesTheRingWithItsPhysicalPath() throws {
        // Two spellings of one directory must not split into two rings: the pane reads only the one it
        // asks for, so the other's rows go missing from a pane that still looks like it works — how the
        // physical-path keys of the pre-f-250 diff and stage reads went unnoticed.
        let link = directory("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: root)
        defer { try? FileManager.default.removeItem(at: link) }

        record(entry("git status"), in: link)
        record(entry("git diff", at: 1), in: root.resolvingSymlinksInPath())

        XCTAssertEqual(log.recordedDirectories.count, 1)
        XCTAssertEqual(
            entries(in: root).map(\.command), ["git diff", "git status"])
    }

    func testLaunchWithoutADirectoryIsNotRecorded() async {
        // The `ExternalApps` launchers pass no directory — there's no workspace to file them under.
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/bin/echo"), arguments: ["hi"]),
            outcome: .completed(status: 0, stdout: Data(), stderr: Data()),
            startedAt: Date())

        await Task.yield()
        // Scoped to this test's own namespace: the suite's other classes record into the singleton too,
        // so a global "nothing at all" assertion would be flaky rather than strict.
        XCTAssertFalse(
            ActivityLog.shared.recordedDirectories.contains { $0.contains(root.lastPathComponent) })
    }

    func testAttributionDirectoryOverridesTheWorkingDirectory() async throws {
        // What `GitDiffReader`/`GitStageService`/`GitSyncService` do (f-250): run in the repository
        // root, belong to a workspace nested inside it.
        let repositoryRoot = directory("repo")
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["diff"],
                directory: repositoryRoot,
                attributionDirectory: root),
            outcome: .completed(status: 0, stdout: Data(), stderr: Data()),
            startedAt: Date())

        let entries = await waitForEntries(count: 1)
        XCTAssertEqual(entries.map(\.command), ["git diff"])
        // And nothing under the directory it actually ran in, which no pane could read.
        XCTAssertTrue(sharedEntries(in: repositoryRoot).isEmpty)
    }

    func testLeastRecentlyUsedDirectoryIsDroppedPastTheCap() {
        let cap = ActivityLog.maxDirectories
        for index in 0..<(cap + 3) {
            record(entry("cmd"), in: directory("\(index)"))
        }

        let directories = log.recordedDirectories
        XCTAssertEqual(directories.count, cap)
        XCTAssertEqual(directories.first, directory("3").resolvingSymlinksInPath().path)
        XCTAssertTrue(entries(in: directory("0")).isEmpty)
    }

    func testRecordingKeepsADirectoryAliveAgainstTheCap() {
        let old = directory("old")
        record(entry("first"), in: old)
        for index in 0..<(ActivityLog.maxDirectories - 1) {
            record(entry("cmd"), in: directory("\(index)"))
        }
        // `old` is now the least-recently-used; touching it should move it out of the firing line.
        record(entry("second", at: 1), in: old)
        record(entry("cmd"), in: directory("new"))

        XCTAssertEqual(
            entries(in: old).map(\.command), ["second", "first"])
    }

    // MARK: - Recording a launch

    func testRecordsCommandStatusDurationAndOutput() async throws {
        let started = Date(timeIntervalSince1970: 1_000_000)
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["status", "--porcelain"],
                directory: root),
            outcome: .completed(
                status: 1,
                stdout: Data("out".utf8),
                stderr: Data("err".utf8)),
            startedAt: started,
            endedAt: started.addingTimeInterval(0.25))

        // `record` hands off with an unawaited `Task`; poll rather than assume one yield is enough.
        let entries = await waitForEntries(count: 1)
        let entry = try XCTUnwrap(entries.first)
        XCTAssertEqual(entry.command, "git status --porcelain")
        XCTAssertEqual(entry.outcome, .exited(1))
        XCTAssertEqual(entry.duration, 0.25, accuracy: 0.001)
        XCTAssertEqual(entry.output, "out\nerr")
    }

    func testTimedOutAndLaunchFailedOutcomesAreRecordedAsFailures() {
        XCTAssertTrue(ActivityEntry.Outcome.timedOut.isFailure)
        XCTAssertTrue(ActivityEntry.Outcome.launchFailed.isFailure)
        XCTAssertTrue(ActivityEntry.Outcome.exited(1).isFailure)
        XCTAssertFalse(ActivityEntry.Outcome.exited(0).isFailure)
    }

    func testLaunchFailureCarriesItsMessageAsTheOutput() async throws {
        // The row would otherwise read "launch failed / No output." for exactly the case ("is `gh`
        // installed?") the pane exists to explain.
        let error = NSError(
            domain: "test", code: 2, userInfo: [NSLocalizedDescriptionKey: "No such file"])
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/nope"), arguments: [], directory: root),
            outcome: .launchFailed(error),
            startedAt: Date())

        let entries = await waitForEntries(count: 1)
        let entry = try XCTUnwrap(entries.first)
        XCTAssertEqual(entry.outcome, .launchFailed)
        XCTAssertEqual(entry.output, "No such file")
    }

    func testOutputIsTruncatedAtTheByteCap() async throws {
        let big = String(repeating: "x", count: ActivityLog.maxOutputBytes + 500)
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["diff"],
                directory: root),
            outcome: .completed(status: 0, stdout: Data(big.utf8), stderr: Data()),
            startedAt: Date())

        let entries = await waitForEntries(count: 1)
        let output = try XCTUnwrap(entries.first).output
        XCTAssertEqual(
            String(output.prefix(ActivityLog.maxOutputBytes)),
            String(repeating: "x", count: ActivityLog.maxOutputBytes))
        XCTAssertTrue(output.hasSuffix("… truncated (\(big.count) bytes)"))
    }

    // MARK: - Command formatting

    func testLoginShellWrapperShowsTheCommandItRan() {
        // Exactly the shape `LoginShellCLI.runShell` builds.
        XCTAssertEqual(
            ActivityLog.commandLine(
                executable: URL(fileURLWithPath: "/bin/zsh"),
                arguments: ["-l", "-i", "-c", "gh pr list --json number"]),
            "gh pr list --json number")
    }

    func testOtherCommandsShowExecutableNameAndArguments() {
        XCTAssertEqual(
            ActivityLog.commandLine(
                executable: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["worktree", "add", "../wt"]),
            "git worktree add ../wt")
    }

    func testAnArgumentWithWhitespaceIsQuoted() {
        // Otherwise `git diff -- my file.txt` reads as two paths.
        XCTAssertEqual(
            ActivityLog.commandLine(
                executable: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["diff", "--", "my file.txt"]),
            "git diff -- 'my file.txt'")
    }

    func testAStrayDashCIsNotMistakenForTheLoginShellWrapper() {
        // Only the exact `-l -i -c <cmd>` wrapper is unwrapped, so a git invocation that happens to
        // end in `-c <value>` still renders in full.
        XCTAssertEqual(
            ActivityLog.commandLine(
                executable: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["log", "-n", "-c", "1"]),
            "git log -n -c 1")
    }

    // MARK: - Redaction

    func testCredentialInARemoteURLIsRedacted() {
        // `GitHubRemoteURL.repoURL` runs `git remote get-url origin`, which prints the remote verbatim.
        // Both userinfo shapes have to go: `git clone https://<token>@host/…` — the form GitHub's own
        // docs use — puts the PAT in the *user* position, with no colon to key off.
        XCTAssertEqual(
            ActivityLog.redacting("https://adi:ghp_abc123XYZ@github.com/adi/steward.git\n"),
            "https://***@github.com/adi/steward.git\n")
        XCTAssertEqual(
            ActivityLog.redacting("https://ghp_16CabcSECRET@github.com/adi/steward.git\n"),
            "https://***@github.com/adi/steward.git\n")
        XCTAssertEqual(
            ActivityLog.redacting("https://:ghp_emptyuser@github.com/adi/steward.git"),
            "https://***@github.com/adi/steward.git")
    }

    func testAURLGluedToAPrecedingDigitIsStillRedacted() {
        // The linearity boundary means a match may only begin where a run of scheme-class characters
        // does. If the scheme group required a leading letter, a digit-initial run would have no legal
        // start position and the whole URL would leak.
        XCTAssertEqual(
            ActivityLog.redacting("1https://adi:ghp_tok@github.com/a/b.git"),
            "1https://***@github.com/a/b.git")
    }

    func testRedactionKeepsURLsWithoutUserinfoIntact() {
        for url in [
            "https://github.com/adi/steward.git",
            // scp-style: no `://`, and no userinfo to carry a secret.
            "git@github.com:adi/steward.git",
        ] {
            XCTAssertEqual(ActivityLog.redacting(url), url)
        }
    }

    func testRedactionStripsEvenAHarmlessSSHUsername() {
        // `ssh://git@host` carries no secret, but a username can't be told from a token by looking, so
        // the userinfo goes wholesale rather than by a guess at which shapes are safe.
        XCTAssertEqual(
            ActivityLog.redacting("ssh://git@github.com/adi/steward.git"),
            "ssh://***@github.com/adi/steward.git")
    }

    func testAPasswordContainingAnAtSignIsFullyRedacted() {
        // git delimits on the *last* `@` before the host, so this is a URL it accepts. A pattern that
        // stopped at the first `@` would leave the rest of the secret on screen.
        let redacted = ActivityLog.redacting("https://adi:p@ssw0rd_SECRET@github.com/a/b.git")
        XCTAssertEqual(redacted, "https://***@github.com/a/b.git")
        XCTAssertFalse(redacted.contains("SECRET"))
    }

    func testRedactionDoesNotSwallowProseAroundAURL() {
        // The userinfo class stops at whitespace, so an ordinary diff line keeps both its URL and the
        // unrelated address after it.
        let line = "+ // docs at https://example.com and mail ops@example.com"
        XCTAssertEqual(ActivityLog.redacting(line), line)
    }

    func testLargeOutputIsRedactedWithoutScanningAllOfIt() async throws {
        // `redacting`'s scheme prefix restarts inside every run of URL-ish characters, so its cost is
        // quadratic in run length. Scanning a whole megabyte-scale diff took seconds — on the path
        // `ProcessRunner.run` returns through, so the diff pane hung for all of it. This pins the
        // window bound: 1 MB of unbroken base64-ish text with a `://` in it, so neither the fast path
        // nor a short input hides a regression.
        let blob = String(repeating: "aGVsbG9Xb3JsZDEyMzQ1Njc4OTBhYmNkZWZnaGlqa2xtbm9w", count: 21_000)
        // Timed from *before* the call: `ActivityLog.record` redacts synchronously and only then hands
        // off to the main actor, so a clock started after it returns measures the actor hop and nothing
        // else — it would pass just as happily against the quadratic pattern.
        let started = Date()
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["diff"],
                directory: root),
            outcome: .completed(status: 0, stdout: Data("https://x@h/\(blob)".utf8), stderr: Data()),
            startedAt: Date())

        // Bounded explicitly rather than leaning on `waitForEntries`' poll budget, which has too little
        // margin to be reliable and couldn't catch a 2× regression. The linear pattern does this in
        // ~1ms, so 100ms is generous; the quadratic one took hundreds of ms on a payload this shape,
        // and seconds before the window bound.
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.1)

        let entries = await waitForEntries(count: 1)

        let output = try XCTUnwrap(entries.first).output
        XCTAssertTrue(output.hasPrefix("https://***@h/"))
        XCTAssertTrue(output.hasSuffix(" bytes)"))
    }

    func testRedactionShrinkageCannotPullUnscannedBytesIntoView() async throws {
        // Every redaction shortens the window, sliding later bytes forward. Enough of them and material
        // from *past* the scanned window — whose `@` the window cut severed, so it was never matched —
        // lands under the display cut. The cut has to give back what redaction removed.
        // Each noise line loses ~65 bytes to redaction; 33 of them shrink the window by more than the
        // ~2 KB needed to drag the tail below the display cut.
        let secret = "adi:ghp_" + String(repeating: "S", count: 60)
        let noise = String(
            repeating: "fatal: could not read from https://\(secret)@github.com/a/b.git\n", count: 33)
        let tail = "https://adi:ghp_BEYOND_THE_WINDOW@github.com/a/b.git"
        // Leave the tail *straddling the window's far edge* with its `@` outside, so it is never
        // matched — the whole point. 20 bytes of it sit inside; its `@` is at offset 33.
        let filler = String(
            repeating: "y",
            count: ActivityLog.maxOutputBytes + ActivityLog.redactionSlack - noise.utf8.count - 20)
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["pull"],
                directory: root),
            outcome: .completed(
                status: 1, stdout: Data("\(noise)\(filler)\(tail)".utf8), stderr: Data()),
            startedAt: Date())

        let entries = await waitForEntries(count: 1)
        let output = try XCTUnwrap(entries.first).output
        // After a correct pass every URL reads `https://***@…`, so any surviving `https://<user>:` is a
        // credential that reached the screen — including the truncated `https://adi:ghp_BEYO` the tail
        // leaves behind, which is what shrinkage drags into view.
        XCTAssertFalse(output.contains("https://adi:"))
        XCTAssertFalse(output.contains("ghp_"))
    }

    func testACredentialStraddlingTheTruncationBoundaryIsStillRedacted() async throws {
        // Truncating first would cut the `@` off, leaving the pattern unmatched and the first bytes of
        // the token on screen.
        let padding = String(repeating: "x", count: ActivityLog.maxOutputBytes - 20)
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["pull"],
                directory: root),
            outcome: .completed(
                status: 1,
                stdout: Data("\(padding)https://adi:ghp_STRADDLE@github.com/a/b.git".utf8),
                stderr: Data()),
            startedAt: Date())

        let entries = await waitForEntries(count: 1)
        let output = try XCTUnwrap(entries.first).output
        XCTAssertFalse(output.contains("ghp_"))
        XCTAssertFalse(output.contains("STRADDLE"))
    }

    func testEveryCredentialInTheOutputIsRedacted() {
        let stderr = """
            fatal: could not read from https://adi:ghp_one@github.com/a/b.git
            hint: retry https://adi:ghp_two@github.com/a/b.git
            """
        let redacted = ActivityLog.redacting(stderr)
        XCTAssertFalse(redacted.contains("ghp_one"))
        XCTAssertFalse(redacted.contains("ghp_two"))
        XCTAssertEqual(redacted.components(separatedBy: "https://***@").count - 1, 2)
    }

    func testCapturedOutputAndCommandAreBothRedacted() async throws {
        ActivityLog.record(
            configuration: ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/usr/bin/git"),
                arguments: ["remote", "set-url", "origin", "https://adi:ghp_arg@github.com/a/b.git"],
                directory: root),
            outcome: .completed(
                status: 0,
                stdout: Data("https://adi:ghp_out@github.com/a/b.git\n".utf8),
                stderr: Data()),
            startedAt: Date())

        let entries = await waitForEntries(count: 1)
        let entry = try XCTUnwrap(entries.first)
        XCTAssertFalse(entry.output.contains("ghp_out"))
        XCTAssertFalse(entry.command.contains("ghp_arg"))
        XCTAssertTrue(entry.command.hasSuffix("https://***@github.com/a/b.git"))
    }

    // MARK: - The ProcessRunner hook

    func testProcessRunnerRecordsARealLaunch() async throws {
        // The only line that makes the feature exist: without it every other test here still passes.
        _ = await ProcessRunner.run(ProcessRunner.Configuration(
            executableURL: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "printf hello"],
            directory: root))

        let entries = await waitForEntries(count: 1)
        let entry = try XCTUnwrap(entries.first)
        XCTAssertEqual(entry.command, "sh -c 'printf hello'")
        XCTAssertEqual(entry.outcome, .exited(0))
        XCTAssertEqual(entry.output, "hello")
    }

    func testACancelledLaunchIsNotRecorded() async {
        // A signalled git returns as a completed non-zero status, which would show as a red failure —
        // and superseding a `git status` on every FSEvents batch is routine, not a failure.
        let task = Task {
            _ = await ProcessRunner.run(ProcessRunner.Configuration(
                executableURL: URL(fileURLWithPath: "/bin/sleep"),
                arguments: ["5"],
                directory: root))
        }
        try? await Task.sleep(for: .milliseconds(100))
        task.cancel()
        await task.value

        try? await Task.sleep(for: .milliseconds(200))
        XCTAssertTrue(sharedEntries(in: root).isEmpty)
    }

    // MARK: - Helpers

    /// Wait for `record`'s unawaited main-actor hop into the singleton to land. `root` is unique to
    /// this test, so nothing another test class records can be mistaken for it.
    private func waitForEntries(count: Int) async -> [ActivityEntry] {
        for _ in 0..<100 {
            let entries = sharedEntries(in: root)
            if entries.count >= count { return entries }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("timed out waiting for \(count) activity entries")
        return []
    }
}
