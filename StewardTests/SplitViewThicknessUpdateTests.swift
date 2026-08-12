import AppKit
import SwiftUI
import XCTest
@testable import Steward

/// `SplitView.updateNSViewController` used to push only *content* into an existing split, so a pane
/// whose thickness constraints changed between renders was silently ignored. f-242's Activity pane
/// depends on that no longer being true: it toggles between a pinned header bar and a flexible pane
/// within one split, because rebuilding the split instead would remount the file viewer and the text
/// editor underneath it on every disclosure toggle.
///
/// These drive `applyThicknesses` directly — the update path itself needs an
/// `NSViewControllerRepresentableContext`, which can't be constructed outside SwiftUI.
@MainActor
final class SplitViewThicknessUpdateTests: XCTestCase {
    private func controller(paneCount: Int) -> SplitViewController {
        let controller = SplitViewController()
        for _ in 0..<paneCount {
            controller.addSplitViewItem(NSSplitViewItem(viewController: NSViewController()))
        }
        return controller
    }

    private func pane(min: CGFloat, max: CGFloat? = nil) -> SplitView.Pane {
        SplitView.Pane(minThickness: min, maxThickness: max) { EmptyView() }
    }

    func testPinningAPaneAfterCreationTakesEffect() {
        // Collapsing the Activity pane: flexible → pinned to the header's height.
        let controller = controller(paneCount: 2)
        SplitView.applyThicknesses(of: [pane(min: 160), pane(min: 80)], to: controller)

        SplitView.applyThicknesses(of: [pane(min: 160), pane(min: 26, max: 26)], to: controller)

        XCTAssertEqual(controller.splitViewItems[1].minimumThickness, 26)
        XCTAssertEqual(controller.splitViewItems[1].maximumThickness, 26)
        XCTAssertEqual(controller.fixedThicknesses, [nil, 26])
    }

    func testUnpinningAPaneClearsTheOldMaximum() {
        // Expanding it again. A maximum left behind would cap the pane at the header's height, so the
        // user could never drag it open.
        let controller = controller(paneCount: 2)
        SplitView.applyThicknesses(of: [pane(min: 160), pane(min: 26, max: 26)], to: controller)

        SplitView.applyThicknesses(of: [pane(min: 160), pane(min: 80)], to: controller)

        XCTAssertEqual(controller.splitViewItems[1].minimumThickness, 80)
        XCTAssertEqual(
            controller.splitViewItems[1].maximumThickness, NSSplitViewItem.unspecifiedDimension)
        XCTAssertEqual(controller.fixedThicknesses, [nil, nil])
    }

    /// Counts writes so the "zero AppKit mutation for unchanged panes" claim is pinned, not just
    /// asserted in a comment — it's what keeps the five pre-existing call sites (all compile-time
    /// constants) from having their constraints poked on every unrelated re-render.
    private final class CountingItem: NSSplitViewItem {
        var writes = 0
        override var minimumThickness: CGFloat {
            didSet { writes += 1 }
        }
        override var maximumThickness: CGFloat {
            didSet { writes += 1 }
        }
    }

    func testUnchangedPanesAreNotWrittenAtAll() {
        let controller = SplitViewController()
        let items = (0..<2).map { _ in CountingItem(viewController: NSViewController()) }
        items.forEach(controller.addSplitViewItem)
        let panes = [pane(min: 160), pane(min: 44, max: 44)]

        SplitView.applyThicknesses(of: panes, to: controller)
        let afterFirst = items.map(\.writes)
        SplitView.applyThicknesses(of: panes, to: controller)
        SplitView.applyThicknesses(of: panes, to: controller)

        XCTAssertEqual(items.map(\.writes), afterFirst)
    }

    // MARK: - Remembering the layout across a pin (f-251)

    private func firstDivider(of controller: SplitViewController) throws -> CGFloat {
        try XCTUnwrap(controller.currentDividerPositions().first)
    }

    /// The single remembered divider ratio for a two-pane split.
    private func storedRatio(forAutosaveName name: String) throws -> Double {
        let key = SplitViewController.unpinnedRatiosKey(forAutosaveName: name)
        return try XCTUnwrap((UserDefaults.standard.array(forKey: key) as? [Double])?.first)
    }

    /// A real `NSSplitView` at a real size, so `currentDividerRatios`/`applyDividerRatios` measure
    /// something. Autosave names are unique per test and their keys torn down, since the capture
    /// writes to `UserDefaults.standard` (AppKit's own autosave target isn't injectable either).
    private func sizedController(autosaveName: String) -> SplitViewController {
        let controller = SplitViewController()
        // Load the view before adding items, or `NSSplitViewController` never inserts them as
        // arranged subviews and every divider measurement comes back empty.
        controller.view.frame = NSRect(x: 0, y: 0, width: 400, height: 400)
        for _ in 0..<2 {
            let pane = NSViewController()
            pane.view = NSView()
            controller.addSplitViewItem(NSSplitViewItem(viewController: pane))
        }
        controller.splitView.isVertical = false
        controller.splitView.autosaveName = autosaveName
        controller.view.layoutSubtreeIfNeeded()
        let key = SplitViewController.unpinnedRatiosKey(forAutosaveName: autosaveName)
        let framesKey = SplitView.autosaveFramesKey(for: autosaveName)
        addTeardownBlock { @MainActor in
            // Clear the name first: AppKit writes the frames on a *later* layout pass, so a removal
            // alone leaves the key behind — the same reason `dismantleNSViewController` clears it.
            controller.splitView.autosaveName = nil
            UserDefaults.standard.removeObject(forKey: key)
            UserDefaults.standard.removeObject(forKey: framesKey)
        }
        return controller
    }

    /// The bug: pinning drives the divider to the pinned thickness, so re-expanding used to leave the
    /// pane clamped at its minimum. The captured ratios must bring the dragged height back.
    func testExpandingRestoresTheHeightThePaneWasCollapsedAt() throws {
        let controller = sizedController(autosaveName: "steward.tests.unpin-restore")
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(250, ofDividerAt: 0) // Activity dragged open to ~150pt

        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        controller.view.layoutSubtreeIfNeeded() // the clamp lands on the next layout pass, as on screen
        XCTAssertEqual(try firstDivider(of: controller), 400 - 26 - controller.splitView.dividerThickness,
                       accuracy: 1, "collapsing must pin the pane to the header height")

        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)

        XCTAssertEqual(try firstDivider(of: controller), 250, accuracy: 1)
        // The whole fix rests on the relaxed constraints being in force by the time the position is
        // set, so the restored divider has to survive the layout pass that follows, not just the call.
        controller.view.layoutSubtreeIfNeeded()
        XCTAssertEqual(try firstDivider(of: controller), 250, accuracy: 1)
    }

    /// Ratios, not points, so a window resized while the pane was shut reopens it proportionally
    /// rather than at a stale absolute height.
    func testTheRestoredHeightScalesWithTheSplit() throws {
        let controller = sizedController(autosaveName: "steward.tests.unpin-scale")
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(200, ofDividerAt: 0) // half and half

        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        controller.view.frame = NSRect(x: 0, y: 0, width: 400, height: 800)
        controller.view.layoutSubtreeIfNeeded()
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)

        XCTAssertEqual(try firstDivider(of: controller), 400, accuracy: 1)
    }

    /// A pane that has never been open has nothing stored, so expanding it leaves AppKit's own layout
    /// — the pane at its `minThickness` floor — rather than jumping to a position from another split.
    func testExpandingWithNothingStoredLeavesTheLayoutAlone() throws {
        let controller = sizedController(autosaveName: "steward.tests.unpin-empty")
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        controller.view.layoutSubtreeIfNeeded()
        let collapsed = try firstDivider(of: controller)

        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)

        XCTAssertEqual(try firstDivider(of: controller), collapsed, accuracy: 1)
        // And the layout it's left to is the pane at its floor — the height `activityExpandedMinimum`
        // promises for a pane that has never been open.
        controller.view.layoutSubtreeIfNeeded()
        XCTAssertEqual(try firstDivider(of: controller),
                       400 - 100 - controller.splitView.dividerThickness, accuracy: 1)
    }

    /// The capture runs only on the flexible → pinned edge. A re-render that changes nothing must not
    /// overwrite the remembered layout with the collapsed one, or the memory would be erased by the
    /// first FSEvents-driven re-render after a collapse.
    func testReapplyingAPinnedPaneDoesNotOverwriteTheMemory() throws {
        let controller = sizedController(autosaveName: "steward.tests.unpin-idempotent")
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(250, ofDividerAt: 0)

        let collapsed = [pane(min: 100), pane(min: 26, max: 26)]
        SplitView.applyThicknesses(of: collapsed, to: controller)
        controller.view.layoutSubtreeIfNeeded()
        SplitView.applyThicknesses(of: collapsed, to: controller)
        SplitView.applyThicknesses(of: collapsed, to: controller)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)

        XCTAssertEqual(try firstDivider(of: controller), 250, accuracy: 1)
    }

    /// The mirror of the test above, on the other side of the toggle: once the pane is open the user
    /// drags it, and the unrelated re-renders that follow (FSEvents, git status) must not drag it back
    /// to the remembered height. Only the pinned → flexible edge restores.
    func testDraggingAnOpenPaneSurvivesLaterRenders() throws {
        let controller = sizedController(autosaveName: "steward.tests.unpin-redrag")
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(250, ofDividerAt: 0)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        controller.view.layoutSubtreeIfNeeded()

        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(290, ofDividerAt: 0) // dragged again once open
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)

        XCTAssertEqual(try firstDivider(of: controller), 290, accuracy: 1)
    }

    /// A split torn down while the pane is *open* — what a workspace switch does, since `WorkspaceView`
    /// is keyed by workspace id and the pane resets closed — never reaches the pin edge. Without a
    /// capture on teardown the switch would lose the drag and reopen at the last collapsed-at height.
    func testTearingDownWhileOpenRemembersTheHeight() throws {
        let name = "steward.tests.unpin-teardown"
        let controller = sizedController(autosaveName: name)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(290, ofDividerAt: 0)

        SplitView.dismantleNSViewController(controller, coordinator: SplitView.Coordinator())

        // Asserted on the stored ratios rather than a second controller's layout: the two would share
        // an autosave name, so AppKit's own restore could satisfy the assertion on its own.
        XCTAssertEqual(try storedRatio(forAutosaveName: name), 290.0 / 400, accuracy: 0.01)
    }

    /// Quitting tears nothing down, so the same capture has to run from `applicationWillTerminate` —
    /// otherwise a pane left open at quit would reopen at whatever it was last collapsed at.
    func testQuittingWithThePaneOpenRemembersTheHeight() throws {
        let name = "steward.tests.unpin-quit"
        let controller = sizedController(autosaveName: name)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(290, ofDividerAt: 0)
        // The registry only picks a controller up once it has laid out at least once.
        controller.view.layoutSubtreeIfNeeded()

        SplitViewController.captureLiveUnpinnedRatios()

        XCTAssertEqual(try storedRatio(forAutosaveName: name), 290.0 / 400, accuracy: 0.01)
    }

    /// The teardown capture is scoped to splits that actually toggle: an all-flexible split (columns,
    /// browser, viewer, bottom row) would only leave behind a key nothing ever reads.
    func testTearingDownAnAlwaysFlexibleSplitStoresNothing() {
        let name = "steward.tests.unpin-flexible"
        let controller = sizedController(autosaveName: name)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(290, ofDividerAt: 0)

        SplitView.dismantleNSViewController(controller, coordinator: SplitView.Coordinator())

        XCTAssertNil(UserDefaults.standard.object(
            forKey: SplitViewController.unpinnedRatiosKey(forAutosaveName: name)))
    }

    /// A split torn down while the pane is *shut* must keep the memory it already has, not replace it
    /// with the collapsed layout — otherwise switching workspaces with Activity closed would erase it.
    func testTearingDownWhileCollapsedKeepsTheMemory() throws {
        let name = "steward.tests.unpin-teardown-shut"
        let controller = sizedController(autosaveName: name)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 100)], to: controller)
        controller.splitView.setPosition(290, ofDividerAt: 0)
        SplitView.applyThicknesses(of: [pane(min: 100), pane(min: 26, max: 26)], to: controller)
        controller.view.layoutSubtreeIfNeeded()

        SplitView.dismantleNSViewController(controller, coordinator: SplitView.Coordinator())

        XCTAssertEqual(try storedRatio(forAutosaveName: name), 290.0 / 400, accuracy: 0.01)
    }

    func testAnUnchangedPinnedPaneStaysPinned() {
        // The custom-commands bar (#85) shares this path; re-applying must not loosen it.
        let controller = controller(paneCount: 3)
        let panes = [pane(min: 120), pane(min: 44, max: 44), pane(min: 120)]
        SplitView.applyThicknesses(of: panes, to: controller)
        SplitView.applyThicknesses(of: panes, to: controller)

        XCTAssertEqual(controller.splitViewItems[1].maximumThickness, 44)
        XCTAssertEqual(controller.fixedThicknesses, [nil, 44, nil])
    }
}
