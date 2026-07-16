import Combine
import Foundation

/// Owns the file-browser/viewer UI state for every workspace the user has opened, keyed by
/// workspace id — the open tabs, their edit buffers, and which folders are expanded. This is the
/// home for that state *outside* the SwiftUI view tree, so it survives SwiftUI tearing down and
/// rebuilding the workspace detail when the user switches workspaces and back (#38), exactly as
/// `TerminalSessionManager` does for the terminals.
///
/// Each workspace gets a `WorkspaceFilesSession`, created lazily the first time the workspace is
/// shown and retained here until explicitly evicted. `session(for:)` returns the *same* session on
/// every later call — that identity is what keeps open files and expansion alive across switches.
///
/// Open *files* additionally persist across app restarts: the session writes them to `UserDefaults`
/// on change and restores them on creation. Folder expansion is in-memory only (reset on restart),
/// per the issue. A nil `defaults` disables disk persistence entirely (used under UI testing so a
/// prior run's restored tabs can't perturb the file-selection tests).
@MainActor
final class WorkspaceFilesManager {
    /// Process-wide instance. Held for the app's lifetime so sessions outlive any view.
    static let shared = WorkspaceFilesManager()

    /// Live sessions by workspace id. Not `@Published`: nothing in the UI observes the manager
    /// itself — views observe the `FileTabs`/`BrowserExpansion` a session vends.
    private var sessions: [Workspace.ID: WorkspaceFilesSession] = [:]

    /// Where open files are persisted, or nil to disable persistence. Injectable so tests can point
    /// at a throwaway suite; defaults to `.standard`, or nil under UI testing (see the type docs).
    private let defaults: UserDefaults?

    init(defaults: UserDefaults? = WorkspaceFilesManager.defaultDefaults) {
        self.defaults = defaults
    }

    /// `UserDefaults.standard` normally, but nil under UI testing so the file-selection UI tests
    /// always start from a clean slate — a previous run's persisted tabs must not restore and open
    /// files the tests assume are closed.
    static var defaultDefaults: UserDefaults? {
        ProcessInfo.processInfo.environment["STEWARD_UI_TESTING"] == nil ? .standard : nil
    }

    /// The files session for `workspaceID`, creating it on first request (restoring any persisted
    /// open files) and returning the same instance on every later call.
    ///
    /// `defaultBrowserURL` seeds the session's `BrowserController` (f-138) *only* on first creation —
    /// a later call returns the existing session and ignores it, matching the seed-once model (a
    /// same-session settings edit is reconciled live by `FileViewerView`, not here).
    func session(
        for workspaceID: Workspace.ID,
        defaultBrowserURL: String = BrowserController.defaultURL
    ) -> WorkspaceFilesSession {
        if let existing = sessions[workspaceID] { return existing }
        let session = WorkspaceFilesSession(
            workspaceID: workspaceID, defaults: defaults, defaultBrowserURL: defaultBrowserURL
        )
        sessions[workspaceID] = session
        return session
    }

    /// Whether a session has already been created for `id` (without forcing one).
    func hasSession(for id: Workspace.ID) -> Bool { sessions[id] != nil }

    /// Every open buffer with unsaved edits, across all live workspace sessions. The app-quit guard
    /// (#47) reads this to decide whether terminating would silently discard work. Only sessions
    /// already created are consulted — a workspace never opened this run holds no in-memory edits.
    var dirtyDocuments: [FileDocument] {
        sessions.values.flatMap(\.documents.dirtyDocuments)
    }

    /// Every open buffer with unsaved edits belonging to any of `ids` — `dirtyDocuments` scoped to a
    /// subset of workspaces. The workspace-delete guard (f-82) reads this to decide whether deleting
    /// the selected workspace (and its worktree children, whose ids are included) would silently
    /// discard work. Only sessions already created hold buffers, so a workspace never opened this run
    /// contributes none.
    func dirtyDocuments(in ids: Set<Workspace.ID>) -> [FileDocument] {
        ids.compactMap { sessions[$0] }.flatMap(\.documents.dirtyDocuments)
    }

    /// Forget the workspace's files session and drop its persisted open files — called when the
    /// workspace is deleted, so a later workspace reusing the id doesn't inherit stale tabs.
    func evict(_ id: Workspace.ID) {
        sessions[id] = nil
        defaults?.removeObject(forKey: WorkspaceFilesSession.defaultsKey(for: id))
    }
}

/// The file-browser/viewer state backing one workspace: the open `FileTabs`, their `FileDocument`
/// buffers, the per-folder `BrowserExpansion` store, and the in-column web `browser`. Owned by
/// `WorkspaceFilesManager` so all of them survive workspace switches; the open files are also
/// mirrored to `UserDefaults` so they survive an app restart (#38).
@MainActor
final class WorkspaceFilesSession {
    /// The files open as tabs, shared between browser and viewer.
    let tabs = FileTabs()
    /// The editable buffers behind the open tabs.
    let documents = FileDocumentStore()
    /// Which folders are expanded in the browser tree (in-memory only).
    let expansion = BrowserExpansion()
    /// The in-column web browser's controller (card-#131), retained here — not as `FileViewerView`
    /// `@StateObject` — so the User Agent preset, responsive viewport, and loaded page survive a
    /// workspace switch (f-155) rather than resetting each time the `.id`-keyed viewer is rebuilt.
    let browser: BrowserController

    /// A second browser controller backing the pull-request tab (f-197), retained for the same
    /// survives-a-switch reason as `browser`. Independent of `browser` so the PR page and whatever the
    /// user browsed to are two separate pages, not one that reloads as you switch chips. Its `WKWebView`
    /// stays lazy, so a workspace whose PR tab is never opened pays no WebKit cost; `FileViewerView`
    /// seeds its address with the detected PR URL when that lands.
    let pullRequestBrowser = BrowserController()

    private let workspaceID: Workspace.ID
    private let defaults: UserDefaults?
    private var cancellable: AnyCancellable?

    init(workspaceID: Workspace.ID, defaults: UserDefaults?, defaultBrowserURL: String) {
        self.workspaceID = workspaceID
        self.defaults = defaults
        self.browser = BrowserController(defaultURL: defaultBrowserURL)

        restore()
        // Persist whenever the open *files* change. Wired *after* `restore()`, and mapped to the
        // file-only snapshot before `removeDuplicates`, so:
        //   - the first (post-restore) emission is dropped — restoring doesn't rewrite what it read.
        //     `removeDuplicates` *before* `dropFirst` is deliberate: it collapses any duplicate of
        //     that initial snapshot so `dropFirst` always consumes the real restored state, never a
        //     later legitimate change.
        //   - emissions that leave the file snapshot unchanged are skipped — e.g. switching between
        //     or closing diff tabs while no file tab is active (diffs are excluded from the snapshot,
        //     and such moves keep `active` nil). A move that *does* change the snapshot — including
        //     opening a diff while a file is active, which flips `active` from the file to nil — still
        //     writes; the dedup trims redundant writes, it doesn't suppress every diff interaction.
        // The `@Published` publishers deliver the new values, so the snapshot is taken from the
        // emission, not by reading back the (still-updating) properties.
        guard defaults != nil else { return }
        cancellable = tabs.$tabs
            .combineLatest(tabs.$active)
            .map { Self.snapshot(tabs: $0, active: $1) }
            .removeDuplicates()
            .dropFirst()
            .sink { [weak self] snapshot in self?.persist(snapshot) }
    }

    /// `UserDefaults` key under which this workspace's open files are stored. Per-workspace, like
    /// `SplitView`'s per-workspace layout autosave, so files never bleed between workspaces.
    static func defaultsKey(for id: Workspace.ID) -> String { "steward.openFiles.\(id)" }

    /// On-disk shape: the ordered open files (path + preview flag) and the active file's path.
    /// `Equatable` so the persistence pipeline can skip writes when the snapshot is unchanged.
    private struct PersistedFiles: Codable, Equatable {
        struct Tab: Codable, Equatable {
            var path: String
            var preview: Bool
        }
        var tabs: [Tab]
        var active: String?
    }

    /// Restore the open files saved for this workspace, dropping any file that no longer exists on
    /// disk so a deleted/renamed file doesn't reopen as a phantom tab. No-op when persistence is
    /// disabled or nothing was saved.
    private func restore() {
        guard let defaults,
              let data = defaults.data(forKey: Self.defaultsKey(for: workspaceID)),
              let payload = try? JSONDecoder().decode(PersistedFiles.self, from: data) else { return }

        let fileManager = FileManager.default
        let openFiles = payload.tabs.compactMap { tab -> FileTabs.OpenFile? in
            let url = URL(fileURLWithPath: tab.path)
            guard fileManager.fileExists(atPath: url.path) else { return nil }
            return FileTabs.OpenFile(url: url, isPreview: tab.preview)
        }
        guard !openFiles.isEmpty else { return }

        let active = payload.active.map { URL(fileURLWithPath: $0) }
        tabs.restore(openFiles: openFiles, activeURL: active)
    }

    /// The persistable snapshot of the open files: file tabs only (diff tabs are transient git views
    /// and aren't saved). `active` is the active file's path, or nil when the active tab is a diff —
    /// in which case a restart restores the open files but falls back to the last file tab as active
    /// rather than the diff the user was viewing. Pure/`static` so it can sit in the Combine map.
    private static func snapshot(tabs tabsValue: [FileTabs.Tab], active: FileTabs.Content?) -> PersistedFiles {
        let openFiles: [PersistedFiles.Tab] = tabsValue.compactMap { tab in
            guard case .file(let url) = tab.content else { return nil }
            return PersistedFiles.Tab(path: url.path, preview: tab.isPreview)
        }
        let activePath: String?
        if case .file(let url) = active {
            activePath = url.path
        } else {
            activePath = nil
        }
        return PersistedFiles(tabs: openFiles, active: activePath)
    }

    /// Write a snapshot to `UserDefaults`. Encoding failures are swallowed — losing one persistence
    /// write just means the next change re-saves; it never blocks the UI.
    private func persist(_ snapshot: PersistedFiles) {
        guard let defaults, let data = try? JSONEncoder().encode(snapshot) else { return }
        defaults.set(data, forKey: Self.defaultsKey(for: workspaceID))
    }
}
