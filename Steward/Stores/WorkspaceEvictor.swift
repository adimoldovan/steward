import Foundation

/// The per-workspace cleanup that runs when a workspace is deleted: tear down its live terminal
/// session and its files session (reclaiming detached child processes and persisted open files),
/// and reclaim its persisted split-layout keys. Extracted from `WorkspaceListView.deleteRoots`
/// into this single seam so the *full set* of evictions is unit-testable — the delete path itself is
/// only reachable through the sidebar (the Delete key, or the row's "Remove from Steward…", f-247), so
/// a regression that dropped or reordered one of these calls would otherwise slip straight past the
/// unit tests (#53).
enum WorkspaceEvictor {
    /// Confirm-then-evict for the whole set of workspaces a delete removes (f-82, f-172). Deleting evicts
    /// each workspace's files session, dropping every open editor buffer — and, even with nothing dirty,
    /// tears down live sessions/tabs/layout with no undo — so, like quit (#47) and dirty-tab-close (#23),
    /// the delete is confirmed *before* any eviction. `confirm` is handed the dirty buffers scoped to
    /// exactly `ids` (root + its worktree children — the same set that gets evicted) and the `summary`
    /// (root names + worktree count) for the clean-removal wording, and returns whether the delete may
    /// proceed; on abort (Cancel / failed-save) nothing is evicted and `false` is returned, so the caller
    /// leaves the store rows in place.
    ///
    /// The guard-before-evict ordering *is* the fix, and the delete path is only reachable through the
    /// sidebar row — so it lives in this tested seam alongside `evictPersistedState` rather than inline,
    /// where it would slip past the unit tests (the #53 rationale, now covering f-82/f-172 too). The
    /// collaborators and `confirm` are injectable so tests drive throwaway managers and a stub prompt;
    /// production defaults to the shared managers and the real `WorkspaceDeletionGuard` alert.
    @MainActor
    static func confirmAndEvict(
        ids: Set<Workspace.ID>,
        summary: WorkspaceDeletionGuard.DeletionSummary,
        terminals: TerminalSessionManager = .shared,
        files: WorkspaceFilesManager = .shared,
        defaults: UserDefaults = .standard,
        confirm: @MainActor ([FileDocument], WorkspaceDeletionGuard.DeletionSummary) -> Bool
            = { WorkspaceDeletionGuard.confirm(dirtyDocuments: $0, summary: $1) }
    ) -> Bool {
        guard confirm(files.dirtyDocuments(in: ids), summary) else { return false }
        for id in ids {
            evictPersistedState(for: id, terminals: terminals, files: files, defaults: defaults)
        }
        return true
    }

    /// Confirm the *interactive* permanent-delete of an archived worktree before its files session is
    /// evicted (f-108) — a follow-up to `confirmAndEvict`'s workspace-delete guard. Archiving a worktree
    /// keeps its files session alive (only the terminal session is torn down), so an archived worktree
    /// can still hold unsaved editor buffers; the permanent-delete's eviction (`evictPersistedState`)
    /// would drop them. And because an unsaved buffer leaves the file unchanged on disk, non-force
    /// `git worktree remove` *succeeds* rather than refusing — nothing else catches it. So confirm the
    /// discard first, scoped to just this worktree's dirty buffers, and return whether to proceed.
    ///
    /// `force == true` is the auto-purge disposing of week-old archives — deliberate, and it must never
    /// prompt — so it proceeds unconditionally without even reading the dirty set. Only the interactive
    /// Delete (force=false) confirms. Lives in this tested seam (like `confirmAndEvict`) rather than as
    /// an untested one-liner buried in the view's private delete path (the #53 / f-82 rationale). The
    /// collaborators are injectable so tests drive a throwaway manager and a stub prompt.
    @MainActor
    static func confirmDeletingArchivedWorktree(
        id: Workspace.ID,
        force: Bool,
        files: WorkspaceFilesManager = .shared,
        confirm: @MainActor ([FileDocument]) -> Bool = {
            WorkspaceDeletionGuard.confirmPermanentWorktreeDelete(dirtyDocuments: $0)
        }
    ) -> Bool {
        guard !force else { return true }
        return confirm(files.dirtyDocuments(in: [id]))
    }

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
        // Detach its live splits first. The detail view is dismantled *after* this runs, and a split
        // still carrying the deleted workspace's autosave name would write its frames — and, if the
        // Activity pane was open, its remembered height (f-251) — straight back under an id that no
        // longer exists, re-leaking exactly what the cleanup below reclaims.
        for name in SplitView.persistedAutosaveNames(for: id) {
            SplitViewController.liveController(forAutosaveName: name)?.splitView.autosaveName = nil
        }
        // And reclaim its persisted split-layout keys (divider positions + seed flags) so they
        // don't linger in UserDefaults forever (#30).
        SplitView.evictPersistedLayout(for: id, from: defaults)
    }
}
