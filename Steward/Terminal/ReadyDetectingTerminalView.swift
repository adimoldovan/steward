import SwiftUI
import SwiftTerm

/// A `LocalProcessTerminalView` that fires `onFirstOutput` once — the first time
/// the child process produces output, after which the one-shot re-arms whenever a
/// new callback is installed (e.g. on `restart()`). SwiftTerm 1.13 has no
/// process-launched delegate callback, so first output is used as the "shell is
/// ready for input" signal; sending to the pty before the shell has initialized
/// races with shell startup.
///
/// First output is a heuristic, not a guarantee: a login shell may emit an early
/// escape/OSC sequence before its line editor is ready. In practice the pty input
/// buffer holds the keystrokes until the shell reads them (confirmed working), but
/// if flakiness appears this should move to an OSC-prompt signal or a settle delay.
///
/// `dataReceived` is delivered on `DispatchQueue.main` (the `LocalProcess` default
/// dispatch queue), so the callback runs on the main actor.
final class ReadyDetectingTerminalView: LocalProcessTerminalView {
    /// Invoked once, after the first chunk of shell output. Installing a non-nil
    /// callback re-arms the one-shot so a restarted shell fires again.
    var onFirstOutput: (() -> Void)? {
        didSet { if onFirstOutput != nil { didFireFirstOutput = false } }
    }
    private var didFireFirstOutput = false

    /// Invoked once, the first time the running program has brought up its full-screen TUI — detected
    /// by it enabling mouse tracking (DEC 1000/1002/1003), which Claude Code does as part of startup
    /// (f-104). Used to seed a prompt into Claude's input only once it can receive it: unlike first
    /// output (which fires on the shell's very first byte), this waits for the TUI itself. Installing a
    /// non-nil callback re-arms the one-shot so a restarted program fires again.
    var onTUIReady: (() -> Void)? {
        didSet { if onTUIReady != nil { didFireTUIReady = false } }
    }
    private var didFireTUIReady = false

    /// Invoked each time the running program rings the terminal bell (BEL, `0x07`). Used to
    /// surface "Claude finished / needs attention" in the sidebar (#33). SwiftTerm delivers
    /// `bell(source:)` on the main thread, so this runs on the main actor.
    var onBell: (() -> Void)?

    /// Invoked each time the child process produces output (every `dataReceived`). The
    /// session manager uses this as a "last pty activity" signal for idle-eviction (#17).
    /// Delivered on the main thread (the `LocalProcess` default dispatch queue).
    var onOutput: (() -> Void)?

    /// One-shot request to grab first responder the next time this view enters a window (f-107).
    /// Lets the owner ask the claude pane to focus *before* it's window-attached — on cold launch
    /// the pane can mount before its window exists, so a plain `makeFirstResponder` at that point
    /// no-ops. Set it instead and `viewDidMoveToWindow` honors it exactly when the view attaches,
    /// then clears it. Ignored on the warm path (owner focuses directly when the window is present).
    var focusesOnNextWindowAttach = false

    /// Paired one-shot, run right after the attach-time `makeFirstResponder` above (f-107). Lets the
    /// owner react to the deferred focus grab — specifically to move the active-pane highlight onto
    /// this pane via `PaneFocusModel.recompute()`. Needed because the cold-launch window is usually
    /// already key by the time the view attaches, so no `didBecomeKeyNotification` fires afterward to
    /// settle the highlight on its own. Cleared when honored.
    var onFocusedViaWindowAttach: (@MainActor () -> Void)?

    override func dataReceived(slice: ArraySlice<UInt8>) {
        super.dataReceived(slice: slice)
        onOutput?()
        fireFirstOutputIfNeeded()
        fireTUIReadyIfNeeded()
    }

    /// Fire the first-output one-shot on the first output chunk after a spawn (the "shell is ready"
    /// signal). Separated from `dataReceived` so the TUI-ready check below still runs on later chunks.
    private func fireFirstOutputIfNeeded() {
        guard !didFireFirstOutput else { return }
        didFireFirstOutput = true
        let callback = onFirstOutput
        onFirstOutput = nil
        callback?()
    }

    /// Fire the TUI-ready one-shot the first time the running program has both enabled mouse tracking
    /// *and* turned on bracketed paste — i.e. its full-screen TUI has finished initialising (f-104).
    /// Checked on every chunk until it trips, then cleared. Requiring *both* matters: the seed is sent
    /// as a bracketed paste, and Claude Code enables mouse tracking and bracketed paste during startup
    /// with no guaranteed order — gating on mouse mode alone could fire before bracketed paste is on,
    /// which would flatten a multi-line prompt (the seed's newline-collapse fallback). The shell alone
    /// never enables mouse mode (zsh does turn on bracketed paste, but not mouse tracking), so this
    /// only fires once a TUI like Claude Code comes up, never on the bare prompt.
    private func fireTUIReadyIfNeeded() {
        guard !didFireTUIReady, onTUIReady != nil, let terminal,
              terminal.mouseMode != .off, terminal.bracketedPasteMode else {
            return
        }
        didFireTUIReady = true
        let callback = onTUIReady
        onTUIReady = nil
        callback?()
    }

    // SwiftTerm's terminal parser calls this on BEL (`0x07`). `bell` is `open` on the Mac
    // terminal view; override to also notify `onBell`, then call `super` so any default
    // bell handling (delegate forwarding) still runs.
    override func bell(source: Terminal) {
        super.bell(source: source)
        onBell?()
    }

    // MARK: - Copy on select (#93)

    /// SwiftTerm calls this (via the `TerminalDelegate` conformance the Mac view already
    /// implements) every time the selection changes — a drag start, each extension while
    /// dragging, and on clear. There is no separate "selection finalized" callback, so the
    /// clipboard is kept in sync continuously as the selection grows; that's the standard
    /// copy-on-select behavior (iTerm2, xterm). `super` runs SwiftTerm's own redraw first.
    override func selectionChanged(source: Terminal) {
        super.selectionChanged(source: source)
        // `getSelection()` returns nil when the selection isn't active, so a cleared
        // selection lands on the no-op branch below and leaves the clipboard untouched.
        Self.copySelection(getSelection(), to: .general)
    }

    /// Write `selection` to `pasteboard`, but only when it is a non-empty selection: a nil or
    /// empty selection is a no-op so *deselecting* never wipes what the user last copied.
    /// Returns whether it wrote — pure and pasteboard-injectable so the copy-on-select decision
    /// is unit-testable against a scratch pasteboard without a live terminal (#93).
    @discardableResult
    static func copySelection(_ selection: String?, to pasteboard: NSPasteboard) -> Bool {
        guard let selection, !selection.isEmpty else { return false }
        pasteboard.clearContents()
        pasteboard.setString(selection, forType: .string)
        return true
    }

    // MARK: - App-matched background (#43)

    /// Point SwiftTerm's foreground/background at the app's text colors (`textColor` /
    /// `textBackgroundColor`) — the same system colors the editor uses — so the terminal
    /// blends with the rest of the app instead of SwiftTerm's default black.
    ///
    /// `configureNativeColors()` resolves those dynamic catalog colors to fixed RGB through
    /// `NSAppearance.current`, so it's run inside this view's effective appearance to pick the
    /// right light/dark variant. The layer background is set too (SwiftTerm only sets it once at
    /// setup, from the original black) to avoid a stale flash before the first redraw.
    func applyAppColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            configureNativeColors()
            layer?.backgroundColor = nativeBackgroundColor.cgColor
        }
        needsDisplay = true
    }

    // Re-resolve the app colors when the system (or window) appearance flips light/dark. SwiftTerm
    // rebuilds its glyphs every draw from the *dynamic* `nativeForegroundColor`/`nativeBackgroundColor`,
    // so default-cell text re-resolves on its own — the load-bearing refresh here is the CALayer
    // background (set from a baked `.cgColor`), which would otherwise stay frozen at the old variant.
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyAppColors()
    }

    // MARK: - Suppress spurious resizes during re-parenting (f-110) and coalesce the switch burst (f-114)

    /// The most recent frame size that `setFrameSize` declined to forward because the view was
    /// detached (or the size was degenerate). Applied once, on the next window attach, so a size
    /// SwiftUI computed *while re-parenting* is never lost — it's the definitive post-switch/cold-
    /// launch size, and without replaying it here the terminal could stay stuck at its old size if
    /// SwiftUI's layout, having already "assigned" it, doesn't reassign the same value post-attach.
    /// nil once forwarded or once there's nothing pending.
    private var pendingFrameSize: NSSize?

    /// The latest attached, real size awaiting a coalesced apply (f-114); nil when none is pending.
    /// Overwritten by every frame in a burst so only the *final* one is ever forwarded.
    private var coalescedFrameSize: NSSize?
    /// True while a coalesced apply is already queued on the main runloop, so a burst of frames
    /// schedules exactly one apply (of the latest size) rather than one resize per frame.
    private var coalescedResizeScheduled = false

    /// Gate — and coalesce — SwiftTerm's resize path against the transient frames AppKit hands this
    /// view while it is re-parented across a workspace switch.
    ///
    /// SwiftUI keys the detail view by workspace id, so switching workspaces tears down and
    /// rebuilds `WorkspaceView` while this terminal `NSView` is retained and moved out of one view
    /// hierarchy and into the next. During that move AppKit sizes the view to throwaway values —
    /// zero-height while detached, then a *burst* of transient sizes as the old split tears down and
    /// the new one restores its autosaved dividers — before it settles. SwiftTerm's `setFrameSize`
    /// turns *every* such value into `terminal.resize`, which pushes a new pty window size
    /// (`TIOCSWINSZ`) and so SIGWINCHes the child. Two distinct symptoms follow:
    ///
    /// - **Scrollback loss (f-110).** A shell/TUI that redraws on SIGWINCH can answer with `ESC[3J`
    ///   (erase-including-scrollback), which SwiftTerm honors by trimming the buffer to the viewport.
    ///   The *detached* frames are the worst offenders; dropping them (below) and replaying the last
    ///   on attach fixes it. Plain shells don't emit `ESC[3J`, so it only bit *sometimes*.
    /// - **Garbled alternate-buffer output (f-114).** The claude pane runs an alternate-buffer TUI
    ///   whose differential renderer repaints on SIGWINCH. The *attached* frames of the burst each
    ///   forward a resize, so the child is SIGWINCHed many times in quick succession; its final
    ///   repaint races an intermediate size and lands on a corrupted partial frame. f-110's assumption
    ///   that "the claude pane is immune" held only for the detached frames — the attached burst still
    ///   reached it.
    ///
    /// So: decide the detached/degenerate transients synchronously (drop, and stash a usable one to
    /// replay on attach), and *coalesce* the attached burst onto the next runloop turn so the child is
    /// resized once, at the settled size — or not at all when the churn nets back to the current size.
    /// A live user drag (window/divider resize) bypasses coalescing so it tracks the pointer with no
    /// lag; there is no re-parent burst then, just steady per-frame sizing.
    override func setFrameSize(_ newSize: NSSize) {
        // Detached from any window, or a degenerate dimension handed mid-layout: decided
        // synchronously (f-110) so an attach in the *same* runloop turn still replays the last size.
        guard Self.shouldForwardResize(hasWindow: window != nil, size: newSize) else {
            // Remember only a usable size to replay on attach; a degenerate one carries no
            // information and would just resize the terminal to garbage.
            if newSize.width > 0, newSize.height > 0 { pendingFrameSize = newSize }
            return
        }
        // Live user resize: apply immediately for a lag-free drag (no re-parent burst to coalesce).
        if inLiveResize {
            forwardResize(newSize)
            return
        }
        // Otherwise coalesce the switch burst (f-114): remember the latest size and, if not already
        // queued, apply exactly one resize on the next runloop turn.
        coalescedFrameSize = newSize
        guard !coalescedResizeScheduled else { return }
        coalescedResizeScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.coalescedResizeScheduled = false
            guard let size = self.coalescedFrameSize else { return }
            self.coalescedFrameSize = nil
            // Defensive re-check: in practice a detach nils `coalescedFrameSize` (via
            // `viewDidMoveToWindow`), so a detached view has already returned above and this guard
            // always passes — `size` is non-nil (hence attached) and was stored positive. The else is
            // kept only to stay correct if the detach-time disarm is ever removed: stash as the
            // replay-pending size rather than forward a resize to an off-screen view.
            guard Self.shouldForwardResize(hasWindow: self.window != nil, size: size) else {
                if size.width > 0, size.height > 0 { self.pendingFrameSize = size }
                return
            }
            self.forwardResize(size)
        }
    }

    /// Forward a settled size to SwiftTerm's resize path (`super.setFrameSize` → `terminal.resize` →
    /// pty `TIOCSWINSZ` → one SIGWINCH), clearing any replay-pending size since the view is now at its
    /// real on-screen size. SwiftTerm's own `resize` early-returns when the cols/rows are unchanged,
    /// so a same-size forward stays SIGWINCH-free.
    ///
    /// Also disarms any queued coalesced apply (`coalescedFrameSize = nil`): this size is newer and
    /// authoritative, so an older in-flight `coalescedFrameSize` must not fire afterwards and strand
    /// the terminal at a stale size. The queued block early-returns on the nil (its `scheduled` flag is
    /// still cleared when it runs). Every synchronous apply — the `inLiveResize` fast path and the
    /// `viewDidMoveToWindow` attach replay — routes through here, so all of them disarm.
    private func forwardResize(_ newSize: NSSize) {
        pendingFrameSize = nil
        coalescedFrameSize = nil
        super.setFrameSize(newSize)
    }

    /// Whether a frame-size change should reach SwiftTerm's resize path (and thus SIGWINCH the
    /// child). False for the transient sizes seen mid re-parent: detached from any window, or a
    /// non-positive dimension handed during a layout pass. Pure so the decision is unit-testable
    /// without a live window (f-110).
    static func shouldForwardResize(hasWindow: Bool, size: NSSize) -> Bool {
        hasWindow && size.width > 0 && size.height > 0
    }

    // MARK: - Scroll-wheel forwarding for mouse-tracking programs
    //
    // SwiftTerm's `scrollWheel` only ever scrolls its *local* buffer and never reports
    // the wheel to the running program. That breaks full-screen TUIs like Claude Code,
    // which run on the alternate screen buffer (mode 1049 — so there is no local
    // scrollback to move) and enable mouse tracking (modes 1000 + 1006) precisely so
    // they can scroll their own transcript in response to wheel events. Without
    // forwarding, the wheel does nothing there ("can't scroll up in Claude Code").
    //
    // SwiftTerm declares `scrollWheel(with:)` as `public override` (not `open`), so it
    // can't be overridden from this module. Instead a single application-local
    // `NSEvent` monitor — shared by every terminal instance — sees scroll events first,
    // routes each to the terminal under the pointer, and: when that terminal has a
    // program tracking the mouse, forwards a mouse-wheel report and swallows the event;
    // otherwise passes it through so SwiftTerm's native scrollback still works.
    //
    // The monitor is application-global, so it is installed once (not per view) and torn
    // down when the last terminal leaves its window — `sharedMonitorClients` ref-counts
    // the live registrants. That same lifecycle also drives the key-down monitor used for
    // Shift+Return (see the shared-monitor state and `handleShiftReturn` below); both
    // monitors install and tear down together.

    /// Points of precise (trackpad) scroll that make up one discrete wheel notch.
    /// Trackpads emit many small pixel-deltas; a mouse wheel emits coarse line-deltas
    /// (one line per notch). 16pt ≈ a typical text line, giving comparable feel to both.
    private static let trackpadPointsPerNotch: CGFloat = 16

    /// The scroll-wheel and key-down monitors shared by all terminals; nil when none are in a
    /// window. The key monitor lets Shift+Return insert a newline in the focused terminal
    /// (see `handleShiftReturn`), mirroring Option+Return — SwiftTerm's `keyDown` is `public`,
    /// not `open`, so it can't be overridden from here; a shared local monitor is the same
    /// escape hatch already used for scroll. Both share the lifecycle below.
    private static var sharedScrollMonitor: Any?
    private static var sharedKeyMonitor: Any?
    /// Number of terminal views currently registered with the shared monitors.
    private static var sharedMonitorClients = 0

    /// Whether *this* instance is currently counted in `sharedMonitorClients`. Guards
    /// against `viewDidMoveToWindow` double-registering or double-releasing.
    private var registeredWithSharedMonitors = false
    /// Accumulates fractional trackpad scroll deltas across events so a slow,
    /// fine-grained swipe still adds up to whole wheel "notches".
    private var scrollWheelAccumulator: CGFloat = 0

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            unregisterFromSharedMonitors()
            // Disarm any queued coalesced apply (f-114): it holds a size for the layout we're leaving,
            // so on the next attach the replay of `pendingFrameSize` is authoritative, not this stale
            // size. The queued block early-returns on the nil.
            coalescedFrameSize = nil
        } else {
            registerWithSharedMonitors()
            // Apply a size that arrived while detached (f-110). `setFrameSize` dropped it to avoid
            // SIGWINCHing the child mid-switch; replay it now that the view is on screen so the
            // terminal lands at its real size rather than staying stuck at the pre-switch one. A
            // no-op when nothing was dropped, or when the dropped size already matches (SwiftTerm's
            // resize early-returns on an unchanged cols/rows), so a same-size switch stays SIGWINCH-free.
            // Applied directly (not coalesced): it's a single deliberate resize, and any attached
            // layout burst that follows is coalesced by `setFrameSize` into one more apply of the
            // settled size (f-114) — so the child sees at most this replay plus one coalesced resize,
            // never the burst that would garble an alternate-buffer TUI. Routed through `forwardResize`
            // so it also disarms any coalesced apply left armed from before the switch, which would
            // otherwise fire next turn and strand the terminal back at the pre-switch size.
            if let pending = pendingFrameSize {
                forwardResize(pending)
            }
            // Honor a pending focus request now that a window exists (f-107, cold-launch path).
            // One-shot: clear both before firing so a later detach/reattach doesn't silently steal
            // focus back, then notify so the owner can settle the active-pane highlight.
            if focusesOnNextWindowAttach {
                focusesOnNextWindowAttach = false
                let onFocused = onFocusedViaWindowAttach
                onFocusedViaWindowAttach = nil
                window?.makeFirstResponder(self)
                onFocused?()
            }
        }
    }

    deinit {
        // Belt-and-suspenders: the view can't normally deallocate while in a window (its
        // superview retains it), so `viewDidMoveToWindow(nil)` has already run — but keep
        // the ref-count honest if a future ownership model deallocates it some other way.
        if registeredWithSharedMonitors {
            registeredWithSharedMonitors = false
            ReadyDetectingTerminalView.sharedMonitorClients -= 1
            if ReadyDetectingTerminalView.sharedMonitorClients == 0 {
                ReadyDetectingTerminalView.removeSharedMonitors()
            }
        }
    }

    private func registerWithSharedMonitors() {
        guard !registeredWithSharedMonitors else { return }
        installSharedMonitorsIfNeeded()
        // Only count this client once both monitors are confirmed installed, so a failed
        // install (a nil token) can't leave clients counted with no live monitor — which
        // would let a later registrant install a second, orphaning the first. If only one
        // of the two installed, roll the partial install back to an all-nil state: with the
        // count staying 0, nothing would ever tear a lone monitor down otherwise.
        guard Self.sharedScrollMonitor != nil, Self.sharedKeyMonitor != nil else {
            Self.removeSharedMonitors()
            return
        }
        registeredWithSharedMonitors = true
        Self.sharedMonitorClients += 1
    }

    private func installSharedMonitorsIfNeeded() {
        if Self.sharedScrollMonitor == nil {
            Self.sharedScrollMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { event in
                // `NSEvent` isn't `Sendable`, so pull every value we need out here; nothing
                // event-derived crosses the main-actor hop. Local monitors are delivered on
                // the main thread, so `assumeIsolated` is sound.
                let precise = event.hasPreciseScrollingDeltas
                let delta = precise ? event.scrollingDeltaY : event.deltaY
                let modifiers = event.modifierFlags
                let location = event.locationInWindow
                let windowNumber = event.windowNumber
                let handled = MainActor.assumeIsolated {
                    ReadyDetectingTerminalView.routeScroll(
                        deltaY: delta, precise: precise, modifiers: modifiers,
                        locationInWindow: location, windowNumber: windowNumber)
                }
                return handled ? nil : event
            }
        }
        if Self.sharedKeyMonitor == nil {
            Self.sharedKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                // Pull primitives out before the hop for the same `Sendable` reason as above.
                let keyCode = event.keyCode
                let modifiers = event.modifierFlags
                let handled = MainActor.assumeIsolated {
                    ReadyDetectingTerminalView.handleShiftReturn(keyCode: keyCode, modifiers: modifiers)
                }
                return handled ? nil : event
            }
        }
    }

    private func unregisterFromSharedMonitors() {
        guard registeredWithSharedMonitors else { return }
        registeredWithSharedMonitors = false
        Self.sharedMonitorClients -= 1
        if Self.sharedMonitorClients == 0 {
            Self.removeSharedMonitors()
        }
    }

    private static func removeSharedMonitors() {
        if let monitor = sharedScrollMonitor {
            NSEvent.removeMonitor(monitor)
            sharedScrollMonitor = nil
        }
        if let monitor = sharedKeyMonitor {
            NSEvent.removeMonitor(monitor)
            sharedKeyMonitor = nil
        }
    }

    // MARK: - Shift+Return → insert newline (mirror Option+Return)

    /// If `keyCode`/`modifiers` describe a plain Shift+Return while one of our terminals holds
    /// first responder, insert a newline in it and report handled so the event is swallowed.
    /// Sends `ESC` then `CR` — the exact bytes SwiftTerm sends for Option+Return (its meta
    /// handling: `send(cmdEsc); send(txt: "\r")`), which Claude Code reads as "add a line
    /// without submitting". Any other key, or any other focused view (editor, search field),
    /// is left untouched.
    @MainActor
    static func handleShiftReturn(keyCode: UInt16, modifiers: NSEvent.ModifierFlags) -> Bool {
        guard isShiftReturn(keyCode: keyCode, modifiers: modifiers) else { return false }
        guard let terminal = NSApp.keyWindow?.firstResponder as? ReadyDetectingTerminalView else {
            return false
        }
        // The monitor runs ahead of `interpretKeyEvents`/`NSTextInputContext`, so during an
        // active IME composition Return commits (or cancels) the marked text — don't swallow
        // it then. This guard is forward-looking: SwiftTerm 1.13's `hasMarkedText()` is a stub
        // that always returns false, so it's inert today and activates for free if SwiftTerm
        // implements it. The practical exposure is already tiny — only *Shift*+Return reaches
        // here, and normal IME commit is plain Return, which `isShiftReturn` passes through.
        guard !terminal.hasMarkedText() else { return false }
        terminal.send(EscapeSequences.cmdEsc)
        terminal.send(txt: "\r")
        return true
    }

    /// Whether `keyCode`+`modifiers` is a plain Shift+Return (or Shift+keypad-Enter) — the combo
    /// that inserts a newline. Requires Shift and *no* Command/Control/Option: Option+Return is
    /// already a newline via SwiftTerm's meta handling, so we neither double-handle it nor steal
    /// the other combinations. Pure so the key-combo decision is unit-testable without a live
    /// event or first responder.
    static func isShiftReturn(keyCode: UInt16, modifiers: NSEvent.ModifierFlags) -> Bool {
        // Return is keyCode 36; keypad Enter is 76. Both are the "enter" the user means.
        guard keyCode == 36 || keyCode == 76 else { return false }
        let flags = modifiers.intersection(.deviceIndependentFlagsMask)
        return flags.contains(.shift)
            && !flags.contains(.command) && !flags.contains(.control) && !flags.contains(.option)
    }

    /// Routes a scroll event to the terminal under the pointer. Returns true if that
    /// terminal handled it (and the event should be swallowed), false to let normal
    /// dispatch — and SwiftTerm's native scrollback — handle it.
    @MainActor
    private static func routeScroll(
        deltaY: CGFloat, precise: Bool, modifiers: NSEvent.ModifierFlags,
        locationInWindow: NSPoint, windowNumber: Int
    ) -> Bool {
        guard let window = NSApp.window(withWindowNumber: windowNumber),
              let hit = window.contentView?.hitTest(locationInWindow),
              let terminal = enclosingTerminalView(hit) else { return false }
        return terminal.forwardWheel(
            deltaY: deltaY, precise: precise, modifiers: modifiers, locationInWindow: locationInWindow)
    }

    /// The nearest terminal view enclosing `view` (which may be a subview such as the
    /// caret or scroller returned by `hitTest`), or nil if `view` isn't inside one.
    private static func enclosingTerminalView(_ view: NSView) -> ReadyDetectingTerminalView? {
        var node: NSView? = view
        while let current = node {
            if let terminal = current as? ReadyDetectingTerminalView { return terminal }
            node = current.superview
        }
        return nil
    }

    /// Forwards the scroll to this terminal's program as a mouse-wheel report when it is
    /// tracking the mouse. Returns true if handled (and the event should be swallowed).
    private func forwardWheel(
        deltaY: CGFloat, precise: Bool, modifiers: NSEvent.ModifierFlags, locationInWindow: NSPoint
    ) -> Bool {
        // Note: deliberately *not* gated on `allowMouseReporting` — that flag is forced off (see
        // the controller init) to stop hover being mis-reported as a click, but wheel scrolling
        // must still reach mouse-tracking programs. This path sends wheel reports itself, so it
        // only needs the program to have mouse mode on.
        guard let terminal, terminal.mouseMode != .off else { return false }
        // Shift+scroll is the conventional escape hatch back to SwiftTerm's local
        // scrollback while a program is tracking the mouse. (That scrollback only holds
        // content for normal-buffer programs; an alternate-buffer TUI like Claude Code
        // has none, so there it's a deliberate no-op rather than a forwarded scroll.)
        if modifiers.contains(.shift) { return false }
        guard deltaY != 0 else { return false }

        let pointsPerNotch: CGFloat = precise ? Self.trackpadPointsPerNotch : 1
        scrollWheelAccumulator += deltaY
        let notches = Int(scrollWheelAccumulator / pointsPerNotch)
        guard notches != 0 else { return true }
        scrollWheelAccumulator -= CGFloat(notches) * pointsPerNotch

        // deltaY > 0 is a scroll-up gesture → wheel up (button 4); < 0 → wheel down (5).
        let button = notches > 0 ? 4 : 5
        let buttonFlags = terminal.encodeButton(
            button: button, release: false,
            shift: false, meta: modifiers.contains(.option), control: modifiers.contains(.control))
        let cell = wheelReportCell(at: locationInWindow, terminal: terminal)
        for _ in 0 ..< abs(notches) {
            terminal.sendEvent(buttonFlags: buttonFlags, x: cell.col, y: cell.row)
        }
        return true
    }

    /// The (column, row) under the pointer, reported as the mouse position in wheel
    /// events. SwiftTerm's exact cell metrics are module-internal, so derive an
    /// approximation from the view bounds and terminal dimensions — precise enough for
    /// wheel reports, which programs use mainly to decide scroll direction.
    private func wheelReportCell(at locationInWindow: NSPoint, terminal: Terminal) -> (col: Int, row: Int) {
        let dims = terminal.getDims()
        let point = convert(locationInWindow, from: nil)
        let cellWidth = bounds.width / CGFloat(max(dims.cols, 1))
        let cellHeight = bounds.height / CGFloat(max(dims.rows, 1))
        guard cellWidth > 0, cellHeight > 0 else { return (0, 0) }
        let col = min(max(0, Int(point.x / cellWidth)), dims.cols - 1)
        // AppKit's y origin is bottom-left; terminal rows count from the top.
        let row = min(max(0, Int((bounds.height - point.y) / cellHeight)), dims.rows - 1)
        return (col, row)
    }
}
