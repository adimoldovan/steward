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

    /// The command the claude pane should launch: `base` with ` --continue` appended when a
    /// stored session exists for `path`, otherwise `base` unchanged.
    ///
    /// `--continue` is only ever appended to a *bare* `claude` invocation: the first token
    /// must be exactly `claude` (so custom wrappers like `/usr/local/bin/claude-wrapper` are
    /// left alone) and it must not already carry a resume/continue flag (`--continue`, `-c`,
    /// `--resume`, `-r`). So `claude --model opus` → `claude --model opus --continue`, while
    /// `claude --resume` and a non-`claude` wrapper are returned verbatim.
    static func resolveClaudeCommand(
        base: String,
        path: String,
        projectsRoot: String = defaultProjectsRoot
    ) -> String {
        let tokens = base.split(separator: " ", omittingEmptySubsequences: true)
        guard tokens.first == "claude" else { return base }
        let resumeFlags: Set<Substring> = ["--continue", "-c", "--resume", "-r"]
        guard !tokens.contains(where: resumeFlags.contains) else { return base }
        guard hasStoredSession(forWorkspacePath: path, projectsRoot: projectsRoot) else {
            return base
        }
        return base + " --continue"
    }
}
