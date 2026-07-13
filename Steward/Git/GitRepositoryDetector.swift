import Foundation

/// Caches per-workspace git-repository detection so the sidebar's `GitBadge` never runs a
/// filesystem `stat` on the main thread during layout.
///
/// `WorkspaceRow` observes the shared session manager, so *any* workspace's running/attention
/// change re-renders *every* row. Reading `Workspace.isGitRepository` inline (as the row first
/// did) meant one `stat` syscall per row on each of those re-renders — bounded, but scaling
/// with row count and able to stall the UI for a workspace on a slow or unmounted network
/// volume. Instead, detection runs only at explicit refresh points (see `WorkspaceListView`:
/// the list loading/changing and the app returning to the foreground — a folder may have been
/// `git init`-ed while the user was away), off the main thread, and publishes a plain
/// `[Workspace.ID: Bool]` the rows read for free.
@MainActor
final class GitRepositoryDetector: ObservableObject {
    /// Last-detected git status per workspace id. A missing id reads as "not (yet) a repo", so
    /// the badge simply stays hidden until the first refresh lands.
    @Published private(set) var isGitRepository: [Workspace.ID: Bool] = [:]

    /// The shared "newest snapshot wins" guard: refreshes run concurrently and replace the map
    /// wholesale, so a slower older one could otherwise land last and clobber a newer result
    /// (dropping a just-added workspace's badge). See `GenerationalRefresh`.
    private let refresher = GenerationalRefresh()

    /// Recompute detection for `workspaces` and republish. The `stat` per workspace runs off
    /// the main thread (a workspace on a slow/unmounted volume would otherwise block layout);
    /// the result replaces the map wholesale on the main actor, so ids for workspaces that no
    /// longer exist are dropped.
    func refresh(_ workspaces: [Workspace]) {
        refresher.run {
            Self.detect(workspaces)
        } apply: { computed in
            // Skip a no-op publish so `controlActiveState` ticks that change nothing don't churn.
            guard computed != self.isGitRepository else { return }
            self.isGitRepository = computed
        }
    }

    /// Pure detection over a set of workspaces — factored out so it can run off the main thread
    /// and be unit-tested directly without the async hop. Delegates to `Workspace.isGitRepository`
    /// so the `.git`-existence heuristic stays defined in one place.
    nonisolated static func detect(_ workspaces: [Workspace]) -> [Workspace.ID: Bool] {
        var result: [Workspace.ID: Bool] = [:]
        for workspace in workspaces {
            result[workspace.id] = workspace.isGitRepository
        }
        return result
    }
}
