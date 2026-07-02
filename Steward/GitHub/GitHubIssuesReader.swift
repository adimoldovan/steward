import Foundation

/// The outcome of loading a workspace's GitHub issues (#34): the issues, or a human-readable reason
/// the pane has none to show (not a GitHub repo, `gh` missing/unauthenticated, a network failure).
enum GitHubIssuesResult: Equatable {
    /// The issues `gh` returned, newest first as `gh` orders them. May be empty for a repo with no
    /// open issues — the pane shows a "no issues" state, distinct from `.unavailable`.
    case issues([GitHubIssue])
    /// Issues couldn't be listed; the string is a short explanation for the empty state (e.g. the
    /// repo isn't on GitHub, or `gh` isn't installed). Never the raw multi-line CLI dump.
    case unavailable(String)
}

/// Loads a workspace's GitHub issues by shelling out to the `gh` CLI (#34) via `LoginShellCLI`.
///
/// `--state open` lists only open issues (#75); `--limit` caps the fetch. The process plumbing —
/// running `gh` through a login-interactive shell, cancellation, output draining — lives in
/// `LoginShellCLI`, shared with the pull-requests reader (#76) and the Fizzy cards reader (#95).
enum GitHubIssuesReader {
    /// The `gh` subcommand run to list issues. `--json` makes `gh` emit the machine-readable array
    /// `GitHubIssuesParser` decodes; without it `gh` prints a human table instead.
    static let command =
        "gh issue list --json number,title,state,url,labels --state open --limit 200"

    /// List the issues for the repo `workspaceRoot` belongs to. Runs `gh` off the main thread and
    /// resumes on the caller's actor, so the result can drive UI directly.
    static func read(workspaceRoot: URL) async -> GitHubIssuesResult {
        switch await LoginShellCLI.run(command, workingDirectory: workspaceRoot) {
        case .launchFailed:
            return .unavailable("Couldn't run gh. Is the GitHub CLI installed?")
        case .timedOut:
            return .unavailable("gh didn't respond within \(Int(LoginShellCLI.timeout)) seconds.")
        case .completed(let status, let stdout, let stderr):
            guard status == 0 else {
                return .unavailable(LoginShellCLI.failureMessage(
                    stderr: stderr,
                    fallback: "No GitHub issues available for this workspace."
                ))
            }
            // Try the raw stdout first (the clean, common case), then a bracket-slice fallback for the
            // rare login-interactive shell that prepends rc-file chatter on stdout (see `jsonSlice`).
            guard let issues = GitHubIssuesParser.parse(stdout)
                    ?? GitHubIssuesParser.parse(LoginShellCLI.jsonSlice(of: stdout)) else {
                return .unavailable("Couldn't read the issues gh returned.")
            }
            return .issues(issues)
        }
    }
}
