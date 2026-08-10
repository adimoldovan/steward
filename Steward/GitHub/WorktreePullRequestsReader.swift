import Foundation

/// Reads the pull request a worktree's checked-out branch belongs to (f-116), so its sidebar row can
/// show a `#NNN <title>` line — open, or merged/closed with a state badge (f-119). One
/// `gh pr list --head <branch>` per worktree branch, via `LoginShellCLI`, the shared runner used by the
/// other GitHub readers.
///
/// Queries the specific branch rather than listing the whole repo's PRs and matching by head: a
/// repo-wide list needs a `--limit`, and on a high-churn repo (woocommerce creates ~100 PRs in under a
/// week) any affordable limit is a recency window that even *open* PRs on live worktrees fall out of —
/// silently blanking every worktree's PR line. A `--head` query returns exactly the branch's PRs
/// regardless of repo churn. Same shape as `WorktreeCIStatusReader`, which queries one PR by number for
/// the same reason.
///
/// The pure pieces (`listCommand`, `parse`, `best`) are static and isolation-free so they're
/// unit-testable without spawning `gh`.
///
/// Scope is the repo's *own* PRs (`gh` auto-detects it from the git remote in the working directory),
/// all authors — so a worktree checked out on any branch with a PR is matched, not only PRs I'm
/// involved in. Head-branch matching means a fork PR whose local branch was renamed on `gh pr checkout`
/// (e.g. `author-branch`) won't match its upstream `headRefName`; that edge just shows no PR line
/// rather than a wrong one.
enum WorktreePullRequestsReader {
    /// The fields the list requests. `--json` makes `gh` emit the machine-readable array
    /// `parse` decodes; without it `gh` prints a human table instead. `state` drives
    /// the row's merged/closed badge (f-119); `title` is shown after the number on the PR line (f-191);
    /// `author` names whoever opened it on the caption line (f-237).
    static let jsonFields = "number,title,url,headRefName,state,author"

    /// The PRs whose head is `branch`, with the state each is on. `--state all` (rather than `open`)
    /// keeps a merged/closed PR in the result so its worktree row shows a state badge instead of
    /// dropping the line (f-119). `--head` scopes the list to the one branch, so `--limit 100` is a
    /// formality — a single branch carries at most a handful of PRs across states, so the limit can
    /// never window one out the way a repo-wide list's could (the woocommerce bug). The branch is
    /// single-quoted (`sh -c` runs the command) so any branch name reaches `gh` as one argument. `gh` is
    /// the per-workspace `resolvedGhCommand` (e.g. `ghe` for enterprise). Pure, so it's unit-testable
    /// without shelling out.
    static func listCommand(gh: String, branch: String) -> String {
        "\(gh) pr list --state all --head \(ShellQuoting.singleQuoted(branch)) " +
        "--json \(jsonFields) --limit 100"
    }

    /// The three outcomes a read can have, kept distinct so a caller can tell "this branch genuinely has
    /// no PR" (clear the row) from "the query failed" (keep the last-known PR rather than blanking it on a
    /// transient `gh` error). The freshness guard (f-227) relies on this: only a *definitive* scan
    /// (`found`/`absent`) marks the worktree fresh, so a `failed` read is retried on the next refresh
    /// instead of being cached as "no PR" for the whole window.
    enum ReadResult: Equatable {
        /// Queried OK; the branch has this PR.
        case found(WorktreePullRequest)
        /// Queried OK; the branch has no PR.
        case absent
        /// Couldn't determine (not a GitHub repo, `gh` missing/unauthenticated, timeout, non-zero exit, or
        /// unparseable output).
        case failed
    }

    /// Read the PR `repoRoot`'s `branch` belongs to. Runs `gh` off the main thread and resumes on the
    /// caller's actor. See `ReadResult` for why failure is distinguished from a genuinely-absent PR.
    static func read(repoRoot: URL, gh: String, remote: String?, branch: String) async -> ReadResult {
        switch await LoginShellCLI.run(
            listCommand(gh: gh, branch: branch), workingDirectory: repoRoot, remote: remote
        ) {
        case .launchFailed, .timedOut:
            return .failed
        case .completed(let status, let stdout, _):
            return classify(status: status, stdout: stdout)
        }
    }

    /// Turn a completed `gh` run into a `ReadResult`. A non-zero exit is `.failed`; status-0 output that
    /// decodes as neither raw JSON nor the bracket-slice fallback (a shell that prepends rc-file chatter,
    /// see `LoginShellCLI.jsonSlice`) is also `.failed` — don't let garbage masquerade as "no PR" and clear
    /// the row; a clean parse is `.found` when it has a best PR, else `.absent`. Pure, so the classification
    /// is unit-testable without shelling out.
    static func classify(status: Int32, stdout: Data) -> ReadResult {
        guard status == 0 else { return .failed }
        guard let prs = parse(stdout) ?? parse(LoginShellCLI.jsonSlice(of: stdout)) else { return .failed }
        return best(prs).map(ReadResult.found) ?? .absent
    }

    /// Pick the one PR the row should show from a branch's PRs. A reused branch can carry several PRs
    /// across states (GitHub allows one open PR per head+*base* pair, so an open one can coexist with
    /// closed/merged ones — or, rarely, with another open one targeting a different base), so prefer an
    /// open PR — the live one the row should link — and among equals the highest-numbered (most recent).
    /// Deterministic, so it doesn't lean on `gh`'s undocumented result ordering. Pure, so the tiebreak
    /// is unit-testable.
    static func best(_ prs: [WorktreePullRequest]) -> WorktreePullRequest? {
        prs.reduce(nil) { existing, next in
            guard let existing else { return next }
            if (existing.state == .open) != (next.state == .open) {
                return existing.state == .open ? existing : next
            }
            return next.number > existing.number ? next : existing
        }
    }

    /// Parse `gh`'s JSON array. Returns the decoded PRs, or `nil` if the bytes weren't the expected JSON
    /// (so `read` can fall back to the bracket-slice before giving up). Lenient per element (via
    /// `Lenient`, shared with the pane parsers): one malformed PR is dropped, not fatal to the rest.
    static func parse(_ output: Data) -> [WorktreePullRequest]? {
        guard let lenient = try? JSONDecoder()
            .decode([Lenient<WorktreePullRequest>].self, from: output) else {
            return nil
        }
        return lenient.decodedValues(of: "worktree pull request")
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> [WorktreePullRequest]? {
        parse(Data(output.utf8))
    }
}
