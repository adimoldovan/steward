import XCTest
@testable import Steward

/// Unit tests for `ClaudeSessionStore` (#83): path encoding, session detection against a temp
/// store, and the `claude` → `claude --continue` command resolution rules. All filesystem work
/// happens under a per-test temp `projectsRoot`, so nothing touches the real `~/.claude`.
final class ClaudeSessionStoreTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("steward-claude-store-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
        root = nil
    }

    /// Create the encoded store directory for `path` under the temp root, optionally seeding a
    /// file inside it. Returns the encoded directory URL.
    @discardableResult
    private func makeStoreDir(for path: String, seeding file: String? = nil) throws -> URL {
        let dir = root.appendingPathComponent(ClaudeSessionStore.encode(path: path), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let file {
            try "{}".write(to: dir.appendingPathComponent(file), atomically: true, encoding: .utf8)
        }
        return dir
    }

    // MARK: - encode

    /// `encode` matches Claude Code's real directory names: `/` and `.` become `-`, runs are
    /// not collapsed (so `/.` → `--`), and case is preserved.
    func testEncodeMatchesKnownRealCases() {
        XCTAssertEqual(ClaudeSessionStore.encode(path: "/Users/adi/.claude"), "-Users-adi--claude")
        XCTAssertEqual(
            ClaudeSessionStore.encode(path: "/Users/adi/code/ghcom/adimoldovan/steward"),
            "-Users-adi-code-ghcom-adimoldovan-steward")
    }

    /// `encode` follows Claude's full `[^A-Za-z0-9] → -` rule, so spaces, underscores, and other
    /// punctuation also map to `-` (each character independently, no collapsing). The old
    /// two-character map missed these and never resumed such paths.
    func testEncodeReplacesAllNonAlphanumerics() {
        XCTAssertEqual(
            ClaudeSessionStore.encode(path: "/Users/adi/Library/Application Support/foo"),
            "-Users-adi-Library-Application-Support-foo")
        XCTAssertEqual(
            ClaudeSessionStore.encode(path: "/tmp/my_project (v2)"),
            "-tmp-my-project--v2-")
        XCTAssertEqual(ClaudeSessionStore.encode(path: "/a1/B2/c3"), "-a1-B2-c3")
    }

    // MARK: - hasStoredSession

    /// No store directory at all → no session.
    func testHasStoredSessionFalseWhenDirMissing() {
        XCTAssertFalse(ClaudeSessionStore.hasStoredSession(
            forWorkspacePath: "/some/never/opened", projectsRoot: root.path))
    }

    /// The store directory exists but holds no `.jsonl` transcript → no resumable session.
    func testHasStoredSessionFalseWhenDirHasNoJSONL() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "notes.txt")

        XCTAssertFalse(ClaudeSessionStore.hasStoredSession(
            forWorkspacePath: path, projectsRoot: root.path))
    }

    /// A `.jsonl` transcript in the store directory → a resumable session exists.
    func testHasStoredSessionTrueWhenJSONLPresent() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "abc123.jsonl")

        XCTAssertTrue(ClaudeSessionStore.hasStoredSession(
            forWorkspacePath: path, projectsRoot: root.path))
    }

    // MARK: - resolveClaudeCommand

    /// No stored session → the base command is returned unchanged.
    func testResolveLeavesCommandWhenNoSession() {
        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "claude", path: "/Users/test/project", projectsRoot: root.path),
            "claude")
    }

    /// A stored session + plain `claude` → `--continue` is appended.
    func testResolveAppendsContinueForPlainClaude() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "s.jsonl")

        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(base: "claude", path: path, projectsRoot: root.path),
            "claude --continue")
    }

    /// A stored session + `claude` carrying unrelated flags → `--continue` is appended at the end.
    func testResolveAppendsContinueForClaudeWithFlags() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "s.jsonl")

        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "claude --model opus", path: path, projectsRoot: root.path),
            "claude --model opus --continue")
    }

    /// A command already carrying a resume/continue flag is left alone, even with a stored
    /// session — we must never double up on `--continue`/`-c`/`--resume`/`-r`.
    func testResolveLeavesCommandAlreadyResuming() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "s.jsonl")

        for base in ["claude --continue", "claude -c", "claude --resume", "claude -r"] {
            XCTAssertEqual(
                ClaudeSessionStore.resolveClaudeCommand(base: base, path: path, projectsRoot: root.path),
                base, "expected \(base) to be left unchanged")
        }
    }

    /// A space (f-189) whose pinned `liveSessionID` already has a transcript resumes that EXACT session
    /// (`--resume <id>`) — not the most-recent-in-cwd `--continue` — and exports `STEWARD_SPACE_ID` +
    /// `--settings` so the recording hook attributes it. Proven against a *newer* sibling session that
    /// `--continue` would otherwise grab.
    func testResolveSpaceResumesByIDWhenPresent() throws {
        let path = "/Users/test/project"
        let sid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        try makeStoreDir(for: path, seeding: "\(sid).jsonl")
        try makeStoreDir(for: path, seeding: "99999999-0000-1111-2222-333333333333.jsonl")

        let space = ClaudeSessionStore.SpaceLaunch(
            spaceID: "wt1", liveSessionID: sid, settingsPath: "/cfg/hook.json")
        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "claude", path: path, space: space, projectsRoot: root.path),
            "STEWARD_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --resume '\(sid)'")
    }

    /// A space whose pinned id has no transcript yet STARTS that exact session (`--session-id <id>`),
    /// even though other sessions exist in the shared dir — Claude errors if `--session-id` names an
    /// already-used id, so this branch must only fire when `<id>.jsonl` is absent.
    func testResolveSpaceCreatesByIDWhenAbsent() throws {
        let path = "/Users/test/project"
        let sid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        try makeStoreDir(for: path, seeding: "99999999-0000-1111-2222-333333333333.jsonl")

        let space = ClaudeSessionStore.SpaceLaunch(
            spaceID: "wt1", liveSessionID: sid, settingsPath: "/cfg/hook.json")
        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "claude", path: path, space: space, projectsRoot: root.path),
            "STEWARD_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --session-id '\(sid)'")
    }

    /// A space with no known id yet (first ever launch) starts a brand-new `--session-id <fresh>`; the
    /// recording hook will capture whatever id results. Never `--continue`.
    func testResolveSpaceStartsFreshWhenNoLiveID() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "s.jsonl")

        let space = ClaudeSessionStore.SpaceLaunch(
            spaceID: "wt1", liveSessionID: nil, settingsPath: "/cfg/hook.json")
        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "claude", path: path, space: space, freshSessionID: "fresh-uuid",
                projectsRoot: root.path),
            "STEWARD_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --session-id 'fresh-uuid'")
    }

    /// A space whose hook couldn't be installed (`settingsPath` nil) still launches pinned — resume by
    /// id + `STEWARD_SPACE_ID` — just without `--settings`, so it degrades to pinning-without-live-tracking
    /// rather than passing a missing settings file that Claude would reject.
    func testResolveSpaceWithoutSettingsOmitsFlag() throws {
        let path = "/Users/test/project"
        let sid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        try makeStoreDir(for: path, seeding: "\(sid).jsonl")

        let space = ClaudeSessionStore.SpaceLaunch(
            spaceID: "wt1", liveSessionID: sid, settingsPath: nil)
        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "claude", path: path, space: space, projectsRoot: root.path),
            "STEWARD_SPACE_ID='wt1' claude --resume '\(sid)'")
    }

    /// A custom (non-`claude`) wrapper or a command already carrying a session flag is left verbatim even
    /// for a space — Steward must never stack a second session flag onto a user's own command.
    func testResolveSpaceLeavesWrapperAndPinnedCommands() throws {
        let path = "/Users/test/project"
        let space = ClaudeSessionStore.SpaceLaunch(
            spaceID: "wt1", liveSessionID: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
            settingsPath: "/cfg/hook.json")
        for base in ["my-claude-wrapper", "claude --session-id 11111111-1111-1111-1111-111111111111"] {
            XCTAssertEqual(
                ClaudeSessionStore.resolveClaudeCommand(
                    base: base, path: path, space: space, projectsRoot: root.path),
                base, "expected \(base) to be left unchanged")
        }
    }

    /// `mostRecentSessionID` returns the newest transcript's id (what `--continue` would resume), used to
    /// adopt a parent's current conversation when it gains a plain worktree; nil when the dir has none.
    func testMostRecentSessionIDPicksNewestTranscript() throws {
        let path = "/Users/test/project"
        let older = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        let newer = "99999999-0000-1111-2222-333333333333"
        let dir = try makeStoreDir(for: path, seeding: "\(older).jsonl")
        let newerFile = dir.appendingPathComponent("\(newer).jsonl")
        try "{}".write(to: newerFile, atomically: true, encoding: .utf8)
        // Force `newer` to be strictly newer than `older` regardless of write ordering.
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSince1970: 2_000_000)], ofItemAtPath: newerFile.path)
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSince1970: 1_000_000)],
            ofItemAtPath: dir.appendingPathComponent("\(older).jsonl").path)

        XCTAssertEqual(
            ClaudeSessionStore.mostRecentSessionID(forWorkspacePath: path, projectsRoot: root.path), newer)
    }

    /// `mostRecentSessionID` is nil when the store dir is missing or holds no UUID-named transcript.
    func testMostRecentSessionIDNilWhenNoTranscript() throws {
        let path = "/Users/test/project"
        XCTAssertNil(
            ClaudeSessionStore.mostRecentSessionID(forWorkspacePath: path, projectsRoot: root.path))
        try makeStoreDir(for: path, seeding: "not-a-uuid.jsonl")
        XCTAssertNil(
            ClaudeSessionStore.mostRecentSessionID(forWorkspacePath: path, projectsRoot: root.path),
            "a non-UUID .jsonl isn't a Claude session id")
    }

    /// A non-`claude` wrapper is never touched, even with a stored session — the first token
    /// must be exactly `claude`.
    func testResolveLeavesNonClaudeWrapper() throws {
        let path = "/Users/test/project"
        try makeStoreDir(for: path, seeding: "s.jsonl")

        XCTAssertEqual(
            ClaudeSessionStore.resolveClaudeCommand(
                base: "my-claude-wrapper", path: path, projectsRoot: root.path),
            "my-claude-wrapper")
    }
}
