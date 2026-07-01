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
