import XCTest
@testable import Steward

/// Unit tests for `FileNode` tree building — the pure-logic part PLAN.md flags for tests
/// ("FileNode tree building … most likely to break silently"). Each test builds a throwaway
/// directory tree in a unique temp dir and asserts the node tree mirrors it with the noise
/// filtered, the right ordering, and files as leaves.
///
/// `@MainActor` because `FileNode` is main-actor isolated (it does UI-thread disk I/O and
/// caches lazily); the tests touch it directly.
@MainActor
final class FileNodeTests: XCTestCase {
    private var tempDir: URL!

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated `tempDir` below is
    // warning-free — XCTest awaits them on the main actor.
    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-filenode-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    private func makeFile(_ path: String, contents: String = "") throws {
        let url = tempDir.appendingPathComponent(path)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try contents.write(to: url, atomically: true, encoding: .utf8)
    }

    private func makeDir(_ path: String) throws {
        try FileManager.default.createDirectory(
            at: tempDir.appendingPathComponent(path), withIntermediateDirectories: true)
    }

    private var rootNode: FileNode { FileNode(url: tempDir) }

    private func childNames(of node: FileNode) -> [String] {
        (node.children ?? []).map(\.name)
    }

    // MARK: - Classification

    /// A directory is expandable (`isDirectory`, non-nil `children`); a file is a leaf
    /// (`children == nil`, which is what suppresses the `OutlineGroup` disclosure triangle).
    func testFilesAreLeavesAndDirectoriesAreExpandable() throws {
        try makeFile("a.txt")
        try makeDir("src")

        let children = rootNode.children ?? []
        let file = try XCTUnwrap(children.first { $0.name == "a.txt" })
        let dir = try XCTUnwrap(children.first { $0.name == "src" })

        XCTAssertFalse(file.isDirectory)
        XCTAssertNil(file.children, "A file must be a leaf so no disclosure triangle is drawn")

        XCTAssertTrue(dir.isDirectory)
        XCTAssertNotNil(dir.children)
    }

    /// A `FileNode` rooted at a plain file (not a directory) is itself a leaf.
    func testNodeRootedAtFileIsLeaf() throws {
        try makeFile("solo.txt")
        let node = FileNode(url: tempDir.appendingPathComponent("solo.txt"))

        XCTAssertFalse(node.isDirectory)
        XCTAssertNil(node.children)
    }

    /// A node for a path that doesn't exist classifies as a non-directory leaf rather than
    /// crashing — this is the state behind `FileBrowserView`'s "Folder Unavailable" view when
    /// a workspace path is missing.
    func testNodeRootedAtNonexistentPathIsLeaf() {
        let node = FileNode(url: tempDir.appendingPathComponent("does-not-exist"))

        XCTAssertFalse(node.isDirectory)
        XCTAssertNil(node.children)
    }

    // MARK: - Lazy caching

    /// `children` is computed once and cached: a second read returns the *same* `FileNode`
    /// instances, not freshly-built ones. This identity stability is what `OutlineGroup`
    /// relies on to keep expansion/selection state across the repeated key-path reads a
    /// SwiftUI body performs — the core "lazy" guarantee, and the part most likely to break
    /// silently.
    func testChildrenAreCachedAndIdentityStable() throws {
        try makeFile("a.txt")
        try makeDir("src")

        let root = rootNode
        let first = try XCTUnwrap(root.children)
        let second = try XCTUnwrap(root.children)

        XCTAssertEqual(first.count, second.count)
        for (lhs, rhs) in zip(first, second) {
            XCTAssertTrue(lhs === rhs, "Re-reading children must return the cached instances")
        }
    }

    // MARK: - Noise filtering

    /// The default ignore set removes VCS/dependency/build noise at every level, while other
    /// dotfiles (`.gitignore`) stay visible — the "ignoring noise dirs" acceptance criterion.
    func testIgnoresNoiseDirectoriesButKeepsOtherDotfiles() throws {
        try makeFile("a.txt")
        try makeFile(".gitignore")
        try makeFile(".DS_Store")
        try makeDir(".git")
        try makeDir("node_modules")
        try makeDir(".build")
        try makeDir("src")

        let names = childNames(of: rootNode)

        XCTAssertEqual(names.sorted(), [".gitignore", "a.txt", "src"])
        XCTAssertFalse(names.contains(".git"))
        XCTAssertFalse(names.contains("node_modules"))
        XCTAssertFalse(names.contains(".build"))
        XCTAssertFalse(names.contains(".DS_Store"))
    }

    /// Filtering is recursive: a noise directory nested under a real one is dropped too.
    func testIgnoresNoiseInNestedDirectories() throws {
        try makeFile("src/main.swift")
        try makeDir("src/node_modules")

        let src = try XCTUnwrap((rootNode.children ?? []).first { $0.name == "src" })
        XCTAssertEqual(childNames(of: src), ["main.swift"])
    }

    /// A caller-supplied ignore set overrides the default, so the policy is injectable.
    func testCustomIgnoredNamesOverrideDefault() throws {
        try makeFile("keep.txt")
        try makeFile("skip.txt")
        // `.git` is in the default set; with a custom set it is *not* ignored.
        try makeDir(".git")

        let node = FileNode(url: tempDir, ignoredNames: ["skip.txt"])
        let names = childNames(of: node)

        XCTAssertTrue(names.contains("keep.txt"))
        XCTAssertTrue(names.contains(".git"))
        XCTAssertFalse(names.contains("skip.txt"))
    }

    // MARK: - Ordering

    /// Listing order is directories first, then a localized, case-insensitive, numeric-aware
    /// name sort — the ordering a sidebar user expects.
    func testOrdersDirectoriesFirstThenByName() throws {
        try makeDir("src")
        try makeDir("Apps")
        try makeFile("b.txt")
        try makeFile("a.txt")
        try makeFile("file10.txt")
        try makeFile("file2.txt")

        XCTAssertEqual(
            childNames(of: rootNode),
            ["Apps", "src", "a.txt", "b.txt", "file2.txt", "file10.txt"]
        )
    }

    // MARK: - Edge cases

    /// An empty directory loads to an empty (non-nil) child array — expandable but with
    /// nothing inside, distinct from a file's `nil`.
    func testEmptyDirectoryHasEmptyChildren() throws {
        try makeDir("empty")
        let empty = try XCTUnwrap((rootNode.children ?? []).first { $0.name == "empty" })

        XCTAssertTrue(empty.isDirectory)
        XCTAssertEqual(empty.children?.isEmpty, true)
    }

    /// A directory the process can't read lists as empty rather than throwing — one
    /// unreadable folder must not break the rest of the tree (`buildChildren`'s `try?`).
    func testUnreadableDirectoryYieldsEmptyChildren() throws {
        // Root bypasses POSIX permission checks, so `0o000` wouldn't actually block the
        // listing and the assertion would spuriously fail. Standard (non-root) test runs are
        // the real target.
        try XCTSkipIf(getuid() == 0, "chmod-based unreadable-dir test is meaningless as root")

        try makeDir("locked")
        try makeFile("locked/secret.txt")
        let locked = tempDir.appendingPathComponent("locked")

        // Remove all permissions so the listing fails; restore before teardown so the temp
        // tree can be deleted even if an assertion below throws.
        let fm = FileManager.default
        try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: locked.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: locked.path) }

        let node = try XCTUnwrap((rootNode.children ?? []).first { $0.name == "locked" })
        XCTAssertTrue(node.isDirectory, "It still stats as a directory…")
        XCTAssertEqual(node.children?.isEmpty, true, "…but an unreadable listing yields empty, not a throw")
    }

    /// A symlink is a leaf even when it points at a directory: it isn't classified as a
    /// directory and isn't descended into — the guard against symlink cycles.
    func testSymlinkToDirectoryIsTreatedAsLeaf() throws {
        try makeDir("realDir")
        try makeFile("realDir/inside.txt")
        let link = tempDir.appendingPathComponent("linkDir")
        try FileManager.default.createSymbolicLink(
            at: link, withDestinationURL: tempDir.appendingPathComponent("realDir"))

        let linkNode = try XCTUnwrap((rootNode.children ?? []).first { $0.name == "linkDir" })

        XCTAssertFalse(linkNode.isDirectory, "A symlink to a directory must not be expandable")
        XCTAssertNil(linkNode.children, "A symlink must not be descended into (cycle guard)")
    }

    /// A self-referential symlink cycle doesn't cause infinite recursion, precisely because
    /// symlinks are leaves: building and walking the tree terminates.
    func testSymlinkCycleDoesNotRecurseInfinitely() throws {
        let loop = tempDir.appendingPathComponent("loop")
        try FileManager.default.createSymbolicLink(at: loop, withDestinationURL: tempDir)

        // Would not return if the cycle were followed.
        let names = childNames(of: rootNode)
        XCTAssertTrue(names.contains("loop"))
    }

    /// `id` is the URL, so nodes are stably identifiable for `OutlineGroup`/`List` selection.
    func testIdentityIsTheURL() throws {
        try makeFile("a.txt")
        let node = try XCTUnwrap((rootNode.children ?? []).first { $0.name == "a.txt" })
        XCTAssertEqual(node.id, node.url)
    }

    // MARK: - Reveal path (#91)

    /// A nested file's reveal path is every ancestor directory, outermost-first — the folders the
    /// browser expands to bring the row into view when its tab is focused.
    func testDirectoriesToRevealListsAncestorsOutermostFirst() throws {
        try makeFile("src/app/main.swift")
        let target = tempDir.appendingPathComponent("src/app/main.swift")

        let directories = rootNode.directoriesToReveal(target)

        XCTAssertEqual(directories.map(\.lastPathComponent), ["src", "app"])
    }

    /// Each returned URL is the *node's own* URL (a listed directory carries no trailing slash), not a
    /// reconstructed parent — that identity is what `BrowserExpansion` keys its per-folder state on.
    func testDirectoriesToRevealReturnsNodeURLs() throws {
        try makeFile("src/app/main.swift")
        let target = tempDir.appendingPathComponent("src/app/main.swift")
        let src = try XCTUnwrap((rootNode.children ?? []).first { $0.name == "src" })
        let app = try XCTUnwrap((src.children ?? []).first { $0.name == "app" })

        let directories = rootNode.directoriesToReveal(target)

        XCTAssertEqual(directories, [src.url, app.url])
    }

    /// A file directly under the root has no ancestors to expand — its row is always shown.
    func testDirectoriesToRevealIsEmptyForTopLevelFile() throws {
        try makeFile("readme.md")
        let target = tempDir.appendingPathComponent("readme.md")

        XCTAssertTrue(rootNode.directoriesToReveal(target).isEmpty)
    }

    /// A target that isn't in the tree yields no directories rather than a partial or crashing walk.
    func testDirectoriesToRevealIsEmptyForMissingTarget() throws {
        try makeFile("src/main.swift")
        let target = tempDir.appendingPathComponent("other/ghost.swift")

        XCTAssertTrue(rootNode.directoriesToReveal(target).isEmpty)
    }

    /// The walk descends the full chain and stops at the file's parent, returning every directory
    /// above it — a deep nesting still yields each level, outermost-first.
    func testDirectoriesToRevealWalksTheFullChain() throws {
        try makeFile("a/b/c/deep.txt")
        let target = tempDir.appendingPathComponent("a/b/c/deep.txt")

        XCTAssertEqual(
            rootNode.directoriesToReveal(target).map(\.lastPathComponent),
            ["a", "b", "c"]
        )
    }

    /// A sibling whose name is a prefix of the target's ancestor isn't mistaken for it: `src` must
    /// not match a target under `src-lib`. This locks in the `hasPrefix(childPath + "/")` boundary —
    /// without the trailing slash, `src` would swallow `src-lib`.
    func testDirectoriesToRevealDoesNotMatchSiblingWithSharedPrefix() throws {
        try makeFile("src/keep.swift")
        try makeFile("src-lib/app/main.swift")
        let target = tempDir.appendingPathComponent("src-lib/app/main.swift")

        XCTAssertEqual(
            rootNode.directoriesToReveal(target).map(\.lastPathComponent),
            ["src-lib", "app"],
            "the prefix sibling `src` must not appear on `src-lib`'s reveal path"
        )
    }

    /// A target *under* a symlinked directory isn't reachable: symlinks are leaves (never descended
    /// into, the cycle guard), so the walk finds no node on the path and returns no directories —
    /// there is no expandable tree to reveal it through.
    func testDirectoriesToRevealReturnsEmptyForTargetBeneathSymlink() throws {
        try makeDir("real/nested")
        try makeFile("real/nested/file.txt")
        let link = tempDir.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(
            at: link, withDestinationURL: tempDir.appendingPathComponent("real"))

        // A path that goes *through* the symlink (`link/nested/file.txt`) can't be revealed via tree
        // expansion, since `link` is a leaf node.
        let target = link.appendingPathComponent("nested/file.txt")

        XCTAssertTrue(rootNode.directoriesToReveal(target).isEmpty)
    }
}
