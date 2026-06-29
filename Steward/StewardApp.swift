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
    var body: some View {
        Text("Steward")
            .font(.largeTitle)
            .frame(minWidth: 600, minHeight: 400)
    }
}
