import XCTest
@testable import Steward

/// Unit tests for `LinearIssueID` (f-117): normalization and the "looks like a Linear id" validation the
/// New Worktree sheet's Linear tab gates Look Up / Create on.
final class LinearIssueIDTests: XCTestCase {
    func testNormalizedTrimsAndUppercases() {
        XCTAssertEqual(LinearIssueID.normalized("  eng-123 "), "ENG-123")
        XCTAssertEqual(LinearIssueID.normalized("Abc2-45"), "ABC2-45")
    }

    func testValidIdentifiers() {
        XCTAssertTrue(LinearIssueID.isValid("ENG-123"))
        XCTAssertTrue(LinearIssueID.isValid("eng-123"))      // normalized before checking
        XCTAssertTrue(LinearIssueID.isValid("  ENG-123  "))  // surrounding whitespace trimmed
        XCTAssertTrue(LinearIssueID.isValid("ABC2-45"))      // alphanumeric team key
    }

    func testInvalidIdentifiers() {
        XCTAssertFalse(LinearIssueID.isValid(""))
        XCTAssertFalse(LinearIssueID.isValid("ENG123"))   // no hyphen
        XCTAssertFalse(LinearIssueID.isValid("ENG-"))     // no number
        XCTAssertFalse(LinearIssueID.isValid("-123"))     // no team key
        XCTAssertFalse(LinearIssueID.isValid("ENG-12-3")) // extra hyphen in the number
        XCTAssertFalse(LinearIssueID.isValid("EN G-1"))   // space in the key
        XCTAssertFalse(LinearIssueID.isValid("ENG-12a"))  // non-digit in the number
        XCTAssertFalse(LinearIssueID.isValid("ENGÉ-12"))  // non-ASCII letter in the key
        XCTAssertFalse(LinearIssueID.isValid("ENG-١٢"))   // non-ASCII digits in the number
    }
}
