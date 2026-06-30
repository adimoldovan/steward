import AppKit
import SwiftUI

/// A split container backed by `NSSplitViewController` so divider positions survive view rebuilds.
///
/// SwiftUI's `HSplitView`/`VSplitView` keep their divider positions only while the view stays
/// alive. Steward rebuilds the whole workspace detail on every workspace switch — it keys the
/// panes by `workspace.id` so each terminal's `NSView` re-attaches to the right session
/// (`WorkspaceListView`/`WorkspaceView`) — so those SwiftUI splits snapped back to their defaults
/// every time (issue #26). `NSSplitView`'s `autosaveName` solves it for free: divider positions
/// are stored in `UserDefaults`, so a freshly built split restores the last layout, and the layout
/// survives app restarts too. The name is keyed per workspace, so each remembers its own widths.
///
/// Before anything is stored (a brand-new workspace), panes are laid out by `weight`: equal
/// weights split the space evenly. Each pane's `minThickness` floor is enforced by its
/// `NSSplitViewItem`.
struct SplitView: NSViewControllerRepresentable {
    enum Axis { case horizontal, vertical }

    /// One pane of the split.
    struct Pane {
        /// Smallest width (horizontal) / height (vertical), in points, the pane can be dragged to.
        let minThickness: CGFloat
        /// Relative share of the available space used for the *first* layout only — before the user
        /// has dragged anything and `autosaveName` has nothing stored. Equal weights split evenly;
        /// `[1, 2, 2]` gives the second and third panes equal, double the first.
        let weight: CGFloat
        /// The pane's SwiftUI content, hosted in an `NSHostingController`.
        let content: AnyView

        init(minThickness: CGFloat, weight: CGFloat = 1, @ViewBuilder content: () -> some View) {
            self.minThickness = minThickness
            self.weight = weight
            self.content = AnyView(content())
        }
    }

    let axis: Axis
    /// Per-workspace key under which the split persists divider positions. Must be stable for a given
    /// workspace and unique across them, or layouts would bleed between workspaces.
    let autosaveName: String
    let panes: [Pane]

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSViewController(context: Context) -> SplitViewController {
        let controller = SplitViewController()
        controller.weights = panes.map(\.weight)
        controller.splitView.isVertical = axis == .horizontal // vertical dividers run a horizontal layout
        controller.splitView.dividerStyle = .thin
        controller.splitView.autosaveName = autosaveName

        for pane in panes {
            let hosting = NSHostingController(rootView: pane.content)
            // Let the split view drive each pane's size purely from divider positions. By default an
            // `NSHostingController` reports its SwiftUI content's intrinsic size, which `NSSplitView`
            // honors — fine for a pane that fills the window, but when a pane *hosts another*
            // `SplitView` (the file-browser column splits into tree + changed-files, #28), the inner
            // split's flexible `List` content pushes an intrinsic height up through its hosting
            // controller. Dragging the inner divider then fights that intrinsic sizing — every pane
            // shrinks during the drag and AppKit snaps back to the intrinsic layout on release, so the
            // drag never commits. Clearing `sizingOptions` removes that intrinsic-size influence, so
            // nested splits resize and persist like the top-level one.
            hosting.sizingOptions = []
            context.coordinator.hostingControllers.append(hosting)
            let item = NSSplitViewItem(viewController: hosting)
            item.minimumThickness = pane.minThickness
            item.canCollapse = false
            controller.addSplitViewItem(item)
        }
        return controller
    }

    func updateNSViewController(_ controller: SplitViewController, context: Context) {
        // Push the latest SwiftUI content into each hosting controller so state changes propagate —
        // e.g. the terminal column going from a placeholder to the live panes once the session
        // resolves. Pane count is structurally fixed for a given call site, so a mismatch is a
        // programming error worth surfacing in development rather than silently dropping updates.
        guard context.coordinator.hostingControllers.count == panes.count else {
            assertionFailure(
                "SplitView pane count changed after creation "
                    + "(\(context.coordinator.hostingControllers.count) → \(panes.count)); panes must be fixed"
            )
            return
        }
        for (hosting, pane) in zip(context.coordinator.hostingControllers, panes) {
            hosting.rootView = pane.content
        }
    }

    static func dismantleNSViewController(_ controller: SplitViewController, coordinator: Coordinator) {
        // On a workspace switch SwiftUI tears down this `.id`-keyed subtree and builds the next one;
        // the two aren't guaranteed to be disjoint in time. Returning A→B→A reuses A's autosave name,
        // so a still-alive old controller could leave two `NSSplitView`s sharing one name — AppKit
        // warns and the straggler can write back stale frames. The latest positions are already
        // saved by now, so clearing the name as this one dies makes the overlap harmless.
        controller.splitView.autosaveName = nil
    }

    final class Coordinator {
        var hostingControllers: [NSHostingController<AnyView>] = []
    }
}

/// `NSSplitViewController` that seeds a weighted default layout the first time it lays out at a real
/// size, but only when its `autosaveName` has nothing stored — once the user has dragged (or on any
/// later launch) the autosaved positions win and the default is skipped.
final class SplitViewController: NSSplitViewController {
    var weights: [CGFloat] = []
    private var didApplyDefaultLayout = false

    override func viewDidLayout() {
        super.viewDidLayout()
        applyDefaultLayoutIfNeeded()
    }

    private func applyDefaultLayoutIfNeeded() {
        guard !didApplyDefaultLayout else { return }
        guard splitViewItems.count == weights.count, weights.count > 1 else { return }
        guard let name = splitView.autosaveName else { return }

        let total = splitView.isVertical ? splitView.bounds.width : splitView.bounds.height
        guard total > 0 else { return } // wait for a real size before placing dividers

        // Seed the weighted default exactly once, tracked by our own flag rather than sniffing
        // `NSSplitView`'s private autosave key — that key string is undocumented, and if it ever
        // drifted we'd silently re-seed on every switch-back and reopen issue #26. (Verified: a
        // programmatic `setPosition` here, with no user drag, is persisted by `autosaveName`.) The
        // flag is keyed by pane count too: if a split's pane count ever changes, `NSSplitView`
        // discards its now-mismatched saved frames, and a fresh key makes us re-seed rather than
        // get stuck on AppKit's even fallback. After the first seed, `autosaveName` owns the
        // positions (default, then whatever the user drags to) and restores them on every launch.
        let seededKey = "steward.split.seeded.\(name).\(weights.count)"
        if UserDefaults.standard.bool(forKey: seededKey) {
            didApplyDefaultLayout = true // already seeded; autosave restores from here on
            return
        }

        let positions = SplitLayout.defaultPositions(
            total: total,
            weights: weights,
            dividerThickness: splitView.dividerThickness
        )
        // Not enough room to place dividers yet — don't latch; a later, larger layout pass retries.
        guard !positions.isEmpty else { return }

        for (index, position) in positions.enumerated() {
            splitView.setPosition(position, ofDividerAt: index)
        }
        UserDefaults.standard.set(true, forKey: seededKey)
        didApplyDefaultLayout = true
    }
}

/// Pure geometry for `SplitView`'s default layout, split out so it can be unit-tested without an
/// `NSSplitView`. All values are in points along the split axis.
enum SplitLayout {
    /// Divider coordinates that split `total` between panes in proportion to `weights`, accounting
    /// for the space the dividers themselves occupy. Returns one coordinate per divider
    /// (`weights.count - 1` of them).
    static func defaultPositions(total: CGFloat, weights: [CGFloat], dividerThickness: CGFloat) -> [CGFloat] {
        guard weights.count > 1 else { return [] }
        // Every pane needs a positive share; a zero or negative weight is malformed input that would
        // otherwise yield zero-width or out-of-order panes.
        guard weights.allSatisfy({ $0 > 0 }) else { return [] }
        let totalWeight = weights.reduce(0, +)

        let usable = total - dividerThickness * CGFloat(weights.count - 1)
        // No room left for the panes once the dividers are accounted for — return nothing so the
        // caller leaves AppKit's own layout in place rather than placing decreasing/negative dividers.
        guard usable > 0 else { return [] }

        var positions: [CGFloat] = []
        var cumulativeWeight: CGFloat = 0
        for index in 0..<(weights.count - 1) {
            cumulativeWeight += weights[index]
            let paneSpan = usable * (cumulativeWeight / totalWeight)
            positions.append(paneSpan + dividerThickness * CGFloat(index))
        }
        return positions
    }
}
