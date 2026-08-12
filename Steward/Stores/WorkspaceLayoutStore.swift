import AppKit

/// The global "default layout" a user can save from any workspace and apply to any other (#77).
///
/// Each workspace already persists its own divider positions per split (see `SplitView`'s
/// `autosaveName` mechanism, #26). On top of that, this store keeps *one* global default per
/// `LayoutSlot`, expressed as divider **ratios** (fractions of the split extent) so it transfers
/// across window sizes. Three things consume it:
///
/// - "Save current layout as default" (`saveDefault`) reads the displayed workspace's live split
///   positions and records them here.
/// - "Reset layout to default" (`applyDefault`) writes them back onto a displayed workspace's live
///   splits — in place, no view rebuild — which also re-autosaves that workspace's own layout.
/// - A brand-new workspace seeds from the saved default instead of the built-in weights
///   (`SplitViewController.savedDefaultPositions`), so the default really does apply to *all* spaces.
///
/// The pure storage (get/set/has) takes an injectable `UserDefaults` so it's unit-testable; the
/// live save/apply are `@MainActor` because they touch the on-screen `NSSplitView`s.
enum WorkspaceLayoutStore {
    /// `UserDefaults` key under which the default ratios for `slot` are stored. Keyed by slot only
    /// (no workspace id): the default is global. Distinct namespace from the per-workspace autosave
    /// keys so the two never collide.
    static func defaultKey(for slot: LayoutSlot) -> String {
        "steward.layoutDefault.\(slot.rawValue)"
    }

    /// The saved default divider ratios for `slot`, or nil if none has been saved. Stored as
    /// `[Double]` since `CGFloat` isn't a property-list type on its own.
    static func defaultRatios(for slot: LayoutSlot, from defaults: UserDefaults = .standard) -> [CGFloat]? {
        guard let raw = defaults.array(forKey: defaultKey(for: slot)) as? [Double] else { return nil }
        return raw.map { CGFloat($0) }
    }

    /// Record `ratios` as the default for `slot`.
    static func setDefaultRatios(_ ratios: [CGFloat], for slot: LayoutSlot, in defaults: UserDefaults = .standard) {
        defaults.set(ratios.map { Double($0) }, forKey: defaultKey(for: slot))
    }

    /// Whether any slot has a saved default — the gate for enabling the "reset layout to default"
    /// toolbar button (nothing to reset to otherwise).
    static func hasDefault(in defaults: UserDefaults = .standard) -> Bool {
        LayoutSlot.allCases.contains { defaults.array(forKey: defaultKey(for: $0)) != nil }
    }

    /// Capture the layout of the workspace currently on screen as the new global default (#77). Reads
    /// each of its live splits' divider ratios and stores them per slot. Splits without a real size
    /// yet (empty ratios) are skipped so a captured default is never zeroed. Returns whether anything
    /// was captured, so the caller can flip its "has default" state.
    @MainActor
    @discardableResult
    static func saveDefault(for id: Workspace.ID, in defaults: UserDefaults = .standard) -> Bool {
        var captured = false
        for slot in LayoutSlot.allCases {
            let name = SplitView.autosaveName(slot, for: id)
            guard let controller = SplitViewController.liveController(forAutosaveName: name) else { continue }
            let ratios = controller.currentDividerRatios()
            guard !ratios.isEmpty else { continue }
            setDefaultRatios(ratios, for: slot, in: defaults)
            captured = true
        }
        return captured
    }

    /// Apply the saved default to the workspace currently on screen (#77) — the "reset layout to
    /// default" action. Applies each slot's stored ratios to the matching live split in place; slots
    /// with no saved default are left as they are.
    ///
    /// Apply order is *approximately* immaterial. It used to be exactly so: every nested split was
    /// vertical (height axis) inside the horizontal `columns` split, so changing column widths never
    /// shifted their ratios. f-242's `activity` slot is the first **same-axis** nesting — vertical, and
    /// it contains the vertical `viewer` split — so applying `viewer` (which comes first in
    /// `allCases`) uses a height that applying `activity` then changes. `applyDividerRatios` reads
    /// `bounds` synchronously with no forced layout pass between parent and child, so reordering alone
    /// wouldn't fix it; in practice AppKit's proportional resize carries the child close enough that a
    /// reset lands where you'd expect. Revisit if a reset ever visibly misplaces the viewer divider.
    @MainActor
    static func applyDefault(to id: Workspace.ID, in defaults: UserDefaults = .standard) {
        for slot in LayoutSlot.allCases {
            guard let ratios = defaultRatios(for: slot, from: defaults) else { continue }
            let name = SplitView.autosaveName(slot, for: id)
            // Drop the height a collapsed pane remembers reopening at (f-251), or the reset would be
            // silently undone: with Activity shut — its state on every launch and workspace switch —
            // the `setPosition` below is clamped straight back by the pinned maximum, and the stale
            // pre-pin ratios would then win the next time the pane was opened. So a reset returns the
            // pane to its floor rather than to the height the default was saved at; seeding the key
            // with the slot's ratios instead would restore that, at the cost of writing a key for the
            // five slots that never read one.
            defaults.removeObject(forKey: SplitViewController.unpinnedRatiosKey(forAutosaveName: name))
            SplitViewController.liveController(forAutosaveName: name)?.applyDividerRatios(ratios)
        }
    }
}
