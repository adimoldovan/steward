import SwiftUI

@main
struct StewardApp: App {
    var body: some Scene {
        WindowGroup {
            WorkspaceView()
                .frame(minWidth: 900, minHeight: 520)
        }
    }
}
