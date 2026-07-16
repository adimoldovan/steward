import Foundation

/// Polls one pull request *by number* (f-118, f-119) for a worktree sidebar row: its GitHub Actions CI
/// status (the colored dot leading the PR line) and its current lifecycle state (the Merged/Closed
/// badge). One `gh pr view <number>` per open-PR worktree — keyed off the PR number the row already knows
/// from discovery — via `LoginShellCLI`, the shared runner the other GitHub readers use.
///
/// Queries the specific PR by number rather than listing the whole repo's open PRs and matching by head
/// branch: on a large repo (hundreds of open PRs, dozens of checks each) asking `gh pr list` for every
/// open PR's `statusCheckRollup` at once overwhelms GitHub's GraphQL backend and returns HTTP 504 — which
/// the reader can only treat as "no data", so *every* worktree in that repo silently loses its dot.
/// Fetching the one PR we care about keeps each query small and fast, and it's what lets this poll also
/// carry the PR's fresh `state` cheaply (see below).
///
/// Separate from `WorktreePullRequestsReader` on purpose: that reader *discovers* which PR (if any) a
/// worktree's branch has — a rarely-changing fact read only at lifecycle points. This one *polls* the
/// already-known PR: CI status changes during a run, and the PR can merge/close under the poll, so both
/// are re-read here (via `WorktreeCIStatusDetector`) rather than waiting for the next discovery pass.
enum WorktreeCIStatusReader {
    /// The fields the view requests. `statusCheckRollup` is `gh`'s per-PR array of check runs and legacy
    /// statuses (reduced to the dot); `state` drives the Merged/Closed badge; `latestReviews` carries each
    /// reviewer's latest verdict, reduced to the "approved by me" glyph (f-198); `number`/`title`/`url`/
    /// `headRefName` let the poll republish a complete, fresher `WorktreePullRequest` — the row prefers the
    /// poll's PR over the discovered one, so dropping `title` here would blank the title (f-191) on the
    /// next tick. `--json` makes `gh` emit the machine-readable object `parse` decodes.
    static let jsonFields = "number,title,url,headRefName,state,statusCheckRollup,latestReviews"

    /// View PR `number`'s state and check rollup. `gh` is the per-workspace `resolvedGhCommand` (e.g.
    /// `ghe` for enterprise). Pure, so it's unit-testable without shelling out.
    static func viewCommand(gh: String, number: Int) -> String {
        "\(gh) pr view \(number) --json \(jsonFields)"
    }

    /// Read PR `number` in `repoRoot` into a `WorktreeCIPoll` (its fresh PR + dot status + approved-by-me
    /// flag), or nil when the read fails (not a GitHub repo, `gh` missing/unauthenticated, PR not found,
    /// timeout, unparseable output) — the row then keeps its discovered PR and shows no dot, never an error.
    /// `viewerLogin` is the authenticated user's login (from `GitHubViewerReader`), used to spot *my* own
    /// approving review; nil (login unresolved) reads as not-approved. Runs `gh` off the main thread.
    static func read(repoRoot: URL, gh: String, number: Int, viewerLogin: String?) async -> WorktreeCIPoll? {
        switch await LoginShellCLI.run(viewCommand(gh: gh, number: number), workingDirectory: repoRoot) {
        case .launchFailed, .timedOut:
            return nil
        case .completed(let status, let stdout, _):
            guard status == 0 else { return nil }
            // Raw stdout first (the clean case), then a brace-slice fallback for a login-interactive shell
            // that prepends rc-file chatter on stdout (see `LoginShellCLI.jsonObjectSlice`) — `gh pr view`
            // emits a JSON *object*, so the `{`…`}` slice, not the array slice `gh pr list` uses.
            guard let checks = parse(stdout) ?? parse(LoginShellCLI.jsonObjectSlice(of: stdout)) else {
                return nil
            }
            return WorktreeCIPoll(
                pullRequest: checks.pullRequest,
                ciStatus: checks.ciStatus,
                approvedByViewer: checks.approvedByViewer(login: viewerLogin))
        }
    }

    /// Decode `gh pr view`'s JSON object. Returns the decoded wrapper, or `nil` if the bytes weren't the
    /// expected JSON (so `read` can fall back to the brace-slice before giving up). Lenient per rollup
    /// element (via `Lenient`, shared with the pane parsers): one malformed check is dropped, not fatal to
    /// the rest.
    static func parse(_ output: Data) -> PullRequestChecks? {
        try? JSONDecoder().decode(PullRequestChecks.self, from: output)
    }

    /// Convenience for callers (and tests) holding the output as text.
    static func parse(_ output: String) -> PullRequestChecks? {
        parse(Data(output.utf8))
    }
}

/// One open-PR worktree's polled snapshot (f-118, f-119): the fresher `WorktreePullRequest` (whose `state`
/// may have moved to merged/closed under the poll), its GitHub Actions dot status, and whether I've already
/// approved it (f-198). A plain `Sendable` value so the off-main poller can carry it across actors; the row
/// prefers this over the unpolled discovered PR when present.
struct WorktreeCIPoll: Equatable, Sendable {
    /// The PR as re-read by number: same `#NNN`/url/head as discovery, but with the current `state` — so a
    /// merge/close is reflected on the poll rather than only at the next discovery pass.
    let pullRequest: WorktreePullRequest

    /// The GitHub Actions dot status, or nil when the PR has no Actions checks *or* is no longer open (a
    /// merged/closed PR's CI is historical — badge only, no dot; see `PullRequestChecks.ciStatus`).
    let ciStatus: WorktreeCIStatus?

    /// Whether the authenticated user's latest review on this (open) PR is an approval (f-198) — drives the
    /// row's "approved" glyph. False when I haven't approved, when my latest verdict is something else, or
    /// once the PR is no longer open (see `PullRequestChecks.approvedByViewer`).
    let approvedByViewer: Bool
}

/// One PR decoded from `gh pr view --json …,statusCheckRollup`. The rollup elements are decoded
/// per-element-lenient (`Lenient`) so a single malformed check can't drop the whole result — it just
/// doesn't count toward the status. Field names match `gh`'s JSON keys so a plain `JSONDecoder` maps them.
struct PullRequestChecks: Decodable {
    let number: Int
    let title: String
    let url: URL
    let headRefName: String
    let state: WorktreePullRequestState
    let statusCheckRollup: [Lenient<CIStatusCheck>]

    /// Each reviewer's *latest* verdict (`gh`'s `latestReviews`), reduced to "did I approve" (f-198).
    /// Per-element-lenient so one malformed review (e.g. a ghost author) is dropped, not fatal. Optional
    /// because a `gh pr view` that didn't request the field (or older output) simply omits it — decoding
    /// then leaves it nil, which reads as no approval.
    let latestReviews: [Lenient<PullRequestReview>]?

    /// The fresh PR value for the row (`#NNN <title>` line, Merged/Closed badge, "Open Pull Request" menu).
    var pullRequest: WorktreePullRequest {
        WorktreePullRequest(
            number: number, title: title, url: url, headRefName: headRefName, state: state)
    }

    /// The GitHub Actions dot status, or nil for no dot. Only an *open* PR gets a dot: a merged/closed
    /// PR's checks are historical and the row already marks it with a badge (f-118/f-119 scope), so its
    /// rollup is not reduced.
    var ciStatus: WorktreeCIStatus? {
        guard state == .open else { return nil }
        return WorktreeCIStatus.reduce(statusCheckRollup.decodedValues(of: "CI check"))
    }

    /// Whether the authenticated user (`login`) has an *approving* latest review on this PR (f-198). Gated
    /// on the PR being **open**, mirroring `ciStatus`: a merged/closed PR is already marked by its badge, so
    /// its historical approval shouldn't add a second "approved" glyph. A nil `login` (couldn't resolve the
    /// viewer) reads as not-approved. `latestReviews` is *latest per author*, so a stale approval later
    /// superseded by a request-for-changes doesn't count.
    func approvedByViewer(login: String?) -> Bool {
        guard state == .open, let login else { return false }
        return (latestReviews?.decodedValues(of: "review") ?? []).contains {
            $0.author?.login == login && $0.state == "APPROVED"
        }
    }
}

/// One element of a PR's `gh` `latestReviews` array (f-198): a reviewer's latest verdict. Only the fields
/// the "approved by me" reduction needs are decoded; the rest are ignored. Field names match `gh`'s JSON
/// keys so a plain `JSONDecoder` maps them.
struct PullRequestReview: Decodable, Equatable, Sendable {
    /// The reviewer. Optional because `gh` reports a null author for a review left by a deleted ("ghost")
    /// account — such a review just can't match my login, so it's harmless rather than a decode failure.
    let author: Author?

    /// The verdict, as `gh`'s uppercase token — `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`,
    /// `PENDING`. Kept a raw `String` (not an enum) so a token GitHub adds later can't fail the decode; only
    /// `"APPROVED"` is meaningful here.
    let state: String

    /// The reviewer's GitHub login, matched against the authenticated user's to spot *my* approval.
    struct Author: Decodable, Equatable, Sendable {
        let login: String
    }
}
