import SwiftUI

@main
struct StewardApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    // M1: one hardcoded workspace — a free login shell rooted at the home directory.
    // Replaced by the workspace store + two-pane layout in later milestones.
    @StateObject private var terminal = TerminalController(
        path: FileManager.default.homeDirectoryForCurrentUser.path
    )

    var body: some View {
        Group {
            if let error = terminal.startupError {
                Text(error)
                    .foregroundStyle(.red)
                    .padding()
            } else {
                TerminalPaneView(controller: terminal)
            }
        }
        .frame(minWidth: 600, minHeight: 400)
    }
}
