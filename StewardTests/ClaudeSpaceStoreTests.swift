import XCTest
@testable import Steward

/// Unit tests for `ClaudeSpaceStore` (f-189): the per-space live-session sidecars that isolate Claude
/// conversations for shared-cwd families, and the SessionStart hook installer. All filesystem work
/// happens under a per-test temp `root`, so nothing touches the real `~/.config/steward`.
final class ClaudeSpaceStoreTests: XCTestCase {
    private var root: URL!
    private var store: ClaudeSpaceStore!

    override func setUpWithError() throws {
        root = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-spaces-\(UUID().uuidString)", isDirectory: true)
        store = ClaudeSpaceStore(root: root)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
        root = nil
        store = nil
    }

    // MARK: - Sidecars

    /// A brand-new id isn't a space; seeding registers it and stores the resumable session id.
    func testSeedRegistersSpaceAndStoresID() {
        XCTAssertFalse(store.hasSpace("wt1"))
        XCTAssertNil(store.liveSessionID("wt1"))

        let sid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        store.seedSpace("wt1", sessionID: sid)

        XCTAssertTrue(store.hasSpace("wt1"))
        XCTAssertEqual(store.liveSessionID("wt1"), sid)
    }

    /// `liveSessionID` only returns a valid UUID — a blank or garbage sidecar (hand-edited, or a hook
    /// that wrote nothing) reads as nil so a bad `--session-id`/`--resume` is never launched.
    func testLiveSessionIDValidatesUUID() throws {
        store.seedSpace("wt1", sessionID: "not-a-uuid")
        XCTAssertTrue(store.hasSpace("wt1"))
        XCTAssertNil(store.liveSessionID("wt1"))
    }

    /// `ensureSpace` seeds only when absent — it never clobbers a live id the hook has recorded since.
    func testEnsureSpaceDoesNotClobber() {
        let recorded = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        store.seedSpace("wt1", sessionID: recorded)
        store.ensureSpace("wt1", sessionID: "99999999-0000-1111-2222-333333333333")
        XCTAssertEqual(store.liveSessionID("wt1"), recorded, "ensureSpace must not overwrite")

        // But it does seed a fresh space that has none yet.
        store.ensureSpace("wt2", sessionID: "99999999-0000-1111-2222-333333333333")
        XCTAssertEqual(store.liveSessionID("wt2"), "99999999-0000-1111-2222-333333333333")
    }

    /// `removeSpace` drops the sidecar so the pane reverts to the default path.
    func testRemoveSpace() {
        store.seedSpace("wt1", sessionID: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")
        store.removeSpace("wt1")
        XCTAssertFalse(store.hasSpace("wt1"))
        XCTAssertNil(store.liveSessionID("wt1"))
    }

    // MARK: - launch

    /// `launch` yields nil for an unregistered id (caller uses `--continue`), and a populated
    /// `SpaceLaunch` — id, live id, installed settings path — for a registered one.
    func testLaunchReflectsRegistration() throws {
        XCTAssertNil(store.launch(for: "wt1"))

        let sid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        store.seedSpace("wt1", sessionID: sid)
        let launch = try XCTUnwrap(store.launch(for: "wt1"))
        XCTAssertEqual(launch.spaceID, "wt1")
        XCTAssertEqual(launch.liveSessionID, sid)
        let settingsPath = try XCTUnwrap(launch.settingsPath)
        XCTAssertTrue(FileManager.default.fileExists(atPath: settingsPath))
    }

    // MARK: - Hook installation

    /// `installHook` materializes the fixed settings constant on disk, returns its path, and is
    /// idempotent (same path, file present, unchanged content).
    func testInstallHookWritesSettings() throws {
        let settingsPath = try XCTUnwrap(store.installHook())
        XCTAssertTrue(FileManager.default.fileExists(atPath: settingsPath))

        let onDisk = try String(contentsOfFile: settingsPath, encoding: .utf8)
        XCTAssertEqual(onDisk, ClaudeSpaceStore.hookSettings, "on-disk content is the fixed constant")

        // Idempotent — same path on a second call, no separate script file is written.
        XCTAssertEqual(store.installHook(), settingsPath)
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: root.appendingPathComponent("record-session.sh").path),
            "the inline hook needs no script file")
    }

    /// The settings constant is a path-free inline hook: it registers a SessionStart command that keys the
    /// sidecar by `$STEWARD_SPACE_ID` under `$HOME` and extracts the `session_id`.
    func testHookSettingsShape() {
        let settings = ClaudeSpaceStore.hookSettings
        XCTAssertTrue(settings.contains("SessionStart"))
        XCTAssertTrue(settings.contains("$STEWARD_SPACE_ID"))
        XCTAssertTrue(settings.contains("$HOME/.config/steward/claude-sessions/$STEWARD_SPACE_ID"))
        XCTAssertTrue(settings.contains("session_id"))
        XCTAssertTrue(settings.contains("live-session"))
    }

    // MARK: - Hook pipeline (executed end-to-end)

    /// Pull the inline shell command out of the settings JSON exactly as Claude would (the JSON decoder
    /// un-escapes `\"` → `"`), so the test drives the *real* `tr | grep | grep -oE | head` pipeline rather
    /// than string-matching the constant.
    private func hookCommand() throws -> String {
        let data = try XCTUnwrap(ClaudeSpaceStore.hookSettings.data(using: .utf8))
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let hooks = json?["hooks"] as? [String: Any]
        let sessionStart = hooks?["SessionStart"] as? [[String: Any]]
        let inner = sessionStart?.first?["hooks"] as? [[String: Any]]
        return try XCTUnwrap(inner?.first?["command"] as? String)
    }

    /// Run the hook command through `/bin/sh -c` with `$HOME` pointed at the test root and the given
    /// `$STEWARD_SPACE_ID` (nil to leave it unset), feeding `payload` on stdin. Returns the sidecar
    /// contents the hook wrote for `wt1`, or nil if it wrote nothing.
    @discardableResult
    private func runHook(payload: String, spaceID: String?) throws -> String? {
        let home = root.appendingPathComponent("home-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)

        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", try hookCommand()]
        var env = ["HOME": home.path, "PATH": "/usr/bin:/bin"]
        if let spaceID { env["STEWARD_SPACE_ID"] = spaceID }
        process.environment = env

        let stdin = Pipe()
        process.standardInput = stdin
        try process.run()
        stdin.fileHandleForWriting.write(Data(payload.utf8))
        try stdin.fileHandleForWriting.close()
        process.waitUntilExit()

        let sidecar = home
            .appendingPathComponent(".config/steward/claude-sessions/wt1/live-session", isDirectory: false)
        return try? String(contentsOf: sidecar, encoding: .utf8)
    }

    /// The pipeline extracts the `session_id` UUID from a realistic SessionStart payload and writes it to
    /// the space's sidecar.
    func testHookExtractsSessionID() throws {
        let sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        let payload = #"{"session_id":"\#(sid)","source":"startup"}"#
        XCTAssertEqual(try runHook(payload: payload, spaceID: "wt1"), sid)
    }

    /// The non-obvious case: `transcript_path` (whose filename is a *different* UUID) precedes
    /// `session_id`. The `tr ',{}'`-split + line-scoped `grep session_id` must extract the session id, not
    /// the transcript filename's UUID — a regression here would silently pin the wrong conversation.
    func testHookIgnoresTranscriptPathUUID() throws {
        let sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        let other = "99999999-0000-1111-2222-333333333333"
        let payload = #"{"transcript_path":"/x/projects/p/\#(other).jsonl","session_id":"\#(sid)"}"#
        XCTAssertEqual(try runHook(payload: payload, spaceID: "wt1"), sid)
    }

    /// No-ops when `STEWARD_SPACE_ID` is unset (e.g. `claude` run by hand in the free shell pane) — no
    /// sidecar is written for anyone.
    func testHookNoOpsWithoutSpaceID() throws {
        let payload = #"{"session_id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}"#
        XCTAssertNil(try runHook(payload: payload, spaceID: nil))
    }

    /// A payload carrying no `session_id` writes nothing, so a prior pinned id is never clobbered with an
    /// empty value.
    func testHookWritesNothingWithoutSessionID() throws {
        let payload = #"{"source":"startup","cwd":"/x"}"#
        XCTAssertNil(try runHook(payload: payload, spaceID: "wt1"))
    }
}
