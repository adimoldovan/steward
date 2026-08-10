import XCTest
@testable import Steward

/// Unit tests for `NewGroupSheet.sanitized` (f-249): the name the Create button is gated on and the form
/// the group is stored under.
final class NewGroupSheetTests: XCTestCase {
    /// A blank (or whitespace-only) name is nil — the disabled-Create case — so no group can be created
    /// under a name `Workspace.resolvedGroup` would read back as ungrouped.
    func testBlankNameIsRejected() {
        XCTAssertNil(NewGroupSheet.sanitized(""))
        XCTAssertNil(NewGroupSheet.sanitized("   \n "))
    }

    /// A name is trimmed, and a pasted newline is flattened to a space: the sidebar records which groups
    /// are collapsed as a newline-separated list, so an embedded newline would split the name in two.
    func testNameIsTrimmedAndFlattenedToOneLine() {
        XCTAssertEqual(NewGroupSheet.sanitized("  Work  "), "Work")
        XCTAssertEqual(NewGroupSheet.sanitized("Work\nStuff"), "Work Stuff")
    }
}
