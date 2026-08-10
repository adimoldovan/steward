import Foundation

/// The outcome of loading the workspace repo's pull requests (#76): the PRs, or a human-readable
/// reason the pane has none to show (not a GitHub repo, `gh` missing/unauthenticated, a failure).
enum GitHubPullRequestsResult: Equatable {
    /// The PRs to show, newest-updated first. May be empty when the filter matches nothing — no PRs I'm
    /// involved in (`.mine`), or no open PRs on the repo at all (`.all`) — the pane shows a "no pull
    /// requests" state, distinct from `.unavailable`.
    case pullRequests([GitHubPullRequest])
    /// PRs couldn't be listed; the string is a short explanation for the empty state (e.g. the repo
    /// isn't on GitHub, or `gh` isn't installed). Never the raw multi-line CLI dump.
    case unavailable(String)
}

/// Loads the workspace repo's pull requests by shelling out to `gh` (#76) via `LoginShellCLI`, the
/// shared runner used by the issues reader.
///
/// A read runs two `gh pr list` searches scoped to the workspace's own repo (`gh` auto-detects it from
/// the git remote in the working directory):
/// - the *primary* query, selected by the `PullRequestFilter` (#99): the whole open-PR list in `.all`
///   mode (no search), or `involves:@me` in `.mine` mode — which covers author, assignee, mentions, and
///   commenter (created/assigned/mentioned categories);
/// - `review-requested:@me`, run in both modes, covering "asked to review" — which `involves` does
///   *not* include, and which tags the "Review" badge on whichever PRs need my review.
///
/// A PR can match both, so the results are unioned and deduped by URL (see `merge`). The
/// review-requested query is best-effort: if only *it* fails, the primary list is still shown (just
/// without review badges) rather than blanking the whole pane.
enum GitHubPullRequestsReader {
    /// The fields both searches request. `--json` makes `gh` emit the machine-readable array
    /// `GitHubPullRequestsParser` decodes; without it `gh` prints a human table instead.
    static let jsonFields = "number,title,url,author,isDraft,updatedAt"

    /// Per-query cap passed to `gh pr list --limit`. A query that returns exactly this many is
    /// truncated — the header renders the count as "\(listLimit)+" at that point (f-184) rather than an
    /// exact-looking figure.
    static let listLimit = 100

    /// PRs on this repo I'm involved in: author, assignee, mentioned, or commenter. The primary query in
    /// `.mine` mode (#99). `gh` is the per-workspace `resolvedGhCommand` (e.g. `ghe` for enterprise).
    static func involvedCommand(gh: String) -> String {
        "\(gh) pr list --state open --search \"involves:@me\" --json \(jsonFields) --limit \(listLimit)"
    }

    /// Every open PR on this repo, unfiltered — the primary query in `.all` mode (#99). Same fields and
    /// limit as `involvedCommand`, just without the `involves:@me` search that scopes it to me.
    static func allCommand(gh: String) -> String {
        "\(gh) pr list --state open --json \(jsonFields) --limit \(listLimit)"
    }

    /// PRs on this repo I've been asked to review — the category `involves:@me` misses. Run in both
    /// filter modes so the "Review" badge stays accurate (#99): in `.all` its PRs are already in the
    /// primary list, so it only tags them; in `.mine` it also contributes review-only rows.
    static func reviewRequestedCommand(gh: String) -> String {
        "\(gh) pr list --state open --search \"review-requested:@me\" --json \(jsonFields) --limit \(listLimit)"
    }

    /// Open PRs on this repo matching the user's free-text `query`, regardless of author — the search
    /// behind the New Worktree sheet's PR box (f-196), so a PR can be found even when the workspace filter
    /// scopes the pane (and the sheet's default list) to `.mine`. GitHub's `--search` matches the query
    /// against a PR's number, title, and body, so a number, `#number`, or title words all resolve. The
    /// query is single-quoted (`sh -c` runs the command) so whatever the user types reaches `gh` as one
    /// argument and can't break out of the shell string.
    static func searchCommand(query: String, gh: String) -> String {
        "\(gh) pr list --state open --search \(ShellQuoting.singleQuoted(query)) --json \(jsonFields) --limit \(listLimit)"
    }

    /// One search's outcome: its PRs, or a one-line reason for the empty state. (A plain enum rather
    /// than `Result`, whose `Failure` must be an `Error` — here the failure is just a message.)
    private enum Fetch {
        case success([GitHubPullRequest])
        case failure(String)
    }

    /// List the PRs for the repo `workspaceRoot` belongs to, scoped by `filter` (#99): `.all` lists every
    /// open PR, `.mine` only the ones I'm involved in. (`.noPullRequests` never reaches here — the pane
    /// isn't built when the filter is none — but it's treated as `.mine` defensively.) Runs `gh` off the
    /// main thread and resumes on the caller's actor, so the result can drive UI directly.
    static func read(
        workspaceRoot: URL, filter: PullRequestFilter, gh: String, remote: String?
    ) async -> GitHubPullRequestsResult {
        // Run both searches concurrently: they're independent, so a stuck call can't serialize two
        // 30s timeouts, and the happy path pays one round-trip's latency rather than two. On the
        // early return below, structured concurrency cancels the still-running review fetch.
        async let primaryFetch = fetch(
            primaryCommand(for: filter, gh: gh), workspaceRoot: workspaceRoot, remote: remote)
        async let reviewFetch = fetch(
            reviewRequestedCommand(gh: gh), workspaceRoot: workspaceRoot, remote: remote)

        // The primary query drives the pane: its failure (no repo, no gh, not authenticated) is
        // what the empty state should explain.
        let primaryPRs: [GitHubPullRequest]
        switch await primaryFetch {
        case .success(let prs): primaryPRs = prs
        case .failure(let message): return .unavailable(message)
        }

        // Best-effort: a failure here (rate limit, transient error) drops review badges but still
        // shows the primary PRs rather than blanking the pane.
        let reviewPRs: [GitHubPullRequest]
        if case .success(let prs) = await reviewFetch {
            reviewPRs = prs
        } else {
            reviewPRs = []
        }

        return .pullRequests(merge(primary: primaryPRs, reviewRequested: reviewPRs))
    }

    /// Search the repo `workspaceRoot` belongs to for open PRs matching `query`, across all authors
    /// (f-196) — the New Worktree sheet uses this when its search box is non-empty so a PR can be checked
    /// out even under a `.mine` filter. One `gh` query (no review-requested pass: the sheet's PR rows show
    /// no review badge), sorted newest-updated first via `merge`. Runs off the main thread and resumes on
    /// the caller's actor.
    static func search(
        query: String, workspaceRoot: URL, gh: String, remote: String?
    ) async -> GitHubPullRequestsResult {
        switch await fetch(
            searchCommand(query: query, gh: gh), workspaceRoot: workspaceRoot, remote: remote
        ) {
        case .success(let prs): return .pullRequests(merge(primary: prs, reviewRequested: []))
        case .failure(let message): return .unavailable(message)
        }
    }

    /// The primary `gh pr list` command for `filter` (#99): the whole open-PR list in `.all` mode, or the
    /// involvement-scoped one for `.mine`. `.noPullRequests` never reaches `read` (the pane isn't built
    /// when the filter is none), so it falls to the involved query defensively. Pure, so it's unit-testable
    /// without shelling out to `gh`.
    static func primaryCommand(for filter: PullRequestFilter, gh: String) -> String {
        filter == .all ? allCommand(gh: gh) : involvedCommand(gh: gh)
    }

    /// Union the two query results, deduped by URL, tag each PR whether I've been asked to review it,
    /// and order newest-updated first. Pure (no `gh`, no view) so it's unit-testable directly.
    ///
    /// `primary` is the filter-selected list (every open PR in `.all`, or the ones I'm involved in for
    /// `.mine`); `reviewRequested` adds any review-only PRs and tags the badge. Both inputs contribute
    /// rows; the dedup keeps a PR appearing in both from showing twice.
    static func merge(
        primary: [GitHubPullRequest],
        reviewRequested: [GitHubPullRequest]
    ) -> [GitHubPullRequest] {
        let reviewURLs = Set(reviewRequested.map(\.url))
        var byURL: [URL: GitHubPullRequest] = [:]
        for var pr in primary + reviewRequested {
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
        workspaceRoot: URL,
        remote: String?
    ) async -> Fetch {
        switch await LoginShellCLI.run(command, workingDirectory: workspaceRoot, remote: remote) {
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
