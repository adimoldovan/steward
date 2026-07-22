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
    /// keyed on it fires for every change — the token the git panes and viewer ride.
    func testChangeCountAdvancesPerBatch() throws {
        let watcher = FileSystemWatcher(root: tempDir)
        XCTAssertEqual(watcher.changeCount, 0, "Starts at zero before any change")

        let first = expectChange(from: watcher, description: "first batch") { _ in true }
        try "1".write(to: tempDir.appendingPathComponent("a.txt"), atomically: true, encoding: .utf8)
        wait(for: [first], timeout: 5)

        let countAfterFirst = watcher.changeCount
        XCTAssertGreaterThan(countAfterFirst, 0, "Advances on the first batch")
    }

    // MARK: - Tree-relevance filtering (Fizzy f-85)

    /// A write to a *listed* file both advances `changeCount` (git panes / viewer) and
    /// `treeChangeCount` (the browser rebuild) — the tree-scoped token tracks visible changes.
    func testListedFileAdvancesTreeChangeCount() throws {
        let watcher = FileSystemWatcher(root: tempDir)
        XCTAssertEqual(watcher.treeChangeCount, 0, "Starts at zero before any change")

        let changed = expectChange(from: watcher, description: "listed file reported") { paths in
            self.saw("visible.txt", in: paths)
        }
        try "hi".write(to: tempDir.appendingPathComponent("visible.txt"), atomically: true, encoding: .utf8)
        wait(for: [changed], timeout: 5)

        XCTAssertGreaterThan(watcher.treeChangeCount, 0, "A listed change rebuilds the tree")
    }

    /// A write confined to an ignored dir (`.git/`) still advances `changeCount` — the git panes
    /// must refresh on staging/committing — but leaves `treeChangeCount` at zero, so the browser
    /// skips its main-thread tree rebuild for churn it never shows. This is the crux of f-85.
    func testIgnoredDirChurnDoesNotAdvanceTreeChangeCount() throws {
        let gitDir = tempDir.appendingPathComponent(".git", isDirectory: true)
        try FileManager.default.createDirectory(at: gitDir, withIntermediateDirectories: true)

        let watcher = FileSystemWatcher(root: tempDir)

        // Wait on `changeCount` (which advances for *every* batch, ignored or not) to know the
        // batch was delivered, then assert `treeChangeCount` stayed put. `expectChange` fulfills off
        // `fileChanges`, which likewise fires for the ignored batch, so this doesn't race.
        let delivered = expectChange(from: watcher, description: "git churn reported") { paths in
            self.saw(".git/index", in: paths)
        }
        try "x".write(to: gitDir.appendingPathComponent("index"), atomically: true, encoding: .utf8)
        wait(for: [delivered], timeout: 5)

        XCTAssertGreaterThan(watcher.changeCount, 0, "Git panes still see .git/ writes")
        XCTAssertEqual(watcher.treeChangeCount, 0, "The tree isn't rebuilt for ignored-dir churn")
    }

    /// *Deleting* a file under an ignored dir must also leave `treeChangeCount` untouched. This is
    /// the case the `/private` normalization exists for: a deleted leaf's reported path keeps the
    /// `/private` prefix (unlike the resolved, `/var`-form root), so without normalization the
    /// prefix check would misclassify it as a listed change and rebuild the tree. The file is
    /// created *before* the watcher starts, so only the delete is observed.
    ///
    /// This only *exercises* the normalization when the temp dir resolves under `/private/var` (the
    /// macOS default); if a future CI points `TMPDIR` elsewhere the assertion stays correct but no
    /// longer hits that branch. `testPrivatePrefixMismatchStillMatchesIgnoredDir` covers the branch
    /// deterministically regardless of temp-dir layout, so this test is the realistic-path backstop.
    func testIgnoredDirDeletionDoesNotAdvanceTreeChangeCount() throws {
        let gitDir = tempDir.appendingPathComponent(".git", isDirectory: true)
        try FileManager.default.createDirectory(at: gitDir, withIntermediateDirectories: true)
        let index = gitDir.appendingPathComponent("index")
        try "x".write(to: index, atomically: true, encoding: .utf8)

        let watcher = FileSystemWatcher(root: tempDir)

        let deleted = expectChange(from: watcher, description: "git deletion reported") { paths in
            self.saw(".git/index", in: paths)
        }
        try FileManager.default.removeItem(at: index)
        wait(for: [deleted], timeout: 5)

        XCTAssertGreaterThan(watcher.changeCount, 0, "Git panes still see the .git/ deletion")
        XCTAssertEqual(watcher.treeChangeCount, 0, "A deletion under .git/ still doesn't rebuild the tree")
    }

    // Note: there's deliberately no integration test asserting that a `.git/objects/` write produces
    // *zero* signal. FSEvents can coalesce a deep write into ancestor-directory notifications (the
    // watched root, `.git`) that don't name the object path, so the pre-filter is a best-effort
    // reduction, not a guarantee of silence — the same limitation VS Code's glob `files.watcherExclude`
    // has. The deterministic pure tests below cover the classification (`isHighChurnGitInternal`)
    // exactly; the `ingest` wiring is a plain filter over it.

    // MARK: - Pure tree-relevance logic

    private let root = "/Users/dev/project"
    private let ignored = FileNode.defaultIgnoredNames

    func testBatchAffectsTreeForListedPath() {
        let paths: Set<String> = ["\(root)/Sources/main.swift"]
        XCTAssertTrue(FileSystemWatcher.batchAffectsTree(paths, root: root, ignoredNames: ignored))
    }

    func testBatchIgnoredWhenAllPathsUnderIgnoredDirs() {
        let paths: Set<String> = [
            "\(root)/.git/index",
            "\(root)/node_modules/pkg/dist/index.js",
            "\(root)/.build/debug/x.o",
        ]
        XCTAssertFalse(FileSystemWatcher.batchAffectsTree(paths, root: root, ignoredNames: ignored))
    }

    func testBatchAffectsTreeWhenAnyPathIsListed() {
        // A mixed batch (git churn plus one real edit) must still rebuild the tree.
        let paths: Set<String> = ["\(root)/.git/index", "\(root)/README.md"]
        XCTAssertTrue(FileSystemWatcher.batchAffectsTree(paths, root: root, ignoredNames: ignored))
    }

    func testBareRootPathAloneDoesNotAffectTree() {
        // FSEvents reports every ancestor directory of a change up to the watched root, so the bare
        // root path rides along in essentially every batch. It names the tree's *container*, not a
        // listed row, so on its own it must not rebuild the tree (Fizzy f-207).
        XCTAssertFalse(FileSystemWatcher.batchAffectsTree([root], root: root, ignoredNames: ignored))
    }

    func testBatchWithBareRootAndGitChurnDoesNotAffectTree() {
        // The crux of f-207: a `.git/` write also surfaces the ancestor chain (`.git`, and the root
        // itself). The root path isn't under an ignored dir, so before the fix it flipped the batch
        // to tree-affecting and rebuilt the tree on pure git churn.
        let paths: Set<String> = [root, "\(root)/.git", "\(root)/.git/index"]
        XCTAssertFalse(FileSystemWatcher.batchAffectsTree(paths, root: root, ignoredNames: ignored))
    }

    func testBareRootUnderPrivateAliasWithGitChurnDoesNotAffectTree() {
        // Mirrors the real FSEvents batch that made f-207 flaky: the root reported as `/var/…`, the
        // atomic-write temp file left at `/private/var/…` (a deleted leaf), all under `.git`.
        let resolvedRoot = "/var/f/project"
        let paths: Set<String> = [
            resolvedRoot,
            "\(resolvedRoot)/.git",
            "\(resolvedRoot)/.git/index",
            "/private\(resolvedRoot)/.git/index.sb-tmp",
        ]
        XCTAssertFalse(FileSystemWatcher.batchAffectsTree(paths, root: resolvedRoot, ignoredNames: ignored))
    }

    func testBareRootAlongsideRealTopLevelChangeStillAffectsTree() {
        // The other half of the f-207 guarantee: filtering the bare root must not swallow a genuine
        // top-level change riding in the same batch as the root ancestor and git churn. A real
        // create/delete directly under the root names that entry, so the batch still rebuilds.
        let paths: Set<String> = [root, "\(root)/.git/index", "\(root)/newfile.txt"]
        XCTAssertTrue(FileSystemWatcher.batchAffectsTree(paths, root: root, ignoredNames: ignored))
    }

    func testIgnoredDirNestedDeepIsStillIgnored() {
        XCTAssertTrue(FileSystemWatcher.isUnderIgnoredDirectory(
            "\(root)/a/b/node_modules/c/d.js", root: root, ignoredNames: ignored
        ))
    }

    func testIgnoredDirectoryNodeItselfIsIgnored() {
        // A batch reporting the ignored dir node itself (e.g. `.git` created/removed) is ignored
        // too — the tree doesn't list it either.
        XCTAssertTrue(FileSystemWatcher.isUnderIgnoredDirectory(
            "\(root)/.git", root: root, ignoredNames: ignored
        ))
    }

    func testEmptyBatchDoesNotAffectTree() {
        XCTAssertFalse(FileSystemWatcher.batchAffectsTree([], root: root, ignoredNames: ignored))
    }

    // MARK: - High-churn git-internal pre-filter

    func testGitObjectAndSubtreeCacheAreHighChurn() {
        XCTAssertTrue(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git/objects/ab/cdef", root: root))
        XCTAssertTrue(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git/subtree-cache/x", root: root))
    }

    func testGitIndexHeadRefsAreNotHighChurn() {
        // The files the git panes actually need must survive the pre-filter.
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git/index", root: root))
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git/HEAD", root: root))
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git/refs/heads/main", root: root))
    }

    func testGitDirItselfIsNotHighChurn() {
        // `.git` as a leaf (e.g. a worktree's `.git` file) has no churn subdir after it.
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git", root: root))
    }

    func testObjectsOutsideDotGitIsNotHighChurn() {
        // A real `objects/` dir not under `.git` is ordinary project content.
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal("\(root)/src/objects/model.swift", root: root))
    }

    func testNestedRepoObjectsAreHighChurn() {
        XCTAssertTrue(FileSystemWatcher.isHighChurnGitInternal("\(root)/sub/.git/objects/ab/cd", root: root))
    }

    func testSubmoduleObjectsAreNotDroppedByHighChurnFilter() {
        // A submodule's object store lives at `.git/modules/<name>/objects/`. The filter keys off the
        // first `.git` (→ `modules`), so — like VS Code's `.git/objects/**` glob — it does not drop
        // submodule object churn. Safe (it only ever under-drops); documented on the helper.
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal(
            "\(root)/.git/modules/dep/objects/ab/cd", root: root
        ))
    }

    func testHighChurnHonorsPrivatePrefix() {
        XCTAssertTrue(FileSystemWatcher.isHighChurnGitInternal(
            "/private/var/f/project/.git/objects/ab/cd", root: "/var/f/project"
        ))
    }

    /// The pre-filter is *narrower* than the tree-ignored set: an ordinary `.git/` write (index)
    /// isn't high-churn (git panes need it) but still isn't tree-relevant (the tree hides `.git`).
    func testGitIndexIsTreeIgnoredButNotHighChurn() {
        XCTAssertFalse(FileSystemWatcher.isHighChurnGitInternal("\(root)/.git/index", root: root))
        XCTAssertFalse(FileSystemWatcher.batchAffectsTree(["\(root)/.git/index"], root: root, ignoredNames: ignored))
    }

    /// Pins the `ingest` wiring seam: a batch of only object-store paths resolves to the empty set,
    /// so `ingest` early-returns and bumps no signal at all.
    func testSurvivingPathsDropsAllObjectStoreChurn() {
        let objectsOnly = ["\(root)/.git/objects/ab/cd", "\(root)/.git/subtree-cache/x"]
        XCTAssertTrue(FileSystemWatcher.survivingPaths(from: objectsOnly, root: root).isEmpty)
    }

    /// The complement: object-store paths are dropped while the correlated `.git/index` and any
    /// listed file survive, so the batch still drives `changeCount` and the tree.
    func testSurvivingPathsKeepsIndexAndListedPaths() {
        let mixed = ["\(root)/.git/objects/ab/cd", "\(root)/.git/index", "\(root)/README.md"]
        let survivors = FileSystemWatcher.survivingPaths(from: mixed, root: root)
        XCTAssertFalse(survivors.contains { $0.hasSuffix("/.git/objects/ab/cd") })
        XCTAssertTrue(survivors.contains { $0.hasSuffix("/.git/index") })
        XCTAssertTrue(survivors.contains { $0.hasSuffix("/README.md") })
    }

    /// The `/private`⇄`/var` normalization matches an ignored-dir path against a root even when the
    /// two landed on opposite sides of macOS's `/private` symlink aliasing (the deleted-leaf case).
    /// Verified in both directions so neither operand's prefix is privileged.
    func testPrivatePrefixMismatchStillMatchesIgnoredDir() {
        // Event path kept `/private` (deleted leaf), root resolved to `/var`.
        XCTAssertTrue(FileSystemWatcher.isUnderIgnoredDirectory(
            "/private/var/f/project/.git/index", root: "/var/f/project", ignoredNames: ignored
        ))
        // And the reverse.
        XCTAssertTrue(FileSystemWatcher.isUnderIgnoredDirectory(
            "/var/f/project/.git/index", root: "/private/var/f/project", ignoredNames: ignored
        ))
        // A *listed* path across the same aliasing still reads as affecting the tree.
        XCTAssertTrue(FileSystemWatcher.batchAffectsTree(
            ["/private/var/f/project/Sources/main.swift"], root: "/var/f/project", ignoredNames: ignored
        ))
    }

    func testRootAncestorNamedLikeIgnoredDirDoesNotFalseDrop() {
        // The root itself living under a `target/` (an ignored *name*) must not suppress rebuilds:
        // only components *beneath* the root are considered.
        let nestedRoot = "/Users/dev/target/project"
        XCTAssertFalse(FileSystemWatcher.isUnderIgnoredDirectory(
            "\(nestedRoot)/Sources/main.swift", root: nestedRoot, ignoredNames: ignored
        ))
        XCTAssertTrue(FileSystemWatcher.batchAffectsTree(
            ["\(nestedRoot)/Sources/main.swift"], root: nestedRoot, ignoredNames: ignored
        ))
    }

    func testPathOutsideRootCountsAsListed() {
        // A path FSEvents shouldn't deliver (outside the root) is treated as not-ignored, so it
        // never silently suppresses a rebuild.
        XCTAssertFalse(FileSystemWatcher.isUnderIgnoredDirectory(
            "/somewhere/else/.git/index", root: root, ignoredNames: ignored
        ))
    }

    func testRootPathItselfIsNotIgnored() {
        XCTAssertFalse(FileSystemWatcher.isUnderIgnoredDirectory(root, root: root, ignoredNames: ignored))
    }

    func testSiblingRootPrefixIsNotTreatedAsInside() {
        // `/Users/dev/project-two` shares a string prefix with the root but isn't beneath it, so a
        // `.git` under it must not be read as the root's own ignored dir.
        XCTAssertFalse(FileSystemWatcher.isUnderIgnoredDirectory(
            "/Users/dev/project-two/.git/index", root: root, ignoredNames: ignored
        ))
    }
}
