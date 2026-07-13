import XCTest
@testable import Steward

/// Unit tests for `AutoPullCoordinator`'s policy layer — the eligibility gates, the per-workspace
/// throttle, and the in-flight guard — with the pull operation injected so nothing shells out to real
/// git. The git behaviour itself is covered by `GitPullServiceTests`.
@MainActor
final class AutoPullCoordinatorTests: XCTestCase {
    private var tempDir: URL!

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated `tempDir` is warning-free.
    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-autopull-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    /// A counter the injected puller writes to (main-actor only, so a plain class is safe here).
    private final class Box {
        var pulls: [URL] = []
        var didPull = 0
    }

    /// A workspace rooted at a fresh temp dir made to look like a git repo (a `.git` entry exists, which
    /// is all `Workspace.isGitRepository` checks), so the repo gate passes without a real clone.
    private func makeRepoWorkspace(
        id: String = "a", autoPull: Bool? = true, archivedAt: Date? = nil
    ) throws -> Workspace {
        let dir = tempDir.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data().write(to: dir.appendingPathComponent(".git"))
        return Workspace(
            id: id, name: id, path: dir.path, archivedAt: archivedAt, autoPullOnActivate: autoPull)
    }

    /// A coordinator whose puller records each call in `box`, returns `outcome`, and — when `suspend`
    /// is true — hangs until the closure handed to `onEntered` is invoked, the hook the in-flight test
    /// uses to hold a pull open while a second `activate` races it.
    private func makeCoordinator(
        box: Box,
        minInterval: TimeInterval = 60,
        outcome: GitPullService.Outcome = .pulled,
        entered: XCTestExpectation? = nil,
        suspend: Bool = false,
        onEntered: @escaping (@escaping () -> Void) -> Void = { _ in }
    ) -> AutoPullCoordinator {
        let coordinator = AutoPullCoordinator(minInterval: minInterval) { url in
            box.pulls.append(url)
            entered?.fulfill()
            if suspend {
                await withCheckedContinuation { continuation in
                    onEntered { continuation.resume() }
                }
            }
            return outcome
        }
        coordinator.onDidPull = { box.didPull += 1 }
        return coordinator
    }

    /// Let the coordinator's spawned `Task` run its post-pull continuation (clear in-flight, fire
    /// `onDidPull`) before asserting.
    private func drain() async {
        for _ in 0..<5 { await Task.yield() }
    }

    // MARK: - Eligibility gates

    func testPullsEligibleWorkspace() async throws {
        let box = Box()
        let didPull = expectation(description: "onDidPull")
        let coordinator = AutoPullCoordinator(minInterval: 60) { url in
            box.pulls.append(url)
            return .pulled
        }
        coordinator.onDidPull = { box.didPull += 1; didPull.fulfill() }

        let workspace = try makeRepoWorkspace()
        coordinator.activate(workspace)

        await fulfillment(of: [didPull], timeout: 2)
        XCTAssertEqual(box.pulls.count, 1)
        XCTAssertEqual(box.pulls.first?.path, workspace.expandedPath)
        XCTAssertEqual(box.didPull, 1)
    }

    func testNilWorkspaceIsNoOp() async throws {
        let box = Box()
        let coordinator = makeCoordinator(box: box)
        coordinator.activate(nil)
        await drain()
        XCTAssertTrue(box.pulls.isEmpty)
    }

    func testToggleOffSkips() async throws {
        let box = Box()
        let coordinator = makeCoordinator(box: box)
        let workspace = try makeRepoWorkspace(autoPull: false)
        coordinator.activate(workspace)
        await drain()
        XCTAssertTrue(box.pulls.isEmpty)
    }

    func testNonRepoSkips() async throws {
        let box = Box()
        let coordinator = makeCoordinator(box: box)
        // A plain temp dir with no `.git` — isGitRepository is false.
        let dir = tempDir.appendingPathComponent("plain", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        coordinator.activate(Workspace(id: "p", name: "Plain", path: dir.path))
        await drain()
        XCTAssertTrue(box.pulls.isEmpty)
    }

    func testArchivedWorkspaceSkips() async throws {
        let box = Box()
        let coordinator = makeCoordinator(box: box)
        // A real `.git` so the archived guard (not the repo guard) is what stops it.
        let workspace = try makeRepoWorkspace(archivedAt: Date(timeIntervalSince1970: 1))
        coordinator.activate(workspace)
        await drain()
        XCTAssertTrue(box.pulls.isEmpty)
    }

    // MARK: - onDidPull only on .pulled

    func testOnDidPullNotCalledWhenSkipped() async throws {
        let box = Box()
        let entered = expectation(description: "pull entered")
        let coordinator = makeCoordinator(box: box, outcome: .skipped, entered: entered)
        coordinator.activate(try makeRepoWorkspace())
        await fulfillment(of: [entered], timeout: 2)
        await drain()
        XCTAssertEqual(box.pulls.count, 1)
        XCTAssertEqual(box.didPull, 0)
    }

    func testOnDidPullNotCalledWhenFailed() async throws {
        let box = Box()
        let entered = expectation(description: "pull entered")
        let coordinator = makeCoordinator(
            box: box, outcome: .failed(.init(message: "boom")), entered: entered)
        coordinator.activate(try makeRepoWorkspace())
        await fulfillment(of: [entered], timeout: 2)
        await drain()
        XCTAssertEqual(box.pulls.count, 1)
        XCTAssertEqual(box.didPull, 0)
    }

    // MARK: - Throttle

    func testThrottleBlocksSecondActivateWithinInterval() async throws {
        let box = Box()
        let didPull = expectation(description: "onDidPull")
        let coordinator = AutoPullCoordinator(minInterval: 3600) { url in
            box.pulls.append(url)
            return .pulled
        }
        coordinator.onDidPull = { box.didPull += 1; didPull.fulfill() }

        let workspace = try makeRepoWorkspace()
        coordinator.activate(workspace)
        // Wait for the first pull to fully complete (in-flight cleared) before the second activate, so
        // this isolates the throttle from the in-flight guard.
        await fulfillment(of: [didPull], timeout: 2)
        XCTAssertEqual(box.pulls.count, 1)

        coordinator.activate(workspace)  // within minInterval → throttled
        await drain()
        XCTAssertEqual(box.pulls.count, 1)
    }

    // MARK: - Prune

    /// Pruning a workspace out of the throttle clock drops its last-pull timestamp, so a later activate
    /// pulls again even within `minInterval` — the observable effect of the map no longer tracking it.
    func testPruneDropsThrottleEntry() async throws {
        let box = Box()
        let firstPull = expectation(description: "first onDidPull")
        let secondPull = expectation(description: "second onDidPull")
        let coordinator = AutoPullCoordinator(minInterval: 3600) { url in
            box.pulls.append(url)
            return .pulled
        }
        // Sequenced onDidPull: the first pull fulfils `firstPull`, the (post-prune) second fulfils
        // `secondPull` — so the second activate is awaited on the pull that *should* happen rather than a
        // fixed number of task yields.
        coordinator.onDidPull = {
            box.didPull += 1
            if box.didPull == 1 { firstPull.fulfill() } else { secondPull.fulfill() }
        }

        let workspace = try makeRepoWorkspace()
        coordinator.activate(workspace)
        // Wait for the first pull to fully complete (in-flight cleared) before pruning, so the second
        // activate isn't blocked by the in-flight guard instead of exercising the throttle.
        await fulfillment(of: [firstPull], timeout: 2)
        XCTAssertEqual(box.pulls.count, 1)

        // Prune it away (as a delete would): its throttle entry is gone, so the next activate isn't
        // throttled and pulls again.
        coordinator.prune(keeping: [])
        coordinator.activate(workspace)
        await fulfillment(of: [secondPull], timeout: 2)
        XCTAssertEqual(box.pulls.count, 2)
    }

    /// The other side of prune: a *surviving* id keeps its throttle entry, so it stays throttled. Guards
    /// against an over-aggressive filter that drops kept ids too.
    func testPruneKeepsSurvivingThrottleEntry() async throws {
        let box = Box()
        let firstPull = expectation(description: "first onDidPull")
        let coordinator = AutoPullCoordinator(minInterval: 3600) { url in
            box.pulls.append(url)
            return .pulled
        }
        coordinator.onDidPull = { box.didPull += 1; firstPull.fulfill() }

        let workspace = try makeRepoWorkspace()
        coordinator.activate(workspace)
        await fulfillment(of: [firstPull], timeout: 2)
        XCTAssertEqual(box.pulls.count, 1)

        // Prune while keeping this id: its throttle entry survives, so a re-activate within minInterval is
        // still throttled and does not pull again.
        coordinator.prune(keeping: [workspace.id])
        coordinator.activate(workspace)
        await drain()
        XCTAssertEqual(box.pulls.count, 1)
    }

    // MARK: - In-flight guard

    func testInFlightGuardBlocksConcurrentPull() async throws {
        let box = Box()
        let entered = expectation(description: "first pull entered")
        var release: (() -> Void)?
        // minInterval 0 so the throttle can't be what blocks the second activate — only the in-flight
        // set should. The puller suspends until `release` fires, holding the first pull open.
        let coordinator = makeCoordinator(
            box: box, minInterval: 0, entered: entered, suspend: true, onEntered: { release = $0 })

        let workspace = try makeRepoWorkspace()
        coordinator.activate(workspace)
        await fulfillment(of: [entered], timeout: 2)  // first pull is now suspended, still in-flight

        coordinator.activate(workspace)  // blocked by the in-flight guard
        await drain()
        XCTAssertEqual(box.pulls.count, 1)

        release?()  // let the first pull finish
        await drain()
        XCTAssertEqual(box.pulls.count, 1)
    }
}
