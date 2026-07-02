import Foundation

/// The outcome of loading the workspace repo's pull requests (#76): the PRs, or a human-readable
/// reason the pane has none to show (not a GitHub repo, `gh` missing/unauthenticated, a failure).
enum GitHubPullRequestsResult: Equatable {
    /// The PRs to show, newest-updated first. May be empty when I'm not involved in any open PR on
    /// this repo — the pane shows a "no pull requests" state, distinct from `.unavailable`.
    case pullRequests([GitHubPullRequest])
    /// PRs couldn't be listed; the string is a short explanation for the empty state (e.g. the repo
    /// isn't on GitHub, or `gh` isn't installed). Never the raw multi-line CLI dump.
    case unavailable(String)
}

/// Loads the workspace repo's pull requests I'm involved in by shelling out to `gh` (#76) via
/// `LoginShellCLI`, the shared runner used by the issues reader.
///
/// The issue's four categories — created by me, assigned to me, mentioned, asked to review — map onto
/// two `gh pr list` searches scoped to the workspace's own repo (`gh` auto-detects it from the git
/// remote in the working directory):
/// - `involves:@me` covers author, assignee, mentions, and commenter (the first three categories);
/// - `review-requested:@me` covers "asked to review", which `involves` does *not* include.
///
/// A PR can match both, so the results are unioned and deduped by URL (see `merge`). The
/// review-requested query is best-effort: if only *it* fails, the involved list is still shown (just
/// without review badges) rather than blanking the whole pane.
enum GitHubPullRequestsReader {
    /// The `gh` fields both searches request. `--json` makes `gh` emit the machine-readable array
    /// `GitHubPullRequestsParser` decodes; without it `gh` prints a human table instead.
    static let jsonFields = "number,title,url,author,isDraft,updatedAt"

    /// PRs on this repo I'm involved in: author, assignee, mentioned, or commenter.
    static let involvedCommand =
        "gh pr list --state open --search \"involves:@me\" --json \(jsonFields) --limit 100"

    /// PRs on this repo I've been asked to review — the category `involves:@me` misses.
    static let reviewRequestedCommand =
        "gh pr list --state open --search \"review-requested:@me\" --json \(jsonFields) --limit 100"

    /// One search's outcome: its PRs, or a one-line reason for the empty state. (A plain enum rather
    /// than `Result`, whose `Failure` must be an `Error` — here the failure is just a message.)
    private enum Fetch {
        case success([GitHubPullRequest])
        case failure(String)
    }

    /// List the PRs for the repo `workspaceRoot` belongs to. Runs `gh` off the main thread and
    /// resumes on the caller's actor, so the result can drive UI directly.
    static func read(workspaceRoot: URL) async -> GitHubPullRequestsResult {
        // Run both searches concurrently: they're independent, so a stuck call can't serialize two
        // 30s timeouts, and the happy path pays one round-trip's latency rather than two. On the
        // early return below, structured concurrency cancels the still-running review fetch.
        async let involvedFetch = fetch(involvedCommand, workspaceRoot: workspaceRoot)
        async let reviewFetch = fetch(reviewRequestedCommand, workspaceRoot: workspaceRoot)

        // The involved query is the primary one: its failure (no repo, no gh, not authenticated) is
        // what the empty state should explain.
        let involvedPRs: [GitHubPullRequest]
        switch await involvedFetch {
        case .success(let prs): involvedPRs = prs
        case .failure(let message): return .unavailable(message)
        }

        // Best-effort: a failure here (rate limit, transient error) drops review badges but still
        // shows the involved PRs rather than blanking the pane.
        let reviewPRs: [GitHubPullRequest]
        if case .success(let prs) = await reviewFetch {
            reviewPRs = prs
        } else {
            reviewPRs = []
        }

        return .pullRequests(merge(involved: involvedPRs, reviewRequested: reviewPRs))
    }

    /// Union the two query results, deduped by URL, tag each PR whether I've been asked to review it,
    /// and order newest-updated first. Pure (no `gh`, no view) so it's unit-testable directly.
    ///
    /// A review-requested PR that I'm *not* otherwise involved in still belongs in the list, so both
    /// inputs contribute rows; the dedup keeps a PR appearing in both from showing twice.
    static func merge(
        involved: [GitHubPullRequest],
        reviewRequested: [GitHubPullRequest]
    ) -> [GitHubPullRequest] {
        let reviewURLs = Set(reviewRequested.map(\.url))
        var byURL: [URL: GitHubPullRequest] = [:]
        for var pr in involved + reviewRequested {
            guard byURL[pr.url] == nil else { continue }
            pr.reviewRequested = reviewURLs.contains(pr.url)
            byURL[pr.url] = pr
        }
        // Same-format ISO-8601 Zulu timestamps compare chronologically as strings, so a descending
        // sort puts the most recently updated PR first. `number` breaks ties (timestamps are only
        // second-resolution) so the order stays stable across refreshes — dictionary iteration order
        // isn't defined and `sorted` isn't guaranteed stable, so an equal-`updatedAt` pair would
        // otherwise reshuffle.
        return byURL.values.sorted { ($0.updatedAt, $0.number) > ($1.updatedAt, $1.number) }
    }

    /// Run one `gh pr list` search and decode it, mapping the outcome to either the PRs or a one-line
    /// failure message for the empty state. Mirrors `GitHubIssuesReader.read`'s per-command handling.
    private static func fetch(
        _ command: String,
        workspaceRoot: URL
    ) async -> Fetch {
        switch await LoginShellCLI.run(command, workingDirectory: workspaceRoot) {
        case .launchFailed:
            return .failure("Couldn't run gh. Is the GitHub CLI installed?")
        case .timedOut:
            return .failure("gh didn't respond within \(Int(LoginShellCLI.timeout)) seconds.")
        case .completed(let status, let stdout, let stderr):
            guard status == 0 else {
                return .failure(LoginShellCLI.failureMessage(
                    stderr: stderr,
                    fallback: "No pull requests available for this workspace."
                ))
            }
            // Raw stdout first (the clean case), then a bracket-slice fallback for a login-interactive
            // shell that prepends rc-file chatter on stdout (see `LoginShellCLI.jsonSlice`).
            guard let prs = GitHubPullRequestsParser.parse(stdout)
                    ?? GitHubPullRequestsParser.parse(LoginShellCLI.jsonSlice(of: stdout)) else {
                return .failure("Couldn't read the pull requests gh returned.")
            }
            return .success(prs)
        }
    }
}
