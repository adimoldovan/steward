import Foundation

/// Decides whether a workspace's claude pane should resume its previous conversation
/// (`claude --continue`) instead of starting fresh (`claude`), by probing Claude Code's
/// own on-disk session store (#83).
///
/// Claude Code persists every conversation to `~/.claude/projects/<encoded-cwd>/*.jsonl`
/// and reopens the most recent one with `claude --continue`. This helper mirrors that
/// store's layout so Steward can offer `--continue` exactly when Claude itself would
/// succeed — never at a bare prompt where it would hard-error.
///
/// Pure and dependency-injectable (filesystem + string work only, no process spawning),
/// so it's directly unit-testable against a temp `projectsRoot`.
enum ClaudeSessionStore {
    /// Claude Code's default session store: `~/.claude/projects`, tilde-expanded.
    static var defaultProjectsRoot: String {
        ("~/.claude/projects" as NSString).expandingTildeInPath
    }

    /// Encode an absolute workspace path the way Claude Code names its per-project store
    /// directory: replace **every** character that isn't an ASCII letter or digit with `-`,
    /// per character (no collapsing of runs). This is Claude's own rule — a
    /// `[^A-Za-z0-9] → -` substitution — so `/`, `.`, spaces, `_`, etc. all map to `-` while
    /// case is preserved. Verified against the live store: `/Users/adi/.claude` →
    /// `-Users-adi--claude` (the `/.` yields a literal `--`, uncollapsed), and
    /// `/Users/adi/code/ghcom/adimoldovan/steward` → `-Users-adi-code-ghcom-adimoldovan-steward`.
    ///
    /// The earlier two-character map (`/` and `.` only) silently failed to locate sessions for
    /// paths containing spaces, underscores, or other punctuation — common on macOS (e.g.
    /// `~/Library/Application Support/…`) — so detection now matches Claude's full rule.
    static func encode(path: String) -> String {
        String(path.map { $0.isASCII && ($0.isLetter || $0.isNumber) ? $0 : "-" })
    }

    /// True iff Claude Code has a resumable session for `path`: its store directory exists
    /// and holds at least one `*.jsonl` transcript. A missing directory (never opened here)
    /// or an empty one reads as false — the safe, launch-fresh answer.
    static func hasStoredSession(
        forWorkspacePath path: String,
        projectsRoot: String = defaultProjectsRoot
    ) -> Bool {
        let dir = (projectsRoot as NSString).appendingPathComponent(encode(path: path))
        guard let contents = try? FileManager.default.contentsOfDirectory(atPath: dir) else {
            return false
        }
        return contents.contains { $0.hasSuffix(".jsonl") }
    }

    /// True iff Claude Code has a resumable transcript for the *specific* session `sessionID` under
    /// `path` — its `<sessionID>.jsonl` exists in the store dir (f-189). Distinct from
    /// `hasStoredSession(forWorkspacePath:)`, which asks "any session here"; this asks "this exact
    /// session", which is what a pinned workspace needs so `--resume` targets its own conversation and
    /// never a sibling's. Drives the resume-vs-create choice: present → `--resume <id>`, absent →
    /// `--session-id <id>` (Claude errors if `--session-id` names an already-used session).
    static func hasStoredSession(
        forSessionID sessionID: String,
        workspacePath path: String,
        projectsRoot: String = defaultProjectsRoot
    ) -> Bool {
        let dir = (projectsRoot as NSString).appendingPathComponent(encode(path: path))
        let file = (dir as NSString).appendingPathComponent("\(sessionID).jsonl")
        return FileManager.default.fileExists(atPath: file)
    }

    /// The session id of the most recently modified transcript under `path`, or nil when there's none —
    /// i.e. the conversation `claude --continue` would resume there (f-189). Used to *adopt* a non-git
    /// parent's current conversation as its pinned session the moment it gains a plain worktree, so
    /// pinning it (to stop `--continue` grabbing a child's session) doesn't abandon the chat it was
    /// already resuming. Only `*.jsonl` files whose stem is a valid UUID count — Claude names transcripts
    /// by session UUID, and the pinned id must be one `--resume`/`--session-id` accept.
    static func mostRecentSessionID(
        forWorkspacePath path: String,
        projectsRoot: String = defaultProjectsRoot
    ) -> String? {
        let dir = (projectsRoot as NSString).appendingPathComponent(encode(path: path))
        let dirURL = URL(fileURLWithPath: dir, isDirectory: true)
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: dirURL, includingPropertiesForKeys: [.contentModificationDateKey]) else { return nil }
        let newest = entries
            .filter { $0.pathExtension == "jsonl" && UUID(uuidString: $0.deletingPathExtension().lastPathComponent) != nil }
            .max { lhs, rhs in
                let l = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
                let r = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
                return l < r
            }
        return newest?.deletingPathExtension().lastPathComponent
    }

    /// The command the claude pane should launch: `base` with ` --continue` appended when a
    /// stored session exists for `path`, otherwise `base` unchanged.
    ///
    /// The launch inputs for a shared-cwd "space" (f-189): its `spaceID` (a workspace id, exported as
    /// `STEWARD_SPACE_ID` so the SessionStart hook attributes the session), the `liveSessionID` its pane
    /// should resume (nil to start fresh), and the `settingsPath` that registers the recording hook (nil
    /// when the hook couldn't be installed — the launch is still pinned, just without live-id tracking).
    struct SpaceLaunch: Equatable {
        let spaceID: String
        let liveSessionID: String?
        let settingsPath: String?
    }

    /// Resolve the command the claude pane launches with. Only ever augments a *bare* `claude`
    /// invocation: the first token must be exactly `claude` (custom wrappers are left alone) and it must
    /// not already carry a session/resume flag (`--continue`, `-c`, `--resume`, `-r`, `--session-id`), so
    /// a user command already pinning a session is returned verbatim.
    ///
    /// - **`space` nil** (ordinary workspace or git worktree — its own cwd): the classic behaviour —
    ///   `--continue` when a session already exists in this cwd, else bare `claude`.
    /// - **`space` set** (a plain worktree, or the non-git parent sharing its folder, f-189): pin to the
    ///   space's own session so panes sharing a cwd never cross conversations. Resume its `liveSessionID`
    ///   (`--resume <id>`) when that transcript exists, else start pinned to it (`--session-id <id>`); with
    ///   no known id, start `--session-id <freshSessionID>`. Prefix `STEWARD_SPACE_ID=<id>` and append
    ///   `--settings <path>` so the SessionStart hook records the live id back to the sidecar.
    static func resolveClaudeCommand(
        base: String,
        path: String,
        space: SpaceLaunch? = nil,
        freshSessionID: String = UUID().uuidString,
        projectsRoot: String = defaultProjectsRoot
    ) -> String {
        let tokens = base.split(separator: " ", omittingEmptySubsequences: true)
        guard tokens.first == "claude" else { return base }
        let resumeFlags: Set<Substring> = ["--continue", "-c", "--resume", "-r", "--session-id"]
        guard !tokens.contains(where: resumeFlags.contains) else { return base }

        guard let space else {
            guard hasStoredSession(forWorkspacePath: path, projectsRoot: projectsRoot) else { return base }
            return base + " --continue"
        }

        let idFlag: String
        if let live = space.liveSessionID {
            idFlag = hasStoredSession(forSessionID: live, workspacePath: path, projectsRoot: projectsRoot)
                ? "--resume \(singleQuoted(live))"
                : "--session-id \(singleQuoted(live))"
        } else {
            idFlag = "--session-id \(singleQuoted(freshSessionID))"
        }
        let settings = space.settingsPath.map { " --settings \(singleQuoted($0))" } ?? ""
        return "STEWARD_SPACE_ID=\(singleQuoted(space.spaceID)) \(base)\(settings) \(idFlag)"
    }

    /// Single-quote `value` for safe use as one shell word (the space id and settings path are
    /// interpolated into a shell command line), escaping any embedded single quote as `'\''`.
    static func singleQuoted(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
