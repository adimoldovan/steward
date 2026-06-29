import SwiftUI

@main
struct StewardApp: App {
    /// The single source of truth for the workspace list, loaded from the hand-editable
    /// JSON5 config and observed by the sidebar. `@StateObject` so it's created once and
    /// owned for the app's lifetime.
    @StateObject private var store = WorkspaceStore()

    var body: some Scene {
        WindowGroup {
            WorkspaceListView(store: store)
                .frame(minWidth: 900, minHeight: 520)
        }
    }
}
