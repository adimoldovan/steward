import Foundation

/// The per-workspace cleanup that runs when a workspace is deleted: tear down its live terminal
/// session and its files session (reclaiming detached child processes and persisted open files),
/// and reclaim its persisted split-layout keys. Extracted from `WorkspaceListView.deleteWorkspaces`
/// into this single seam so the *full set* of evictions is unit-testable — the delete path itself is
/// only reachable through the sidebar's delete-row interaction, so a regression that dropped or
/// reordered one of these calls would otherwise slip straight past the unit tests (#53).
enum WorkspaceEvictor {
    /// Reclaim every piece of persisted state workspace `id` leaves behind. The collaborators are
    /// injectable so tests can drive throwaway managers and a throwaway `UserDefaults` suite instead
    /// of the process-wide singletons; production calls with the shared instances and `.standard`.
    @MainActor
    static func evictPersistedState(
        for id: Workspace.ID,
        terminals: TerminalSessionManager = .shared,
        files: WorkspaceFilesManager = .shared,
        defaults: UserDefaults = .standard
    ) {
        // Evict the live terminal session so its detached `claude`/shell child processes are
        // reclaimed — the store mutation alone would drop the row but leave the session (and its
        // processes) orphaned in the manager with no UI to reach.
        terminals.evict(id)
        // Drop the workspace's files session and its persisted open files, so a later workspace
        // reusing the id doesn't inherit the deleted one's tabs (#38).
        files.evict(id)
        // And reclaim its persisted split-layout keys (divider positions + seed flags) so they
        // don't linger in UserDefaults forever (#30).
        SplitView.evictPersistedLayout(for: id, from: defaults)
    }
}
