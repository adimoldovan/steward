import XCTest
@testable import Steward

/// The freshness window that stops re-entering a workspace from re-running `gh`/`fizzy` for its issues
/// and pull-requests panes, and the record policy that decides what a completed read leaves behind.
@MainActor
final class RemoteListCacheTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 10_000)

    /// Unique per test so entries left by a sibling test can't be read here (the cache is process-wide).
    private func identity(_ name: String = #function) -> String { "test:\(name)" }

    func testMissWhenNeverStored() {
        let items: [String]? = RemoteListCache.items(for: identity(), now: now, threshold: 60)
        XCTAssertNil(items)
    }

    func testHitWithinWindow() {
        let id = identity()
        RemoteListCache.record(.items(["a", "b"]), for: id, now: now.addingTimeInterval(-30))
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertEqual(items, ["a", "b"])
    }

    func testMissPastWindow() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now.addingTimeInterval(-61))
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(items)
    }

    /// The window's edge is exclusive: an entry exactly `threshold` old re-reads.
    func testEntryExactlyAtThresholdMisses() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now.addingTimeInterval(-60))
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(items)
    }

    /// A later success replaces the list *and* re-dates the entry — the refresh path's whole contract.
    func testSuccessReplacesAndReDatesEntry() {
        let id = identity()
        RemoteListCache.record(.items(["old"]), for: id, now: now.addingTimeInterval(-59))
        RemoteListCache.record(.items(["new"]), for: id, now: now)
        let items: [String]? = RemoteListCache.items(for: id, now: now.addingTimeInterval(30), threshold: 60)
        XCTAssertEqual(items, ["new"])
    }

    /// A zero window disables the cache (always fetch), matching `worktreeScanFreshnessSeconds`' contract.
    func testZeroThresholdAlwaysMisses() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 0)
        XCTAssertNil(items)
    }

    /// An empty successful read is cached like any other — "no open issues" shouldn't re-query per visit.
    func testEmptyListIsCached() {
        let id = identity()
        RemoteListCache.record(.items([String]()), for: id, now: now)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertEqual(items, [])
    }

    /// A failed read is not cached — the next visit re-reads rather than showing nothing.
    func testFailedReadIsNotCached() {
        let id = identity()
        RemoteListCache.record(RemoteListResult<String>.unavailable("gh exploded"), for: id, now: now)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(items)
    }

    /// A failure *clears* the earlier success: without this, leaving the workspace and coming back inside
    /// the window would resurrect the pre-failure list over the error the pane just showed.
    func testFailedReadEvictsEarlierSuccess() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now.addingTimeInterval(-10))
        RemoteListCache.record(RemoteListResult<String>.unavailable("auth expired"), for: id, now: now)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(items)
    }

    /// Two panes never read each other's entry even at the same identity — including for empty lists,
    /// which cast to any element type, so the key's item type is what separates them, not the cast.
    func testDifferentItemTypesDoNotCollide() {
        let id = identity()
        RemoteListCache.record(.items([String]()), for: id, now: now)
        let ints: [Int]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(ints)
        let strings: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertEqual(strings, [])
    }

    /// Eviction is per key too: one pane's failure doesn't clear another pane's list at the same identity.
    func testFailureEvictsOnlyItsOwnItemType() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now)
        RemoteListCache.record(RemoteListResult<Int>.unavailable("gh exploded"), for: id, now: now)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertEqual(items, ["a"])
    }

    // MARK: - evict

    /// What makes the refresh button re-read: the entry is gone before the task restarts, so the fresh
    /// read has nothing to serve instead of the list it was asked to replace.
    func testEvictForcesTheNextReadToMiss() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now)
        RemoteListCache.evict(id, String.self)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(items)
    }

    /// Keyed like the rest, so one pane's refresh can't clear another pane's list at the same identity.
    func testEvictOnlyDropsItsOwnItemType() {
        let id = identity()
        RemoteListCache.record(.items(["a"]), for: id, now: now)
        RemoteListCache.evict(id, Int.self)
        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertEqual(items, ["a"])
    }

    // MARK: - browse URL

    private let window = RemoteListCache.browseURLFreshnessSeconds

    func testBrowseURLHitWithinWindow() {
        let id = identity()
        let url = URL(string: "https://github.com/o/r/issues")!
        RemoteListCache.recordBrowseURL(url, for: id, now: now.addingTimeInterval(-window + 1))
        XCTAssertEqual(RemoteListCache.browseURL(for: id, now: now, threshold: window), url)
    }

    func testBrowseURLMissPastWindow() {
        let id = identity()
        RemoteListCache.recordBrowseURL(URL(string: "https://example.com")!, for: id,
                                        now: now.addingTimeInterval(-window - 1))
        XCTAssertNil(RemoteListCache.browseURL(for: id, now: now, threshold: window))
    }

    /// The browse link's default window is its own long one, not the list's — the two accessors' default
    /// arguments are the kind of wiring a copy-paste breaks silently.
    func testBrowseURLDefaultsToItsOwnWindow() {
        let id = identity()
        let url = URL(string: "https://example.com")!
        // Older than any sane list window, newer than the browse one.
        RemoteListCache.recordBrowseURL(url, for: id, now: now.addingTimeInterval(-window + 60))
        XCTAssertEqual(RemoteListCache.browseURL(for: id, now: now), url)
        XCTAssertGreaterThan(window, StewardSettings.default.remoteListFreshnessSeconds)
    }

    /// An unresolved link (no origin remote, `fizzy` not authenticated) isn't cached, and clears whatever
    /// was there — so the next visit tries again instead of showing a link that no longer resolves.
    func testUnresolvedBrowseURLClearsAndIsNotCached() {
        let id = identity()
        RemoteListCache.recordBrowseURL(URL(string: "https://example.com")!, for: id, now: now)
        RemoteListCache.recordBrowseURL(nil, for: id, now: now)
        XCTAssertNil(RemoteListCache.browseURL(for: id, now: now, threshold: window))
    }

    /// The list and the browse URL share an identity but not an entry: a refresh evicts the list the pane
    /// is about to re-read, and leaves the link it isn't re-resolving.
    func testListAndBrowseURLAreIndependentAtOneIdentity() {
        let id = identity()
        let url = URL(string: "https://github.com/o/r/pulls")!
        RemoteListCache.record(.items(["a"]), for: id, now: now)
        RemoteListCache.recordBrowseURL(url, for: id, now: now)

        RemoteListCache.evict(id, String.self)

        let items: [String]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertNil(items)
        XCTAssertEqual(RemoteListCache.browseURL(for: id, now: now, threshold: window), url)
    }

    /// The one case that separates keying a list on `[Item]` from keying it on `Item`: a pane whose items
    /// *are* `URL`s would otherwise land on the browse link's key and the two would overwrite each other.
    func testURLItemListDoesNotCollideWithTheBrowseURL() {
        let id = identity()
        let link = URL(string: "https://github.com/o/r/issues")!
        let listed = URL(string: "https://example.com/one")!
        RemoteListCache.record(.items([listed]), for: id, now: now)
        RemoteListCache.recordBrowseURL(link, for: id, now: now)

        let items: [URL]? = RemoteListCache.items(for: id, now: now, threshold: 60)
        XCTAssertEqual(items, [listed])
        XCTAssertEqual(RemoteListCache.browseURL(for: id, now: now, threshold: window), link)
    }
}
