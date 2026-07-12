import SwiftUI

/// Re-runs `action` when the app returns to the foreground (an `.inactive` → active transition of
/// `controlActiveState`), throttled so flicking focus in and out doesn't fire on every edge (f-184).
/// This is the same activation + throttle policy `AutoPullCoordinator` uses for auto-pull, applied to
/// the remote-backed panes (issues, pull requests) that otherwise only refresh on first appearance or a
/// manual click — so they don't sit on stale data after a stretch spent in another app.
///
/// `controlActiveState` (not `scenePhase`) matches how `WorkspaceListView` already detects foreground
/// on macOS, where `scenePhase` is unreliable for a plain `WindowGroup`.
private struct RefreshOnActivation: ViewModifier {
    let minInterval: TimeInterval
    let action: () -> Void

    @Environment(\.controlActiveState) private var controlActiveState

    /// When the throttled refresh last ran; nil means never, so the first foreground return always
    /// refreshes.
    @State private var lastRefresh: Date?

    func body(content: Content) -> some View {
        content.onChange(of: controlActiveState) { previous, current in
            // Only the inactive → active edge counts; `.key`/`.active` flips between windows aren't a
            // return to the foreground and shouldn't refetch.
            guard previous == .inactive, current != .inactive else { return }
            let now = Date()
            if now.timeIntervalSince(lastRefresh ?? .distantPast) < minInterval { return }
            lastRefresh = now
            action()
        }
    }
}

extension View {
    /// Run `action` on the app's return to the foreground, at most once per `minInterval` (f-184).
    func refreshOnActivation(minInterval: TimeInterval = 60, _ action: @escaping () -> Void) -> some View {
        modifier(RefreshOnActivation(minInterval: minInterval, action: action))
    }
}
