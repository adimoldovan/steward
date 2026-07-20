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

    /// Replacing the preview tab reports the displaced content, so the caller can drop its buffer.
    func testOpenReturnsDisplacedPreviewURL() {
        let tabs = FileTabs()
        tabs.open(a)
        let displaced = tabs.open(b)

        XCTAssertEqual(displaced, .file(a), "b displaced a from the preview slot")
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

    // MARK: - Dirty-displaced preview pins instead of vanishing (#23)

    /// When `keepingDisplaced` keeps the content being pushed out, that preview tab is pinned in
    /// place and the new file opens as a fresh preview — so a dirty buffer's tab survives instead of
    /// silently disappearing (VS Code's behavior).
    func testOpenKeepingDisplacedPinsItAndAppendsNewPreview() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.open(b, keepingDisplaced: { $0 == .file(a) })

        XCTAssertEqual(tabs.tabs.map(\.url), [a, b])
        XCTAssertFalse(tabs.tabs[0].isPreview, "the kept tab is pinned in place")
        XCTAssertTrue(tabs.tabs[1].isPreview, "the new file takes the preview slot")
        XCTAssertEqual(tabs.activeURL, b)
    }

    /// A kept-and-pinned displaced tab is not reported as displaced — the buffer stays open, so the
    /// caller must not forget it.
    func testOpenKeepingDisplacedReturnsNil() {
        let tabs = FileTabs()
        tabs.open(a)
        XCTAssertNil(tabs.open(b, keepingDisplaced: { _ in true }))
    }

    /// When `keepingDisplaced` declines, the preview slot is rewritten in place and the displaced
    /// content is returned for cleanup — the default, unchanged behavior.
    func testOpenNotKeepingDisplacedReplacesInPlace() {
        let tabs = FileTabs()
        tabs.open(a)
        let displaced = tabs.open(b, keepingDisplaced: { _ in false })

        XCTAssertEqual(tabs.tabs.map(\.url), [b])
        XCTAssertEqual(displaced, .file(a))
    }

    /// A diff opened over a dirty file preview pins the file too — its unsaved edits must survive
    /// regardless of whether a file or a diff displaced it.
    func testOpenDiffKeepingDisplacedPinsTheFile() {
        let tabs = FileTabs()
        tabs.open(a)
        let diff = DiffSource(repositoryRoot: URL(fileURLWithPath: "/tmp"), path: "b.txt", staged: false, untracked: false)
        tabs.openDiff(diff, keepingDisplaced: { $0 == .file(a) })

        XCTAssertEqual(tabs.tabs.map(\.content), [.file(a), .diff(diff)])
        XCTAssertFalse(tabs.tabs[0].isPreview, "the dirty file is pinned")
        XCTAssertTrue(tabs.tabs[1].isPreview, "the diff takes the preview slot")
        XCTAssertEqual(tabs.active, .diff(diff))
    }

    /// Opening an already-open file just activates it — the keep predicate never fires, nothing is
    /// displaced, no spurious pin.
    func testOpenKeepingDisplacedAlreadyOpenIsANoOpDisplacement() {
        let tabs = FileTabs()
        tabs.open(a)
        XCTAssertNil(tabs.open(a, keepingDisplaced: { _ in true }))
        XCTAssertEqual(tabs.tabs.map(\.url), [a])
        XCTAssertTrue(tabs.tabs[0].isPreview, "the lone preview stays a preview")
    }

    /// Double click pins a permanent tab — "on double click it will open as a new tab".
    func testOpenInNewTabPins() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)

        XCTAssertEqual(tabs.tabs.map(\.url), [a])
        XCTAssertFalse(tabs.tabs[0].isPreview)
        XCTAssertEqual(tabs.activeURL, a)
    }

    // MARK: - Double-clicking a tab pins it (#71)

    /// Double-clicking a preview tab promotes it to pinned in place and keeps it active — no new tab.
    func testPinPromotesPreviewInPlace() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.pin(.file(a))

        XCTAssertEqual(tabs.tabs.map(\.url), [a])
        XCTAssertFalse(tabs.tabs[0].isPreview, "the preview tab is pinned in place")
        XCTAssertEqual(tabs.activeURL, a)
    }

    /// Pinning an already-pinned tab is a harmless no-op that just activates it.
    func testPinAlreadyPinnedActivatesIt() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.pin(.file(a))

        XCTAssertEqual(tabs.tabs.map(\.isPreview), [false, false])
        XCTAssertEqual(tabs.activeURL, a, "pinning a pinned tab re-activates it")
    }

    /// Pinning a tab that isn't open does nothing — no tab is created, the selection is unchanged.
    func testPinUnknownContentIsNoOp() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.pin(.file(b))

        XCTAssertEqual(tabs.tabs.map(\.url), [a], "no tab was created for the unopened file")
        XCTAssertTrue(tabs.tabs[0].isPreview, "the untouched preview stays a preview")
        XCTAssertEqual(tabs.activeURL, a, "the selection is unchanged")
    }

    /// Pinning a preview *diff* tab pins it too — the tab bar's double-click works for diffs, not
    /// just files.
    func testPinPromotesPreviewDiff() {
        let tabs = FileTabs()
        let source = diff("a.txt", staged: false)
        tabs.openDiff(source)
        tabs.pin(.diff(source))

        XCTAssertEqual(tabs.tabs.map(\.content), [.diff(source)])
        XCTAssertFalse(tabs.tabs[0].isPreview, "the preview diff is pinned in place")
        XCTAssertEqual(tabs.active, .diff(source))
    }

    /// After pinning the preview tab, a single click on another file opens a *separate* preview —
    /// the pin survives, exactly as when a browser double-click pins.
    func testSingleClickAfterTabPinKeepsPinnedTab() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.pin(.file(a))
        tabs.open(b)

        XCTAssertEqual(tabs.tabs.map(\.url), [a, b])
        XCTAssertFalse(tabs.tabs[0].isPreview)
        XCTAssertTrue(tabs.tabs[1].isPreview)
        XCTAssertEqual(tabs.activeURL, b)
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

    // MARK: Diff tabs (#37)

    private func diff(_ path: String, staged: Bool) -> DiffSource {
        DiffSource(repositoryRoot: URL(fileURLWithPath: "/repo"), path: path, staged: staged, untracked: false)
    }

    /// Opening a diff parks it in the preview slot and activates it; its `activeURL` is the changed
    /// file, so the browser highlights that file's row.
    func testOpenDiffCreatesActivePreviewTab() {
        let tabs = FileTabs()
        let source = diff("a.txt", staged: false)
        tabs.openDiff(source)

        XCTAssertEqual(tabs.tabs.map(\.content), [.diff(source)])
        XCTAssertTrue(tabs.tabs[0].isPreview)
        XCTAssertEqual(tabs.active, .diff(source))
        XCTAssertNil(tabs.activeURL, "a diff tab maps to no browser row, so it clears the highlight")
    }

    /// The single preview slot is shared between files and diffs: opening a diff replaces a file
    /// preview in place, and reports the displaced file so its buffer can be dropped.
    func testOpenDiffReplacesFilePreviewAndReportsIt() {
        let tabs = FileTabs()
        tabs.open(a)
        let displaced = tabs.openDiff(diff("a.txt", staged: false))

        XCTAssertEqual(displaced, .file(a))
        XCTAssertEqual(tabs.tabs.count, 1, "the diff reused the one preview slot")
    }

    /// A file and its diff are distinct tabs (a pinned file isn't displaced by opening its diff),
    /// and a path's staged and unstaged diffs are distinct from each other too.
    func testFileAndItsDiffsCoexist() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)                       // pinned file tab
        tabs.openDiff(diff("a.txt", staged: false)) // a separate preview diff
        tabs.openDiff(diff("a.txt", staged: true))  // replaces the preview diff, not the pinned file

        XCTAssertEqual(tabs.tabs.count, 2)
        XCTAssertEqual(tabs.tabs[0].content, .file(a), "the pinned file survives")
        XCTAssertEqual(tabs.tabs[1].content, .diff(diff("a.txt", staged: true)))
    }

    /// Closing a diff tab activates its neighbor, like any other tab.
    func testCloseDiffActivatesNeighbor() {
        let tabs = FileTabs()
        let source = diff("a.txt", staged: false)
        tabs.openInNewTab(a)
        tabs.openDiff(source)
        tabs.openInNewTab(b)
        tabs.activate(.diff(source))
        tabs.close(.diff(source))

        XCTAssertEqual(tabs.tabs.map(\.content), [.file(a), .file(b)])
        XCTAssertEqual(tabs.active, .file(b), "the tab that took the diff's slot becomes active")
    }

    /// `close(_ url:)` targets the *file* tab, never a diff tab on the same path — so closing the
    /// file leaves its diff open.
    func testCloseURLLeavesDiffForSamePathOpen() {
        let tabs = FileTabs()
        let source = diff("a.txt", staged: false)
        tabs.openInNewTab(a)
        tabs.openDiff(source)
        tabs.close(a)

        XCTAssertEqual(tabs.tabs.map(\.content), [.diff(source)])
    }

    /// The `activeURL` setter selects an open tab for that URL but never opens a new one — a URL
    /// with no matching tab leaves the selection unchanged (the browser opens via `onOpen`, not by
    /// writing `activeURL`).
    func testActiveURLSetterIgnoresUnknownURL() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.activeURL = c // never opened

        XCTAssertEqual(tabs.tabs.map(\.url), [a], "no tab was created")
        XCTAssertEqual(tabs.active, .file(a), "the selection is unchanged")
    }

    /// Activating a diff tab clears `activeURL`, so the file browser drops its row highlight while a
    /// diff is on screen — keeping a single click on that row able to open the editable file.
    func testActivatingDiffClearsActiveURL() {
        let tabs = FileTabs()
        tabs.openInNewTab(a) // a file tab is active
        XCTAssertEqual(tabs.activeURL, a)

        tabs.openDiff(diff("a.txt", staged: false)) // a separate diff tab becomes active
        XCTAssertNil(tabs.activeURL, "the active diff tab maps to no browser row")
    }

    // MARK: Persistence (#38)

    /// The `openFiles` snapshot lists file tabs in order with their preview flag, and drops diff
    /// tabs (those are transient git views, not persisted).
    func testOpenFilesSnapshotExcludesDiffs() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)                        // pinned
        tabs.openDiff(diff("b.txt", staged: false)) // a diff tab, must be excluded
        tabs.open(c)                                // preview

        XCTAssertEqual(
            tabs.openFiles,
            [FileTabs.OpenFile(url: a, isPreview: false), FileTabs.OpenFile(url: c, isPreview: true)]
        )
    }

    /// Restoring into a fresh tab set replays the open files — preserving order, the single preview
    /// slot, and the previously-active file.
    func testRestoreReplaysOpenFilesAndActive() {
        let tabs = FileTabs()
        tabs.restore(
            openFiles: [
                FileTabs.OpenFile(url: a, isPreview: false),
                FileTabs.OpenFile(url: b, isPreview: false),
                FileTabs.OpenFile(url: c, isPreview: true),
            ],
            activeURL: b
        )

        XCTAssertEqual(tabs.tabs.map(\.url), [a, b, c])
        XCTAssertEqual(tabs.tabs.map(\.isPreview), [false, false, true])
        XCTAssertEqual(tabs.activeURL, b, "the previously-active file is reselected")
    }

    /// A snapshot round-trips: restoring `openFiles` into a fresh set reproduces the same snapshot.
    func testOpenFilesRoundTrips() {
        let original = FileTabs()
        original.openInNewTab(a)
        original.open(b) // preview beside the pinned a

        let restored = FileTabs()
        restored.restore(openFiles: original.openFiles, activeURL: original.activeURL)

        XCTAssertEqual(restored.openFiles, original.openFiles)
        XCTAssertEqual(restored.activeURL, original.activeURL)
    }

    /// A preview tab in the *middle* of pinned tabs round-trips — the replay (`open` for the preview,
    /// `openInNewTab` for pins) must preserve both order and which slot is the preview.
    func testMidListPreviewRoundTrips() {
        let original = FileTabs()
        original.openInNewTab(a) // pinned
        original.open(b)         // preview, between the two pins
        original.openInNewTab(c) // pinned
        XCTAssertEqual(original.tabs.map(\.isPreview), [false, true, false], "b is the middle preview")

        let restored = FileTabs()
        restored.restore(openFiles: original.openFiles, activeURL: original.activeURL)

        XCTAssertEqual(restored.tabs.map(\.url), [a, b, c])
        XCTAssertEqual(restored.tabs.map(\.isPreview), [false, true, false])
        XCTAssertEqual(restored.activeURL, original.activeURL)
    }

    /// Restore refuses to run once any tab is open, so it can never clobber live state.
    func testRestoreIsNoOpWhenTabsAlreadyOpen() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.restore(openFiles: [FileTabs.OpenFile(url: b, isPreview: false)], activeURL: b)

        XCTAssertEqual(tabs.tabs.map(\.url), [a], "existing tabs are untouched")
    }

    /// When both a file tab and a diff tab exist for the same path, the `activeURL` setter prefers
    /// the file tab — even when the diff tab comes first in the list.
    func testActiveURLSetterPrefersFileTab() {
        let tabs = FileTabs()
        // A diff whose file URL is exactly `a`, so both tabs share the same path.
        let source = DiffSource(repositoryRoot: URL(fileURLWithPath: "/tmp"), path: "a.txt", staged: false, untracked: false)
        XCTAssertEqual(source.fileURL, a)
        tabs.openDiff(source)   // preview diff, first in the list
        tabs.openInNewTab(a)    // pinned file tab, second
        tabs.activeURL = a

        XCTAssertEqual(tabs.active, .file(a))
    }

    // MARK: - Browser tab (card-#131)

    /// A fresh tab set starts on the files, never the browser.
    func testBrowserInactiveByDefault() {
        XCTAssertFalse(FileTabs().isBrowserActive)
    }

    /// `showBrowser` switches the column to the browser while leaving the active file tab intact, so
    /// switching back returns to it.
    func testShowBrowserActivatesBrowserKeepingActiveTab() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.showBrowser()

        XCTAssertTrue(tabs.isBrowserActive)
        XCTAssertEqual(tabs.active, .file(a), "the active file tab is preserved behind the browser")
    }

    /// Opening a file leaves the browser — you always see the file you just opened.
    func testOpenLeavesBrowser() {
        let tabs = FileTabs()
        tabs.showBrowser()
        tabs.open(a)

        XCTAssertFalse(tabs.isBrowserActive)
    }

    /// Pinning a file in a new tab also leaves the browser.
    func testOpenInNewTabLeavesBrowser() {
        let tabs = FileTabs()
        tabs.showBrowser()
        tabs.openInNewTab(a)

        XCTAssertFalse(tabs.isBrowserActive)
    }

    /// Opening a diff leaves the browser, same as opening a file.
    func testOpenDiffLeavesBrowser() {
        let tabs = FileTabs()
        tabs.showBrowser()
        tabs.openDiff(DiffSource(repositoryRoot: URL(fileURLWithPath: "/tmp"), path: "b.txt", staged: false, untracked: false))

        XCTAssertFalse(tabs.isBrowserActive)
    }

    /// Clicking a file tab (activate) leaves the browser and shows that tab.
    func testActivateLeavesBrowser() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.showBrowser()
        tabs.activate(.file(a))

        XCTAssertFalse(tabs.isBrowserActive)
        XCTAssertEqual(tabs.active, .file(a))
    }

    /// Double-clicking a tab (pin) leaves the browser.
    func testPinLeavesBrowser() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.showBrowser()
        tabs.pin(.file(a))

        XCTAssertFalse(tabs.isBrowserActive)
    }

    /// Closing a background tab while the browser is showing must NOT yank the user out of the
    /// browser — only opening/selecting a file does.
    func testCloseKeepsBrowserActive() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.showBrowser()
        tabs.close(a)

        XCTAssertTrue(tabs.isBrowserActive)
    }

    // MARK: - Pull-request tab (f-197)

    /// A fresh tab set shows no special tab — neither the browser nor the PR page.
    func testPullRequestInactiveByDefault() {
        let tabs = FileTabs()
        XCTAssertFalse(tabs.isPullRequestActive)
        XCTAssertNil(tabs.specialTab)
    }

    /// `showPullRequest` switches the column to the PR page while leaving the active file tab intact,
    /// so switching back returns to it — the browser's behavior, for the PR.
    func testShowPullRequestActivatesItKeepingActiveTab() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.showPullRequest()

        XCTAssertTrue(tabs.isPullRequestActive)
        XCTAssertEqual(tabs.active, .file(a), "the active file tab is preserved behind the PR page")
    }

    /// The browser and PR page are mutually exclusive special views: showing one leaves the other.
    func testShowPullRequestLeavesBrowser() {
        let tabs = FileTabs()
        tabs.showBrowser()
        tabs.showPullRequest()

        XCTAssertTrue(tabs.isPullRequestActive)
        XCTAssertFalse(tabs.isBrowserActive)
    }

    /// The reverse: showing the browser leaves the PR page.
    func testShowBrowserLeavesPullRequest() {
        let tabs = FileTabs()
        tabs.showPullRequest()
        tabs.showBrowser()

        XCTAssertTrue(tabs.isBrowserActive)
        XCTAssertFalse(tabs.isPullRequestActive)
    }

    /// Opening a file leaves the PR page, same as it leaves the browser.
    func testOpenLeavesPullRequest() {
        let tabs = FileTabs()
        tabs.showPullRequest()
        tabs.open(a)

        XCTAssertFalse(tabs.isPullRequestActive)
        XCTAssertNil(tabs.specialTab)
    }

    /// Closing a background tab while the PR page is showing must NOT yank the user out of it — only
    /// opening/selecting a file does.
    func testCloseKeepsPullRequestActive() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)
        tabs.showPullRequest()
        tabs.close(a)

        XCTAssertTrue(tabs.isPullRequestActive)
    }

    /// Pinning a new tab (double click) leaves the PR page, same as it leaves the browser.
    func testOpenInNewTabLeavesPullRequest() {
        let tabs = FileTabs()
        tabs.showPullRequest()
        tabs.openInNewTab(a)

        XCTAssertFalse(tabs.isPullRequestActive)
    }

    /// Clicking a file tab (activate) leaves the PR page and shows that tab.
    func testActivateLeavesPullRequest() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.showPullRequest()
        tabs.activate(.file(a))

        XCTAssertFalse(tabs.isPullRequestActive)
        XCTAssertEqual(tabs.active, .file(a))
    }

    /// `leavePullRequestIfActive` drops the PR page back to the active file/diff when it's showing —
    /// the transition the viewer runs when the worktree's PR disappears (merged/closed) and its chip
    /// is hidden, so the column doesn't strand on a special view with no tab highlighted.
    func testLeavePullRequestIfActiveClearsWhenShowing() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.showPullRequest()
        tabs.leavePullRequestIfActive()

        XCTAssertNil(tabs.specialTab)
        XCTAssertEqual(tabs.active, .file(a), "falls back to the file that was active behind the PR page")
    }

    /// `leavePullRequestIfActive` must NOT pull the user out of the browser — it acts only on the PR page.
    func testLeavePullRequestIfActiveKeepsBrowser() {
        let tabs = FileTabs()
        tabs.showBrowser()
        tabs.leavePullRequestIfActive()

        XCTAssertTrue(tabs.isBrowserActive)
    }

    /// `leavePullRequestIfActive` is a no-op when a file/diff is showing (no special tab).
    func testLeavePullRequestIfActiveNoOpOnFile() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.leavePullRequestIfActive()

        XCTAssertNil(tabs.specialTab)
        XCTAssertEqual(tabs.active, .file(a))
    }

    // MARK: - ⌘W's target (f-161)

    /// With a file tab active, ⌘W targets that file — the tab the viewer is showing.
    func testClosableActiveContentIsTheActiveFileTab() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.openInNewTab(b)

        XCTAssertEqual(tabs.closableActiveContent, .file(b))
    }

    /// A diff tab has a close button like any other chip, so ⌘W targets it too — unlike `activeURL`,
    /// which drops diffs because they map to no browser row.
    func testClosableActiveContentIncludesADiffTab() {
        let tabs = FileTabs()
        let source = diff("a.txt", staged: false)
        tabs.openDiff(source)

        XCTAssertEqual(tabs.closableActiveContent, .diff(source))
        XCTAssertNil(tabs.activeURL)
    }

    /// While a special tab shows, ⌘W must not close the tab hidden behind it — the browser and PR
    /// pages aren't documents you close, so the shortcut falls through to the window instead.
    func testClosableActiveContentIsNilWhileASpecialTabShows() {
        let tabs = FileTabs()
        tabs.openInNewTab(a)
        tabs.showBrowser()
        XCTAssertNil(tabs.closableActiveContent)

        tabs.showPullRequest()
        XCTAssertNil(tabs.closableActiveContent)

        tabs.activate(.file(a))
        XCTAssertEqual(tabs.closableActiveContent, .file(a), "leaving the special tab restores the target")
    }

    /// No tabs open, nothing to close.
    func testClosableActiveContentIsNilWithNoTabs() {
        XCTAssertNil(FileTabs().closableActiveContent)
    }

    // MARK: - Display titles (f-179)

    /// A tab whose file name is unique among the open tabs shows just that name — no suffix.
    func testDisplayTitleUniqueNameHasNoSuffix() {
        let tabs = FileTabs()
        tabs.open(a)
        tabs.openInNewTab(b)

        XCTAssertEqual(tabs.displayTitle(for: .file(a)), "a.txt")
    }

    /// Two open tabs sharing a file name are each suffixed with their parent directory (VS Code
    /// convention), so `docs/README.md` and `pkg/README.md` read as different tabs.
    func testDisplayTitleDisambiguatesSharedNameByParentDir() {
        let docs = URL(fileURLWithPath: "/tmp/docs/README.md")
        let pkg = URL(fileURLWithPath: "/tmp/pkg/README.md")
        let tabs = FileTabs()
        tabs.open(docs)
        tabs.openInNewTab(pkg)

        XCTAssertEqual(tabs.displayTitle(for: .file(docs)), "README.md — docs")
        XCTAssertEqual(tabs.displayTitle(for: .file(pkg)), "README.md — pkg")
    }

    /// A diff tab already labels its side (`a.txt (Working Tree)`), so it doesn't collide with the
    /// plain file tab for the same path — neither gets a parent-dir suffix.
    func testDisplayTitleFileAndItsDiffDoNotCollide() {
        let source = DiffSource(repositoryRoot: URL(fileURLWithPath: "/tmp"), path: "a.txt",
                                staged: false, untracked: false)
        let tabs = FileTabs()
        tabs.open(a)
        tabs.openDiff(source)

        XCTAssertEqual(tabs.displayTitle(for: .file(a)), "a.txt")
        XCTAssertEqual(tabs.displayTitle(for: .diff(source)), "a.txt (Working Tree)")
    }
}
