import XCTest
@testable import Steward

/// Unit tests for `FilePathFormatter` — the pure path logic behind the file browser's
/// "copy path" action (#32): workspace-relative by default, absolute on Shift, with a sane
/// fallback when a URL isn't under the root.
final class FilePathFormatterTests: XCTestCase {
    private let root = URL(fileURLWithPath: "/Users/me/code/project", isDirectory: true)

    // MARK: - relativePath

    func testRelativePathForNestedFile() {
        let url = root.appendingPathComponent("src/main.swift")
        XCTAssertEqual(FilePathFormatter.relativePath(of: url, to: root), "src/main.swift")
    }

    func testRelativePathForTopLevelEntry() {
        let url = root.appendingPathComponent("README.md")
        XCTAssertEqual(FilePathFormatter.relativePath(of: url, to: root), "README.md")
    }

    func testRelativePathForDirectory() {
        let url = root.appendingPathComponent("src", isDirectory: true)
        XCTAssertEqual(FilePathFormatter.relativePath(of: url, to: root), "src")
    }

    func testRelativePathForRootItselfIsNil() {
        XCTAssertNil(FilePathFormatter.relativePath(of: root, to: root))
    }

    func testRelativePathForSiblingOutsideRootIsNil() {
        let url = URL(fileURLWithPath: "/Users/me/code/other/file.txt")
        XCTAssertNil(FilePathFormatter.relativePath(of: url, to: root))
    }

    func testRelativePathIgnoresTrailingSlashOnRoot() {
        let rootWithSlash = URL(fileURLWithPath: "/Users/me/code/project/")
        let url = URL(fileURLWithPath: "/Users/me/code/project/src/main.swift")
        XCTAssertEqual(FilePathFormatter.relativePath(of: url, to: rootWithSlash), "src/main.swift")
    }

    func testRelativePathResolvesDotDotSegments() {
        let messyURL = root.appendingPathComponent("src/../README.md")
        XCTAssertEqual(FilePathFormatter.relativePath(of: messyURL, to: root), "README.md")
    }

    func testRelativePathFromFilesystemRoot() {
        let fsRoot = URL(fileURLWithPath: "/", isDirectory: true)
        let url = URL(fileURLWithPath: "/Users/me")
        XCTAssertEqual(FilePathFormatter.relativePath(of: url, to: fsRoot), "Users/me")
    }

    /// Regression for the bug the `pathComponents` comparison defends against: a sibling whose
    /// absolute path is a *string* prefix of the root but not a *path* prefix must not match.
    func testRelativePathForStringPrefixSiblingIsNil() {
        let siblingRoot = URL(fileURLWithPath: "/Users/me/code/proj", isDirectory: true)
        let url = URL(fileURLWithPath: "/Users/me/code/project-x/file.txt")
        XCTAssertNil(FilePathFormatter.relativePath(of: url, to: siblingRoot))
    }

    func testRelativePathDecodesNamesWithSpaces() {
        let url = root.appendingPathComponent("my docs/read me.txt")
        XCTAssertEqual(FilePathFormatter.relativePath(of: url, to: root), "my docs/read me.txt")
    }

    // MARK: - copyText

    func testCopyTextRelative() {
        let url = root.appendingPathComponent("src/main.swift")
        XCTAssertEqual(
            FilePathFormatter.copyText(for: url, relativeTo: root, absolute: false),
            "src/main.swift"
        )
    }

    func testCopyTextAbsolute() {
        let url = root.appendingPathComponent("src/main.swift")
        XCTAssertEqual(
            FilePathFormatter.copyText(for: url, relativeTo: root, absolute: true),
            "/Users/me/code/project/src/main.swift"
        )
    }

    func testCopyTextRelativeFallsBackToAbsoluteWhenOutsideRoot() {
        let url = URL(fileURLWithPath: "/Users/me/code/other/file.txt")
        XCTAssertEqual(
            FilePathFormatter.copyText(for: url, relativeTo: root, absolute: false),
            "/Users/me/code/other/file.txt"
        )
    }

    /// `url == root` has no relative form, so the non-absolute branch falls back to the absolute
    /// path rather than copying an empty string.
    func testCopyTextRelativeForRootFallsBackToAbsolute() {
        XCTAssertEqual(
            FilePathFormatter.copyText(for: root, relativeTo: root, absolute: false),
            "/Users/me/code/project"
        )
    }

    func testCopyTextAbsoluteForDirectory() {
        let url = root.appendingPathComponent("src", isDirectory: true)
        XCTAssertEqual(
            FilePathFormatter.copyText(for: url, relativeTo: root, absolute: true),
            "/Users/me/code/project/src"
        )
    }
}
