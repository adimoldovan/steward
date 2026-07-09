import XCTest
@testable import Steward

/// Unit tests for `FileOperations` — the create/rename/move/trash logic behind the file browser's
/// context menu (#73, f-124) and drag-and-drop (f-125). The pure name validator is asserted directly;
/// `create`, `rename`, `move`, and `moveToTrash` run against a throwaway temp directory and check the
/// real on-disk outcome.
final class FileOperationsTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("steward-fileops-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Helpers

    @discardableResult
    private func makeFile(_ name: String, contents: String = "x") throws -> URL {
        let url = tempDir.appendingPathComponent(name)
        try contents.write(to: url, atomically: true, encoding: .utf8)
        return url
    }

    private func exists(_ url: URL) -> Bool {
        FileManager.default.fileExists(atPath: url.path)
    }

    // MARK: - Name validation

    func testValidationRejectsEmptyAndWhitespaceOnly() {
        XCTAssertNotNil(FileOperations.nameValidationError(newName: ""))
        XCTAssertNotNil(FileOperations.nameValidationError(newName: "   "))
    }

    func testValidationRejectsPathSeparator() {
        XCTAssertNotNil(FileOperations.nameValidationError(newName: "a/b"))
        XCTAssertNotNil(FileOperations.nameValidationError(newName: "/etc"))
    }

    func testValidationRejectsDotAndDotDot() {
        XCTAssertNotNil(FileOperations.nameValidationError(newName: "."))
        XCTAssertNotNil(FileOperations.nameValidationError(newName: ".."))
    }

    func testValidationAcceptsOrdinaryNames() {
        XCTAssertNil(FileOperations.nameValidationError(newName: "README.md"))
        XCTAssertNil(FileOperations.nameValidationError(newName: "my file.txt"))
        // A leading dot is a normal hidden file, not the "." entry.
        XCTAssertNil(FileOperations.nameValidationError(newName: ".gitignore"))
    }

    // MARK: - Create (f-124)

    func testCreateMakesEmptyFile() throws {
        guard case .created(let url) = FileOperations.create(.file, named: "notes.txt", in: tempDir) else {
            return XCTFail("Expected .created")
        }
        XCTAssertEqual(url, tempDir.appendingPathComponent("notes.txt"))
        XCTAssertTrue(exists(url))
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "", "A new file starts empty")
    }

    func testCreateMakesDirectory() throws {
        guard case .created(let url) = FileOperations.create(.folder, named: "src", in: tempDir) else {
            return XCTFail("Expected .created")
        }
        var isDir: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir))
        XCTAssertTrue(isDir.boolValue, "A folder create makes a directory, not a file")
    }

    func testCreateTrimsSurroundingWhitespace() throws {
        guard case .created(let url) = FileOperations.create(.file, named: "  spaced.txt  ", in: tempDir) else {
            return XCTFail("Expected .created")
        }
        XCTAssertEqual(url.lastPathComponent, "spaced.txt")
    }

    func testCreateInsideSubdirectory() throws {
        let sub = tempDir.appendingPathComponent("sub", isDirectory: true)
        try FileManager.default.createDirectory(at: sub, withIntermediateDirectories: true)

        guard case .created(let url) = FileOperations.create(.file, named: "child.txt", in: sub) else {
            return XCTFail("Expected .created")
        }
        XCTAssertEqual(url, sub.appendingPathComponent("child.txt"), "Created in the chosen directory")
        XCTAssertTrue(exists(url))
    }

    func testCreateRefusesToClobberExistingEntry() throws {
        try makeFile("taken.txt", contents: "original")

        guard case .failed = FileOperations.create(.file, named: "taken.txt", in: tempDir) else {
            return XCTFail("Expected .failed on a name collision")
        }
        XCTAssertEqual(
            try String(contentsOf: tempDir.appendingPathComponent("taken.txt"), encoding: .utf8),
            "original", "The existing entry is not overwritten")
    }

    /// A file and a folder collide by name too — creating a folder over an existing file (or vice
    /// versa) is refused, not silently merged.
    func testCreateFolderRefusesToClobberExistingFile() throws {
        try makeFile("thing", contents: "x")

        guard case .failed = FileOperations.create(.folder, named: "thing", in: tempDir) else {
            return XCTFail("Expected .failed when a file already holds the name")
        }
    }

    func testCreateRejectsInvalidName() {
        guard case .failed = FileOperations.create(.file, named: "bad/name", in: tempDir) else {
            return XCTFail("Expected .failed on an invalid name")
        }
        XCTAssertFalse(exists(tempDir.appendingPathComponent("bad")), "No partial entry is left behind")
    }

    func testCreateRejectsEmptyName() {
        guard case .failed = FileOperations.create(.folder, named: "   ", in: tempDir) else {
            return XCTFail("Expected .failed on an empty name")
        }
    }

    // MARK: - Rename

    func testRenameMovesFileToNewName() throws {
        let file = try makeFile("old.txt", contents: "hello")

        guard case .renamed(let newURL) = FileOperations.rename(file, to: "new.txt") else {
            return XCTFail("Expected .renamed")
        }

        XCTAssertEqual(newURL, tempDir.appendingPathComponent("new.txt"))
        XCTAssertFalse(exists(file), "The old path should be gone")
        XCTAssertEqual(try String(contentsOf: newURL, encoding: .utf8), "hello", "Contents preserved")
    }

    func testRenameRenamesDirectory() throws {
        let dir = tempDir.appendingPathComponent("src", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try "y".write(to: dir.appendingPathComponent("f.txt"), atomically: true, encoding: .utf8)

        guard case .renamed(let newURL) = FileOperations.rename(dir, to: "lib") else {
            return XCTFail("Expected .renamed")
        }

        XCTAssertFalse(exists(dir))
        XCTAssertTrue(exists(newURL.appendingPathComponent("f.txt")), "Directory contents move with it")
    }

    func testRenameTrimsSurroundingWhitespace() throws {
        let file = try makeFile("old.txt")

        guard case .renamed(let newURL) = FileOperations.rename(file, to: "  spaced.txt  ") else {
            return XCTFail("Expected .renamed")
        }
        XCTAssertEqual(newURL.lastPathComponent, "spaced.txt")
    }

    func testRenameToSameNameIsUnchanged() throws {
        let file = try makeFile("keep.txt")

        XCTAssertEqual(FileOperations.rename(file, to: "keep.txt"), .unchanged)
        XCTAssertTrue(exists(file), "An unchanged rename leaves the file in place")
    }

    func testRenameRefusesToClobberExistingEntry() throws {
        let source = try makeFile("a.txt", contents: "A")
        try makeFile("b.txt", contents: "B")

        guard case .failed = FileOperations.rename(source, to: "b.txt") else {
            return XCTFail("Expected .failed on a name collision")
        }
        XCTAssertTrue(exists(source), "The source is untouched on a refused rename")
        XCTAssertEqual(
            try String(contentsOf: tempDir.appendingPathComponent("b.txt"), encoding: .utf8), "B",
            "The existing target is not overwritten")
    }

    func testRenameRejectsInvalidName() throws {
        let file = try makeFile("a.txt")

        guard case .failed = FileOperations.rename(file, to: "bad/name") else {
            return XCTFail("Expected .failed on an invalid name")
        }
        XCTAssertTrue(exists(file), "The file is untouched when the name is invalid")
    }

    /// A case-only rename (`readme` → `README`) must succeed even on a case-insensitive volume, where a
    /// naive existence check would see the destination as already present. The special-cased guard in
    /// `rename` lets it through to the move.
    func testRenameAllowsCaseOnlyChange() throws {
        let file = try makeFile("readme.md", contents: "z")

        guard case .renamed(let newURL) = FileOperations.rename(file, to: "README.md") else {
            return XCTFail("Expected .renamed for a case-only change")
        }
        XCTAssertEqual(newURL.lastPathComponent, "README.md")
        // Confirm the on-disk name actually changed case (not just the URL we returned).
        let listed = try FileManager.default.contentsOfDirectory(atPath: tempDir.path)
        XCTAssertTrue(listed.contains("README.md"), "Directory should list the new-cased name")
        XCTAssertFalse(listed.contains("readme.md"), "The old-cased name should be gone")
    }

    // MARK: - Move (drag-and-drop, f-125)

    func testMoveRelocatesFileIntoSubdirectory() throws {
        let file = try makeFile("note.txt", contents: "hello")
        let dest = tempDir.appendingPathComponent("dest", isDirectory: true)
        try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)

        guard case .moved(let newURL) = FileOperations.move(file, into: dest) else {
            return XCTFail("Expected .moved")
        }
        XCTAssertEqual(newURL, dest.appendingPathComponent("note.txt"))
        XCTAssertFalse(exists(file), "The old path should be gone")
        XCTAssertEqual(try String(contentsOf: newURL, encoding: .utf8), "hello", "Contents preserved")
    }

    func testMoveRelocatesDirectorySubtree() throws {
        let dir = tempDir.appendingPathComponent("box", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try "y".write(to: dir.appendingPathComponent("inside.txt"), atomically: true, encoding: .utf8)
        let dest = tempDir.appendingPathComponent("dest", isDirectory: true)
        try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)

        guard case .moved(let newURL) = FileOperations.move(dir, into: dest) else {
            return XCTFail("Expected .moved")
        }
        XCTAssertFalse(exists(dir))
        XCTAssertTrue(exists(newURL.appendingPathComponent("inside.txt")), "Directory contents move with it")
    }

    func testMoveIntoCurrentParentIsUnchanged() throws {
        let file = try makeFile("stay.txt")

        XCTAssertEqual(FileOperations.move(file, into: tempDir), .unchanged, "Dropped onto its own folder")
        XCTAssertTrue(exists(file), "An unchanged move leaves the file in place")
    }

    func testMoveRefusesToClobberExistingEntry() throws {
        let source = try makeFile("dup.txt", contents: "A")
        let dest = tempDir.appendingPathComponent("dest", isDirectory: true)
        try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
        try "B".write(to: dest.appendingPathComponent("dup.txt"), atomically: true, encoding: .utf8)

        guard case .failed = FileOperations.move(source, into: dest) else {
            return XCTFail("Expected .failed on a name collision")
        }
        XCTAssertTrue(exists(source), "The source is untouched on a refused move")
        XCTAssertEqual(
            try String(contentsOf: dest.appendingPathComponent("dup.txt"), encoding: .utf8), "B",
            "The existing target is not overwritten")
    }

    /// Dropping a folder onto its own row (target directory == the folder itself) is a friendly no-op,
    /// not an error — the drop resolved to where the folder already lives. Distinct from the
    /// into-a-descendant case, which is a genuine `.failed`.
    func testMoveFolderOntoItselfIsUnchanged() throws {
        let dir = tempDir.appendingPathComponent("self", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        XCTAssertEqual(FileOperations.move(dir, into: dir), .unchanged, "Dropped onto its own row")
        XCTAssertTrue(exists(dir), "The folder is untouched")
    }

    /// On a case-insensitive volume (the macOS default), a same-name-different-case entry in the target
    /// is a real collision — `Foo.txt` can't move into a folder already holding `foo.txt`.
    func testMoveRefusesCaseInsensitiveCollision() throws {
        let source = try makeFile("Foo.txt", contents: "A")
        let dest = tempDir.appendingPathComponent("dest", isDirectory: true)
        try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
        try "B".write(to: dest.appendingPathComponent("foo.txt"), atomically: true, encoding: .utf8)

        // Only meaningful where the volume folds case; skip on a case-sensitive volume where both can coexist.
        guard FileManager.default.fileExists(atPath: dest.appendingPathComponent("FOO.TXT").path) else {
            throw XCTSkip("Volume is case-sensitive; a case-only clash isn't a collision here")
        }
        guard case .failed = FileOperations.move(source, into: dest) else {
            return XCTFail("Expected .failed on a case-insensitive name collision")
        }
        XCTAssertTrue(exists(source), "The source is untouched on a refused move")
    }

    /// The `.moved` destination is stable regardless of whether the target directory is passed with a
    /// trailing slash — guards the `.path`-based location comparison against a trailing-slash regression.
    func testMoveDestinationIsStableAcrossTrailingSlash() throws {
        let file = try makeFile("slide.txt", contents: "z")
        let destSlash = tempDir.appendingPathComponent("dest", isDirectory: true)   // trailing slash
        try FileManager.default.createDirectory(at: destSlash, withIntermediateDirectories: true)
        let destNoSlash = URL(fileURLWithPath: destSlash.path, isDirectory: false)   // no trailing slash

        guard case .moved(let newURL) = FileOperations.move(file, into: destNoSlash) else {
            return XCTFail("Expected .moved")
        }
        XCTAssertEqual(newURL.lastPathComponent, "slide.txt")
        XCTAssertEqual(
            newURL.standardizedFileURL.path, destSlash.appendingPathComponent("slide.txt").standardizedFileURL.path,
            "Destination path is the same however the directory URL was spelled")
    }

    func testMoveRefusesFolderIntoOwnDescendant() throws {
        let dir = tempDir.appendingPathComponent("parent", isDirectory: true)
        let child = dir.appendingPathComponent("child", isDirectory: true)
        try FileManager.default.createDirectory(at: child, withIntermediateDirectories: true)

        guard case .failed = FileOperations.move(dir, into: child) else {
            return XCTFail("Expected .failed when moving a folder into its own descendant")
        }
        XCTAssertTrue(exists(child), "The subtree is untouched")
    }

    func testMoveReportsFailureForMissingSource() throws {
        let missing = tempDir.appendingPathComponent("ghost.txt")
        let dest = tempDir.appendingPathComponent("dest", isDirectory: true)
        try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)

        guard case .failed = FileOperations.move(missing, into: dest) else {
            return XCTFail("Expected .failed when the source doesn't exist")
        }
    }

    // MARK: - Path containment

    func testIsSelfOrDescendantMatchesSelfAndChildren() {
        let dir = URL(fileURLWithPath: "/a/foo")
        XCTAssertTrue(FileOperations.isSelfOrDescendant(dir, of: dir), "A path contains itself")
        XCTAssertTrue(FileOperations.isSelfOrDescendant(URL(fileURLWithPath: "/a/foo/b.txt"), of: dir))
        XCTAssertTrue(FileOperations.isSelfOrDescendant(URL(fileURLWithPath: "/a/foo/deep/c.txt"), of: dir))
    }

    func testIsSelfOrDescendantRejectsSiblingsAndPrefixLookalikes() {
        let dir = URL(fileURLWithPath: "/a/foo")
        // A sibling whose name merely starts with the folder name must not match.
        XCTAssertFalse(FileOperations.isSelfOrDescendant(URL(fileURLWithPath: "/a/foobar"), of: dir))
        XCTAssertFalse(FileOperations.isSelfOrDescendant(URL(fileURLWithPath: "/a/foobar/x.txt"), of: dir))
        XCTAssertFalse(FileOperations.isSelfOrDescendant(URL(fileURLWithPath: "/a/bar.txt"), of: dir))
    }

    // MARK: - Unsaved-edits gate (rename refusal, #73)

    /// The semantic behind `WorkspaceSplit.hasUnsavedEdits(under:)`, which guards a rename against
    /// silently dropping a buffer: a dirty document under the target path is found via `dirtyDocuments`
    /// + `isSelfOrDescendant`, and an unrelated path doesn't match. This is the regression guard for
    /// the data-loss bug the context menu could otherwise reintroduce.
    @MainActor
    func testDirtyDocumentUnderPathIsDetected() async throws {
        let store = FileDocumentStore()
        let fileURL = try makeFile("notes.txt", contents: "x")
        let document = store.document(for: fileURL)
        await document.settle()
        document.text = "edited"
        XCTAssertTrue(document.isDirty)

        XCTAssertTrue(
            store.dirtyDocuments.contains { FileOperations.isSelfOrDescendant($0.url, of: tempDir) },
            "A dirty buffer under the folder is detected — the rename would be refused")

        let unrelated = tempDir.appendingPathComponent("sub", isDirectory: true)
        XCTAssertFalse(
            store.dirtyDocuments.contains { FileOperations.isSelfOrDescendant($0.url, of: unrelated) },
            "A path that doesn't contain the dirty file doesn't match")
    }

    /// A clean (saved) document doesn't block a rename.
    @MainActor
    func testCleanDocumentIsNotFlaggedAsUnsaved() async throws {
        let store = FileDocumentStore()
        let fileURL = try makeFile("clean.txt", contents: "x")
        let document = store.document(for: fileURL)
        await document.settle()

        XCTAssertFalse(document.isDirty)
        XCTAssertFalse(store.dirtyDocuments.contains { FileOperations.isSelfOrDescendant($0.url, of: tempDir) })
    }

    // MARK: - Trash

    func testMoveToTrashRemovesFileFromPath() throws {
        let file = try makeFile("trash-me.txt")

        XCTAssertNil(FileOperations.moveToTrash(file), "Trashing an existing file succeeds")
        XCTAssertFalse(exists(file), "The file no longer lives at its original path")
    }

    func testMoveToTrashReportsFailureForMissingFile() {
        let missing = tempDir.appendingPathComponent("does-not-exist.txt")

        XCTAssertNotNil(FileOperations.moveToTrash(missing), "Trashing a missing file returns a message")
    }

    func testMoveToTrashRemovesDirectorySubtree() throws {
        let dir = tempDir.appendingPathComponent("box", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try "y".write(to: dir.appendingPathComponent("inside.txt"), atomically: true, encoding: .utf8)

        XCTAssertNil(FileOperations.moveToTrash(dir), "Trashing a non-empty directory succeeds")
        XCTAssertFalse(exists(dir), "The whole directory is gone from its original path")
    }
}
