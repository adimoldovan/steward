import Foundation

/// Remembers which workspaces were *active* — had at least one running pane — so a relaunch brings
/// them back instead of opening onto a list of cold rows the user has to find and click again (f-257).
///
/// The remembered set is `TerminalSessionManager.runningWorkspaceIDs`, the app's own notion of active
/// (it colors the sidebar row and drives the active-only filter, f-102). Deliberately *not*
/// `openWorkspaceIDs`: a session the user sent to idle (f-72), or that the idle sweep reclaimed (#17),
/// stays cached but stopped — restoring those would undo an explicit stop.
///
/// It lives in `UserDefaults`, not `workspaces.json`: this is per-machine session state, not
/// hand-editable configuration. The list is rewritten whenever the running set changes, so it needs
/// no eviction hook — a deleted workspace drops out as soon as `WorkspaceEvictor` stops its session.
///
/// The spawn loop lives here too, rather than inline in the sidebar: restoring spans seconds during
/// which the workspace list can change under it, and that staleness is only testable through a seam
/// (the same reason `WorkspaceEvictor` exists, #53).
enum ActiveWorkspaceRestore {
    /// Whether a restore is walking its list right now, and so whether persistence is suspended.
    /// Process-wide rather than `WorkspaceListView` `@State`, because that is per *window*: File ▸ New
    /// Window gets a fresh view with fresh state, which would run a second restore and — worse — keep
    /// suppressing the save long after launch, while the first window's list had already settled.
    @MainActor private(set) static var isRestoring = false

    /// Whether the one restore this process gets has been claimed.
    @MainActor private static var hasRestored = false

    /// Claim that one restore, suspending persistence until `endRestore()`. Returns false — and changes
    /// nothing — when a restore has already run, which is what stops a second window from repeating it.
    @MainActor
    static func beginRestore() -> Bool {
        guard !hasRestored else { return false }
        hasRestored = true
        isRestoring = true
        return true
    }

    /// Resume persistence once the restore has finished, however it ended.
    @MainActor
    static func endRestore() { isRestoring = false }

    /// Release the claim so another restore can be made. Only the tests need this: they run inside a
    /// real app instance whose sidebar has already claimed this process's restore.
    @MainActor
    static func releaseClaim() {
        hasRestored = false
        isRestoring = false
    }

    /// `UserDefaults` key holding the remembered ids. A single app-wide list, unlike the per-workspace
    /// keys `WorkspaceFilesManager`/`SplitView` write.
    static let defaultsKey = "steward.activeWorkspaces"

    /// Gap between successive session spawns on restore. Each one starts a `claude` and a login shell,
    /// so restoring a dozen at once would land a dozen node startups on the launch the user is waiting
    /// for; spacing them keeps the first frames responsive at the cost of a slower full restore.
    static let spawnStagger: Duration = .seconds(1)

    /// `UserDefaults.standard`, or nil under any kind of test run — which disables the feature whole,
    /// since a nil store restores nothing and remembers nothing.
    ///
    /// The unit tests host a *real* instance of the app, whose sidebar runs this like any launch: left
    /// enabled it would spawn the developer's own workspaces (a `claude` each) partway through the suite
    /// and rewrite their remembered set from whatever happened to be running in that host. The UI-testing
    /// half of the rule is `WorkspaceFilesManager`'s, forwarded rather than re-derived.
    @MainActor
    static var defaultDefaults: UserDefaults? {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else {
            return nil
        }
        return WorkspaceFilesManager.defaultDefaults
    }

    /// Record the currently-active workspaces, replacing whatever was remembered. No-op when
    /// persistence is disabled.
    static func save(_ ids: Set<Workspace.ID>, to defaults: UserDefaults?) {
        defaults?.set(Array(ids), forKey: defaultsKey)
    }

    /// Record the active set — unless this run has opened no session at all, in which case it has
    /// nothing to report and an empty write would erase what the last run knew. That case is not
    /// hypothetical: a `workspaces.json` with a stray brace leaves the store holding an empty list (it
    /// refuses to clobber the file, `WorkspaceStore.load`), so nothing restores and nothing opens — and
    /// a blind save would cost the user their remembered workspaces on top of the typo.
    ///
    /// Only the unconditional writes need this. The sidebar's change hook fires on a *transition*, which
    /// is proof in itself that a session ran this run — including the last one, whose delete clears both
    /// sets and must still be recorded.
    static func record(
        running: Set<Workspace.ID>, opened: Set<Workspace.ID>, to defaults: UserDefaults?
    ) {
        guard !opened.isEmpty else { return }
        save(running, to: defaults)
    }

    /// The ids to re-spawn at launch: those remembered as active that still exist, in the config's own
    /// order so the restore walks the sidebar top-down instead of in the saved set's arbitrary one. An
    /// id deleted since the last run is simply skipped. Empty when nothing was remembered or
    /// persistence is disabled.
    static func restorableIDs(from defaults: UserDefaults?, in workspaces: [Workspace]) -> [Workspace.ID] {
        guard let remembered = defaults?.stringArray(forKey: defaultsKey), !remembered.isEmpty else {
            return []
        }
        let ids = Set(remembered)
        return workspaces.lazy.filter { ids.contains($0.id) }.map(\.id)
    }

    /// Spawn each remembered workspace's session in turn, one per `stagger`.
    ///
    /// `ids` fixes the order up front, but each workspace is looked up *live* at its turn: the loop runs
    /// for seconds, and a workspace deleted or archived meanwhile would otherwise be spawned from the
    /// captured value — a `claude` and a login shell for a row that no longer exists in the sidebar or in
    /// `workspaces.json`, with no UI left to stop them. The live lookup also picks up a settings edit
    /// (e.g. a changed remote command) made while the restore is still walking the list.
    ///
    /// `spawn` and `stagger` are injected so the ordering and staleness rules are testable without
    /// starting real ptys.
    @MainActor
    static func restore(
        ids: [Workspace.ID],
        workspaces: () -> [Workspace],
        stagger: Duration = spawnStagger,
        spawn: (Workspace) -> Void
    ) async {
        var didSpawn = false
        for id in ids {
            // Paced from the *previous* spawn, so an id that turns out to be gone doesn't consume a
            // slot; only a skip at the very end can leave one last gap, which nothing waits on. A
            // cancelled sleep ends the restore rather than dropping the pacing and spawning the rest
            // back to back. The lookup follows the sleep, so it reads the list as it is at the moment
            // of the spawn rather than a second earlier.
            if didSpawn {
                do { try await Task.sleep(for: stagger) } catch { return }
            }
            didSpawn = false
            guard let workspace = workspaces().first(where: { $0.id == id }), !workspace.isArchived
            else { continue }
            spawn(workspace)
            didSpawn = true
        }
    }
}
