import XCTest
@testable import Steward

/// Unit tests for `WorkspaceFileEnumerator` — the whole-tree file walk behind the command palette's
/// file search (#87). Each test builds a throwaway tree in a unique temp dir and asserts the walk
/// returns the files (with their workspace-relative display paths), skips ignored *names* whether
/// file or directory, keeps other dotfiles, and honors the cap.
final class WorkspaceFileEnumeratorTests: XCTestCase {
    private var tempDir: URL!

    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-fileenum-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    private func makeFile(_ path: String) throws {
        let url = tempDir.appendingPathComponent(path)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "x".write(to: url, atomically: true, encoding: .utf8)
    }

    private func makeDir(_ path: String) throws {
        try FileManager.default.createDirectory(
            at: tempDir.appendingPathComponent(path), withIntermediateDirectories: true)
    }

    /// The enumerated matches as relative display paths, sorted for order-independent asserts.
    private func paths(_ matches: [PaletteFileMatch]) -> [String] {
        matches.map(\.relativePath).sorted()
    }

    // MARK: - Tests

    /// Files at every depth are returned with their root-relative display path; directories aren't.
    func testReturnsFilesRecursivelyAndNotDirectories() async throws {
        try makeFile("a.txt")
        try makeFile("sub/b.swift")
        try makeFile("sub/deep/c.md")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        XCTAssertEqual(paths(matches), ["a.txt", "sub/b.swift", "sub/deep/c.md"])
    }

    /// The match's `relativePath` is the `/`-joined path relative to the root, and its `url` is the
    /// real on-disk file.
    func testMatchCarriesRelativePathAndURL() async throws {
        try makeFile("sub/b.swift")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        XCTAssertEqual(matches.count, 1)
        XCTAssertEqual(matches[0].relativePath, "sub/b.swift")
        XCTAssertEqual(matches[0].url.lastPathComponent, "b.swift")
    }

    /// An ignored directory (`.git`, `node_modules`, …) is skipped whole — none of its files appear.
    func testSkipsIgnoredDirectories() async throws {
        try makeFile("keep.swift")
        try makeFile(".git/config")
        try makeFile("node_modules/pkg/index.js")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        XCTAssertEqual(paths(matches), ["keep.swift"])
    }

    /// The palette prunes generated build/tooling output (`dist`, `build`, `vendor`, `coverage`,
    /// `.next`, …) so the file budget stays on real source — a wider set than the browser hides. See
    /// `WorkspaceFileEnumerator.defaultIgnoredNames`.
    func testSkipsBuildOutputDirectories() async throws {
        try makeFile("src/app.swift")
        try makeFile("dist/bundle.js")
        try makeFile("build/artifact.o")
        try makeFile("out/index.html")
        try makeFile("coverage/report.xml")
        try makeFile("vendor/lib/autoload.php")
        try makeFile("web/.next/cache.bin")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        XCTAssertEqual(paths(matches), ["src/app.swift"])
    }

    /// The palette's default ignore set is a strict superset of the browser's, so anything the
    /// browser hides the palette hides too — the extra names only *add* pruning, never remove it.
    func testDefaultIgnoreSetIsSupersetOfBrowsers() {
        XCTAssertTrue(
            FileNode.defaultIgnoredNames.isSubset(of: WorkspaceFileEnumerator.defaultIgnoredNames))
    }

    /// An ignored *file* name (`.DS_Store`) is dropped at every depth — the ignore set applies to
    /// files too, not just directories, matching the browser's `FileNode`.
    func testSkipsIgnoredFiles() async throws {
        try makeFile("keep.swift")
        try makeFile(".DS_Store")
        try makeFile("sub/.DS_Store")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        XCTAssertEqual(paths(matches), ["keep.swift"])
    }

    /// Dotfiles that aren't in the ignore set stay visible — same policy as the browser's `FileNode`.
    func testKeepsDotfiles() async throws {
        try makeFile(".gitignore")
        try makeFile("src/.env")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        XCTAssertEqual(paths(matches), [".gitignore", "src/.env"])
    }

    /// A symlink — to a file or a directory — is returned as a leaf and never descended into (the
    /// enumerator doesn't follow symlinks), so a dir symlink yields no `linkdir/…` entries and can't
    /// form a cycle. Matches `FileNode`'s symlink-as-leaf treatment.
    func testSymlinksAreLeavesAndNotDescendedInto() async throws {
        try makeFile("real.txt")
        try makeDir("realdir")
        try makeFile("realdir/inside.txt")
        try FileManager.default.createSymbolicLink(
            at: tempDir.appendingPathComponent("linkfile.txt"),
            withDestinationURL: tempDir.appendingPathComponent("real.txt"))
        try FileManager.default.createSymbolicLink(
            at: tempDir.appendingPathComponent("linkdir"),
            withDestinationURL: tempDir.appendingPathComponent("realdir"))

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir)
        // Both symlinks appear as leaves; the dir symlink wasn't descended into (no
        // `linkdir/inside.txt`). The real file and the real directory's file are present too.
        XCTAssertEqual(
            paths(matches),
            ["linkdir", "linkfile.txt", "real.txt", "realdir/inside.txt"])
    }

    /// The `limit` caps how many files come back.
    func testHonorsLimit() async throws {
        for index in 0..<10 { try makeFile("file\(index).txt") }

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir, limit: 4)
        XCTAssertEqual(matches.count, 4)
    }

    /// A custom ignore set overrides the default (here nothing is ignored, so `.git` is included).
    func testCustomIgnoredNamesOverrideDefault() async throws {
        try makeFile("keep.swift")
        try makeFile(".git/config")

        let matches = await WorkspaceFileEnumerator.matches(under: tempDir, ignoredNames: [])
        XCTAssertEqual(paths(matches), [".git/config", "keep.swift"])
    }

    /// A nonexistent root yields no files rather than throwing.
    func testNonexistentRootYieldsEmpty() async throws {
        let missing = tempDir.appendingPathComponent("does-not-exist", isDirectory: true)
        let matches = await WorkspaceFileEnumerator.matches(under: missing)
        XCTAssertTrue(matches.isEmpty)
    }
}
