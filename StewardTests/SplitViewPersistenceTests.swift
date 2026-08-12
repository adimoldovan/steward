import AppKit
import XCTest
@testable import Steward

/// Tests `SplitView.evictPersistedLayout` — the cleanup that reclaims a workspace's persisted
/// split-layout keys when the workspace is deleted (issue #30). Each split a workspace owns leaves
/// two kinds of `UserDefaults` keys behind: AppKit's autosave frame blob and Steward's seed flag.
/// Deleting the workspace must drop both, for every split, without touching any other workspace's
/// keys or unrelated state.
final class SplitViewPersistenceTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suiteName = "steward.tests.split-persistence"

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

    /// Write the full set of keys a live workspace would accumulate: an autosave frame blob and a
    /// current-count seed flag for each of its splits.
    private func seedLayout(for id: Workspace.ID) {
        for name in SplitView.persistedAutosaveNames(for: id) {
            defaults.set(Data([1, 2, 3]), forKey: SplitView.autosaveFramesKey(for: name))
            defaults.set([0.5], forKey: SplitViewController.unpinnedRatiosKey(forAutosaveName: name))
            defaults.set(true, forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2")
        }
    }

    /// Eviction removes every split-layout key for the deleted workspace.
    func testEvictRemovesAllSplitLayoutKeysForWorkspace() {
        seedLayout(for: "a")

        SplitView.evictPersistedLayout(for: "a", from: defaults)

        for name in SplitView.persistedAutosaveNames(for: "a") {
            XCTAssertNil(defaults.object(forKey: SplitView.autosaveFramesKey(for: name)),
                         "autosave frames for \(name) should be removed")
            XCTAssertNil(defaults.object(forKey: SplitViewController.unpinnedRatiosKey(forAutosaveName: name)),
                         "remembered pre-pin ratios for \(name) should be removed")
            XCTAssertNil(defaults.object(forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2"),
                         "seed flag for \(name) should be removed")
        }
    }

    /// Eviction is scoped to the deleted workspace — another workspace's identical keys survive.
    func testEvictLeavesOtherWorkspacesUntouched() {
        seedLayout(for: "a")
        seedLayout(for: "b")

        SplitView.evictPersistedLayout(for: "a", from: defaults)

        for name in SplitView.persistedAutosaveNames(for: "b") {
            XCTAssertNotNil(defaults.object(forKey: SplitView.autosaveFramesKey(for: name)),
                            "workspace b's autosave frames for \(name) must survive")
            XCTAssertNotNil(defaults.object(forKey: SplitViewController.unpinnedRatiosKey(forAutosaveName: name)),
                            "workspace b's pre-pin ratios for \(name) must survive")
            XCTAssertNotNil(defaults.object(forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2"),
                            "workspace b's seed flag for \(name) must survive")
        }
    }

    /// A seed flag is keyed by pane count too (`...<name>.<count>`), and a split's pane count can
    /// change over a workspace's life, leaving stale-count flags behind. Eviction matches by the
    /// count-agnostic prefix, so it clears those too — not just the current count.
    func testEvictRemovesSeedFlagsForAnyPaneCount() {
        let name = SplitView.columnsAutosaveName(for: "a")
        let prefix = SplitViewController.seedKeyPrefix(forAutosaveName: name)
        defaults.set(true, forKey: prefix + "2")
        defaults.set(true, forKey: prefix + "3")

        SplitView.evictPersistedLayout(for: "a", from: defaults)

        XCTAssertNil(defaults.object(forKey: prefix + "2"))
        XCTAssertNil(defaults.object(forKey: prefix + "3"))
    }

    /// Workspace ids are free-form, hand-editable slugs that may contain dots, so one id can be a
    /// textual prefix of another (`a` vs `a.foo`). The seed-flag cleanup must not treat `a`'s prefix
    /// as matching `a.foo`'s keys — deleting `a` must leave `a.foo` fully intact. The count suffix is
    /// numeric, which is what disambiguates the boundary.
    func testEvictDoesNotTouchWorkspaceWhoseIdExtendsTheDeletedId() {
        seedLayout(for: "a")
        seedLayout(for: "a.foo")

        SplitView.evictPersistedLayout(for: "a", from: defaults)

        for name in SplitView.persistedAutosaveNames(for: "a.foo") {
            XCTAssertNotNil(defaults.object(forKey: SplitView.autosaveFramesKey(for: name)),
                            "a.foo's autosave frames for \(name) must survive deleting a")
            XCTAssertNotNil(defaults.object(forKey: SplitViewController.seedKeyPrefix(forAutosaveName: name) + "2"),
                            "a.foo's seed flag for \(name) must survive deleting a")
        }
    }

    /// Guards the one undocumented assumption in the cleanup: that AppKit autosaves an
    /// `NSSplitView`'s frames under exactly `autosaveFramesKey(for:)`. The other tests write that key
    /// themselves, so they'd pass even if the literal were wrong; only a real `NSSplitView` proves it.
    /// If a future macOS renames the key this fails loudly instead of silently resuming the #30 leak.
    /// Uses `UserDefaults.standard` (AppKit's autosave target isn't injectable), so it cleans up after.
    @MainActor
    func testAppKitAutosavesUnderTheComputedFramesKey() {
        let probe = "steward.tests.frames-probe"
        let key = SplitView.autosaveFramesKey(for: probe)
        let standard = UserDefaults.standard
        standard.removeObject(forKey: key)
        addTeardownBlock { standard.removeObject(forKey: key) }

        let split = NSSplitView(frame: NSRect(x: 0, y: 0, width: 200, height: 100))
        split.isVertical = true
        split.addSubview(NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100)))
        split.addSubview(NSView(frame: NSRect(x: 100, y: 0, width: 100, height: 100)))
        split.autosaveName = probe
        split.adjustSubviews()
        // A programmatic divider move autosaves with no user drag (the same persistence the seeding
        // logic in `SplitViewController` relies on).
        split.setPosition(120, ofDividerAt: 0)

        XCTAssertNotNil(standard.object(forKey: key),
                        "AppKit must autosave NSSplitView frames under autosaveFramesKey(for:)")
    }

    /// Eviction touches only split-layout keys — unrelated per-workspace state (e.g. the
    /// file-browser's persisted open files, #38) is left for its own owner to reclaim.
    func testEvictLeavesUnrelatedWorkspaceKeysUntouched() {
        seedLayout(for: "a")
        let openFilesKey = "steward.openFiles.a"
        defaults.set(Data([9]), forKey: openFilesKey)

        SplitView.evictPersistedLayout(for: "a", from: defaults)

        XCTAssertNotNil(defaults.object(forKey: openFilesKey),
                        "open-files key is WorkspaceFilesManager's domain and must survive")
    }
}
