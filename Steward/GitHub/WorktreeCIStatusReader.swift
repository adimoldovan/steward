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
    /// statuses (reduced to the dot); `state` drives the Merged/Closed badge; `reviews` carries the PR's full
    /// review history, reduced to the approved glyph (f-198, f-236); `number`/`title`/`url`/`headRefName` let
    /// the poll republish a complete, fresher `WorktreePullRequest` — the row prefers the poll's PR over the
    /// discovered one, so dropping `title` here would blank the title (f-191) on the next tick, and dropping
    /// `author` would blank the caption's author (f-237) the same way. `--json` makes `gh` emit the
    /// machine-readable object `parse` decodes.
    ///
    /// `reviews` (full history), not `latestReviews`: on a **cross-repo (fork) PR** GitHub's GraphQL
    /// `latestReviews`/`latestOpinionatedReviews` silently omit a genuine approval (observed on a WordPress
    /// fork PR — `reviews` listed the reviewer's `APPROVED`, but `latestReviews` returned only an unrelated
    /// `COMMENTED`), so the glyph never lit. The full `reviews` list carries the approval reliably; we reduce
    /// it to each reviewer's own latest verdict ourselves (see `PullRequestChecks.approval(viewerLogin:)`).
    ///
    /// Nor `reviewDecision`, GitHub's own "is this approved" summary, which the same call could return for
    /// free: it's null unless the repo *requires* reviews, so on a personal repo — where an approval is
    /// still worth seeing — it would report nothing at all.
    static let jsonFields = "number,title,url,headRefName,state,author,statusCheckRollup,reviews"

    /// View PR `number`'s state and check rollup. `gh` is the per-workspace `resolvedGhCommand` (e.g.
    /// `ghe` for enterprise). Pure, so it's unit-testable without shelling out.
    static func viewCommand(gh: String, number: Int) -> String {
        "\(gh) pr view \(number) --json \(jsonFields)"
    }

    /// Read PR `number` in `repoRoot` into a `WorktreeCIPoll` (its fresh PR + dot status + approval), or nil
    /// when the read fails (not a GitHub repo, `gh` missing/unauthenticated, PR not found, timeout,
    /// unparseable output) — the row then keeps its discovered PR and shows no dot, never an error.
    /// `viewerLogin` is the authenticated user's login (from `GitHubViewerReader`), used to tell *my* own
    /// approving review — and *my* own PR — from anyone else's; nil (login unresolved) reads as
    /// not-approved. Runs `gh` off the main thread.
    static func read(
        repoRoot: URL, gh: String, remote: String?, number: Int, viewerLogin: String?
    ) async -> WorktreeCIPoll? {
        switch await LoginShellCLI.run(
            viewCommand(gh: gh, number: number), workingDirectory: repoRoot, remote: remote
        ) {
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
                approval: checks.approval(viewerLogin: viewerLogin))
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
/// may have moved to merged/closed under the poll), its GitHub Actions dot status, and whether the PR is
/// approved (f-198, f-236). A plain `Sendable` value so the off-main poller can carry it across actors; the
/// row prefers this over the unpolled discovered PR when present.
struct WorktreeCIPoll: Equatable, Sendable {
    /// The PR as re-read by number: same `#NNN`/url/head as discovery, but with the current `state` — so a
    /// merge/close is reflected on the poll rather than only at the next discovery pass.
    let pullRequest: WorktreePullRequest

    /// The GitHub Actions dot status, or nil when the PR has no Actions checks *or* is no longer open (a
    /// merged/closed PR's CI is historical — badge only, no dot; see `PullRequestChecks.ciStatus`).
    let ciStatus: WorktreeCIStatus?

    /// Why this (open) PR carries the row's approved glyph, or nil for none — see
    /// `PullRequestChecks.approval(viewerLogin:)`.
    let approval: PullRequestApproval?
}

/// Why a worktree row shows its green "approved" glyph. The two cases share one glyph — at a glance the
/// fact is the same, that this PR is signed off — and differ in the tooltip and in what the row does with
/// them, since "I approved it" discharges a duty of mine while "someone approved mine" doesn't (see the
/// row's work-status handling). Mutually exclusive: GitHub won't let you approve your own pull request.
enum PullRequestApproval: Equatable, Sendable {
    /// I reviewed someone else's PR and my latest verdict is an approval (f-198).
    case byViewer

    /// I opened this PR and its reviewers approved it (f-236).
    case ofViewersPullRequest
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
    /// Who opened the PR (f-237). Optional like the pane's: `gh` emits a null author for a ghost user.
    let author: GitHubPullRequest.Author?
    let statusCheckRollup: [Lenient<CIStatusCheck>]

    /// The PR's full review history (`gh`'s `reviews`), reduced to whether it's approved and by whom (f-198,
    /// f-236). Per-element-lenient so one malformed review (e.g. a ghost author) is dropped, not fatal.
    /// Optional because a `gh pr view` that didn't request the field (or older output) simply omits it —
    /// decoding then leaves it nil, which reads as no approval.
    let reviews: [Lenient<PullRequestReview>]?

    /// The fresh PR value for the row (`#NNN <title>` line, Merged/Closed badge, "Open Pull Request" menu).
    var pullRequest: WorktreePullRequest {
        WorktreePullRequest(
            number: number, title: title, url: url, headRefName: headRefName, state: state,
            author: author)
    }

    /// The GitHub Actions dot status, or nil for no dot. Only an *open* PR gets a dot: a merged/closed
    /// PR's checks are historical and the row already marks it with a badge (f-118/f-119 scope), so its
    /// rollup is not reduced.
    var ciStatus: WorktreeCIStatus? {
        guard state == .open else { return nil }
        return WorktreeCIStatus.reduce(statusCheckRollup.decodedValues(of: "CI check"))
    }

    /// Why this PR carries the row's approved glyph, or nil for none: my own approving review of someone
    /// else's PR (f-198), or a reviewer's approval of a PR I opened (f-236). Checked in that order, though
    /// they can't both hold — GitHub won't let you approve your own PR. Gated on the PR being **open**, like
    /// `ciStatus`: a merged/closed PR is already marked by its badge, so its historical approval shouldn't
    /// add a second glyph. A nil `login` (couldn't resolve the viewer) reads as not-approved: neither "did I
    /// approve this" nor "is this mine" is answerable then.
    func approval(viewerLogin login: String?) -> PullRequestApproval? {
        guard state == .open, let login else { return nil }
        if approvedByViewer(login: login) { return .byViewer }
        // Only *my* PRs (f-236): someone else's PR that a third party approved says nothing about what I
        // still have to do with it, and would read as "you approved this" against the same glyph.
        guard author?.login.lowercased() == login.lowercased(), isApprovedByReviewers else { return nil }
        return .ofViewersPullRequest
    }

    /// Whether the authenticated user (`login`) has an *approving* latest review on this PR (f-198). Gated
    /// on the PR being **open**, mirroring `ciStatus`: a merged/closed PR is already marked by its badge, so
    /// its historical approval shouldn't add a second "approved" glyph. A nil `login` (couldn't resolve the
    /// viewer) reads as not-approved.
    ///
    /// We reduce the *full* `reviews` history to the viewer's own latest *opinionated* verdict — the most
    /// recent of their `APPROVED`/`CHANGES_REQUESTED`/`DISMISSED` reviews by `submittedAt` — and light the
    /// glyph only when that is `APPROVED`. Filtering to opinionated reviews mirrors GitHub's own
    /// `latestOpinionatedReviews`: a later `COMMENTED` reply doesn't undo an approval, but a later
    /// request-for-changes (or a dismissal) does. Doing this ourselves off `reviews` is what fixes the
    /// fork-PR case where `latestReviews` omits the approval entirely (see `jsonFields`).
    func approvedByViewer(login: String?) -> Bool {
        guard state == .open, let login else { return false }
        return Self.latestVerdict(of: login.lowercased(), in: opinionatedReviews) == "APPROVED"
    }

    /// Whether this PR's reviewers have signed it off — the "my PR got approved" reading (f-236). Each
    /// reviewer is reduced the way the viewer is above, to their own latest opinionated verdict, and the PR
    /// counts as approved when at least one of those is an approval and *none* is an outstanding request for
    /// changes. That last clause is what makes the glyph mean what GitHub's own "Changes requested" summary
    /// means: one reviewer's approval doesn't clear another's block, and the PR won't merge under branch
    /// protection while it stands. (A `DISMISSED` verdict neither approves nor blocks, so it doesn't count.)
    ///
    /// My own reviews aren't excluded, and needn't be: GitHub forbids approving your own PR, and a
    /// self-approval that somehow existed would have returned `.byViewer` before this is ever reached. A
    /// ghost reviewer (null author) drops out — their verdict belongs to no reviewer, so it can't be reduced
    /// to that reviewer's latest one either.
    private var isApprovedByReviewers: Bool {
        let reviews = opinionatedReviews
        let verdicts = Set(reviews.compactMap { $0.author?.login.lowercased() })
            .compactMap { Self.latestVerdict(of: $0, in: reviews) }
        return verdicts.contains("APPROVED") && !verdicts.contains("CHANGES_REQUESTED")
    }

    /// The PR's opinionated reviews — the ones that move a reviewer's verdict. Decoded per-element-lenient,
    /// so one malformed review is dropped rather than fatal.
    private var opinionatedReviews: [PullRequestReview] {
        (reviews?.decodedValues(of: "review") ?? []).filter(\.isOpinionated)
    }

    /// The most recent verdict left by the reviewer whose login folds to `foldedLogin` (lowercased), or nil
    /// when they left none. Takes the PR's *opinionated* reviews only — that filter is what keeps a later
    /// `COMMENTED` from undoing an approval, so passing the raw history here would quietly break the rule.
    /// Logins are matched case-insensitively: GitHub's are, and `gh api user`'s casing needn't match the
    /// review's.
    private static func latestVerdict(
        of foldedLogin: String, in opinionatedReviews: [PullRequestReview]
    ) -> String? {
        opinionatedReviews
            .filter { $0.author?.login.lowercased() == foldedLogin }
            .max { ($0.submittedAt ?? "") < ($1.submittedAt ?? "") }?
            .state
    }
}

/// One element of a PR's `gh` `reviews` array (f-198): a single review. Only the fields the approval
/// reduction needs are decoded; the rest are ignored. Field names match `gh`'s JSON keys so a plain
/// `JSONDecoder` maps them.
struct PullRequestReview: Decodable, Equatable, Sendable {
    /// The reviewer — matched against my own login to spot *my* approval (f-198), and used to group a PR's
    /// reviews by who left them (f-236). Optional because `gh` reports a null author for a review left by a
    /// deleted ("ghost") account — such a review just belongs to nobody, so it's harmless rather than a
    /// decode failure. Same one-key `{login}` shape `gh` gives a PR's author, so it shares that type.
    let author: GitHubPullRequest.Author?

    /// The verdict, as `gh`'s uppercase token — `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`,
    /// `PENDING`. Kept a raw `String` (not an enum) so a token GitHub adds later can't fail the decode. Only
    /// the three opinionated tokens carry weight: `"APPROVED"` lights the glyph, `"CHANGES_REQUESTED"` blocks
    /// it, and `"DISMISSED"` supersedes an earlier verdict without doing either.
    let state: String

    /// When the review was submitted, as `gh`'s ISO-8601 UTC string (e.g. `2026-07-27T15:54:11Z`). Used to
    /// pick a reviewer's *latest* verdict when they've reviewed more than once; fixed-format UTC timestamps
    /// order chronologically under a plain string compare. Optional only so older/partial output without the
    /// field still decodes — a submitted review always carries it, so in practice the `max` never sees a nil.
    let submittedAt: String?

    /// Whether this review carries a stance (as opposed to a plain `COMMENTED`/`PENDING`). Only opinionated
    /// reviews move a reviewer's verdict, so a later comment can't undo an earlier approval — mirroring
    /// GitHub's `latestOpinionatedReviews`.
    var isOpinionated: Bool {
        state == "APPROVED" || state == "CHANGES_REQUESTED" || state == "DISMISSED"
    }
}
