import Foundation

/// Caches the pull request (if any) tracked by each git worktree's branch so a worktree sidebar row can
/// show a `PR #NNN` line with a merged/closed badge (f-116, f-119) without shelling out to `gh` on the
/// main thread during layout.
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
/// rather than re-reading it. One `gh pr list` runs per parent repo (worktrees of one repo share a
/// remote), not one per worktree.
@MainActor
final class WorktreePullRequestDetector: ObservableObject {
    /// The PR per worktree id. A missing id means "no PR on this worktree's branch" (or not yet
    /// refreshed), so the row shows no PR line.
    @Published private(set) var pullRequestByID: [Workspace.ID: WorktreePullRequest] = [:]

    /// Monotonic token identifying the most recently *started* refresh, so a slow older `gh` read can't
    /// land last and clobber a newer result. Same guard as `WorktreeBranchDetector`.
    private var generation = 0

    /// One repo's worktrees to resolve in a single `gh pr list`: where to run `gh`, which alias, and the
    /// (id, branch) pairs to match against the head branches it returns.
    private struct RepoGroup: Sendable {
        let repoPath: String
        let gh: String
        let items: [(id: Workspace.ID, branch: String)]
    }

    /// Recompute each worktree's PR from `branches` (the live branch per worktree id, from
    /// `WorktreeBranchDetector`) and republish. Worktrees whose branch isn't known yet are skipped —
    /// there's nothing to match a PR head against — and picked up on the next refresh once their branch
    /// lands. `gh` runs off the main thread, one call per parent repo, concurrently so a slow repo can't
    /// serialize the rest; the result replaces the map wholesale on the main actor, dropping ids for
    /// worktrees that no longer exist.
    func refresh(_ workspaces: [Workspace], branches: [Workspace.ID: String]) {
        generation &+= 1
        let token = generation

        // Group worktrees (those with a parentID) by their parent repo, keeping one representative path
        // and gh alias per repo. Only worktrees whose branch is known can match a PR head.
        var repoByParent: [String: (path: String, gh: String)] = [:]
        var itemsByParent: [String: [(id: Workspace.ID, branch: String)]] = [:]
        for worktree in workspaces {
            guard let parentID = worktree.parentID, let branch = branches[worktree.id] else { continue }
            if repoByParent[parentID] == nil {
                repoByParent[parentID] = (worktree.expandedPath, worktree.resolvedGhCommand)
            }
            itemsByParent[parentID, default: []].append((worktree.id, branch))
        }
        let groups = repoByParent.map { parentID, repo in
            RepoGroup(repoPath: repo.path, gh: repo.gh, items: itemsByParent[parentID] ?? [])
        }

        Task.detached(priority: .utility) {
            var computed: [Workspace.ID: WorktreePullRequest] = [:]
            await withTaskGroup(of: [Workspace.ID: WorktreePullRequest].self) { group in
                for repo in groups {
                    group.addTask {
                        let url = URL(fileURLWithPath: repo.repoPath, isDirectory: true)
                        let prsByHead = await WorktreePullRequestsReader.read(repoRoot: url, gh: repo.gh)
                        var mapped: [Workspace.ID: WorktreePullRequest] = [:]
                        for item in repo.items {
                            if let pr = prsByHead[item.branch] { mapped[item.id] = pr }
                        }
                        return mapped
                    }
                }
                for await mapped in group {
                    computed.merge(mapped) { _, new in new }
                }
            }
            await MainActor.run {
                // Drop a stale snapshot (a newer refresh started after this one) and skip a no-op publish
                // so refresh ticks that change nothing don't churn the sidebar.
                guard token == self.generation, computed != self.pullRequestByID else { return }
                self.pullRequestByID = computed
            }
        }
    }

    /// Manually re-discover one worktree's PR now (the row's "Check PR state" override): re-list its repo
    /// and update just this id's entry, so a PR opened/reopened/closed since the last lifecycle refresh is
    /// picked up on demand rather than waiting for a foreground pass. Bumps `generation` so an in-flight
    /// bulk `refresh` can't clobber this targeted result.
    func recheck(_ worktree: Workspace, branch: String) async {
        generation &+= 1
        let token = generation
        let url = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
        let prsByHead = await WorktreePullRequestsReader.read(repoRoot: url, gh: worktree.resolvedGhCommand)
        // A bulk `refresh` (or a later recheck) started during our `await` has superseded us — drop this
        // stale result rather than clobbering the newer map.
        guard token == generation else { return }
        if let pr = prsByHead[branch] {
            pullRequestByID[worktree.id] = pr
        } else {
            pullRequestByID.removeValue(forKey: worktree.id)
        }
    }
}
