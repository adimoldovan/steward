import XCTest
@testable import Steward

/// Unit tests for `BrowserExpansion` — the retained per-folder expansion state the file browser
/// binds its disclosure rows to (#38, #44). `@MainActor` to match the type's isolation.
@MainActor
final class BrowserExpansionTests: XCTestCase {
    private let dir = URL(fileURLWithPath: "/tmp/project/src", isDirectory: true)

    /// A fresh expansion has no folders open.
    func testStartsEmpty() {
        XCTAssertTrue(BrowserExpansion().expandedDirectories.isEmpty)
    }

    /// A folder is collapsed until its state is set; expanding it adds it to `expandedDirectories`,
    /// collapsing removes it.
    func testFolderTogglesMembership() {
        let expansion = BrowserExpansion()
        let folder = expansion.folder(for: dir)

        XCTAssertFalse(folder.isExpanded, "a freshly vended folder starts collapsed")
        XCTAssertFalse(expansion.expandedDirectories.contains(dir))

        folder.isExpanded = true
        XCTAssertTrue(expansion.expandedDirectories.contains(dir))

        folder.isExpanded = false
        XCTAssertFalse(expansion.expandedDirectories.contains(dir))
    }

    /// Each folder's state is independent — expanding one doesn't expand another.
    func testFoldersAreIndependentPerURL() {
        let expansion = BrowserExpansion()
        let other = URL(fileURLWithPath: "/tmp/project/tests", isDirectory: true)

        expansion.folder(for: dir).isExpanded = true

        XCTAssertTrue(expansion.folder(for: dir).isExpanded)
        XCTAssertFalse(expansion.folder(for: other).isExpanded)
    }

    /// `folder(for:)` returns the *same* instance for a URL across calls. This identity is what lets
    /// a row keep observing one object — and so keep its expanded state — as its `FileNode` is
    /// replaced by a watcher rebuild or a workspace switch (#44).
    func testFolderStateIsRetainedPerURL() {
        let expansion = BrowserExpansion()

        let first = expansion.folder(for: dir)
        first.isExpanded = true
        let second = expansion.folder(for: dir)

        XCTAssertTrue(second === first, "the same URL vends the same retained FolderExpansion")
        XCTAssertTrue(second.isExpanded, "the retained state survives a re-lookup")
    }
}
