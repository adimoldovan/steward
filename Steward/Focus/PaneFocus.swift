import SwiftUI
import AppKit

/// Which pane currently holds keyboard focus, for the active-pane highlight.
///
/// Only the panes the user *types into* participate: the code editor and the two
/// terminals. The file browser is intentionally excluded — focusing it clears the
/// highlight (neutral state) rather than lighting a fourth pane.
/// `CaseIterable` so `PaneFocusTests` can assert every focusable pane has a ⌘-digit shortcut — a
/// fourth pane would otherwise ship silently unreachable from the keyboard.
enum FocusablePane: Hashable, CaseIterable {
    case editor
    case claude
    case shell

    /// Whether this pane is a terminal, i.e. a pane whose program should keep receiving the keys the
    /// app would otherwise claim. What the file column's ⌘-shortcut gates are written against
    /// (`FileColumnShortcut`), so adding a fourth pane forces a decision here rather than silently
    /// widening or narrowing them.
    var isTerminal: Bool {
        switch self {
        case .editor: return false
        case .claude, .shell: return true
        }
    }
}

/// The ⌘-digit shortcut that moves keyboard focus to one pane (f-159).
///
/// Bare ⌘ + a digit, and reserved as such in `CommandShortcut.bareCommandReservedKeys` so a
/// workspace command can't shadow one. ⌘-based rather than ⌃-based on purpose: a terminal program
/// never receives ⌘ keys, so claude or the shell can't swallow the shortcut, while ⌃-digit
/// combinations are live in plenty of TUIs.
///
/// These are the app's only shortcuts registered with `localization: .custom` (`WorkspaceView`):
/// digits move under `.automatic` on layouts where they're shifted, which would quietly take these
/// off ⌘1–⌘3. The letter-keyed shortcuts (⌘K, ⌘S, user commands) keep the default `.automatic`,
/// which is what you want for letters — the equivalent follows the user's layout.
struct PaneFocusShortcut: Identifiable {
    /// The key, always a digit — see `display`, which assumes a single character.
    let key: KeyEquivalent
    let pane: FocusablePane
    /// The hidden button's title. Not user-facing — the buttons are zero-size and accessibility-hidden
    /// (the shortcut is announced through the pane tooltips instead) — but a non-empty label is what
    /// reliably materializes the backing AppKit control that registers the key equivalent.
    let title: String

    var id: FocusablePane { pane }

    /// Menu-style rendering, e.g. `⌘2`, for the tooltips that make these otherwise invisible
    /// shortcuts discoverable.
    var display: String { "⌘\(key.character)" }

    /// All three, in the order the panes read on screen: the editor (middle column), then the claude
    /// and shell terminals (right column, top to bottom).
    static let all: [PaneFocusShortcut] = [
        PaneFocusShortcut(key: "1", pane: .editor, title: "Focus Editor"),
        PaneFocusShortcut(key: "2", pane: .claude, title: "Focus Claude"),
        PaneFocusShortcut(key: "3", pane: .shell, title: "Focus Shell"),
    ]

    /// The shortcut for `pane`, for a view that knows its pane and wants to show the hint.
    static func forPane(_ pane: FocusablePane) -> PaneFocusShortcut? {
        all.first { $0.pane == pane }
    }

    /// Tooltip naming a pane's focus shortcut, e.g. "Focus this pane: ⌘2" — the one wording, shared by
    /// the terminal headers and the file tab bar, since these shortcuts have no menu item to discover
    /// them from. Empty (so: no tooltip at all, rather than one repeating the pane name) if the pane
    /// has no shortcut, a case `PaneFocusTests` pins as impossible for the panes that exist.
    static func hint(for pane: FocusablePane) -> String {
        forPane(pane).map { "Focus this pane: \($0.display)" } ?? ""
    }
}

/// Tracks which `FocusablePane` owns the key window's first responder, so the UI can
/// border the active pane and dim the others — and *moves* that focus for the ⌘1/⌘2/⌘3
/// shortcuts (`focus(_:)`, f-159).
///
/// The editor and terminals are AppKit views bridged into SwiftUI (an
/// `NSViewControllerRepresentable` / `NSViewRepresentable`), so SwiftUI's `@FocusState`
/// never sees their focus. Instead each pane registers its backing `NSView`, and a local
/// mouse-down monitor re-reads the key window's first responder after each click, mapping
/// it to the registered pane whose view contains it. A pane whose registered view is a
/// *container* rather than the view that takes typing also registers a `focusTarget`, which
/// is where `focus(_:)` lands.
@MainActor
final class PaneFocusModel: ObservableObject {
    /// The focused pane, or nil when focus is elsewhere (file browser, sidebar, nothing).
    @Published private(set) var active: FocusablePane?

    /// Each pane's backing view, held weakly: the view is owned by the AppKit hierarchy
    /// (or, for terminals, the `TerminalController`), and a dead entry simply never matches.
    private var views: [FocusablePane: WeakView] = [:]

    /// The view `focus(_:)` makes first responder for a pane, when that differs from the view
    /// registered above. The editor registers its `NSViewController.view` — a plain container that
    /// *contains* the first responder rather than being it — because the highlight has to match a
    /// click anywhere inside the editor; focusing that container would take focus away from the
    /// current pane and hand it to a view that ignores typing. Terminals register the view they also
    /// type into, so they have no entry here.
    private var focusTargets: [FocusablePane: WeakView] = [:]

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
    /// Known boundary: the monitors re-read focus on left mouse-down and key-window changes only.
    /// Anything that moves focus *programmatically* must call `recompute()` itself, or the highlight
    /// will lag behind — which is exactly what `focus(_:)` (the ⌘1/⌘2/⌘3 pane shortcuts) and
    /// `WorkspaceView`'s workspace-switch focus do.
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
    ///
    /// `focusTarget` is the view `focus(_:)` should make first responder when it differs from
    /// `view` — pass the view that actually takes typing when `view` is a container that merely
    /// hosts it (the editor's `NSViewController.view`). Omit it when `view` is itself the typing
    /// surface, as both terminals are.
    func register(_ view: NSView, as pane: FocusablePane, focusTarget: NSView? = nil) {
        views[pane] = WeakView(view)
        focusTargets[pane] = focusTarget.map(WeakView.init)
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
        focusTargets[pane] = nil
        // onDisappear isn't a view-update phase, but defer anyway to keep one publishing discipline.
        Task { @MainActor [weak self] in self?.recompute() }
    }

    /// Move keyboard focus to `pane` — the keyboard route between panes (f-159), driven by the
    /// ⌘1/⌘2/⌘3 shortcuts in `WorkspaceView`.
    ///
    /// Focus lands on the pane's `focusTarget` when it registered one — the view that actually takes
    /// typing, which for the editor is *not* the view registered for hit-testing.
    ///
    /// Returns false, changing nothing, when the pane can't take focus: it has no registered view
    /// (the editor with no text file open, or the terminals before their session resolves), its view
    /// isn't in a window yet, or the window refuses the responder change. Recomputes on success so
    /// the active-pane highlight — and the editor's ⌘S gate — follow this programmatic focus rather
    /// than lagging until the next click.
    ///
    /// Deliberately *not* gated on the window being key. The only caller is a key equivalent, which
    /// AppKit dispatches to the key window, so the gate would never fire in practice; and setting a
    /// non-key window's first responder is harmless anyway — it's the responder that takes over when
    /// that window becomes key. `recompute()` stays the single place the key-window rule lives, so a
    /// background window resolves to neutral rather than lighting a border it shouldn't.
    @discardableResult
    func focus(_ pane: FocusablePane) -> Bool {
        // A pane that registered a focus target uses it *only* — never falling back to the registered
        // container, which for the editor is the plain view whose focus swallows typing. So a dead
        // target (the pane went away) refuses, rather than "succeeding" onto the wrong view. Missing
        // key vs. emptied box is exactly this if/else: `register` *removes* the entry when no target
        // is passed, so a present box always means "this pane focuses through a target".
        let target = if let box = focusTargets[pane] { box.view } else { views[pane]?.view }
        // `makeFirstResponder` doesn't consult `acceptsFirstResponder` — it happily parks focus on a
        // view that ignores typing and reports success. Checking here turns a future mis-registration
        // into an honest no-op instead of silently stealing focus from the pane the user was in.
        guard let view = target, view.acceptsFirstResponder, let window = view.window else { return false }
        guard window.makeFirstResponder(view) else { return false }
        recompute()
        return true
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
