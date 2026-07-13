import XCTest
@testable import Steward

/// Unit tests for `GenerationalRefresh` — the "newest snapshot wins" guard shared by the sidebar
/// detectors (`GitRepositoryDetector`, `WorktreeBranchDetector`, `WorktreePullRequestDetector`). The
/// detectors themselves cover the mapping; these lock in the ordering guarantee the extraction is for.
@MainActor
final class GenerationalRefreshTests: XCTestCase {
    /// The clock primitives `recheck` rides on: each `tick` supersedes every earlier token, so a slow
    /// older read (holding an earlier token) is stale the moment a newer read ticks.
    func testTickSupersedesEarlierTokens() {
        let refresher = GenerationalRefresh()

        let first = refresher.tick()
        XCTAssertTrue(refresher.isCurrent(first))

        let second = refresher.tick()
        XCTAssertFalse(refresher.isCurrent(first), "an earlier token is stale once a newer tick lands")
        XCTAssertTrue(refresher.isCurrent(second))
    }

    /// The whole point of the extraction: a slower older `run` that lands *after* a newer one must not
    /// clobber it. Older run A's compute is held open until newer run B has applied; when A finally lands
    /// its token is stale, so its `apply` is skipped and only B's value survives.
    func testStaleRunDoesNotClobberNewer() async {
        let refresher = GenerationalRefresh()
        let gate = Gate()
        var applied: [String] = []

        // A (older): its compute blocks on the gate, so it can't land until we open it.
        refresher.run {
            await gate.wait()
            return "A"
        } apply: { applied.append($0) }

        // B (newer): computes immediately and supersedes A (its `tick` already bumped the clock past A's
        // token synchronously, before either compute ran).
        let bApplied = expectation(description: "B applied")
        refresher.run {
            "B"
        } apply: { value in
            applied.append(value)
            bApplied.fulfill()
        }

        await fulfillment(of: [bApplied], timeout: 2)
        XCTAssertEqual(applied, ["B"])

        // Release A; it lands but is now stale, so `apply` is skipped and B's value stands.
        await gate.open()
        for _ in 0..<10 { await Task.yield() }
        XCTAssertEqual(applied, ["B"], "the stale older run must not clobber the newer result")
    }

    /// The happy path: a lone `run` computes off-actor and applies its result on the main actor.
    func testRunAppliesResult() async {
        let refresher = GenerationalRefresh()
        var applied: [String] = []
        let done = expectation(description: "applied")

        refresher.run {
            "value"
        } apply: { value in
            applied.append(value)
            done.fulfill()
        }

        await fulfillment(of: [done], timeout: 2)
        XCTAssertEqual(applied, ["value"])
    }

    /// A one-shot async gate: `wait()` suspends until `open()`, then resumes all waiters (and lets later
    /// waiters through immediately). Used to hold an older `run`'s compute open across a newer one.
    private actor Gate {
        private var isOpen = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func wait() async {
            if isOpen { return }
            await withCheckedContinuation { waiters.append($0) }
        }

        func open() {
            isOpen = true
            let pending = waiters
            waiters.removeAll()
            for waiter in pending { waiter.resume() }
        }
    }
}
