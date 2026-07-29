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
    /// Last-read branch name per worktree id. A missing id (not yet refreshed) or a detached HEAD
    /// reads as "no known branch", so the row falls back to the directory name until a branch lands.
    @Published private(set) var branchByID: [Workspace.ID: String] = [:]

    /// The shared "newest snapshot wins" guard: refreshes run concurrently and replace the map
    /// wholesale, so a slower older one could otherwise land last and clobber a newer result. Same guard
    /// as `GitRepositoryDetector` — see `GenerationalRefresh`.
    private let refresher = GenerationalRefresh()

    /// Recompute the branch name for every git worktree in `workspaces` (those with a `parentID` that
    /// aren't plain non-git worktrees) and republish. Top-level workspaces are skipped — only worktree
    /// rows are labelled by branch — as are plain worktrees (f-189), which have no branch. The
    /// `git symbolic-ref` reads run off the main thread and concurrently (each is a process fork, so a
    /// task group keeps a slow one from serializing the rest — matching the "don't block on slow git"
    /// intent); the result replaces the map wholesale on the main actor, so ids for worktrees that no
    /// longer exist are dropped.
    func refresh(_ workspaces: [Workspace]) {
        // Capture the plain (id, path) pairs — Sendable value types — so the detached task group
        // doesn't close over the `Workspace` structs.
        // Plain (non-git) worktrees (f-189) share a non-git folder with no branch to read, so a
        // `git symbolic-ref` there would just fork a process to fail — skip them.
        let worktrees = workspaces
            .filter { $0.parentID != nil && !$0.isPlainWorktree }
            .map { (id: $0.id, path: $0.expandedPath) }
        refresher.run {
            var computed: [Workspace.ID: String] = [:]
            await withTaskGroup(of: (Workspace.ID, String?).self) { group in
                for worktree in worktrees {
                    group.addTask {
                        let url = URL(fileURLWithPath: worktree.path, isDirectory: true)
                        return (worktree.id, await GitWorktreeService.currentBranch(at: url))
                    }
                }
                for await (id, branch) in group {
                    if let branch { computed[id] = branch }
                }
            }
            return computed
        } apply: { computed in
            // Skip a no-op publish so refresh ticks that change nothing don't churn the sidebar.
            guard computed != self.branchByID else { return }
            Diag.log.debug("publish branch n=\(computed.count, privacy: .public)")
            self.branchByID = computed
        }
    }
}
