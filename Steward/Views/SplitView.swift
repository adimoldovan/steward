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
        /// Largest width (horizontal) / height (vertical), in points, the pane can be dragged to, or
        /// nil for no upper bound (the default — the pane grows with the split). Setting it equal to
        /// `minThickness` *pins* the pane to a fixed thickness: it never resizes with the split or a
        /// drag, so a content-height-driven strip (the custom-commands bar, #85) stays a constant
        /// slim band while its neighbours take all the flex. Enforced by `NSSplitViewItem.maximumThickness`.
        let maxThickness: CGFloat?
        /// Relative share of the available space used for the *first* layout only — before the user
        /// has dragged anything and `autosaveName` has nothing stored. Equal weights split evenly;
        /// `[1, 2, 2]` gives the second and third panes equal, double the first. Ignored for a pinned
        /// pane (`maxThickness == minThickness`), whose thickness AppKit clamps regardless.
        let weight: CGFloat
        /// The pane's SwiftUI content, hosted in an `NSHostingController`.
        let content: AnyView

        init(
            minThickness: CGFloat,
            maxThickness: CGFloat? = nil,
            weight: CGFloat = 1,
            @ViewBuilder content: () -> some View
        ) {
            // A max below the min is a caller mistake: it would set `maximumThickness < minimumThickness`
            // (undefined AppKit layout) while `pinnedThickness` reads nil (treated as flexible), an
            // inconsistent state. Fail fast rather than lay out unpredictably.
            precondition(
                maxThickness.map { $0 >= minThickness } ?? true,
                "SplitView.Pane maxThickness (\(maxThickness.map(String.init(describing:)) ?? "nil")) "
                    + "must be >= minThickness (\(minThickness))")
            self.minThickness = minThickness
            self.maxThickness = maxThickness
            self.weight = weight
            self.content = AnyView(content())
        }

        /// The pane's fixed thickness when it's *pinned* (`maxThickness == minThickness`, #85), else
        /// nil for a flexible pane. Drives the fixed-aware default layout so a pinned strip reserves
        /// its exact size and the flexible panes split what's left — distinct from a mere upper cap
        /// (`maxThickness > minThickness`), which still flexes below the cap and so reads as nil here.
        var pinnedThickness: CGFloat? {
            maxThickness == minThickness ? minThickness : nil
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
        controller.fixedThicknesses = panes.map(\.pinnedThickness)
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
            // A pane may cap its thickness (#85); min == max pins it to a fixed size so it never
            // resizes with the split. Left at AppKit's default (no maximum) when unset.
            if let maxThickness = pane.maxThickness {
                item.maximumThickness = maxThickness
            }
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
        Self.applyThicknesses(of: panes, to: controller)
    }

    /// Push `panes`' thickness constraints onto an existing controller, so a pane can change between
    /// *pinned* and *flexible* without the split being rebuilt — f-242's Activity pane is a fixed header
    /// bar when collapsed and a draggable pane when expanded. Rebuilding instead would mean two `if`
    /// branches with different structural identity, which tears down and remounts everything in the
    /// other panes — the text editor included — on a mere disclosure toggle.
    ///
    /// A pane that goes from capped back to uncapped has to *clear* its old maximum
    /// (`unspecifiedDimension`) rather than keep it, so both values are computed every time — but only
    /// **written when they differ**. Every other caller passes compile-time constants, so for them this
    /// is exactly zero AppKit mutation: a split whose constraints never change is never touched, and
    /// can't have its layout poked mid-drag by an unrelated re-render (these views re-render on FSEvents
    /// and git-status churn). `weight` is deliberately not re-applied — it seeds the *first* layout only,
    /// and the seed has latched by the time any update runs.
    ///
    /// Pinning a pane shut *destroys* the layout it had open (f-251): `minimumThickness`/`maximumThickness`
    /// are required constraints, so the divider snaps to the pinned thickness and `autosaveName` records
    /// that — re-expanding restores the snapped position and the minimum clamps it back up, so the pane
    /// always reopened at its floor. So the ratios are captured just before a pane pins and re-applied
    /// just after one unpins. Doing it here rather than at the call site is what makes the ordering exact:
    /// an `onChange` on the toggling state fires around the representable update, not inside it, so it
    /// could only read the layout after the constraint had already collapsed it.
    static func applyThicknesses(of panes: [Pane], to controller: SplitViewController) {
        let wasPinned = controller.fixedThicknesses.map { $0 != nil }
        let isPinned = panes.map { $0.pinnedThickness != nil }
        if zip(wasPinned, isPinned).contains(where: { !$0 && $1 }) {
            controller.captureUnpinnedRatios()
        }
        for (item, pane) in zip(controller.splitViewItems, panes) {
            if item.minimumThickness != pane.minThickness {
                item.minimumThickness = pane.minThickness
            }
            let maximum = pane.maxThickness ?? NSSplitViewItem.unspecifiedDimension
            if item.maximumThickness != maximum {
                item.maximumThickness = maximum
            }
        }
        controller.fixedThicknesses = panes.map(\.pinnedThickness)
        if zip(wasPinned, isPinned).contains(where: { $0 && !$1 }) {
            controller.restoreUnpinnedRatios()
        }
    }

    static func dismantleNSViewController(_ controller: SplitViewController, coordinator: Coordinator) {
        // A split torn down while its toggling pane is *open* never reaches the flexible → pinned edge,
        // so without this a workspace switch would lose whatever the pane was last dragged to and leave
        // only the height it was last explicitly collapsed at (f-251).
        controller.captureUnpinnedRatiosIfOpen()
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

// MARK: - Layout preferences

/// App-wide layout preferences persisted in `UserDefaults`, centralized so the toolbar control and
/// the view that reads the setting can't drift on a misspelled key (the `EditorPreferences` idiom).
enum LayoutPreferences {
    /// Whether the left column — the file tree and, on a repo, the changed-files pane — is collapsed.
    /// App-wide rather than per-workspace: it answers "this screen is too narrow", which is true of
    /// every workspace at once. Off by default.
    static let leftColumnCollapsedKey = "leftColumnCollapsed"
}

// MARK: - Layout slots

/// The six persisted splits a workspace owns. The raw value is the middle component of the
/// autosave name (`steward.<slot>.<id>`) and doubles as the key under which a *global* default
/// layout is stored per slot (#77), so the two can't drift.
enum LayoutSlot: String, CaseIterable {
    /// The top-level column split (browser / viewer / terminals).
    case columns
    /// The claude/shell terminal split.
    case terminals
    /// The left-column file-browser split (tree / changed files, #28).
    case browser
    /// The middle-column viewer split (file viewer / GitHub issues, #34).
    case viewer
    /// The bottom-row split beneath the viewer (GitHub issues / pull requests, #76).
    case bottomRow
    /// The middle column's expanded Activity pane against everything above it (f-242).
    case activity

    /// Recover the slot from a split's autosave name (`steward.<slot>.<id>`). Workspace ids are
    /// free-form slugs that may contain dots, but slot names never do and always sit right after the
    /// `steward.` prefix, so the second dot-separated component identifies the slot unambiguously.
    init?(autosaveName: String) {
        let parts = autosaveName.split(separator: ".")
        guard parts.count >= 3, parts[0] == "steward", let slot = LayoutSlot(rawValue: String(parts[1])) else {
            return nil
        }
        self = slot
    }
}

// MARK: - Per-workspace persistence

extension SplitView {
    /// Autosave name for `slot` in the given workspace: `steward.<slot>.<id>`. The single builder the
    /// per-slot helpers below and `LayoutSlot(autosaveName:)` agree on.
    nonisolated static func autosaveName(_ slot: LayoutSlot, for id: Workspace.ID) -> String {
        "steward.\(slot.rawValue).\(id)"
    }

    /// Autosave name for the workspace's top-level column split (browser / viewer / terminals).
    nonisolated static func columnsAutosaveName(for id: Workspace.ID) -> String { autosaveName(.columns, for: id) }
    /// Autosave name for the workspace's claude/shell terminal split.
    nonisolated static func terminalsAutosaveName(for id: Workspace.ID) -> String { autosaveName(.terminals, for: id) }
    /// Autosave name for the workspace's left-column file-browser split (tree / changed files, #28).
    nonisolated static func browserAutosaveName(for id: Workspace.ID) -> String { autosaveName(.browser, for: id) }
    /// Autosave name for the workspace's middle-column viewer split (file viewer / GitHub issues, #34).
    nonisolated static func viewerAutosaveName(for id: Workspace.ID) -> String { autosaveName(.viewer, for: id) }
    /// Autosave name for the workspace's bottom-row split (GitHub issues / pull requests, #76).
    nonisolated static func bottomRowAutosaveName(for id: Workspace.ID) -> String { autosaveName(.bottomRow, for: id) }
    /// Autosave name for the workspace's expanded Activity split (f-242).
    nonisolated static func activityAutosaveName(for id: Workspace.ID) -> String { autosaveName(.activity, for: id) }

    /// Every autosave name a single workspace persists, in one place so the views that *set* them
    /// (`WorkspaceView`) and the cleanup that *clears* them (`evictPersistedLayout`) can't drift.
    nonisolated static func persistedAutosaveNames(for id: Workspace.ID) -> [String] {
        [
            columnsAutosaveName(for: id),
            terminalsAutosaveName(for: id),
            browserAutosaveName(for: id),
            viewerAutosaveName(for: id),
            bottomRowAutosaveName(for: id),
            activityAutosaveName(for: id),
        ]
    }

    /// `UserDefaults` key under which AppKit autosaves an `NSSplitView`'s divider frames for the
    /// given `autosaveName`. The `"NSSplitView Subview Frames "` prefix is undocumented but stable;
    /// it's used only to *reclaim* keys on deletion, so if it ever drifted the worst case is the
    /// pre-existing harmless leak (#30), never a behavior bug.
    nonisolated static func autosaveFramesKey(for autosaveName: String) -> String {
        "NSSplitView Subview Frames \(autosaveName)"
    }

    /// Drop every split-layout key the workspace left in `UserDefaults` — each split's autosave
    /// frame blob, its remembered pre-pin ratios (f-251), and its seed flag — so deleting a workspace
    /// fully reclaims its persisted state rather than leaking keys forever (#30). Called from
    /// `WorkspaceEvictor.evictPersistedState` alongside the session evictions.
    nonisolated static func evictPersistedLayout(for id: Workspace.ID, from defaults: UserDefaults = .standard) {
        let names = persistedAutosaveNames(for: id)
        for name in names {
            defaults.removeObject(forKey: autosaveFramesKey(for: name))
            defaults.removeObject(forKey: SplitViewController.unpinnedRatiosKey(forAutosaveName: name))
        }
        // Seed flags carry the pane count (`...<name>.<count>`). A split's pane count is fixed within
        // a run but can change across app versions (a future edit adding a pane), leaving a stale
        // count behind, so match by prefix rather than reconstructing the one current key. The match
        // must be count-agnostic *without* swallowing a neighbouring workspace's flags: ids are
        // free-form slugs that may contain dots, so id `a`'s prefix is also a textual prefix of id
        // `a.foo`'s key. Requiring the remainder after the prefix to be the numeric count anchors the
        // boundary — `a.foo.2` has a non-numeric remainder under `a.`'s prefix and is left alone.
        let seedPrefixes = names.map(SplitViewController.seedKeyPrefix(forAutosaveName:))
        for key in defaults.dictionaryRepresentation().keys {
            guard let prefix = seedPrefixes.first(where: key.hasPrefix) else { continue }
            let count = key.dropFirst(prefix.count)
            if !count.isEmpty, count.allSatisfy(\.isWholeNumber) {
                defaults.removeObject(forKey: key)
            }
        }
    }
}

/// `NSSplitViewController` that seeds a weighted default layout the first time it lays out at a real
/// size, but only when its `autosaveName` has nothing stored — once the user has dragged (or on any
/// later launch) the autosaved positions win and the default is skipped.
final class SplitViewController: NSSplitViewController {
    var weights: [CGFloat] = []
    /// Per-pane pinned thickness (#85): the fixed extent of a pinned pane, or nil where it flexes.
    /// Same order/count as `weights`. Feeds the built-in default layout so a pinned strip reserves
    /// its exact size instead of taking a weighted share and being clamped. Defaults to all-flexible.
    var fixedThicknesses: [CGFloat?] = [] {
        didSet {
            if fixedThicknesses.contains(where: { $0 != nil }) { hasHadPinnedPane = true }
        }
    }

    /// Whether any pane has *ever* been pinned in this split's life (f-251). Separates the splits that
    /// pin something — `activity`, which toggles, and `terminals`, whose commands bar is pinned for
    /// good — from the four that never do (columns, browser, viewer, bottom row), which would only
    /// accumulate a key nothing reads.
    private(set) var hasHadPinnedPane = false
    private var didApplyDefaultLayout = false

    /// Weak registry of the live controllers, so the toolbar's save/reset-layout actions (#77) can
    /// reach the currently displayed workspace's splits by autosave name and read or set their divider
    /// positions in place. Weak so a torn-down controller drops out on its own — no manual unregister.
    private static let liveControllers = NSHashTable<SplitViewController>.weakObjects()
    private var didRegister = false

    /// The live controller currently autosaving as `name`, or nil if none is displayed. During a
    /// workspace switch two controllers can briefly share a name (see `dismantleNSViewController`);
    /// either has equivalent frames, so returning the first is fine.
    static func liveController(forAutosaveName name: String) -> SplitViewController? {
        liveControllers.allObjects.first { $0.splitView.autosaveName == name }
    }

    /// Remember every open toggling pane's layout before the process exits (f-251). Quitting tears
    /// nothing down through `dismantleNSViewController`, so without this a pane left open at quit would
    /// reopen at whatever it was last *collapsed* at. Called from `AppDelegate.applicationWillTerminate`.
    static func captureLiveUnpinnedRatios() {
        for controller in liveControllers.allObjects {
            controller.captureUnpinnedRatiosIfOpen()
        }
    }

    /// Prefix of the seed-flag key for the split autosaved as `name`; the full key appends the pane
    /// count (`...<name>.<count>`). Single source of truth shared by the seeding logic above and the
    /// per-workspace cleanup in `SplitView.evictPersistedLayout` so they can't disagree on the shape.
    nonisolated static func seedKeyPrefix(forAutosaveName name: String) -> String {
        "steward.split.seeded.\(name)."
    }

    /// `UserDefaults` key holding the divider ratios the split last had before one of its panes was
    /// pinned shut (f-251) — the layout `restoreUnpinnedRatios` puts back when that pane flexes again.
    /// Steward's own namespace, distinct from AppKit's autosave blob, which by then records the
    /// *pinned* layout. Persisted rather than kept in memory because the Activity pane starts collapsed
    /// on every launch, so an in-memory copy would never survive to the first expand.
    nonisolated static func unpinnedRatiosKey(forAutosaveName name: String) -> String {
        "steward.split.unpinned.\(name)"
    }

    /// Record the current layout so a pane about to be pinned shut can reopen where it was (f-251).
    /// A split with no real size yet has no ratios worth keeping — leave the stored ones alone rather
    /// than overwrite a good layout with zeros.
    ///
    /// One key per *split*, not per pane: a split where two panes pinned independently would have the
    /// second pin clobber the first's memory. No call site does that — only the Activity pane toggles,
    /// and it's the sole toggling pane in its split.
    func captureUnpinnedRatios() {
        guard let name = splitView.autosaveName else { return }
        let ratios = currentDividerRatios()
        guard !ratios.isEmpty else { return }
        UserDefaults.standard.set(ratios.map { Double($0) }, forKey: Self.unpinnedRatiosKey(forAutosaveName: name))
    }

    /// Capture the layout, but only for a split that *toggles* and is currently open — the shape both
    /// paths that lose the layout without a collapse need (f-251): a teardown on a workspace switch, and
    /// quitting. The guards are what keep it honest. A split that has never pinned anything (the
    /// columns, browser, viewer and bottom-row splits) would only write a key nothing ever reads. The
    /// second guard then covers the remaining splits: `activity` and `columns` torn down *while shut* would
    /// overwrite its good memory with the collapsed layout, and `terminals`, whose commands bar is
    /// pinned permanently, is skipped forever — it has no open state to remember.
    func captureUnpinnedRatiosIfOpen() {
        guard hasHadPinnedPane, fixedThicknesses.allSatisfy({ $0 == nil }) else { return }
        captureUnpinnedRatios()
    }

    /// Put back the layout captured before the pane was pinned (f-251). A no-op when nothing is stored
    /// (the pane has never been open) or the stored ratios came from a differently-shaped split —
    /// `applyDividerRatios` rejects a mismatched count — leaving the pane at its `minThickness` floor.
    func restoreUnpinnedRatios() {
        guard let name = splitView.autosaveName,
              let raw = UserDefaults.standard.array(forKey: Self.unpinnedRatiosKey(forAutosaveName: name)) as? [Double]
        else { return }
        applyDividerRatios(raw.map { CGFloat($0) })
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        if !didRegister {
            Self.liveControllers.add(self)
            didRegister = true
        }
        applyDefaultLayoutIfNeeded()
    }

    /// The split's extent along its layout axis, or 0 before it has a real size.
    private var axisTotal: CGFloat {
        splitView.isVertical ? splitView.bounds.width : splitView.bounds.height
    }

    /// Current divider positions along the layout axis, computed from the arranged subview extents.
    /// Uses the same coordinate convention as `SplitLayout.defaultPositions` (cumulative pane extents
    /// plus the dividers preceding each), so a captured layout re-applies exactly.
    func currentDividerPositions() -> [CGFloat] {
        let subviews = splitView.arrangedSubviews
        guard subviews.count > 1 else { return [] }
        let isVertical = splitView.isVertical
        let thickness = splitView.dividerThickness
        var positions: [CGFloat] = []
        var paneExtent: CGFloat = 0
        for index in 0..<(subviews.count - 1) {
            let frame = subviews[index].frame
            paneExtent += isVertical ? frame.width : frame.height
            positions.append(paneExtent + thickness * CGFloat(index))
        }
        return positions
    }

    /// Current divider positions as fractions of the split's extent (#77), or empty before it has a
    /// real size. Ratios (not absolute points) so a saved default transfers across window sizes.
    func currentDividerRatios() -> [CGFloat] {
        let total = axisTotal
        guard total > 0 else { return [] }
        return SplitLayout.ratios(fromPositions: currentDividerPositions(), total: total)
    }

    /// Place the dividers at the given fractions of the split's current extent (#77) — the toolbar's
    /// "reset layout to default" applied in place. `setPosition` persists via `autosaveName`, so the
    /// reset also survives the next launch. A no-op before the split has a real size or when the ratio
    /// count doesn't match the divider count (a stale default from a differently-shaped split).
    func applyDividerRatios(_ ratios: [CGFloat]) {
        let total = axisTotal
        guard total > 0, ratios.count == splitView.arrangedSubviews.count - 1 else { return }
        for (index, position) in SplitLayout.positions(fromRatios: ratios, total: total).enumerated() {
            splitView.setPosition(position, ofDividerAt: index)
        }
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
        let seededKey = Self.seedKeyPrefix(forAutosaveName: name) + "\(weights.count)"
        if UserDefaults.standard.bool(forKey: seededKey) {
            didApplyDefaultLayout = true // already seeded; autosave restores from here on
            return
        }

        // Prefer the user's saved global default for this slot (#77), falling back to the built-in
        // weighted layout when none is saved (or a stale default no longer matches the divider count).
        // This is what makes a saved default apply to brand-new workspaces too, not just existing ones.
        //
        // Only the built-in fallback is pinned-pane aware (it reserves a fixed pane's thickness, #85);
        // the saved-default branch places dividers straight from stored ratios. A pinned pane stays
        // slim on *that* path too, but via `NSSplitViewItem.maximumThickness` re-clamping the divider
        // after `setPosition` — not this geometry. So a stale default that wants the commands bar tall
        // still gets clamped to its cap; the two terminals may just come out slightly unequal there.
        let positions = savedDefaultPositions(total: total) ?? SplitLayout.defaultPositions(
            total: total,
            weights: weights,
            fixedThicknesses: fixedThicknesses.count == weights.count
                ? fixedThicknesses
                : Array(repeating: nil, count: weights.count),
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

    /// Divider positions from the user's saved global default for this split's slot (#77), scaled to
    /// `total`, or nil when no default is saved, the autosave name has no recognizable slot, or the
    /// saved ratio count doesn't match this split's divider count (a default captured from a
    /// differently-shaped split). Nil sends the caller to the built-in weighted layout.
    private func savedDefaultPositions(total: CGFloat) -> [CGFloat]? {
        guard let name = splitView.autosaveName,
              let slot = LayoutSlot(autosaveName: name),
              let ratios = WorkspaceLayoutStore.defaultRatios(for: slot),
              ratios.count == weights.count - 1
        else { return nil }
        return SplitLayout.positions(fromRatios: ratios, total: total)
    }
}

/// Pure geometry for `SplitView`'s default layout, split out so it can be unit-tested without an
/// `NSSplitView`. All values are in points along the split axis.
enum SplitLayout {
    /// Divider coordinates for a split where some panes are *pinned* to a fixed thickness (#85) and
    /// the rest share the remaining space by `weight`. `fixedThicknesses[i]` is the pinned extent of
    /// pane `i`, or nil when it flexes. Pinned panes reserve their exact thickness up front so a fixed
    /// strip (the commands bar) doesn't distort the flexible panes' shares — the two terminals stay
    /// equal around a pinned bar rather than the bar stealing a weighted third and then being clamped.
    /// Returns one coordinate per divider, or `[]` when the input is malformed or there's no room.
    static func defaultPositions(
        total: CGFloat,
        weights: [CGFloat],
        fixedThicknesses: [CGFloat?],
        dividerThickness: CGFloat
    ) -> [CGFloat] {
        guard weights.count > 1, fixedThicknesses.count == weights.count else { return [] }
        // A flexible pane needs a positive weight; a zero or negative one is malformed input that
        // would otherwise yield zero-width or out-of-order panes. A pinned pane's weight is unused.
        let flexibleIndices = weights.indices.filter { fixedThicknesses[$0] == nil }
        guard flexibleIndices.allSatisfy({ weights[$0] > 0 }) else { return [] }
        // Pinned thicknesses must be non-negative and there must be at least one flexible pane to
        // absorb the remainder — an all-pinned split has no well-defined weighted layout.
        let reserved = fixedThicknesses.compactMap { $0 }
        guard reserved.allSatisfy({ $0 >= 0 }), !flexibleIndices.isEmpty else { return [] }
        let totalFlexWeight = flexibleIndices.reduce(CGFloat(0)) { $0 + weights[$1] }
        guard totalFlexWeight > 0 else { return [] }

        let usable = total
            - dividerThickness * CGFloat(weights.count - 1)
            - reserved.reduce(0, +)
        // No room left for the flexible panes once dividers and pinned strips are accounted for —
        // return nothing so the caller leaves AppKit's own layout in place rather than placing
        // decreasing/negative dividers.
        guard usable > 0 else { return [] }

        // Walk the panes accumulating each one's extent (a pinned thickness, or a weighted share of
        // `usable`), emitting a divider coordinate after every pane but the last.
        var positions: [CGFloat] = []
        var paneExtent: CGFloat = 0
        for index in 0..<(weights.count - 1) {
            paneExtent += fixedThicknesses[index] ?? usable * (weights[index] / totalFlexWeight)
            // Divider `index` sits after pane `index`, so `index` dividers precede it — the same
            // cumulative-extent convention as `SplitViewController.currentDividerPositions()`.
            positions.append(paneExtent + dividerThickness * CGFloat(index))
        }
        return positions
    }

    /// Divider positions expressed as fractions of `total` (#77) — the form a saved default layout is
    /// stored in, so it survives window-size changes. Empty when `total` is non-positive.
    static func ratios(fromPositions positions: [CGFloat], total: CGFloat) -> [CGFloat] {
        guard total > 0 else { return [] }
        return positions.map { $0 / total }
    }

    /// The inverse of `ratios(fromPositions:total:)`: absolute divider positions for a split of extent
    /// `total`, used both to re-apply a saved default and to seed a new workspace from it (#77).
    static func positions(fromRatios ratios: [CGFloat], total: CGFloat) -> [CGFloat] {
        ratios.map { $0 * total }
    }
}
