import SwiftUI

@main
struct StewardApp: App {
    /// The single source of truth for the workspace list, loaded from the hand-editable
    /// JSON5 config and observed by the sidebar. `@StateObject` so it's created once and
    /// owned for the app's lifetime.
    @StateObject private var store = WorkspaceStore(configURL: StewardApp.configURL)

    var body: some Scene {
        WindowGroup {
            WorkspaceListView(store: store)
                .frame(minWidth: 900, minHeight: 520)
        }
    }

    /// The workspace config location. Overridable via the `STEWARD_CONFIG_PATH` environment
    /// variable so UI tests can point the app at a throwaway config (and workspace) instead of
    /// the user's real `~/.config/steward/workspaces.json`. Unset in normal runs, so the default
    /// applies.
    private static var configURL: URL {
        if let path = ProcessInfo.processInfo.environment["STEWARD_CONFIG_PATH"], !path.isEmpty {
            return URL(fileURLWithPath: path)
        }
        return WorkspaceStore.defaultConfigURL
    }
}
