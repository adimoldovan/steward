import Combine
import Foundation

/// Keeps the sidebar's worktree branch labels (#72) live when a branch is renamed — or switched — in
/// a terminal *inside the app*, closing the gap left by `WorktreeBranchDetector` only refreshing at
/// lifecycle points (list change, foreground return, in-app rename). A branch change touches git
/// refs/HEAD, not the working tree, so the per-workspace `FileSystemWatcher` — which watches only the
/// *selected* workspace's working-tree subtree — can't see it, and a linked worktree's HEAD lives
/// under the *parent* repo's `.git` anyway, outside that subtree.
///
/// So this watches each top-level repo's `.git` directory instead: it holds `HEAD`, `refs/heads`, and
/// every linked worktree's `worktrees/<name>/HEAD`, so a branch change for the repo *or any of its
/// worktrees* funnels through it. FSEvents fires on every `.git` write, so a path filter keeps only
/// the branch-ref-relevant ones and bumps `changeCount`; the view rereads `WorktreeBranchDetector`
/// off that token, exactly as `ChangedFilesView` refreshes off the file watcher's token. One
/// `FileSystemWatcher` per repo, reusing that class's tested FSEvents plumbing.
@MainActor
final class WorktreeBranchWatcher: ObservableObject {
    /// Bumped once per coalesced batch of branch-ref changes under any watched repo's `.git`. The view
    /// rereads worktree branches when this advances; an `Int` token keeps the trigger independent of
    /// *which* repo changed — any of them can rename a branch a worktree row shows.
    @Published private(set) var changeCount = 0

    /// One `.git` watcher per watched repo, keyed by the repo workspace's id and tagged with the
    /// `.git` path it watches, so `sync` can tell when a repo's path moved and rebuild its watcher.
    private var watchers: [Workspace.ID: (gitDir: URL, watcher: FileSystemWatcher)] = [:]

    /// The Combine subscription draining each watcher's change batches into `changeCount`, keyed like
    /// `watchers` so a dropped repo's subscription tears down with its watcher.
    private var subscriptions: [Workspace.ID: AnyCancellable] = [:]

    /// Reconcile the live watchers to `repos` (each a top-level git repo's id and its `.git`
    /// directory): drop watchers for repos no longer present or whose `.git` moved, and start one for
    /// each newly-present repo. Idempotent for an unchanged set, so it's safe to call on every
    /// workspace-list change.
    func sync(_ repos: [(id: Workspace.ID, gitDir: URL)]) {
        let wanted = Dictionary(repos.map { ($0.id, $0.gitDir) }, uniquingKeysWith: { first, _ in first })

        for (id, existing) in watchers where wanted[id] != existing.gitDir {
            watchers[id] = nil
            subscriptions[id] = nil
        }

        for (id, gitDir) in wanted where watchers[id] == nil {
            let watcher = FileSystemWatcher(root: gitDir)
            watchers[id] = (gitDir, watcher)
            subscriptions[id] = watcher.fileChanges.sink { [weak self] paths in
                guard paths.contains(where: Self.isBranchRefPath) else { return }
                self?.changeCount &+= 1
            }
        }
    }

    /// Whether an FSEvents path under a repo's `.git` is one a branch *name* change would touch — the
    /// symbolic `HEAD` (the repo's or a per-worktree `worktrees/<name>/HEAD`), a loose ref under
    /// `refs/heads/`, or the `packed-refs` file a rename rewrites. Filtering to these keeps the far
    /// more frequent `.git` writes (the index, `FETCH_HEAD`, object files, `logs/`) from churning the
    /// sidebar. `logs/HEAD` also ends in `HEAD`, so an occasional harmless extra read slips through —
    /// `WorktreeBranchDetector` dedupes a no-op refresh, so it costs nothing visible.
    nonisolated static func isBranchRefPath(_ path: String) -> Bool {
        let name = (path as NSString).lastPathComponent
        return name == "HEAD" || name == "packed-refs" || path.contains("/refs/heads/")
    }
}
