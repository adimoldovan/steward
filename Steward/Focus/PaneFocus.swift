import SwiftUI
import AppKit

/// Which pane currently holds keyboard focus, for the active-pane highlight.
///
/// Only the panes the user *types into* participate: the code editor and the two
/// terminals. The file browser is intentionally excluded — focusing it clears the
/// highlight (neutral state) rather than lighting a fourth pane.
enum FocusablePane: Hashable {
    case editor
    case claude
    case shell
}

/// Tracks which `FocusablePane` owns the key window's first responder, so the UI can
/// border the active pane and dim the others.
///
/// The editor and terminals are AppKit views bridged into SwiftUI (an
/// `NSViewControllerRepresentable` / `NSViewRepresentable`), so SwiftUI's `@FocusState`
/// never sees their focus. Instead each pane registers its backing `NSView`, and a local
/// mouse-down monitor re-reads the key window's first responder after each click, mapping
/// it to the registered pane whose view contains it.
@MainActor
final class PaneFocusModel: ObservableObject {
    /// The focused pane, or nil when focus is elsewhere (file browser, sidebar, nothing).
    @Published private(set) var active: FocusablePane?

    /// Each pane's backing view, held weakly: the view is owned by the AppKit hierarchy
    /// (or, for terminals, the `TerminalController`), and a dead entry simply never matches.
    private var views: [FocusablePane: WeakView] = [:]

    // `nonisolated(unsafe)`: written on the main actor (`start()`/`stop()`), but read by the
    // nonisolated `deinit` for teardown. There's no race — `deinit` runs only once the last
    // reference is gone, so no main-actor code can be touching these concurrently.
    nonisolated(unsafe) private var monitor: Any?
    nonisolated(unsafe) private var keyObserver: NSObjectProtocol?

    private final class WeakView {
        weak var view: NSView?
        init(_ view: NSView) { self.view = view }
    }

    /// Begin watching for focus changes. Idempotent — safe to call on every appearance.
    ///
    /// Known boundary: focus is re-read on left mouse-down and key-window changes only — the ways
    /// focus moves *today* (the app has no keyboard focus traversal or programmatic
    /// `makeFirstResponder`). If a "cycle panes" shortcut or a focus-restoring action is ever added,
    /// it must call `recompute()` itself, or the highlight will lag behind keyboard-driven focus.
    func start() {
        guard monitor == nil else { return }
        // A left mouse-down is what re-targets the first responder when the user clicks into
        // a pane. The monitor fires *before* AppKit dispatches the click, so the first-responder
        // read is deferred to the next main-actor turn — by then the click has been handled and
        // focus has moved.
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] event in
            Task { @MainActor in self?.recompute() }
            return event
        }
        // Clicking back into the window (or switching windows) can move focus without a pane
        // mouse-down we'd otherwise see; re-read on key-window changes too. `object: nil` means
        // every window's notification reaches every model, but `recompute`'s window guard makes a
        // background model resolve to neutral, so this stays correct with multiple windows open.
        keyObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.recompute() }
        }
    }

    /// Tear down the monitors on the main actor. Called from `onDisappear` so teardown is
    /// deterministically main-threaded — `NSEvent.removeMonitor` is an AppKit call that wants the
    /// main thread, which a `nonisolated deinit` can't guarantee. Idempotent.
    func stop() {
        if let monitor {
            NSEvent.removeMonitor(monitor)
            self.monitor = nil
        }
        if let keyObserver {
            NotificationCenter.default.removeObserver(keyObserver)
            self.keyObserver = nil
        }
    }

    // Backstop only: `stop()` (from `onDisappear`) normally clears both tokens on the main thread
    // first, leaving this a no-op. It runs solely for the unlikely path where the model is released
    // without ever disappearing.
    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
        if let keyObserver { NotificationCenter.default.removeObserver(keyObserver) }
    }

    /// Register `view` as the backing surface for `pane`: that view, or any descendant,
    /// becoming first responder marks `pane` active. Re-registering replaces the old view.
    func register(_ view: NSView, as pane: FocusablePane) {
        views[pane] = WeakView(view)
        // The pane may mount already focused (e.g. the terminal on launch). Re-read on the next
        // turn rather than now: `register` is called from `makeNSView`/`onAppear` during a SwiftUI
        // update, and publishing `active` there would trip "Publishing changes from within view updates".
        Task { @MainActor [weak self] in self?.recompute() }
    }

    /// Drop `pane`'s registration and re-read focus. Called when a pane unmounts (e.g. the editor
    /// when its file switches to a non-text type or is deleted on disk) so a lingering `active`
    /// doesn't leave the highlight stuck on a pane that's no longer there — a stale-border case that
    /// no following click would otherwise correct.
    func unregister(_ pane: FocusablePane) {
        views[pane] = nil
        // onDisappear isn't a view-update phase, but defer anyway to keep one publishing discipline.
        Task { @MainActor [weak self] in self?.recompute() }
    }

    /// Re-read the key window's first responder and map it to a registered pane.
    func recompute() {
        // This model is per-window, but its monitors are app-global. If our own window isn't the
        // key window, none of our panes can hold focus — resolve to neutral without walking.
        if let ownWindow = views.values.lazy.compactMap({ $0.view?.window }).first,
           NSApp.keyWindow !== ownWindow {
            setActive(nil)
            return
        }
        guard let responder = NSApp.keyWindow?.firstResponder else {
            setActive(nil)
            return
        }
        var view = responder as? NSView
        while let current = view {
            if let pane = pane(of: current) {
                setActive(pane)
                return
            }
            view = current.superview
        }
        setActive(nil)
    }

    private func pane(of view: NSView) -> FocusablePane? {
        for (pane, box) in views where box.view === view {
            return pane
        }
        return nil
    }

    private func setActive(_ pane: FocusablePane?) {
        // Guard equality: the mouse-down monitor fires on every click (including ones that don't
        // move focus), and a no-op `@Published` write would still re-render every observer.
        guard active != pane else { return }
        active = pane
    }
}

/// Borders the pane with the accent color when it is `pane`, and dims it when a *different*
/// pane is active; neutral (full opacity, no border) when no tracked pane has focus.
private struct PaneHighlightModifier: ViewModifier {
    let pane: FocusablePane
    @ObservedObject var focus: PaneFocusModel

    func body(content: Content) -> some View {
        let isActive = focus.active == pane
        let isDimmed = focus.active != nil && !isActive
        content
            // 0.8, not the old 0.5 (f-184): a heavy dim made watching claude stream in one pane while
            // editing in another hard to read — the accent border already carries which pane is active,
            // so the inactive pane only needs a light knock-back, not to be half-faded.
            .opacity(isDimmed ? 0.8 : 1)
            .overlay {
                RoundedRectangle(cornerRadius: 5)
                    .strokeBorder(isActive ? Color.accentColor : .clear, lineWidth: 2)
                    .allowsHitTesting(false)
            }
            .animation(.easeInOut(duration: 0.12), value: focus.active)
    }
}

extension View {
    /// Apply the active-pane highlight: an accent border when this is the active pane, dimming
    /// when a different pane is active, neutral when none is. See ``PaneFocusModel``.
    func paneHighlight(_ pane: FocusablePane, focus: PaneFocusModel) -> some View {
        modifier(PaneHighlightModifier(pane: pane, focus: focus))
    }
}
