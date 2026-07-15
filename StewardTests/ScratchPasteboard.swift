import AppKit
import XCTest

extension XCTestCase {
    /// Run `body` with a private, throwaway pasteboard so a test never touches — or depends on — the
    /// shared system clipboard. `withUniqueName()` mints a guaranteed-unique board; it is released
    /// afterwards so a run doesn't accumulate entries in the pasteboard server.
    ///
    /// Shared by every test over a copy path (`Clipboard.write` and the wrappers that delegate to it:
    /// `WorkspaceCommandsView.writeCommand`, `ReadyDetectingTerminalView.copySelection`).
    func withScratchPasteboard(_ body: (NSPasteboard) -> Void) {
        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        body(pasteboard)
    }
}
