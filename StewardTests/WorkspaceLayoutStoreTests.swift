import XCTest
@testable import Steward

/// Tests the save/reset-layout-as-default feature (#77): the `LayoutSlot` ↔ autosave-name mapping,
/// `SplitLayout`'s ratio conversions, and `WorkspaceLayoutStore`'s per-slot persistence. Only the
/// pure/storage seams are exercised here — reading and applying positions to a live `NSSplitView` is
/// GUI-bound and left to the (non-headless) UI suite.
final class WorkspaceLayoutStoreTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suiteName = "steward.tests.layout-defaults"

    override func setUp() {
        super.setUp()
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        super.tearDown()
    }

    // MARK: - LayoutSlot ↔ autosave name

    /// Every slot's autosave name round-trips back to the same slot, and the parsed name matches the
    /// per-slot helpers the views actually use.
    func testLayoutSlotRoundTripsThroughAutosaveName() {
        for slot in LayoutSlot.allCases {
            let name = SplitView.autosaveName(slot, for: "ws")
            XCTAssertEqual(LayoutSlot(autosaveName: name), slot)
        }
        XCTAssertEqual(SplitView.autosaveName(.columns, for: "ws"), SplitView.columnsAutosaveName(for: "ws"))
        XCTAssertEqual(SplitView.autosaveName(.terminals, for: "ws"), SplitView.terminalsAutosaveName(for: "ws"))
        XCTAssertEqual(SplitView.autosaveName(.browser, for: "ws"), SplitView.browserAutosaveName(for: "ws"))
        XCTAssertEqual(SplitView.autosaveName(.viewer, for: "ws"), SplitView.viewerAutosaveName(for: "ws"))
    }

    /// Workspace ids are free-form slugs that may contain dots; the slot is still the component right
    /// after `steward.`, so a dotted id doesn't confuse the parser.
    func testLayoutSlotParsesDottedWorkspaceId() {
        let name = SplitView.autosaveName(.viewer, for: "a.b.c")
        XCTAssertEqual(name, "steward.viewer.a.b.c")
        XCTAssertEqual(LayoutSlot(autosaveName: name), .viewer)
    }

    /// Names that aren't a Steward split autosave name yield no slot rather than a wrong one.
    func testLayoutSlotRejectsForeignNames() {
        XCTAssertNil(LayoutSlot(autosaveName: "steward.columns")) // no id component
        XCTAssertNil(LayoutSlot(autosaveName: "steward.unknown.ws")) // not a real slot
        XCTAssertNil(LayoutSlot(autosaveName: "other.columns.ws")) // wrong prefix
    }

    // MARK: - SplitLayout ratio conversions

    /// Element-wise float comparison with a tolerance, so a round-trip through non-terminating ratios
    /// (e.g. 1/3) doesn't flake on exact-equality of `Double`s.
    private func assertApproximatelyEqual(
        _ lhs: [CGFloat], _ rhs: [CGFloat], accuracy: CGFloat = 1e-9,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertEqual(lhs.count, rhs.count, "count mismatch", file: file, line: line)
        for (a, b) in zip(lhs, rhs) {
            XCTAssertEqual(a, b, accuracy: accuracy, file: file, line: line)
        }
    }

    /// Positions → ratios → positions is the identity for a positive total, including a
    /// non-terminating ratio (`1/3`) to prove the round-trip doesn't depend on clean values.
    func testRatiosAndPositionsRoundTrip() {
        let total: CGFloat = 900
        let positions: [CGFloat] = [180, 300]
        let ratios = SplitLayout.ratios(fromPositions: positions, total: total)
        assertApproximatelyEqual(ratios, [180.0 / 900.0, 300.0 / 900.0])
        let restored = SplitLayout.positions(fromRatios: ratios, total: total)
        assertApproximatelyEqual(restored, positions)
    }

    /// Ratios are window-size independent: the same ratios scale to a proportionally larger split.
    func testRatiosScaleToADifferentTotal() {
        let ratios = SplitLayout.ratios(fromPositions: [200, 600], total: 800)
        let scaled = SplitLayout.positions(fromRatios: ratios, total: 1600)
        assertApproximatelyEqual(scaled, [400, 1200])
    }

    /// A non-positive total can't yield meaningful ratios — returns empty rather than dividing by zero.
    func testRatiosEmptyWhenTotalNonPositive() {
        XCTAssertTrue(SplitLayout.ratios(fromPositions: [100], total: 0).isEmpty)
    }

    // MARK: - WorkspaceLayoutStore persistence

    /// Set then read returns the same ratios, per slot.
    func testDefaultRatiosRoundTrip() {
        WorkspaceLayoutStore.setDefaultRatios([0.25, 0.75], for: .columns, in: defaults)
        XCTAssertEqual(WorkspaceLayoutStore.defaultRatios(for: .columns, from: defaults), [0.25, 0.75])
    }

    /// A slot with nothing stored reads back nil (not an empty array), so the seeding path falls
    /// through to the built-in weights.
    func testDefaultRatiosNilWhenUnset() {
        XCTAssertNil(WorkspaceLayoutStore.defaultRatios(for: .terminals, from: defaults))
    }

    /// `hasDefault` is false with nothing stored and true once any single slot has a default —
    /// exactly the gate for the reset button.
    func testHasDefaultReflectsAnyStoredSlot() {
        XCTAssertFalse(WorkspaceLayoutStore.hasDefault(in: defaults))
        WorkspaceLayoutStore.setDefaultRatios([0.5], for: .terminals, in: defaults)
        XCTAssertTrue(WorkspaceLayoutStore.hasDefault(in: defaults))
    }

    /// Defaults are keyed by slot only (global, not per workspace): different slots don't clobber each
    /// other, and the keys sit in their own namespace away from the per-workspace autosave keys.
    func testDefaultKeysAreDistinctPerSlot() {
        let keys = Set(LayoutSlot.allCases.map(WorkspaceLayoutStore.defaultKey(for:)))
        XCTAssertEqual(keys.count, LayoutSlot.allCases.count)
        XCTAssertTrue(keys.allSatisfy { $0.hasPrefix("steward.layoutDefault.") })
    }

    // MARK: - Save / apply with no live splits

    /// With no live controller registered for the id (no `NSSplitView` on screen), `saveDefault`
    /// captures nothing and reports `false` — the contract that keeps the reset button from lighting
    /// up when there was nothing to store. Run on the main actor since it touches the registry.
    @MainActor
    func testSaveDefaultCapturesNothingWithoutLiveSplits() {
        XCTAssertFalse(WorkspaceLayoutStore.saveDefault(for: "not-on-screen", in: defaults))
        XCTAssertFalse(WorkspaceLayoutStore.hasDefault(in: defaults))
    }

    /// `applyDefault` against a workspace with no live splits is a safe no-op (nothing to apply to) —
    /// it must not crash or mutate the stored defaults.
    @MainActor
    func testApplyDefaultIsANoOpWithoutLiveSplits() {
        WorkspaceLayoutStore.setDefaultRatios([0.3, 0.7], for: .columns, in: defaults)
        WorkspaceLayoutStore.applyDefault(to: "not-on-screen", in: defaults)
        XCTAssertEqual(WorkspaceLayoutStore.defaultRatios(for: .columns, from: defaults), [0.3, 0.7])
    }

    /// Resetting the layout has to forget the height a collapsed pane remembers reopening at (f-251),
    /// or the reset is silently undone the next time Activity is expanded.
    @MainActor
    func testApplyDefaultForgetsTheRememberedOpenHeight() {
        let name = SplitView.activityAutosaveName(for: "w1")
        let key = SplitViewController.unpinnedRatiosKey(forAutosaveName: name)
        WorkspaceLayoutStore.setDefaultRatios([0.8], for: .activity, in: defaults)
        defaults.set([0.5], forKey: key)

        WorkspaceLayoutStore.applyDefault(to: "w1", in: defaults)

        XCTAssertNil(defaults.object(forKey: key))
    }

    /// Scoped to the workspace being reset — another workspace keeps its remembered height.
    @MainActor
    func testApplyDefaultLeavesOtherWorkspacesRememberedHeights() {
        let other = SplitViewController.unpinnedRatiosKey(
            forAutosaveName: SplitView.activityAutosaveName(for: "w2"))
        WorkspaceLayoutStore.setDefaultRatios([0.8], for: .activity, in: defaults)
        defaults.set([0.5], forKey: other)

        WorkspaceLayoutStore.applyDefault(to: "w1", in: defaults)

        XCTAssertNotNil(defaults.object(forKey: other))
    }
}
