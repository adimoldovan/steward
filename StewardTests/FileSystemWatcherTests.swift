import Combine
import XCTest
@testable import Steward

/// Integration tests for `FileSystemWatcher` — the live-refresh signal behind the #11
/// acceptance criteria ("create/delete a file → the tree updates; editing the open file
/// refreshes the preview"). The watcher wraps FSEvents, which is inherently asynchronous and
/// delivers on a background queue, so these drive real filesystem mutations in a temp dir and
/// wait on `@Published` updates via `XCTestExpectation` rather than asserting synchronously.
///
/// `@MainActor` because `FileSystemWatcher` is main-actor isolated; its `@Published` state is
/// read here on the main actor while `XCTWaiter` spins the run loop to let the drain task run.
@MainActor
final class FileSystemWatcherTests: XCTestCase {
    private var tempDir: URL!
    /// The unique last component of the temp dir (e.g. `steward-fswatcher-tests-<UUID>`). Paths
    /// are matched by their suffix under this directory — see `saw(_:in:)`.
    private var tempDirName: String!
    private var cancellables: Set<AnyCancellable> = []

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated properties below is
    // warning-free — XCTest awaits them on the main actor.
    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-fswatcher-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        tempDirName = tempDir.lastPathComponent
    }

    override func tearDown() async throws {
        cancellables.removeAll()
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    /// Whether the watcher reported an entry at `relativeName` (relative to the temp dir) in a
    /// batch's `paths`. Matched by suffix under the test's unique temp-dir name rather than an
    /// exact absolute path, because macOS's `resolvingSymlinksInPath()` canonicalizes
    /// `/private/var` → `/var` only when the leaf exists — so a *deleted* file's reported path
    /// keeps the `/private` prefix while a created/edited one drops it. (This `/private` symlink
    /// quirk is specific to temp dirs; real workspace roots under `/Users` have no such symlink,
    /// so the watcher and viewer compare equal there.) The unique dir name makes the suffix
    /// match unambiguous.
    private func saw(_ relativeName: String, in paths: Set<String>) -> Bool {
        paths.contains { $0.hasSuffix("/\(tempDirName!)/\(relativeName)") }
    }

    /// Subscribe to `fileChanges` and return an expectation that fulfills the first time the
    /// watcher emits a batch whose paths satisfy `predicate`. `fileChanges` emits one value per
    /// batch (no replay), so there's no initial value to drop.
    private func expectChange(
        from watcher: FileSystemWatcher,
        description: String,
        where predicate: @escaping (Set<String>) -> Bool
    ) -> XCTestExpectation {
        let expectation = expectation(description: description)
        // A single mutation can surface as more than one batch (e.g. `write(atomically:)` writes a
        // temp file then renames), so more than one batch may satisfy the predicate. We only care
        // that at least one does, so don't treat the later matches as over-fulfillment.
        expectation.assertForOverFulfill = false
        watcher.fileChanges
            .sink { paths in
                if predicate(paths) {
                    expectation.fulfill()
                }
            }
            .store(in: &cancellables)
        return expectation
    }

    // MARK: - Tests

    /// Creating a file beneath the watched root delivers a change batch that names it — the
    /// signal that drives the tree's live "a file appeared" refresh.
    func testCreatePublishesChangeWithPath() throws {
        let watcher = FileSystemWatcher(root: tempDir)
        let file = tempDir.appendingPathComponent("created.txt")

        let changed = expectChange(from: watcher, description: "create reported") { paths in
            self.saw("created.txt", in: paths)
        }

        try "hello".write(to: file, atomically: true, encoding: .utf8)

        wait(for: [changed], timeout: 5)
    }

    /// Editing an existing file beneath the root delivers a change batch naming it — the signal
    /// behind reloading the open file's preview.
    func testEditPublishesChangeWithPath() throws {
        let file = tempDir.appendingPathComponent("edited.txt")
        try "before".write(to: file, atomically: true, encoding: .utf8)

        let watcher = FileSystemWatcher(root: tempDir)

        let changed = expectChange(from: watcher, description: "edit reported") { paths in
            self.saw("edited.txt", in: paths)
        }

        try "after".write(to: file, atomically: true, encoding: .utf8)

        wait(for: [changed], timeout: 5)
    }

    /// Deleting a file beneath the root delivers a change batch naming it — the signal behind
    /// the tree dropping a removed entry (and the viewer falling back to its empty state).
    func testDeletePublishesChangeWithPath() throws {
        let file = tempDir.appendingPathComponent("doomed.txt")
        try "bye".write(to: file, atomically: true, encoding: .utf8)

        let watcher = FileSystemWatcher(root: tempDir)

        let changed = expectChange(from: watcher, description: "delete reported") { paths in
            self.saw("doomed.txt", in: paths)
        }

        try FileManager.default.removeItem(at: file)

        wait(for: [changed], timeout: 5)
    }

    /// A change in a nested subdirectory is reported too: FSEvents watches the root subtree
    /// recursively, which is what keeps a deep tree live, not just the top level.
    func testNestedChangeIsReported() throws {
        let subdir = tempDir.appendingPathComponent("nested", isDirectory: true)
        try FileManager.default.createDirectory(at: subdir, withIntermediateDirectories: true)

        let watcher = FileSystemWatcher(root: tempDir)
        let file = subdir.appendingPathComponent("deep.txt")

        let changed = expectChange(from: watcher, description: "nested create reported") { paths in
            self.saw("nested/deep.txt", in: paths)
        }

        try "deep".write(to: file, atomically: true, encoding: .utf8)

        wait(for: [changed], timeout: 5)
    }

    /// `changeCount` strictly increases across distinct batches, so a SwiftUI `onChange(of:)`
    /// keyed on it fires for every change — the token the browser rebuilds on.
    func testChangeCountAdvancesPerBatch() throws {
        let watcher = FileSystemWatcher(root: tempDir)
        XCTAssertEqual(watcher.changeCount, 0, "Starts at zero before any change")

        let first = expectChange(from: watcher, description: "first batch") { _ in true }
        try "1".write(to: tempDir.appendingPathComponent("a.txt"), atomically: true, encoding: .utf8)
        wait(for: [first], timeout: 5)

        let countAfterFirst = watcher.changeCount
        XCTAssertGreaterThan(countAfterFirst, 0, "Advances on the first batch")
    }
}
