import AppKit
import WebKit
import XCTest
@testable import Steward

/// Unit tests for the markdown preview's right-click-menu trimming (f-208).
///
/// The pure `MarkdownPreviewContextMenu` decision is exercised against constructed `NSMenu`s — the same
/// shape WebKit hands `willOpenMenu`, without needing a running app to produce one — plus a check that the
/// pane's web view is actually the subclass that applies it.
@MainActor
final class MarkdownPreviewContextMenuTests: XCTestCase {
    /// The two items the card keeps survive; the dead-ends and their separators are removed.
    func testKeepsCopyAndSelectAllAndDropsTheRest() {
        let menu = NSMenu()
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierReload"))
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierGoBack"))
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierGoForward"))
        menu.addItem(.separator())
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierOpenLinkInNewWindow"))
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierDownloadLinkedFile"))
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierOpenFrameInNewWindow"))
        menu.addItem(.separator())
        menu.addItem(copyItem())
        menu.addItem(selectAllItem())

        MarkdownPreviewContextMenu.trim(menu)

        let identifiers = menu.items.map { $0.identifier?.rawValue }
        XCTAssertEqual(menu.items.count, 2, "only Copy and Select All should remain")
        XCTAssertTrue(identifiers.contains("WKMenuItemIdentifierCopy"))
        XCTAssertTrue(menu.items.contains { $0.action == Selector("selectAll:") })
        XCTAssertFalse(menu.items.contains { $0.isSeparatorItem }, "separators around the removed groups go too")
    }

    /// Copy is kept by its WebKit identifier.
    func testCopyKeptByIdentifier() {
        XCTAssertTrue(MarkdownPreviewContextMenu.shouldKeep(identifier: "WKMenuItemIdentifierCopy", action: nil))
    }

    /// Select All is kept by its `selectAll:` action — WebKit gives it no identifier.
    func testSelectAllKeptByAction() {
        XCTAssertTrue(MarkdownPreviewContextMenu.shouldKeep(identifier: nil, action: Selector("selectAll:")))
    }

    /// The dead-end navigation and download items are dropped.
    func testDeadEndsDropped() {
        for identifier in [
            "WKMenuItemIdentifierReload",
            "WKMenuItemIdentifierGoBack",
            "WKMenuItemIdentifierGoForward",
            "WKMenuItemIdentifierOpenLink",
            "WKMenuItemIdentifierOpenLinkInNewWindow",
            "WKMenuItemIdentifierDownloadLinkedFile",
            "WKMenuItemIdentifierOpenFrameInNewWindow",
            "WKMenuItemIdentifierOpenImageInNewWindow",
        ] {
            XCTAssertFalse(
                MarkdownPreviewContextMenu.shouldKeep(identifier: identifier, action: nil),
                "\(identifier) should be dropped"
            )
        }
    }

    /// A separator carries neither identifier nor a kept action, so it's dropped.
    func testSeparatorDropped() {
        XCTAssertFalse(MarkdownPreviewContextMenu.shouldKeep(identifier: nil, action: nil))
    }

    /// If nothing matched — the failure mode where WebKit renames the identifiers/actions this relies on —
    /// the stock menu is left intact rather than emptied, so a right-click never pops a blank menu.
    func testLeavesMenuIntactWhenNothingMatches() {
        let menu = NSMenu()
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierReload"))
        menu.addItem(.separator())
        menu.addItem(webKitItem(identifier: "WKMenuItemIdentifierGoBack"))

        MarkdownPreviewContextMenu.trim(menu)

        XCTAssertEqual(menu.items.count, 3, "with nothing worth keeping, the menu is left untouched")
    }

    /// The pane's factory builds the subclass that actually trims the menu — the wiring no pure test of
    /// the filter can reach.
    func testPaneWebViewIsTheTrimmingSubclass() {
        let webView = MarkdownWebView.makeWebView(root: FileManager.default.temporaryDirectory)
        XCTAssertTrue(webView is MarkdownPreviewWebKitView)
    }

    // MARK: - Helpers

    /// A menu item shaped like the ones WebKit builds: an identifier, and a non-nil action so it isn't
    /// mistaken for a separator.
    private func webKitItem(identifier: String) -> NSMenuItem {
        let item = NSMenuItem(title: identifier, action: Selector("_webKitMenuAction:"), keyEquivalent: "")
        item.identifier = NSUserInterfaceItemIdentifier(identifier)
        return item
    }

    private func copyItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Copy", action: Selector("copy:"), keyEquivalent: "")
        item.identifier = NSUserInterfaceItemIdentifier("WKMenuItemIdentifierCopy")
        return item
    }

    /// Select All the way WebKit adds it: a `selectAll:` action and no identifier.
    private func selectAllItem() -> NSMenuItem {
        NSMenuItem(title: "Select All", action: Selector("selectAll:"), keyEquivalent: "")
    }
}
