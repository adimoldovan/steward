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
