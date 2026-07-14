import XCTest
@testable import Steward

/// Unit tests for `FileViewerView.previewState(for:)` — the classification that decides
/// whether QuickLook gets a file, or the viewer shows a "folder"/"no file" empty state. The
/// QuickLook view itself is AppKit UI and out of scope for unit tests; this pure-ish decision
/// is the part worth pinning down. Each test stats real entries in a throwaway temp dir.
///
/// `@MainActor` to match `FileViewerView`'s main-actor isolation as a SwiftUI `View`.
@MainActor
final class FileViewerViewTests: XCTestCase {
    private var tempDir: URL!

    // The `async` setUp/tearDown (rather than the throwing-sync `setUpWithError`) inherit this
    // `@MainActor` class's isolation, so touching the main-actor-isolated `tempDir` below is
    // warning-free — XCTest awaits them on the main actor.
    override func setUp() async throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-fileviewer-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    /// A nil selection (nothing picked in the browser) is the empty state.
    func testNilSelectionIsEmpty() {
        XCTAssertEqual(FileViewerView.previewState(for: nil), .empty)
    }

    /// An existing file is previewable, passed through unchanged.
    func testExistingFileIsPreviewable() throws {
        let file = tempDir.appendingPathComponent("notes.md")
        try "# Hello".write(to: file, atomically: true, encoding: .utf8)

        XCTAssertEqual(FileViewerView.previewState(for: file), .file(file))
    }

    /// A real directory classifies as `.folder`: the browser allows selecting folder rows,
    /// but the viewer previews only files and says so explicitly.
    func testDirectoryIsFolder() throws {
        let dir = tempDir.appendingPathComponent("src", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        XCTAssertEqual(FileViewerView.previewState(for: dir), .folder(dir))
    }

    /// A path that no longer exists (e.g. the selected file was deleted on disk) reads as the
    /// empty state rather than a blank or stale preview.
    func testMissingPathIsEmpty() {
        let missing = tempDir.appendingPathComponent("does-not-exist.txt")

        XCTAssertEqual(FileViewerView.previewState(for: missing), .empty)
    }

    /// A file that was listed via `contentsOfDirectory` (so Foundation cached its resource
    /// values on the URL, exactly as `FileNode` does), then deleted, still classifies as
    /// `.empty` — `previewState` drops the cache so a vanished file doesn't report a stale
    /// `.file`. Exercises the real selection path, which the fresh-URL `testMissingPathIsEmpty`
    /// doesn't reach.
    func testDeletedFileWithCachedResourceValuesIsEmpty() throws {
        let file = tempDir.appendingPathComponent("doomed.txt")
        try "bye".write(to: file, atomically: true, encoding: .utf8)

        let listed = try FileManager.default.contentsOfDirectory(
            at: tempDir,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]
        )
        let cachedURL = try XCTUnwrap(listed.first { $0.lastPathComponent == "doomed.txt" })

        try FileManager.default.removeItem(at: file)

        XCTAssertEqual(FileViewerView.previewState(for: cachedURL), .empty)
    }

    /// A symlink to a directory classifies as a `.folder`, not a `.file`: `FileNode` now makes
    /// such a symlink a browsable directory (f-106), so the viewer must treat it as a folder too
    /// rather than trying to preview it. Guards the cross-component consistency between
    /// `FileNode.init` and `previewState(for:)`.
    func testSymlinkToDirectoryIsFolder() throws {
        let realDir = tempDir.appendingPathComponent("realDir", isDirectory: true)
        try FileManager.default.createDirectory(at: realDir, withIntermediateDirectories: true)
        let link = tempDir.appendingPathComponent("linkDir")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: realDir)

        XCTAssertEqual(FileViewerView.previewState(for: link), .folder(link))
    }

    /// A symlink to a *file* is still previewable (a `.file`): only directory targets become
    /// folders, matching `FileNode`'s leaf classification for file symlinks.
    func testSymlinkToFileIsPreviewable() throws {
        let realFile = tempDir.appendingPathComponent("real.txt")
        try "hi".write(to: realFile, atomically: true, encoding: .utf8)
        let link = tempDir.appendingPathComponent("link.txt")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: realFile)

        XCTAssertEqual(FileViewerView.previewState(for: link), .file(link))
    }

    // MARK: - FilePreviewPresentation (editor-mount gating)

    /// The load-ordering fix for the fold crash: a `.loading` document must resolve to the loading
    /// **placeholder**, not the editor. Mounting the editor while `.loading` binds an empty buffer
    /// that the async read balloons mid-fold-walk — the launch crash loop
    /// (`Steward-2026-07-14-015514/20/36/48`). This pins the editor to mount only once content is in.
    func testLoadingStateShowsPlaceholderNotEditor() {
        XCTAssertEqual(FilePreviewPresentation(loadState: .loading), .loadingPlaceholder)
        XCTAssertNotEqual(FilePreviewPresentation(loadState: .loading), .editor)
    }

    /// A loaded text document mounts the editor (which now binds a full buffer, so folding is safe).
    func testTextStateShowsEditor() {
        XCTAssertEqual(FilePreviewPresentation(loadState: .text), .editor)
    }

    /// Non-text and too-large stay on their own panes, unchanged by the gating refactor.
    func testNonTextAndTooLargeStates() {
        XCTAssertEqual(FilePreviewPresentation(loadState: .nonText), .quickLook)
        XCTAssertEqual(FilePreviewPresentation(loadState: .tooLarge(byteCount: 999)), .tooLarge(byteCount: 999))
    }
}
