import Foundation

/// Loads a workspace's GitHub issues by shelling out to the `gh` CLI (#34) via `LoginShellCLI`.
///
/// `--state open` lists only open issues (#75); `--limit` caps the fetch. The process plumbing —
/// running `gh` through a login-interactive shell, cancellation, output draining — lives in
/// `LoginShellCLI`, shared with the pull-requests reader (#76) and the Fizzy cards reader (#95).
enum GitHubIssuesReader {
    /// The subcommand run to list issues, built on `gh` (the per-workspace `resolvedGhCommand`, e.g.
    /// `ghe` for an enterprise instance). `--json` makes it emit the machine-readable array
    /// `GitHubIssuesParser` decodes; without it it prints a human table instead. Pure, so it's
    /// unit-testable without shelling out.
    static func command(gh: String) -> String {
        "\(gh) issue list --json number,title,state,url,labels --state open --limit 200"
    }

    /// List the issues for the repo `workspaceRoot` belongs to, mapped to the source-agnostic `Issue`
    /// (#96). `gh` is the workspace's `resolvedGhCommand`, and `remote` its remote prefix — non-nil for
    /// a remote workspace, whose `gh` runs inside the VM with the VM's own GitHub account (f-243). Runs
    /// off the main thread and resumes on the caller's actor, so the result can drive UI directly.
    static func read(workspaceRoot: URL, gh: String, remote: String?) async -> IssuesResult {
        switch await LoginShellCLI.run(
            command(gh: gh), workingDirectory: workspaceRoot, remote: remote
        ) {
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
            return .issues(issues.map { $0.toIssue() })
        }
    }
}
