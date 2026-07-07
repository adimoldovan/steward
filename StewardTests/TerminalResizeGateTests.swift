import XCTest
import AppKit
import SwiftTerm
@testable import Steward

/// Tests for the resize gate that stops a workspace switch from SIGWINCH-storming the child and
/// letting a redraw-on-SIGWINCH program wipe the pane's scrollback with `ESC[3J` (f-110).
@MainActor
final class TerminalResizeGateTests: XCTestCase {
    /// The pure decision: forward a resize only when the view is in a window and both dimensions
    /// are positive; drop the transient sizes seen while the view is being re-parented.
    func testShouldForwardResizeTruthTable() {
        let real = NSSize(width: 640, height: 384)
        // In a window with a real size → forward.
        XCTAssertTrue(ReadyDetectingTerminalView.shouldForwardResize(hasWindow: true, size: real))
        // Detached (mid workspace-switch) → drop, whatever the size.
        XCTAssertFalse(ReadyDetectingTerminalView.shouldForwardResize(hasWindow: false, size: real))
        // Degenerate dimensions handed during a layout pass → drop.
        XCTAssertFalse(ReadyDetectingTerminalView.shouldForwardResize(
            hasWindow: true, size: NSSize(width: 640, height: 0)))
        XCTAssertFalse(ReadyDetectingTerminalView.shouldForwardResize(
            hasWindow: true, size: NSSize(width: 0, height: 384)))
        XCTAssertFalse(ReadyDetectingTerminalView.shouldForwardResize(
            hasWindow: true, size: NSSize(width: 640, height: -10)))
    }

    /// A view with no window (the state during a workspace-switch re-parent) ignores frame-size
    /// changes, so the child is never resized/SIGWINCHed while detached.
    func testDetachedViewDoesNotResizeTerminal() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        XCTAssertNil(view.window)
        let before = view.getTerminal().rows

        view.setFrameSize(NSSize(width: 640, height: 1200))

        XCTAssertEqual(view.getTerminal().rows, before,
                       "A detached view must not resize its terminal (no SIGWINCH mid-switch).")
    }

    /// Once the view is in a window, a real frame-size change still reaches SwiftTerm's resize path,
    /// so the guard doesn't break normal on-screen resizing.
    func testAttachedViewResizesTerminal() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        withWindow(view) {
            let before = view.getTerminal().rows

            view.setFrameSize(NSSize(width: 640, height: 1200))

            XCTAssertGreaterThan(view.getTerminal().rows, before,
                                 "An attached view must still resize its terminal on a real frame change.")
        }
    }

    /// A size that arrives while detached is replayed on the next window attach, so the terminal
    /// lands at its real post-switch size instead of staying stuck at the pre-switch one (f-110 #1).
    func testSizeDroppedWhileDetachedIsAppliedOnAttach() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        let before = view.getTerminal().rows

        // Detached: SwiftUI computes the post-switch size but we don't forward it yet.
        view.setFrameSize(NSSize(width: 640, height: 1200))
        XCTAssertEqual(view.getTerminal().rows, before, "Detached size must not resize yet.")

        // Attaching replays the dropped size once.
        withWindow(view) {
            XCTAssertGreaterThan(view.getTerminal().rows, before,
                                 "The size dropped while detached must be applied on attach.")
        }
    }

    /// Attach the view into an offscreen window for the duration of `body`, then detach it so the
    /// app-global shared `NSEvent` monitors (installed via `viewDidMoveToWindow`) don't leak across
    /// tests sharing this process. `removeFromSuperview` drives `viewDidMoveToWindow(nil)` →
    /// unregister; the window itself is dropped by the autorelease pool (no `close()` — an
    /// `NSWindow` created here is `isReleasedWhenClosed` by default, so closing it while the `let`
    /// still references it over-releases and crashes).
    private func withWindow(_ view: ReadyDetectingTerminalView, _ body: () -> Void) {
        autoreleasepool {
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 640, height: 384),
                styleMask: [.titled], backing: .buffered, defer: false)
            window.contentView?.addSubview(view)
            XCTAssertNotNil(view.window)
            body()
            view.removeFromSuperview()
        }
    }
}
