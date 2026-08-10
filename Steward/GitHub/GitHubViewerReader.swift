import Foundation

/// Resolves the authenticated GitHub user's login for a repo (f-198), so the worktree CI poll can tell
/// *my* approving review apart from anyone else's when lighting the "approved" glyph. One
/// `gh api user` per gh host, cached by `WorktreeCIStatusDetector` — the login rarely changes, so it's
/// read once and reused across every open-PR poll.
///
/// Run in the worktree's own directory with its `resolvedGhCommand` (e.g. `ghe` for enterprise) so the
/// login comes from the same host `gh` already resolves the PR against — an enterprise host reports a
/// different login than github.com. Mirrors `WorktreeCIStatusReader`'s shape (raw-stdout parse, then a
/// brace-slice fallback for a login-interactive shell's rc chatter) so the pure decode stays unit-testable.
enum GitHubViewerReader {
    /// View the authenticated user. `gh api user` returns the user object whose `login` we want; a plain
    /// `JSONDecoder` maps the `login` key. `gh` is the per-workspace `resolvedGhCommand`.
    static func viewCommand(gh: String) -> String {
        "\(gh) api user"
    }

    /// Read the authenticated login in `repoRoot`, or nil when the read fails (not a GitHub repo, `gh`
    /// missing/unauthenticated, timeout, unparseable output) — the caller then treats every PR as
    /// not-approved-by-me rather than showing a wrong glyph. Runs `gh` off the main thread.
    static func read(repoRoot: URL, gh: String, remote: String?) async -> String? {
        switch await LoginShellCLI.run(
            viewCommand(gh: gh), workingDirectory: repoRoot, remote: remote
        ) {
        case .launchFailed, .timedOut:
            return nil
        case .completed(let status, let stdout, _):
            guard status == 0 else { return nil }
            // Raw stdout first (the clean case), then a brace-slice fallback for a login-interactive shell
            // that prepends rc-file chatter on stdout (see `LoginShellCLI.jsonObjectSlice`) — `gh api user`
            // emits a JSON object.
            return parse(stdout) ?? parse(LoginShellCLI.jsonObjectSlice(of: stdout))
        }
    }

    /// Decode `gh api user`'s JSON object into its `login`, or nil if the bytes weren't the expected JSON
    /// (so `read` can fall back to the brace-slice before giving up) or the login is blank.
    static func parse(_ output: Data) -> String? {
        guard let viewer = try? JSONDecoder().decode(Viewer.self, from: output),
              !viewer.login.isEmpty else { return nil }
        return viewer.login
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> String? {
        parse(Data(output.utf8))
    }

    /// The authenticated user, decoded from `gh api user`. Only `login` is needed; every other field is
    /// ignored. Field name matches `gh`'s JSON key so a plain `JSONDecoder` maps it.
    struct Viewer: Decodable {
        let login: String
    }
}
