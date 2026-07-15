import AppKit

/// The app's one plain-text copy path (f-180) — every "copy this to the clipboard" action routes
/// here: the issue/PR rows' "Copy URL" / "Copy ID", the file browser's copy-path button, the
/// commands list's "Copy command", and the terminal's copy-on-select.
///
/// The pasteboard is a parameter rather than a hard-wired `.general` so tests can pass a throwaway
/// board instead of the shared system clipboard. The callers that own a *decision* about what to copy
/// keep their own static, pasteboard-injectable wrapper (`WorkspaceCommandsView.writeCommand`,
/// `ReadyDetectingTerminalView.copySelection`) so that decision stays testable; they delegate the
/// write itself here.
enum Clipboard {
    /// Write `text` to `pasteboard`, clear-then-set — so an earlier value is replaced rather than
    /// leaving a stale item of another type behind for a paste to pick up.
    static func write(_ text: String, to pasteboard: NSPasteboard = .general) {
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }
}
