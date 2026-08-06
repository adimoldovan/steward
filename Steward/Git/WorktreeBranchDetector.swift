import Foundation

/// Caches the live branch name of each git worktree so the sidebar can label a worktree row by its
/// current branch (#72) without shelling out to `git` on the main thread during layout.
///
/// The worktree's *directory* stays fixed as its stable identity (moving it would break the live
/// terminals/browser/viewer rooted there), so a renamed branch can't be read from the path — it has
/// to come from git. Reading it inline per render would run a `git symbolic-ref` syscall on every
/// re-render (and `WorktreeRow` re-renders on any session change, like `WorkspaceRow`), so instead
/// detection runs only at explicit refresh points — the list loading/changing, the app returning to
/// the foreground, and right after a rename — off the main thread, publishing a plain
/// `[Workspace.ID: String]` the rows read for free. Mirrors `GitRepositoryDetector`.
@MainActor
final class WorktreeBranchDetector: ObservableObject {
    /// Last-read branch name per worktree id. A missing id (not yet refreshed, or a worktree git says
    /// has no branch) reads as "no known branch", so the row falls back to the directory name. A read
    /// that *failed* never blanks a known branch — see `merge`.
    @Published private(set) var branchByID: [Workspace.ID: String] = [:]

    /// The shared "newest snapshot wins" guard: refreshes run concurrently, so a slower older one could
    /// otherwise land last and clobber a newer result. Same guard as `GitRepositoryDetector` — see
    /// `GenerationalRefresh`.
    private let refresher = GenerationalRefresh()

    /// Recompute the branch name for every *live* git worktree in `workspaces` (those with a `parentID`
    /// that aren't plain non-git worktrees and aren't archived) and republish. Top-level workspaces are
    /// skipped — only worktree rows are labelled by branch — as are plain worktrees (f-189), which have
    /// no branch. The `git symbolic-ref` reads run off the main thread and concurrently (each is a
    /// process fork, so a task group keeps a slow one from serializing the rest — matching the "don't
    /// block on slow git" intent); the results are folded into the map on the main actor by `merge`, so
    /// ids for worktrees that no longer exist are dropped while a worktree whose read *failed* keeps its
    /// last-known branch.
    func refresh(_ workspaces: [Workspace]) {
        let worktrees = Self.scanTargets(workspaces)
        let liveIDs = Set(worktrees.map(\.id))
        refresher.run {
            var computed: [Workspace.ID: GitWorktreeService.BranchRead] = [:]
            await withTaskGroup(of: (Workspace.ID, GitWorktreeService.BranchRead).self) { group in
                for worktree in worktrees {
                    group.addTask {
                        let url = URL(fileURLWithPath: worktree.path, isDirectory: true)
                        return (worktree.id, await GitWorktreeService.readBranch(at: url))
                    }
                }
                for await (id, read) in group { computed[id] = read }
            }
            return computed
        } apply: { computed in
            let next = Self.merge(current: self.branchByID, liveIDs: liveIDs, results: computed)
            // Skip a no-op publish so refresh ticks that change nothing don't churn the sidebar.
            guard next != self.branchByID else { return }
            Diag.log.debug("publish branch n=\(next.count, privacy: .public)")
            self.branchByID = next
        }
    }

    /// The worktrees to read a branch for, as plain (id, path) pairs — Sendable value types, so the
    /// detached task group doesn't close over the `Workspace` structs. Two exclusions:
    ///
    /// - **Plain (non-git) worktrees** (f-189) share a non-git folder with no branch to read, so a
    ///   `git symbolic-ref` there would just fork a process to fail.
    /// - **Archived worktrees** (#89) draw no sidebar row, so nothing reads their branch — and dropping
    ///   them is what stops the `gh` chain hanging off this map (f-239): the archive removes the id from
    ///   `branchByID`, which re-runs PR discovery, which re-scopes the CI poll; an unarchive walks the
    ///   same path back. (The sidebar prunes the PR map on the store change too, so that re-scope doesn't
    ///   *depend* on this read landing — see `WorkspaceListView.pruneDetectors`.) The one thing this
    ///   costs is the rename sheet's collision hint: an archived worktree's branch no longer appears in
    ///   `usedBranchNames`, so renaming onto it is caught by `git branch -m` refusing an existing name
    ///   rather than inline (f-182) — best-effort by design, since the cache never covered untracked
    ///   local branches either.
    ///
    /// Pure, so the scoping is unit-testable without git.
    nonisolated static func scanTargets(_ workspaces: [Workspace]) -> [(id: Workspace.ID, path: String)] {
        workspaces.filter(\.isLiveGitWorktree).map { (id: $0.id, path: $0.expandedPath) }
    }

    /// Fold a batch of `git symbolic-ref` reads into the branch map, the same three-way way
    /// `WorktreePullRequestDetector.merge` folds its `gh` reads: start from the current map minus the ids
    /// no longer in `liveIDs` (removed worktrees), then let a `found` branch update, a definitive
    /// `absent` clear the entry, and a `failed` read keep the last-known branch.
    ///
    /// That last case is the point. `symbolic-ref` can't be run for a moment (a git launch failure), and
    /// this map is the root of the sidebar's whole GitHub chain — the PR detector matches by branch and
    /// the CI poller is scoped by the PRs it finds — so blanking an entry for one tick used to cascade
    /// into the row's PR line, its CI dot, and the workspace's pinned "Pull Request" tab all vanishing
    /// until the next `gh` round-trip brought them back. Stale beats gone. A *detached* HEAD still
    /// clears (git answered), so a worktree parked mid-rebase or on a tag correctly falls back to its
    /// directory name rather than naming a branch it isn't on. Pure, so the policy is unit-testable
    /// without git.
    nonisolated static func merge(
        current: [Workspace.ID: String],
        liveIDs: Set<Workspace.ID>,
        results: [Workspace.ID: GitWorktreeService.BranchRead]
    ) -> [Workspace.ID: String] {
        var next = current.filter { liveIDs.contains($0.key) }
        for (id, result) in results where liveIDs.contains(id) {
            switch result {
            case .found(let branch): next[id] = branch
            case .absent: next.removeValue(forKey: id)
            case .failed: break // keep the carried-forward value rather than blanking the row
            }
        }
        return next
    }
}
