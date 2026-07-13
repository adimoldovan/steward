import SwiftUI
import SwiftTerm

/// A reusable SwiftUI pane that renders a live terminal rooted at a workspace path.
///
/// The terminal view is owned by `controller` so it is retained across SwiftUI
/// view recreation; `makeNSView` returns that cached instance rather than building
/// a new one. Resize is handled by SwiftTerm itself via `sizeChanged`.
///
/// Because the vended `NSView` is a single shared instance, a given controller's terminal
/// must be presented in only one place at a time — an `NSView` can live in one view
/// hierarchy. Two simultaneous presentations of the same workspace (e.g. a second window)
/// would make AppKit yank the view between them; not a concern with the current
/// one-detail-view model.
struct TerminalPaneView: NSViewRepresentable {
    @ObservedObject var controller: TerminalController

    // Returns the controller's cached terminal view rather than constructing one, so the
    // same `NSView` (and its running session) is reused every time SwiftUI rebuilds this
    // representable. The controller is retained by `TerminalSessionManager`, so the view
    // outlives the SwiftUI view tree across workspace switches.
    func makeNSView(context: Context) -> ReadyDetectingTerminalView {
        controller.terminalView
    }

    func updateNSView(_ nsView: ReadyDetectingTerminalView, context: Context) {}
}
