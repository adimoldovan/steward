import Foundation

/// Stages a prompt into a freshly created worktree (f-104). The prompt is delivered two ways: it's
/// pre-typed into the Claude pane by the terminal input seed (the primary path), and — here — written
/// to a file in the worktree so it's durably available to the user and the agent, and as a fallback if
/// the input seed mistimes. The staged file is added to the worktree's *private* git exclude so it
/// never shows up as an untracked change or gets committed into the branch.
///
/// The file/exclude work is best-effort: a failure is non-fatal (the input seed is the main delivery),
/// so errors are swallowed rather than surfaced.
enum WorktreePromptStaging {
    /// The file the prompt is written to in the worktree root.
    static let fileName = "PROMPT.md"

    /// Write `contents` to `<worktree>/PROMPT.md` (unless a file already sits there) and exclude it via
    /// the worktree's private `info/exclude`. `repoURL` is the top-level repo; `worktreeName` is the
    /// worktree's git id (its leaf folder name), locating `<repo>/.git/worktrees/<name>/info/exclude`.
    static func stage(_ contents: String, in worktreeURL: URL, repoURL: URL, worktreeName: String) {
        let promptFile = worktreeURL.appendingPathComponent(fileName)
        // Don't clobber an existing file (a repo that already tracks a PROMPT.md): only write when absent.
        if !FileManager.default.fileExists(atPath: promptFile.path) {
            try? contents.write(to: promptFile, atomically: true, encoding: .utf8)
        }
        excludeFromWorktree(fileName, repoURL: repoURL, worktreeName: worktreeName)
    }

    /// Append `pattern` to the worktree's private exclude file
    /// (`<repo>/.git/worktrees/<name>/info/exclude`) if not already present, creating the `info`
    /// directory as needed. Per-worktree (not the shared `.git/info/exclude`) so it only affects this
    /// worktree. Best-effort.
    private static func excludeFromWorktree(_ pattern: String, repoURL: URL, worktreeName: String) {
        let infoDir = repoURL
            .appendingPathComponent(".git", isDirectory: true)
            .appendingPathComponent("worktrees", isDirectory: true)
            .appendingPathComponent(worktreeName, isDirectory: true)
            .appendingPathComponent("info", isDirectory: true)
        let excludeFile = infoDir.appendingPathComponent("exclude")
        let existing = (try? String(contentsOf: excludeFile, encoding: .utf8)) ?? ""
        guard let updated = excludeContents(existing: existing, adding: pattern) else { return }
        try? FileManager.default.createDirectory(at: infoDir, withIntermediateDirectories: true)
        try? updated.write(to: excludeFile, atomically: true, encoding: .utf8)
    }

    /// The new contents of an exclude file after adding `pattern`, or nil when `pattern` is already an
    /// exact line (so no rewrite is needed). Ensures the appended pattern ends with a newline and
    /// doesn't run onto a non-newline-terminated last line. Pure so it's unit-testable.
    static func excludeContents(existing: String, adding pattern: String) -> String? {
        let lines = existing.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if lines.contains(pattern) { return nil }
        var out = existing
        if !out.isEmpty && !out.hasSuffix("\n") { out += "\n" }
        out += pattern + "\n"
        return out
    }
}
