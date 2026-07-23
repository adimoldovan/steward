import Foundation

/// Caches the pull request (if any) tracked by each git worktree's branch so a worktree sidebar row can
/// show a `#NNN <title>` line with a merged/closed badge (f-116, f-119, f-191) without shelling out to
/// `gh` on the main thread during layout.
///
/// Mirrors `WorktreeBranchDetector`: detection runs only at explicit refresh points — the list
/// loading/changing, the app returning to the foreground, and after a real branch change — off the main
/// thread, publishing a plain `[Workspace.ID: WorktreePullRequest]` the rows read for free. There is
/// deliberately *no* periodic polling: a PR is a rarely-changing fact, and re-reading on foreground
/// catches a merge/close (which now flips the badge rather than dropping the line), so a timer would
/// only add `gh`/API rate-limit pressure.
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

    /// One worktree's `gh pr list --head` query: where to run `gh`, which alias, and the branch to
    /// resolve for which worktree id.
    private struct Item: Sendable {
        let id: Workspace.ID
        let path: String
        let gh: String
        let branch: String
    }

    /// Recompute each worktree's PR from `branches` (the live branch per worktree id, from
    /// `WorktreeBranchDetector`) and republish. Worktrees whose branch isn't known yet are skipped —
    /// there's nothing to look a PR up by — and picked up on the next refresh once their branch lands.
    /// `gh` runs off the main thread, one `--head` call per worktree, concurrently so a slow query can't
    /// serialize the rest; the result replaces the map wholesale on the main actor, dropping ids for
    /// worktrees that no longer exist.
    func refresh(_ workspaces: [Workspace], branches: [Workspace.ID: String]) {
        let items = workspaces.compactMap { worktree -> Item? in
            guard worktree.parentID != nil, let branch = branches[worktree.id] else { return nil }
            return Item(
                id: worktree.id, path: worktree.expandedPath,
                gh: worktree.resolvedGhCommand, branch: branch)
        }

        refresher.run {
            var computed: [Workspace.ID: WorktreePullRequest] = [:]
            await withTaskGroup(of: (Workspace.ID, WorktreePullRequest?).self) { group in
                for item in items {
                    group.addTask {
                        let url = URL(fileURLWithPath: item.path, isDirectory: true)
                        return (item.id, await WorktreePullRequestsReader.read(
                            repoRoot: url, gh: item.gh, branch: item.branch))
                    }
                }
                for await (id, pr) in group {
                    if let pr { computed[id] = pr }
                }
            }
            return computed
        } apply: { computed in
            // Skip a no-op publish so refresh ticks that change nothing don't churn the sidebar.
            guard computed != self.pullRequestByID else { return }
            self.pullRequestByID = computed
        }
    }

    /// Manually re-discover one worktree's PR now (the row's "Check PR state" override): re-query its
    /// branch and update just this id's entry, so a PR opened/reopened/closed since the last lifecycle
    /// refresh is picked up on demand rather than waiting for a foreground pass. Ticks the shared clock so
    /// an in-flight bulk `refresh` can't clobber this targeted result.
    func recheck(_ worktree: Workspace, branch: String) async {
        let token = refresher.tick()
        let url = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
        let pr = await WorktreePullRequestsReader.read(
            repoRoot: url, gh: worktree.resolvedGhCommand, branch: branch)
        // A bulk `refresh` (or a later recheck) started during our `await` has superseded us — drop this
        // stale result rather than clobbering the newer map.
        guard refresher.isCurrent(token) else { return }
        if let pr {
            pullRequestByID[worktree.id] = pr
        } else {
            pullRequestByID.removeValue(forKey: worktree.id)
        }
    }
}
