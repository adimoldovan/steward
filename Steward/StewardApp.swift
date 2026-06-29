import SwiftUI

@main
struct StewardApp: App {
    /// One hardcoded workspace until the sidebar (#7) drives selection from the store.
    /// `TerminalSessionManager` keys its retained session off this `id`.
    private static let hardcodedWorkspace = Workspace(
        id: "steward",
        name: "Steward",
        path: "~/code/ghcom/adimoldovan/steward",
        type: .code,
        claudeCommand: "claude"
    )

    var body: some Scene {
        WindowGroup {
            WorkspaceView(workspace: Self.hardcodedWorkspace)
                .frame(minWidth: 900, minHeight: 520)
        }
    }
}
