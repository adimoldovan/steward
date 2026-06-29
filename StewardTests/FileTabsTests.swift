import XCTest
@testable import Steward

/// Unit tests for `FileTabs` — the open-file tab set behind the browser's single-click (preview)
/// vs double-click (pin) behavior. Pure value transitions, no view involved.
///
/// `@MainActor` to match `FileTabs`'s main-actor isolation.
@MainActor
final class FileTabsTests: XCTestCase {
    private let a = URL(fileURLWithPath: "/tmp/a.txt")
    private let b = URL(fileURLWithPath: "/tmp/b.txt")
    private let c = URL(fileURLWithPath: "/tmp/c.txt")

    /// First single click opens one preview tab and activates it.
    func testOpenCreatesActivePreviewTab() {
        let tabs = FileTabs()
        tabs.open(a)

        XCTAssertEqual(tabs.tabs.map(\.url), [a])
        XCTAssertTrue(tabs.tabs[0].isPreview)
        XCTAssertEqual(tabs.activeURL, a)
    }

    /// A second single click replaces the one preview tab rather than adding one — "on click it
    /// will replace the open file".
    func testOpenReplacesPreviewTabInPlace() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.open(b)

        XCTAssertEqual(tabs.tabs.map(\.url), [b])
        XCTAssertEqual(tabs.activeURL, b)
    }

    /// Replacing the preview tab reports the displaced file, so the caller can drop its buffer.
    func testOpenReturnsDisplacedPreviewURL() {
        let tabs = FileTabs()
        tabs.open(a)
        let displaced = tabs.open(b)

        XCTAssertEqual(displaced, a, "b displaced a from the preview slot")
    }

    /// Appending the first preview tab displaces nothing.
    func testOpenAppendingPreviewReturnsNil() {
        let tabs = FileTabs()
        XCTAssertNil(tabs.open(a))
    }

    /// A preview opened alongside a pinned tab is appended, not a replacement, so nothing is displaced.
    func testOpenPreviewBesidePinnedReturnsNil() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        XCTAssertNil(tabs.open(b), "b is appended beside the pinned a, displacing nothing")
    }

    /// Re-activating an already-open file displaces nothing (no preview slot was rewritten).
    func testOpenAlreadyOpenReturnsNil() {
        let tabs = FileTabs()
        tabs.open(a)
        XCTAssertNil(tabs.open(a), "re-opening the active preview displaces nothing")
    }

    /// Double click pins a permanent tab — "on double click it will open as a new tab".
    func testOpenInNewTabPins() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)

        XCTAssertEqual(tabs.tabs.map(\.url), [a])
        XCTAssertFalse(tabs.tabs[0].isPreview)
        XCTAssertEqual(tabs.activeURL, a)
    }

    /// Once a file is pinned, a single click on another file opens a *separate* preview tab — it
    /// must not clobber the pinned tab.
    func testSingleClickAfterPinKeepsPinnedTab() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.open(b)

        XCTAssertEqual(tabs.tabs.map(\.url), [a, b])
        XCTAssertFalse(tabs.tabs[0].isPreview)
        XCTAssertTrue(tabs.tabs[1].isPreview)
        XCTAssertEqual(tabs.activeURL, b)
    }

    /// The browser fires `open` then `openInNewTab` on a real double click (a double click is a
    /// single click plus a second). The pair must leave one pinned tab, never lose a prior pin.
    func testOpenThenPinSameFileLeavesSinglePinnedTab() {
        let tabs = FileTabs()
        tabs.openInNewTab(a) // an existing pinned tab
        tabs.open(b)         // double-click step 1
        tabs.openInNewTab(b) // double-click step 2

        XCTAssertEqual(tabs.tabs.map(\.url), [a, b])
        XCTAssertFalse(tabs.tabs[1].isPreview, "b should be promoted to pinned")
        XCTAssertEqual(tabs.activeURL, b)
    }

    /// Opening an already-open file just activates it; it never duplicates.
    func testOpeningAlreadyOpenFileActivatesIt() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.open(a)

        XCTAssertEqual(tabs.tabs.map(\.url), [a, b])
        XCTAssertEqual(tabs.activeURL, a)
        XCTAssertFalse(tabs.tabs[0].isPreview, "single-clicking a pinned file leaves it pinned")
    }

    /// Closing the active tab activates the tab that slides into its slot.
    func testCloseActiveActivatesNeighbor() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.openInNewTab(c)
        tabs.activeURL = b
        tabs.close(b)

        XCTAssertEqual(tabs.tabs.map(\.url), [a, c])
        XCTAssertEqual(tabs.activeURL, c, "the tab that took b's slot becomes active")
    }

    /// Closing the last active tab activates the new last tab.
    func testCloseLastActiveActivatesNewLast() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.close(b)

        XCTAssertEqual(tabs.tabs.map(\.url), [a])
        XCTAssertEqual(tabs.activeURL, a)
    }

    /// Closing the only tab clears the selection.
    func testCloseOnlyTabClearsSelection() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.close(a)

        XCTAssertTrue(tabs.tabs.isEmpty)
        XCTAssertNil(tabs.activeURL)
    }

    /// Closing a non-active tab leaves the active one untouched.
    func testCloseNonActiveKeepsActive() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.activeURL = b
        tabs.close(a)

        XCTAssertEqual(tabs.tabs.map(\.url), [b])
        XCTAssertEqual(tabs.activeURL, b)
    }
}
