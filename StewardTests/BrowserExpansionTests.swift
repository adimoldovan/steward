import XCTest
@testable import Steward

/// Unit tests for `BrowserExpansion` — the retained expanded-folder set the file browser binds its
/// disclosure rows to (#38). `@MainActor` to match the type's isolation.
@MainActor
final class BrowserExpansionTests: XCTestCase {
    private let dir = URL(fileURLWithPath: "/tmp/project/src", isDirectory: true)

    /// A fresh expansion has no folders open.
    func testStartsEmpty() {
        XCTAssertTrue(BrowserExpansion().expandedDirectories.isEmpty)
    }

    /// Setting a folder's binding to `true` inserts it; back to `false` removes it.
    func testBindingTogglesMembership() {
        let expansion = BrowserExpansion()
        let binding = expansion.binding(for: dir)

        XCTAssertFalse(binding.wrappedValue, "a folder absent from the set reads as collapsed")

        binding.wrappedValue = true
        XCTAssertTrue(expansion.expandedDirectories.contains(dir))
        XCTAssertTrue(binding.wrappedValue)

        binding.wrappedValue = false
        XCTAssertFalse(expansion.expandedDirectories.contains(dir))
        XCTAssertFalse(binding.wrappedValue)
    }

    /// Each folder's binding is independent — expanding one doesn't expand another.
    func testBindingsAreIndependentPerURL() {
        let expansion = BrowserExpansion()
        let other = URL(fileURLWithPath: "/tmp/project/tests", isDirectory: true)

        expansion.binding(for: dir).wrappedValue = true

        XCTAssertTrue(expansion.binding(for: dir).wrappedValue)
        XCTAssertFalse(expansion.binding(for: other).wrappedValue)
    }
}
