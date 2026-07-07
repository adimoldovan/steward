import XCTest
import AppKit
import SwiftTerm
@testable import Steward

/// Tests for the resize gate that stops a workspace switch from SIGWINCH-storming the child —
/// letting a redraw-on-SIGWINCH program wipe the pane's scrollback with `ESC[3J` (f-110) or garble
/// an alternate-buffer TUI's partial repaint (f-114). Detached/degenerate frames are dropped
/// synchronously; the attached burst is coalesced onto the next runloop turn into a single resize.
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
    /// so the guard doesn't break normal on-screen resizing — but coalesced onto the next runloop
    /// turn (f-114) rather than applied synchronously, so it lands only after the main queue drains.
    func testAttachedViewResizesTerminalAfterCoalescing() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        withWindow(view) {
            let before = view.getTerminal().rows

            view.setFrameSize(NSSize(width: 640, height: 1200))
            XCTAssertEqual(view.getTerminal().rows, before,
                           "An attached resize is coalesced, not applied synchronously (f-114).")

            drainMainQueue()

            XCTAssertGreaterThan(view.getTerminal().rows, before,
                                 "After the runloop drains, the coalesced resize reaches the terminal.")
        }
    }

    /// A burst of attached frame changes in one runloop turn — the shape a workspace switch hands an
    /// on-screen pane — coalesces to a single apply of the *final* size (f-114): nothing lands
    /// synchronously, and after the queue drains the terminal sits at the last size, not an
    /// intermediate. This is what stops the child being SIGWINCH-stormed and an alt-buffer TUI
    /// (claude) landing on a corrupted partial frame.
    func testAttachedResizeBurstIsCoalescedToFinalSize() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        withWindow(view) {
            let before = view.getTerminal().rows

            view.setFrameSize(NSSize(width: 640, height: 800))
            view.setFrameSize(NSSize(width: 640, height: 2000))
            view.setFrameSize(NSSize(width: 640, height: 1200))
            XCTAssertEqual(view.getTerminal().rows, before,
                           "No frame in the burst is applied synchronously; they coalesce (f-114).")

            drainMainQueue()

            XCTAssertEqual(view.getTerminal().rows, rowsForLoneFrame(height: 1200),
                           "The coalesced apply lands on the burst's final size (1200), not 800/2000.")
        }
    }

    /// A coalesced apply armed *before* a workspace switch must not fire *after* the switch and
    /// strand the terminal back at the pre-switch size (f-114). Sequence: attached, a large size is
    /// coalesced (block queued, not drained); then a switch — detach, a fresh smaller size arrives
    /// while detached, reattach replays the fresh size. Draining must find the stale block disarmed
    /// (the detach cleared it), so the terminal stays at the fresh size, not the stale large one.
    func testStaleCoalescedApplyDoesNotStrandAcrossReparent() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        // Compute the reference size up front: `rowsForLoneFrame` drains the main queue, so it must run
        // *before* phase 1 arms the stale block — draining it later would fire that block against `view`.
        let fresh = rowsForLoneFrame(height: 1000)
        autoreleasepool {
            // Phase 1: attached — coalesce a large size, but do not drain (block stays queued).
            let window1 = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 640, height: 384),
                styleMask: [.titled], backing: .buffered, defer: false)
            window1.contentView?.addSubview(view)
            view.setFrameSize(NSSize(width: 640, height: 2000))

            // Phase 2: the switch — detach, a fresh smaller size arrives detached, then reattach.
            view.removeFromSuperview()
            view.setFrameSize(NSSize(width: 640, height: 1000)) // detached → replay-pending
            let window2 = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 640, height: 384),
                styleMask: [.titled], backing: .buffered, defer: false)
            window2.contentView?.addSubview(view) // reattach → replays 1000 synchronously

            XCTAssertEqual(view.getTerminal().rows, fresh,
                           "Reattach must replay the fresh post-switch size (1000).")

            // The stale block (armed with 2000 before the switch) must be a no-op now.
            drainMainQueue()
            XCTAssertEqual(view.getTerminal().rows, fresh,
                           "A coalesced apply armed before the switch must not strand the size (f-114).")

            view.removeFromSuperview()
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

    /// A burst of sizes arriving while detached collapses to the *last* one on attach (f-114): each
    /// overwrites the replay-pending size, so the terminal lands at the final size — not the first,
    /// and not resized once per frame.
    func testDetachedBurstReplaysFinalSizeOnAttach() {
        let view = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))

        view.setFrameSize(NSSize(width: 640, height: 800))
        view.setFrameSize(NSSize(width: 640, height: 2000))
        view.setFrameSize(NSSize(width: 640, height: 1200))

        withWindow(view) {
            XCTAssertEqual(view.getTerminal().rows, rowsForLoneFrame(height: 1200),
                           "The last detached size (1200) is what's replayed on attach, not 800/2000.")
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

    /// Pump the main runloop until queued `DispatchQueue.main.async` work — the coalesced resize apply
    /// (f-114) — has run. FIFO ordering means an expectation enqueued now fulfills only after any block
    /// the code under test already queued, so a `wait` here guarantees the coalesced apply is done.
    private func drainMainQueue() {
        let drained = expectation(description: "main queue drained")
        DispatchQueue.main.async { drained.fulfill() }
        wait(for: [drained], timeout: 2)
    }

    /// The terminal row count a lone frame of `height` produces once coalesced and applied, computed on
    /// a throwaway attached view. Lets a burst test assert its terminal landed on a specific final size
    /// without hardcoding SwiftTerm's (private) cell metrics.
    private func rowsForLoneFrame(height: CGFloat) -> Int {
        let probe = ReadyDetectingTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 384))
        var rows = 0
        withWindow(probe) {
            probe.setFrameSize(NSSize(width: 640, height: height))
            drainMainQueue()
            rows = probe.getTerminal().rows
        }
        return rows
    }
}
