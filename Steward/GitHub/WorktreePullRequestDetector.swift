import Foundation

/// Caches the pull request (if any) tracked by each git worktree's branch so a worktree sidebar row can
/// show a `#NNN <title>` line with a merged/closed badge (f-116, f-119, f-191) without shelling out to
/// `gh` on the main thread during layout.
///
/// Mirrors `WorktreeBranchDetector`: detection runs only at explicit refresh points — the list
/// loading/changing, the app returning to the foreground, and after a real branch change — off the main
/// thread, publishing a plain `[Workspace.ID: WorktreePullRequest]` the rows read for free. There is
/// deliberately *no* periodic polling: a PR is a rarely-changing fact, and re-reading on foreground
/// catches a merge/close (which flips the badge rather than dropping the line), so a timer would
/// only add `gh`/API rate-limit pressure. Since f-227 a per-worktree freshness window (`freshnessThreshold`)
/// throttles those re-reads: a foreground return *within* the window skips the re-query for a worktree
/// scanned recently, so a merge/close is caught on the first refresh past the window rather than instantly.
///
/// Matching is by branch: a PR belongs to a worktree when the PR's head branch equals the worktree's
/// checked-out branch, so `refresh` takes the branch map `WorktreeBranchDetector` already computed
/// rather than re-reading it. One `gh pr list --head <branch>` runs per worktree — not one repo-wide
/// list per parent repo, whose `--limit` window a high-churn repo's PRs fall out of (see
/// `WorktreePullRequestsReader`).
@MainActor
final class WorktreePullRequestDetector: ObservableObject {
    /// The PR per worktree id. A missing id means "no PR on this worktree's branch" (or not yet
    /// refreshed), so the row shows no PR line.
    @Published private(set) var pullRequestByID: [Workspace.ID: WorktreePullRequest] = [:]

    /// The shared "newest snapshot wins" guard, so a slow older `gh` read can't land last and clobber a
    /// newer result. Same guard as `WorktreeBranchDetector` — see `GenerationalRefresh`. `recheck` orders
    /// against `refresh` on the same clock via `tick`/`isCurrent`.
    private let refresher = GenerationalRefresh()

    /// When each worktree was last scanned, and on which branch. `refresh` skips a re-query for a worktree
    /// whose branch is unchanged and whose scan is younger than `freshnessThreshold`, so adding one
    /// worktree — or returning to the app — doesn't re-run `gh pr list` for every worktree (f-227).
    private var lastScanByID: [Workspace.ID: ScanStamp] = [:]

    /// A worktree's last scan: the branch queried and when. Internal so `shouldRescan` and its tests can
    /// build one.
    struct ScanStamp: Equatable {
        let branch: String
        let at: Date
    }

    /// Seconds a scan stays fresh before `refresh` re-queries the worktree. From `StewardSettings`.
    private let freshnessThreshold: TimeInterval

    init(freshnessThreshold: TimeInterval = StewardSettings.default.worktreeScanFreshnessSeconds) {
        self.freshnessThreshold = freshnessThreshold
    }

    /// Whether a worktree should be re-queried now: no prior scan, a branch change since it, or a scan
    /// older than `threshold`. Pure, so the freshness policy is unit-testable without a clock.
    nonisolated static func shouldRescan(
        _ last: ScanStamp?, branch: String, now: Date, threshold: TimeInterval
    ) -> Bool {
        guard let last else { return true }
        if last.branch != branch { return true }
        return now.timeIntervalSince(last.at) >= threshold
    }

    /// One worktree's `gh pr list --head` query: where to run `gh`, which alias, whether it runs in a
    /// remote workspace's VM (f-243), and the branch to resolve for which worktree id.
    private struct Item: Sendable {
        let id: Workspace.ID
        let path: String
        let gh: String
        let remote: String?
        let branch: String
    }

    /// Recompute each worktree's PR from `branches` (the live branch per worktree id, from
    /// `WorktreeBranchDetector`) and republish. Worktrees whose branch isn't known yet are skipped —
    /// there's nothing to look a PR up by — and picked up on the next refresh once their branch lands.
    /// `gh` runs off the main thread, one `--head` call per worktree, concurrently so a slow query can't
    /// serialize the rest; the results are folded into the map on the main actor by `merge`, which drops
    /// only the ids of worktrees that no longer exist or were archived.
    ///
    /// Archived worktrees are skipped outright (f-239) rather than left to fall out via the branch map:
    /// the branch detector drops them too, but its read is async, so a refresh landing in that window
    /// would still spend a `gh pr list` on a row nobody can see.
    func refresh(_ workspaces: [Workspace], branches: [Workspace.ID: String]) {
        let items = workspaces.compactMap { worktree -> Item? in
            guard worktree.isLiveGitWorktree, let branch = branches[worktree.id] else { return nil }
            return Item(
                id: worktree.id, path: worktree.expandedPath,
                gh: worktree.resolvedGhCommand, remote: worktree.resolvedRemoteCommand,
                branch: branch)
        }
        let currentIDs = Self.liveWorktreeIDs(workspaces)
        let now = Date()
        // Only re-query the worktrees that changed branch or aged past the freshness window; the rest keep
        // their known PR (carried forward in `apply`), so a worktree add or foreground return doesn't
        // re-run `gh pr list` for all of them (f-227).
        let stale = items.filter {
            Self.shouldRescan(lastScanByID[$0.id], branch: $0.branch, now: now, threshold: freshnessThreshold)
        }

        refresher.run {
            var computed: [Workspace.ID: WorktreePullRequestsReader.ReadResult] = [:]
            await withTaskGroup(of: (Workspace.ID, WorktreePullRequestsReader.ReadResult).self) { group in
                for item in stale {
                    group.addTask {
                        let url = URL(fileURLWithPath: item.path, isDirectory: true)
                        return (item.id, await WorktreePullRequestsReader.read(
                            repoRoot: url, gh: item.gh, remote: item.remote, branch: item.branch))
                    }
                }
                for await (id, result) in group { computed[id] = result }
            }
            return computed
        } apply: { computed in
            let merged = Self.merge(
                current: self.pullRequestByID, currentIDs: currentIDs, results: computed)
            // Stamp the scan clock only for worktrees *definitively* scanned (found/absent, not failed), and
            // only here — on the winning apply — so an in-flight refresh never marks a worktree fresh before
            // its result lands, and a transient `gh` failure stays stale for a prompt retry. Prune to
            // `currentIDs` so the clock never outlives the scope it belongs to: a worktree whose branch is
            // momentarily unknown is still in that scope and keeps its stamp along with its PR, rather than
            // being re-queried the moment the branch reappears — while a removed *or archived* one drops
            // both, so an unarchive re-queries at once instead of waiting out a stale freshness window.
            for item in stale where merged.scanned.contains(item.id) {
                self.lastScanByID[item.id] = ScanStamp(branch: item.branch, at: now)
            }
            self.lastScanByID = self.lastScanByID.filter { currentIDs.contains($0.key) }
            // Skip a no-op publish so refresh ticks that change nothing don't churn the sidebar.
            guard merged.map != self.pullRequestByID else { return }
            Diag.log.debug("publish pr n=\(merged.map.count, privacy: .public)")
            self.pullRequestByID = merged.map
        }
    }

    /// The worktrees a PR may be *held* for: every git-backed worktree that still exists **and still draws
    /// a row**, whether or not its branch is currently known. `merge` drops everything outside this set, so
    /// scoping it to the worktrees actually queried (which needs a branch to look a PR up by) would mean a
    /// worktree whose branch momentarily read blank lost its PR — the row's PR line, its CI dot, and the
    /// workspace's pinned "Pull Request" tab with it. An unknown branch is therefore *not* what clears a
    /// known PR. Two things are:
    ///
    /// - **Removal from the store.** A worktree whose directory is deleted under the app (a
    ///   `git worktree remove` run in a terminal) keeps its stale PR line — and its 5-minute CI poll —
    ///   until the row itself is deleted. Threading the read kind down from the branch detector to
    ///   distinguish the two is more machinery than a dead row the user is about to clean up anyway is
    ///   worth.
    /// - **Archiving** (#89, f-239). An archived worktree stays in the store but draws no row, so holding
    ///   its PR only fed a `gh pr view` every 5 minutes for something invisible — for the whole week of
    ///   archive retention. Dropping it here re-scopes the CI poll through `pullRequestByID`; an unarchive
    ///   re-enters through the normal discovery pass, since the branch map this keys off drops and restores
    ///   archived worktrees the same way.
    nonisolated static func liveWorktreeIDs(_ workspaces: [Workspace]) -> Set<Workspace.ID> {
        Set(workspaces.filter(\.isLiveGitWorktree).map(\.id))
    }

    /// Fold a queried batch into the PR map. Rebuilds from `current` — keeping worktrees not in `results`
    /// (the fresh-skipped ones) and dropping any no longer in `currentIDs` (removed worktrees) — then
    /// applies each queried result: a `found` PR updates, a definitive `absent` clears the row, and a
    /// `failed` read leaves the last-known value so a transient `gh` error doesn't blank the line. Returns
    /// the new map plus the ids `found`/`absent` (definitively scanned), so the caller stamps only those
    /// fresh. Pure, so the merge is unit-testable without the detached task or a clock.
    nonisolated static func merge(
        current: [Workspace.ID: WorktreePullRequest],
        currentIDs: Set<Workspace.ID>,
        results: [Workspace.ID: WorktreePullRequestsReader.ReadResult]
    ) -> (map: [Workspace.ID: WorktreePullRequest], scanned: Set<Workspace.ID>) {
        var next = current.filter { currentIDs.contains($0.key) }
        var scanned: Set<Workspace.ID> = []
        for (id, result) in results where currentIDs.contains(id) {
            switch result {
            case .found(let pr):
                next[id] = pr
                scanned.insert(id)
            case .absent:
                next.removeValue(forKey: id)
                scanned.insert(id)
            case .failed:
                break // keep the carried-forward value; leave it stale so the next refresh retries
            }
        }
        return (next, scanned)
    }

    /// Drop every worktree not in `keeping`, for the permanent-delete path — which the lifecycle
    /// refreshes no longer cover on their own. `refresh` only runs when the branch map changes, and since
    /// a PR now survives an unknown branch, deleting a worktree that was mid-rebase mutates neither map:
    /// its PR would linger (and the CI poller would keep `gh pr view`-ing a directory that's gone) until
    /// the next foreground return. Publishing here also re-scopes that poller, via the view's
    /// `pullRequestByID` hook.
    func prune(keeping ids: Set<Workspace.ID>) {
        lastScanByID = lastScanByID.filter { ids.contains($0.key) }
        let next = pullRequestByID.filter { ids.contains($0.key) }
        guard next != pullRequestByID else { return }
        // A refresh already in flight captured its scope *before* this removal, so its `apply` would put
        // the pruned PR straight back. Tick the shared clock to supersede it — only when the prune really
        // drops something, so a reorder or rename can't cost an in-flight `gh` batch.
        _ = refresher.tick()
        pullRequestByID = next
    }

    /// Manually re-discover one worktree's PR now (the row's "Check PR state" override): re-query its
    /// branch and update just this id's entry, so a PR opened/reopened/closed since the last lifecycle
    /// refresh is picked up on demand rather than waiting for a foreground pass. Ticks the shared clock so
    /// an in-flight bulk `refresh` can't clobber this targeted result.
    func recheck(_ worktree: Workspace, branch: String) async {
        let token = refresher.tick()
        let url = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
        let result = await WorktreePullRequestsReader.read(
            repoRoot: url, gh: worktree.resolvedGhCommand,
            remote: worktree.resolvedRemoteCommand, branch: branch)
        // A bulk `refresh` (or a later recheck) started during our `await` has superseded us — drop this
        // stale result rather than clobbering the newer map.
        guard refresher.isCurrent(token) else { return }
        switch result {
        case .found(let pr):
            pullRequestByID[worktree.id] = pr
        case .absent:
            pullRequestByID.removeValue(forKey: worktree.id)
        case .failed:
            return // a failed manual re-check leaves the row as-is rather than blanking it
        }
        // A definitive re-check is a fresh scan, so a refresh right after doesn't immediately re-query it.
        lastScanByID[worktree.id] = ScanStamp(branch: branch, at: Date())
    }
}
